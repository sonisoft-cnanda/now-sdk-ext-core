import { ServiceNowRequest } from '../../comm/http/ServiceNowRequest';
import { isPolicyRefusal } from '../../policy/PolicyRefusal';
import { stripSecretsFromError } from '../../util/redact';
import { ServiceNowInstance } from '../ServiceNowInstance';
import { flag, SYS_ID, hiddenRows, TableReader, text } from '../table/internal/TableReader';
import type { TableWarning } from '../table/TableModels';
import type { InstanceOverviewOptions, InstanceOverviewResult } from './InstanceOverviewModels';

const PICKER_PATH = '/api/now/ui/concoursepicker/current';
type PickerResponse = { result?: { currentApplication?: { sysId?: string; name?: string; scopeName?: string }; currentUpdateSet?: { sysId?: string; name?: string } } };
const VERSION_PROPERTIES = ['glide.buildname', 'glide.war', 'glide.build.tag', 'glide.build.date'];
/** Failures after which nothing else read would be trustworthy. */
const FATAL = /401|authentication|unauthorized|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|fetch failed|No response/i;

/**
 * Where a caller is, in one call: which instance and user, what the user may do, the release, the application
 * and update set that new work lands in, and the applications developed on the instance.
 *
 * An agent orients itself before it works: it asks what it may do, which application it is in, and which update
 * set will capture its changes. That took a command each. This composes them.
 *
 * Read-only. Each part is read on its own and degrades on its own: one that fails is left out with a warning.
 * Only a policy refusal or a lost session stops the whole call.
 */
export class InstanceOverview {
    private readonly _instance: ServiceNowInstance;

    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
    }

    public async describe(options: InstanceOverviewOptions = {}): Promise<InstanceOverviewResult> {
        const reader = new TableReader(this._instance);
        const warnings: TableWarning[] = [];
        const limit = Math.min(Math.max(options.applications ?? 25, 0), 200);
        const result: InstanceOverviewResult = { instance: this._identity(), status: 'complete', warnings };
        const part = async (name: string, read: () => Promise<void>): Promise<void> => {
            try {
                await read();
            } catch (error) {
                warnings.push(this._warning(reader, error, name));
            }
        };

        await Promise.all([
            part('the signed-in user', async () => {
                // The Table API evaluates this on the server: the one row is the user the session belongs to.
                const users = await reader.read('sys_user', 'sys_id=javascript:gs.getUserID()', ['sys_id', 'user_name', 'name'], 2);
                if (users.length !== 1 || !SYS_ID.test(text(users[0].sys_id))) throw new Error('The signed-in user could not be identified.');
                const sysId = text(users[0].sys_id);
                result.user = { sysId, userName: text(users[0].user_name), name: text(users[0].name) };
                await part('the user\'s roles', async () => {
                    const roles = await reader.readAll('sys_user_has_role', `user=${sysId}`, ['user', 'role.name', 'state'], { max: 5000 });
                    warnings.push(...hiddenRows(roles, 'sys_user_has_role', 'role grants of the user'));
                    if (roles.truncated) warnings.push({ code: 'truncated', sourceTable: 'sys_user_has_role', message: 'More than 5000 role grants; the role list is incomplete.' });
                    // Checked on the rows returned. A grant whose state is not active (pending, locked) is not a role held.
                    const names = roles.rows.filter(row => text(row.user) === sysId && (!text(row.state) || text(row.state) === 'active')).map(row => text(row['role.name'])).filter(Boolean);
                    result.user.roles = [...new Set(names)].sort();
                });
            }),
            part('the instance version', async () => {
                const rows = await reader.read('sys_properties', `nameIN${VERSION_PROPERTIES.join(',')}`, ['name', 'value'], 20);
                const value = (name: string): string | undefined => text(rows.find(row => text(row.name) === name)?.value) || undefined;
                // Not every instance has glide.buildname. The build is named after the family: glide-xanadu-07-02-2024__patch4.
                const build = value('glide.war')?.replace(/\.zip$/i, '');
                const named = /^glide-([a-z]+)-/i.exec(value('glide.build.tag') ?? build ?? '')?.[1];
                const family = value('glide.buildname') ?? (named ? `${named[0].toUpperCase()}${named.slice(1).toLowerCase()}` : undefined);
                const version = { family, build, buildTag: value('glide.build.tag'), buildDate: value('glide.build.date') };
                if (Object.values(version).some(Boolean)) result.version = Object.fromEntries(Object.entries(version).filter(([, entry]) => entry));
                else throw new Error('The instance did not return its version properties.');
            }),
            // One request answers both: it is the endpoint ScopeManager and UpdateSetManager each call, so this
            // agrees with `scope` and `update-set current`.
            part('the current application and update set', async () => {
                const response = await new ServiceNowRequest(this._instance).get<PickerResponse>({
                    method: 'GET', path: PICKER_PATH, headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, query: null, body: null
                });
                const picker = response.status === 200 ? response.bodyObject?.result : undefined;
                if (!picker) throw new Error(`The instance did not say what is current (HTTP ${response.status}).`);
                const application = picker.currentApplication;
                if (application?.sysId) result.application = { sysId: application.sysId, name: application.name ?? '', scope: application.scopeName ?? '' };
                else warnings.push({ code: 'not_found', message: 'The instance did not say which application is current.' });
                const updateSet = picker.currentUpdateSet;
                if (!updateSet?.sysId) {
                    warnings.push({ code: 'not_found', message: 'The instance did not say which update set is current.' });
                    return;
                }
                result.updateSet = { sysId: updateSet.sysId, name: updateSet.name ?? '' };
                // The picker gives the name only. State and whether it is a Default set are on the record.
                await part('the state of the current update set', async () => {
                    if (!SYS_ID.test(updateSet.sysId)) throw new Error('Its sys_id is not usable in a query.');
                    const rows = await reader.read('sys_update_set', `sys_id=${updateSet.sysId}`, ['sys_id', 'name', 'state', 'is_default'], 1);
                    const row = rows.find(candidate => text(candidate.sys_id) === updateSet.sysId);
                    if (!row) throw new Error('The record could not be read.');
                    result.updateSet = { ...result.updateSet, state: text(row.state), ...(flag(row.is_default) === undefined ? {} : { isDefault: flag(row.is_default) }) };
                });
            }),
            limit === 0 ? undefined : part('the custom applications', async () => {
                const rows = await reader.read('sys_app', 'active=true^ORDERBYname', ['sys_id', 'name', 'scope', 'version', 'active'], limit + 1);
                const active = rows.filter(row => flag(row.active) !== false);
                result.customApplications = {
                    count: Math.min(active.length, limit), truncated: active.length > limit,
                    listed: active.slice(0, limit).map(row => ({ sysId: text(row.sys_id), name: text(row.name), scope: text(row.scope), ...(text(row.version) ? { version: text(row.version) } : {}) }))
                };
            })
        ]);

        if (warnings.length) result.status = 'partial';
        return result;
    }

    /** The alias and URL this instance was opened with. The URL is not a secret; nothing else of the credential is read. */
    private _identity(): InstanceOverviewResult['instance'] {
        const credential = this._instance.credential as { instanceUrl?: unknown } | undefined;
        const url = typeof credential?.instanceUrl === 'string' ? credential.instanceUrl : this._instance.getHost();
        const alias = this._instance.getAlias();
        return { ...(alias ? { alias } : {}), ...(url ? { url: url.replace(/\/+$/, '') } : {}) };
    }

    private _warning(reader: TableReader, error: unknown, what: string): TableWarning {
        if (isPolicyRefusal(error)) throw error;
        const clean: unknown = stripSecretsFromError(error);
        if (clean instanceof Error && clean.name === 'TableReadError') return { ...reader.warning(clean), message: `Could not read ${what}: ${clean.message}` };
        if (clean instanceof Error && FATAL.test(clean.message)) throw clean;
        return { code: 'request_failed', message: `Could not read ${what}${clean instanceof Error && clean.message ? `: ${clean.message}` : '.'}` };
    }
}
