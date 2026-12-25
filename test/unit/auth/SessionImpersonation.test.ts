import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { IMPERSONATE_USER_PATH, IMPERSONATION_SESSION_PATH, ImpersonationError } from '../../../src/auth/SessionImpersonation';
import type { SessionCredentials } from '../../../src/auth/CredentialProvider';
import { SessionManager } from '../../../src/comm/http/SessionManager';
import { TableAPIRequest } from '../../../src/comm/http/TableAPIRequest';
import { ServiceNowRequest } from '../../../src/comm/http/ServiceNowRequest';
import { BackgroundScriptExecutor } from '../../../src/sn/BackgroundScriptExecutor';
import { ServiceNowInstance } from '../../../src/sn/ServiceNowInstance';
import { UserImpersonation } from '../../../src/sn/security/UserImpersonation';
import { isPolicyRefusal } from '../../../src/policy/PolicyRefusal';
import { allowAllLayer, denyLayer, installPolicy, resetPolicyForTests } from '../../../src/policy/Policy';
import { classify } from '../../../src/policy/internal/Classify';

const instanceUrl = 'https://example.service-now.com', ADMIN = 'a'.repeat(32), ABEL = 'b'.repeat(32);
const users: Record<string, string> = { [ADMIN]: 'admin', [ABEL]: 'abel.tuter' };
/** Server sessions by cookie: who each one is now, or null once it has ended. */
let server: Map<string, string | null>;
let calls: Array<{ session: string; method: string; path: string; token: string | null; authorization: string | null }>;
let behaviour: { ignore?: boolean; permitted?: boolean; status?: number; stuck?: boolean; noLogout?: boolean };
let instance: ServiceNowInstance;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const credential = (): SessionCredentials => ({ type: 'oauth', instanceUrl, access_token: 'test', refresh_token: 'test', token_type: 'Bearer', expires_at: Math.floor(Date.now() / 1000) + 7200 });
/** What became of the sessions that were asked to be the other user. */
const switched = () => [...new Set(sent('POST', IMPERSONATE_USER_PATH + ABEL).map(call => call.session))].map(session => server.get(session));
const sent = (method: string, path: string) => calls.filter(call => call.method === method && call.path.startsWith(path));
const code = async (promise: Promise<unknown>): Promise<string | undefined> => (await promise.then(() => undefined, (e: unknown) => e) as ImpersonationError | undefined)?.code;

beforeEach(() => {
    SessionManager.resetInstance();
    server = new Map();
    calls = [];
    behaviour = {};
    instance = new ServiceNowInstance({ alias: 'dev', credential: credential() });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = new URL(String(input)), headers = new Headers(init?.headers), method = init?.method ?? 'GET';
        if (url.pathname === '/angular.do') {
            const id = `s${server.size + 1}`;
            server.set(id, ADMIN);
            return new Response(JSON.stringify({ userID: ADMIN, userName: 'admin' }), { headers: { 'Content-Type': 'application/json', 'Set-Cookie': `JSESSIONID=${id}; Path=/; Secure; HttpOnly` } });
        }
        const session = /JSESSIONID=(\w+)/.exec(headers.get('cookie') ?? '')?.[1] ?? '';
        calls.push({ session, method, path: url.pathname, token: headers.get('x-usertoken'), authorization: headers.get('authorization') });
        const who = server.get(session);
        if (!who) return json({}, 401);
        if (url.pathname === IMPERSONATION_SESSION_PATH) return json({ CurrentUser: users[who], OriginalUser: 'admin', CanImpersonate: behaviour.permitted ?? true, SessionToken: `token-${who[0]}` });
        if (url.pathname.startsWith(IMPERSONATE_USER_PATH)) {
            const target = url.pathname.slice(IMPERSONATE_USER_PATH.length);
            if (behaviour.status && target === ABEL) return json({ secret: 'never shown' }, behaviour.status);
            if (!(behaviour.ignore && target === ABEL) && !(behaviour.stuck && target === ADMIN)) server.set(session, target);
            return json({ result: {} }, 201);
        }
        if (url.pathname === '/logout.do') {
            if (!behaviour.stuck && !behaviour.noLogout) server.set(session, null);
            return new Response('', { status: 302, headers: { Location: '/' } });
        }
        if (url.pathname.endsWith('/sys_user')) {
            const query = url.searchParams.get('sysparm_query') ?? '';
            const id = query.includes('gs.getUserID') ? who : Object.keys(users).find(key => query === `sys_id=${key}` || query === `user_name=${users[key]}`);
            return json({ result: id ? [{ sys_id: id, user_name: users[id] }] : [] });
        }
        return json({ result: [] });
    });
});
afterEach(() => jest.restoreAllMocks());
const whoIs = async (as: ServiceNowInstance): Promise<string> => (await new TableAPIRequest(as).get<{ result: Array<{ user_name: string }> }>('sys_user', { sysparm_query: 'sys_id=javascript:gs.getUserID()' })).bodyObject.result[0].user_name;
const impersonation = () => new UserImpersonation(instance);

describe('withImpersonation', () => {
    it('reads as the user on a session of its own, and logs it out', async () => {
        const seen = await impersonation().withImpersonation('abel.tuter', async (as, user) => [user, await whoIs(as), await whoIs(instance)]);
        expect(seen).toEqual([{ sysId: ABEL, userName: 'abel.tuter' }, 'abel.tuter', 'admin']);
        expect(switched()).toEqual([null]);
        expect(await whoIs(instance)).toBe('admin');
    });
    it('sends only cookies and the token of whoever the session is now', async () => {
        await impersonation().withImpersonation(ABEL, whoIs);
        const [{ session }] = sent('POST', IMPERSONATE_USER_PATH + ABEL), own = calls.filter(call => call.session === session);
        expect(own.every(call => call.authorization === null)).toBe(true);
        // The switch, the proof of it, and the first read as the user.
        expect(own.slice(own.findIndex(call => call.path.endsWith(ABEL))).slice(0, 3).map(call => call.token)).toEqual(['token-a', 'token-a', 'token-b']);
    });
    it('ends every session, also those that a class opened for itself', async () => {
        await impersonation().withImpersonation(ABEL, async as => {
            await whoIs(as);
            await new ServiceNowRequest(as).executeRequest({ path: '/api/now/stats/incident', method: 'get', headers: null, query: null, body: null });
        });
        expect(switched()).toEqual([null, null]);
    });
    it('ends the session when the work fails, and passes that error on', async () => {
        await expect(impersonation().withImpersonation(ABEL, () => Promise.reject(new Error('mine')))).rejects.toThrow('mine');
        expect(switched()).toEqual([null]);
        behaviour.stuck = true;
        await expect(impersonation().withImpersonation(ABEL, () => Promise.reject(new Error('mine again')))).rejects.toThrow('mine again');
    });
    it('cannot be used after it ended', async () => {
        let kept: ServiceNowInstance | undefined;
        await impersonation().withImpersonation(ABEL, as => { kept = as; return Promise.resolve(); });
        const before = server.size;
        expect(await code(whoIs(kept!))).toBe('ended');
        expect(sent('POST', IMPERSONATE_USER_PATH + ABEL)).toHaveLength(1);
        expect(server.size).toBe(before);
    });
    it('refuses every change and script before it is sent, whatever the policy allows', async () => {
        await impersonation().withImpersonation(ABEL, async as => {
            const before = calls.length;
            for (const change of [() => new TableAPIRequest(as).post('incident', {}, {}), () => new TableAPIRequest(as).delete('incident', ABEL), () => new BackgroundScriptExecutor(as, 'global').executeScript('gs.print(1);')]) {
                expect(isPolicyRefusal(await change().then(() => undefined, (e: unknown) => e))).toBe(true);
            }
            expect(calls.length).toBe(before);
        });
    });
    it('a session that is its own user again counts as ended; one that is not does not', async () => {
        behaviour.noLogout = true;
        await expect(impersonation().withImpersonation(ABEL, whoIs)).resolves.toBe('abel.tuter');
        behaviour = { stuck: true };
        expect(await code(impersonation().withImpersonation(ABEL, whoIs))).toBe('not_ended');
    });
    it.each<[string, typeof behaviour, string]>([['a switch that did not take', { ignore: true }, 'not_applied'], ['a user who may not impersonate', { permitted: false }, 'not_permitted'], ['no API', { status: 403 }, 'api_unavailable'], ['another failure', { status: 500 }, 'request_failed']])('%s is an error without the answer in it, and runs nothing', async (_name, how, expected) => {
        behaviour = how;
        const run = jest.fn<() => Promise<void>>();
        const error = await impersonation().withImpersonation(ABEL, run).catch((e: unknown) => e) as ImpersonationError;
        expect(error).toBeInstanceOf(ImpersonationError);
        expect(error.code).toBe(expected);
        expect(error.message).not.toContain('never shown');
        expect(run).not.toHaveBeenCalled();
        // A session that may already have been switched is ended; one that was never asked to be needs nothing.
        expect(switched()).toEqual(how.permitted === false ? [] : [null]);
    });
    it.each([['nobody', 'user_not_found'], ['admin', 'invalid_user'], ['a^ORb', 'invalid_user'], ['javascript:gs.x()', 'invalid_user'], ['', 'invalid_user']])('refuses the user %j without starting a session', async (user, expected) => {
        expect(await code(impersonation().withImpersonation(user, whoIs))).toBe(expected);
        expect(sent('POST', IMPERSONATE_USER_PATH)).toEqual([]);
    });
});

it('a policy without write refuses the switch before any session is made', async () => {
    installPolicy([denyLayer('test', ['write']), allowAllLayer()]);
    try {
        expect(isPolicyRefusal(await impersonation().withImpersonation(ABEL, whoIs).catch((e: unknown) => e))).toBe(true);
        expect(fetch).not.toHaveBeenCalled();
    } finally {
        resetPolicyForTests();
    }
});

describe('an instance that impersonates', () => {
    it('has a session of its own in the registry, which clears with the alias or alone', async () => {
        const as = instance.impersonating(ABEL), manager = SessionManager.getInstance();
        expect(manager.getRequest(as)).not.toBe(manager.getRequest(instance));
        manager.clearInstance(instance.impersonating(ABEL));
        expect(manager.hasSession(`dev#as:${ABEL}`)).toBe(true);
        manager.clearInstance(as);
        expect([manager.hasSession(`dev#as:${ABEL}`), manager.hasSession('dev')]).toEqual([false, true]);
        manager.getRequest(as);
        manager.clearSession('dev');
        expect(manager.hasSession(`dev#as:${ABEL}`)).toBe(false);
        expect(() => manager.getRequest(new ServiceNowInstance({ alias: `dev#as:${ABEL}` }))).toThrow(/may not contain/);
    });
    it('takes a sys_id, and no elevated roles', () => {
        expect(() => new ServiceNowInstance({ alias: 'dev', impersonate: 'abel' })).toThrow(/sys_id/);
        expect(() => new ServiceNowInstance({ alias: 'dev', impersonate: ABEL, elevatedRoles: ['security_admin'] })).toThrow(/elevatedRoles/);
    });
});

it('switching the user of a session is a write whatever is declared; elevating a role is as before', () => {
    const verbs = (path: string, method = 'POST') => classify({ path, method, requires: { verbs: [], target: 'instance' } } as never).verbs;
    expect(verbs(IMPERSONATE_USER_PATH + ABEL)).toEqual(['write']);
    expect(verbs('/api/now/ui/impersonate/role')).toEqual([]);
    expect(verbs(IMPERSONATION_SESSION_PATH, 'GET')).toEqual([]);
});
