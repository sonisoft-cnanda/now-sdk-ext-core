import { SessionManager } from '../../../../../src/comm/http/SessionManager';
import { MetadataReader } from '../../../../../src/sn/metadata/internal/MetadataReader';
import { ServiceNowInstance } from '../../../../../src/sn/ServiceNowInstance';
import { loadLiveAliasCredentials } from '../../../../test_utils/live_credentials';
import { SN_INSTANCE_ALIAS } from '../../../../test_utils/test_config';

/*
 * Guard for the flow authoring live suite (NSE-144).
 *
 * The suite writes flows, publishes them and runs them, so it must never reach an instance that was not chosen for it.
 * The credential store on a developer workstation also holds customer aliases, which is why the allow-list is a
 * constant in this file: adding an alias is a reviewed code change, never an environment variable.
 */

/** Developer instances the suite may write to. dev528548 is the instance this work was developed on. */
export const ALLOWED_ALIASES: readonly string[] = ['dev528548', 'dev206299'];

/** The opt-in variable. Without it the suite is skipped. */
export const LIVE_FLAG = 'FLOW_AUTHORING_LIVE';

export interface GuardDecision {
    run: boolean;
    reason: string;
}

/** Pure part of the guard: decides from the environment and alias alone, before any instance call. */
export function preflight(env: NodeJS.ProcessEnv, alias: string): GuardDecision {
    if (env[LIVE_FLAG] !== '1') return { run: false, reason: `${LIVE_FLAG} is not 1` };
    if (!ALLOWED_ALIASES.includes(alias)) return { run: false, reason: `alias ${alias} is not in the allow-list (${ALLOWED_ALIASES.join(', ')})` };
    return { run: true, reason: 'opted in' };
}

/** The host an allow-listed alias must resolve to. */
export function expectedHost(alias: string): string {
    return `https://${alias}.service-now.com`;
}

export interface LiveContext {
    alias: string;
    instance: ServiceNowInstance;
    reader: MetadataReader;
    userSysId: string;
}

/**
 * Instance-side part of the guard. Throws before any write unless the alias resolves to its own host, that host is a
 * personal developer instance (`dev<digits>.service-now.com`), and the signed-in user holds an active admin role.
 */
export async function connect(alias: string = SN_INSTANCE_ALIAS): Promise<LiveContext> {
    const credential = await loadLiveAliasCredentials(alias);
    const instance = new ServiceNowInstance({ alias, credential });
    // ServiceNowInstance only knows a host when one is passed in; the credential carries the URL it signs in to.
    const fromCredential = (credential as unknown as { instanceUrl?: unknown }).instanceUrl;
    const host = String(typeof fromCredential === 'string' ? fromCredential : instance.getHost() ?? '').replace(/\/+$/, '');
    if (host !== expectedHost(alias)) throw new Error(`guard: alias ${alias} resolved to ${host}, expected ${expectedHost(alias)}`);
    const reader = new MetadataReader(SessionManager.getInstance().getRequest(instance));
    const read = async (label: string, table: string, query: string, fields: string, optional: string[] = []) => {
        try { return await reader.rows(table, query, fields, optional); } catch (error) { throw new Error(`guard: could not read ${label}: ${String(error)}`); }
    };
    // Not `glide.installation.production`: developer instances report it as true (dev528548 does), so it cannot tell a
    // developer instance from a customer's production. The allow-list plus this host shape is the check instead.
    if (!/^https:\/\/dev\d+\.service-now\.com$/.test(host)) throw new Error(`guard: ${host} is not a personal developer instance`);
    const users = await read('the signed-in user', 'sys_user', 'user_name=javascript:gs.getUserName()', 'sys_id,user_name');
    if (users.length !== 1) throw new Error('guard: could not identify the signed-in user');
    const userSysId = String(users[0].sys_id);
    const admin = await read('the admin role', 'sys_user_has_role', `user=${userSysId}^role.name=admin^state=active`, 'sys_id');
    if (admin.length === 0) throw new Error('guard: the signed-in user has no active admin role');
    return { alias, instance, reader, userSysId };
}
