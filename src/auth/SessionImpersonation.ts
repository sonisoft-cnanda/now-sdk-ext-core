import { makeRequest } from '@servicenow/sdk-cli-core/dist/http/index.js';
import type { UserSession } from '@servicenow/sdk-cli-core/dist/auth/index.js';

/** Who a session is, and who it really belongs to. */
export const IMPERSONATION_SESSION_PATH = '/api/now/sg/impersonation/session';
/** The UI Impersonate API: what the Impersonate User dialog calls. */
export const IMPERSONATE_USER_PATH = '/api/now/ui/impersonate/';

const SYS_ID = /^[0-9a-f]{32}$/;
const TIMEOUT_MS = 30_000;

/** A user, by both of its names. */
export interface ImpersonatedUser {
    sysId: string;
    userName: string;
}

export type ImpersonationErrorCode =
    /** The user is not given as a sys_id or user name, or is the session's own user. */
    'invalid_user' |
    'user_not_found' |
    /** The session's own user may not impersonate: that needs the admin or impersonator role. */
    'not_permitted' |
    /** The instance did not offer the impersonation API. */
    'api_unavailable' |
    /** The instance accepted the request but the session is still its own user. */
    'not_applied' |
    /** The impersonated session could not be proven to have ended. */
    'not_ended' |
    /** The impersonation is over: the instance object can no longer be used. */
    'ended' |
    /** Any other failure reaching the API. */
    'request_failed';

/** Impersonation failed. Messages carry the user and HTTP statuses only, never response bodies. */
export class ImpersonationError extends Error {
    public constructor(public readonly code: ImpersonationErrorCode, public readonly user?: string, public readonly status?: number) {
        super(`Impersonation failed: ${code}${user ? ` (${user})` : ''}${status ? `, HTTP ${status}` : ''}`);
        this.name = 'ImpersonationError';
    }
}

interface SessionState {
    current: string;
    original: string;
    permitted: boolean;
}

/** The sessions that act as another user for one instance object, so that every one of them can be ended. */
interface Sessions {
    open: Map<UserSession, ImpersonatedUser>;
    closed: boolean;
}
const sessions = new WeakMap<object, Sessions>();

function sessionsOf(instance: object): Sessions {
    const known = sessions.get(instance) ?? { open: new Map<UserSession, ImpersonatedUser>(), closed: false };
    sessions.set(instance, known);
    return known;
}

/** @throws ImpersonationError `ended` once {@link endImpersonation} was called for the instance object */
export function assertImpersonationOpen(instance: object): void {
    if (sessionsOf(instance).closed) throw new ImpersonationError('ended');
}

/**
 * Make a new session act as another user, and prove it: the instance answers 201 also when it refused, so the session is
 * read again. The session is sent only its own cookies and token; a credential would make it its own user again.
 *
 * @param instance The instance object the session is for; {@link endImpersonation} ends all of its sessions
 */
export async function impersonateSession(session: UserSession, instance: object, userSysId: string): Promise<void> {
    if (!SYS_ID.test(userSysId)) throw new ImpersonationError('invalid_user');
    assertImpersonationOpen(instance);
    const mine = sessionsOf(instance);
    const before = await readState(session);
    if (!before) throw new ImpersonationError('request_failed');
    if (!before.permitted) throw new ImpersonationError('not_permitted');
    const self = await readUser(session, 'sys_id=javascript:gs.getUserID()'), target = await readUser(session, `sys_id=${userSysId}`);
    if (!self) throw new ImpersonationError('request_failed');
    if (!target) throw new ImpersonationError('user_not_found', userSysId);
    // From here the session may be the other user, whatever happens next.
    mine.open.set(session, self);
    const response = await send(session, IMPERSONATE_USER_PATH + userSysId, { method: 'POST', json: {} });
    if (!response.ok) throw new ImpersonationError([400, 403, 404, 405].includes(response.status) ? 'api_unavailable' : 'request_failed', target.userName, response.status);
    const after = await readState(session);
    if (!after || !same(after.current, target.userName) || !same(after.original, self.userName)) throw new ImpersonationError('not_applied', target.userName);
    // The caller may have ended the impersonation while this session was still being made.
    if (mine.closed) {
        await endSession(session, self);
        mine.open.delete(session);
        throw new ImpersonationError('ended');
    }
}

/**
 * End every session that acts as another user for this instance object, and refuse new ones. Safe to call again: only
 * what is still open is tried.
 *
 * @throws ImpersonationError `not_ended` when a session could not be proven to have ended
 */
export async function endImpersonation(instance: object): Promise<void> {
    const mine = sessionsOf(instance);
    mine.closed = true;
    const results = await Promise.all([...mine.open].map(async ([session, self]) => {
        const ended = await endSession(session, self).catch(() => false);
        if (ended) mine.open.delete(session);
        return ended;
    }));
    if (results.includes(false)) throw new ImpersonationError('not_ended');
}

/** Back to the own user, then log out. True when the session has ended, or is at least its own user again. */
async function endSession(session: UserSession, self: ImpersonatedUser): Promise<boolean> {
    await send(session, IMPERSONATE_USER_PATH + self.sysId, { method: 'POST', json: {} }).catch(() => undefined);
    await readState(session).catch(() => undefined);
    await send(session, '/logout.do', { redirect: 'manual' }).catch(() => undefined);
    const state = await readState(session);
    return !state || same(state.current, self.userName);
}

/** The session's state, or undefined when it has ended. */
async function readState(session: UserSession): Promise<SessionState | undefined> {
    const response = await send(session, IMPERSONATION_SESSION_PATH);
    if (response.status === 401) return undefined;
    if (!response.ok) throw new ImpersonationError([400, 403, 404, 405].includes(response.status) ? 'api_unavailable' : 'request_failed', undefined, response.status);
    const body = await response.json().catch(() => undefined) as { CurrentUser?: unknown; OriginalUser?: unknown; CanImpersonate?: unknown; SessionToken?: unknown } | undefined;
    if (typeof body?.CurrentUser !== 'string' || typeof body.OriginalUser !== 'string') throw new ImpersonationError('request_failed', undefined, response.status);
    // The token belongs to the user the session is now; the next request needs this one.
    if (typeof body.SessionToken === 'string' && body.SessionToken) (session as { userToken?: string }).userToken = body.SessionToken;
    return { current: body.CurrentUser, original: body.OriginalUser, permitted: body.CanImpersonate !== false };
}

async function readUser(session: UserSession, query: string): Promise<ImpersonatedUser | undefined> {
    const response = await send(session, `/api/now/table/sys_user?${new URLSearchParams({ sysparm_query: query, sysparm_fields: 'sys_id,user_name', sysparm_limit: '2' }).toString()}`);
    const body = response.ok ? await response.json().catch(() => undefined) as { result?: Array<{ sys_id?: unknown; user_name?: unknown }> } | undefined : undefined;
    const rows = body?.result;
    if (!Array.isArray(rows)) throw new ImpersonationError('request_failed', undefined, response.status);
    const [row] = rows;
    return rows.length === 1 && typeof row.sys_id === 'string' && SYS_ID.test(row.sys_id) && typeof row.user_name === 'string' && row.user_name ? { sysId: row.sys_id, userName: row.user_name } : undefined;
}

/** Sent as every request of the session is: the SDK's makeRequest, with the session's own cookies and token. */
async function send(session: UserSession, path: string, options: { method?: string; json?: object; redirect?: 'manual' } = {}): Promise<Response> {
    try {
        return await makeRequest({ auth: session, path, headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS), ...options } as Parameters<typeof makeRequest>[0]);
    } catch {
        throw new ImpersonationError('request_failed');
    }
}

function same(a: string, b: string): boolean {
    return a.toLowerCase() === b.toLowerCase();
}
