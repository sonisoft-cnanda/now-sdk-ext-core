import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ServiceNowRequest } from '../../../../src/comm/http/ServiceNowRequest';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { refusalFor } from '../../../../src/policy/PolicyRefusal';
import { InstanceOverview } from '../../../../src/sn/instance/InstanceOverview';
import { InstanceOverviewResult } from '../../../../src/sn/instance/InstanceOverviewModels';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { FakeInstance, fakeTableApi, id } from '../table/fixtures/fakeTableApi';

const USER = id(1), APP = id(2), SET = id(3);
let fake: FakeInstance;
let picker: jest.SpiedFunction<ServiceNowRequest['get']>;
let pickerBody: unknown;
let pickerStatus: number;

const instance = (settings: { alias?: string; url?: string } = { alias: 'dev', url: 'https://dev.example.com/' }): ServiceNowInstance =>
    ({ getAlias: () => settings.alias, getHost: () => undefined, credential: { instanceUrl: settings.url, password: 'never-read' } }) as unknown as ServiceNowInstance;
const describeInstance = (options?: Parameters<InstanceOverview['describe']>[0]): Promise<InstanceOverviewResult> => new InstanceOverview(instance()).describe(options);

beforeEach(() => {
    jest.restoreAllMocks();
    fake = fakeTableApi({
        sys_user: [{ sys_id: USER, user_name: 'pat.dev', name: 'Pat Developer' }, { sys_id: id(9), user_name: 'other', name: 'Other' }],
        sys_user_has_role: [
            { user: USER, 'role.name': 'itil', state: 'active' }, { user: USER, 'role.name': 'admin', state: 'active' },
            { user: USER, 'role.name': 'admin', state: 'active' }, { user: USER, 'role.name': 'security_admin', state: 'pending' },
            { user: id(9), 'role.name': 'maint', state: 'active' }
        ],
        sys_properties: [
            { name: 'glide.buildname', value: 'Xanadu' }, { name: 'glide.war', value: 'glide-xanadu-07-02-2024__patch4.zip' },
            { name: 'glide.build.tag', value: 'glide-xanadu-07-02-2024__patch4' }, { name: 'unrelated', value: 'x' }
        ],
        sys_update_set: [{ sys_id: SET, name: 'Feature work', state: 'in progress', is_default: 'false' }],
        sys_app: [
            { sys_id: id(20), name: 'Zeta', scope: 'x_acme_zeta', version: '1.2.0', active: 'true' },
            { sys_id: id(21), name: 'Alpha', scope: 'x_acme_alpha', version: '', active: 'true' },
            { sys_id: id(22), name: 'Retired', scope: 'x_acme_old', version: '0.1.0', active: 'false' }
        ]
    });
    // The fixture does not evaluate scripts: the one query that asks for the session's user is answered here.
    const read = jest.mocked(TableAPIRequest.prototype.get);
    const answer = read.getMockImplementation()!;
    read.mockImplementation((table: string, params: object) => {
        const query = params as { sysparm_query?: string };
        return answer(table, query.sysparm_query === 'sys_id=javascript:gs.getUserID()' ? { ...query, sysparm_query: `sys_id=${USER}` } : params);
    });
    pickerStatus = 200;
    pickerBody = { result: { currentApplication: { sysId: APP, name: 'Acme App', scopeName: 'x_acme_app' }, currentUpdateSet: { sysId: SET, name: 'Feature work' } } };
    picker = jest.spyOn(ServiceNowRequest.prototype, 'get').mockImplementation(async () => ({ status: pickerStatus, bodyObject: pickerBody }) as never);
});

describe('InstanceOverview', () => {
    it('says which instance and user, the release, the application and update set, and the apps developed here', async () => {
        const overview = await describeInstance();
        expect(overview).toMatchObject({
            instance: { alias: 'dev', url: 'https://dev.example.com' },
            user: { sysId: USER, userName: 'pat.dev', name: 'Pat Developer' },
            version: { family: 'Xanadu', build: 'glide-xanadu-07-02-2024__patch4', buildTag: 'glide-xanadu-07-02-2024__patch4' },
            application: { sysId: APP, name: 'Acme App', scope: 'x_acme_app' },
            updateSet: { sysId: SET, name: 'Feature work', state: 'in progress', isDefault: false },
            status: 'complete', warnings: []
        });
        expect(overview.version).not.toHaveProperty('buildDate');
    });

    it('takes the release family from the build name when the instance has no family property', async () => {
        // Seen on a real instance: no glide.buildname, and glide.war = glide-<family>-<date>__patch<n>-….zip
        fake.rows.sys_properties = [{ name: 'glide.war', value: 'glide-yokohama-12-18-2024__patch2-03-05-2025_03-10-2025_1514.zip' }];
        expect((await describeInstance()).version).toEqual({ family: 'Yokohama', build: 'glide-yokohama-12-18-2024__patch2-03-05-2025_03-10-2025_1514' });
    });

    it('lists the roles the user holds, once each, sorted, and not a grant that is pending', async () => {
        expect((await describeInstance()).user!.roles).toEqual(['admin', 'itil']);
    });

    it('lists the active custom applications by name, and says when there are more', async () => {
        expect((await describeInstance()).customApplications).toEqual({
            count: 2, truncated: false,
            listed: [{ sysId: id(21), name: 'Alpha', scope: 'x_acme_alpha' }, { sysId: id(20), name: 'Zeta', scope: 'x_acme_zeta', version: '1.2.0' }]
        });
        expect((await describeInstance({ applications: 1 })).customApplications).toMatchObject({ count: 1, truncated: true, listed: [{ name: 'Alpha' }] });
    });

    it('does not ask about applications when told not to list any', async () => {
        const overview = await describeInstance({ applications: 0 });
        expect(overview.customApplications).toBeUndefined();
        expect(fake.callsTo('sys_app')).toHaveLength(0);
    });

    it('asks the picker once for both the application and the update set, and only reads', async () => {
        await describeInstance();
        expect(picker).toHaveBeenCalledTimes(1);
        expect(picker.mock.calls[0][0]).toMatchObject({ method: 'GET', path: '/api/now/ui/concoursepicker/current' });
    });

    it('marks the Default update set', async () => {
        fake.rows.sys_update_set[0].is_default = 'true';
        expect((await describeInstance()).updateSet).toMatchObject({ isDefault: true });
    });

    describe('a part that cannot be read', () => {
        it('is left out with a warning, and the rest is still returned', async () => {
            fake.failures.sys_properties = 403;
            fake.failures.sys_app = 403;
            const overview = await describeInstance();
            expect(overview.status).toBe('partial');
            expect(overview.version).toBeUndefined();
            expect(overview.customApplications).toBeUndefined();
            expect(overview.user?.userName).toBe('pat.dev');
            expect(overview.application?.scope).toBe('x_acme_app');
            expect(overview.warnings.map(warning => warning.message)).toEqual(expect.arrayContaining([
                expect.stringMatching(/^Could not read the instance version/), expect.stringMatching(/^Could not read the custom applications/)
            ]));
        });

        it('keeps the user when only the roles cannot be read, and gives no empty role list', async () => {
            fake.failures.sys_user_has_role = 403;
            const overview = await describeInstance();
            expect(overview.user).toEqual({ sysId: USER, userName: 'pat.dev', name: 'Pat Developer' });
            expect(overview.warnings[0].message).toMatch(/^Could not read the user's roles/);
        });

        it('keeps the update set\'s name when its record cannot be read', async () => {
            fake.failures.sys_update_set = 403;
            const overview = await describeInstance();
            expect(overview.updateSet).toEqual({ sysId: SET, name: 'Feature work' });
            expect(overview.status).toBe('partial');
        });

        it('says so when the picker does not answer', async () => {
            pickerStatus = 500;
            pickerBody = {};
            const overview = await describeInstance();
            expect(overview.application).toBeUndefined();
            expect(overview.updateSet).toBeUndefined();
            expect(overview.warnings[0].message).toMatch(/Could not read the current application and update set.*HTTP 500/);
        });

        it('does not take a row for another user as the signed-in one', async () => {
            // An instance that ignored the query would return every user.
            jest.mocked(TableAPIRequest.prototype.get).mockImplementation(async (table: string) => ({ status: 200, bodyObject: { result: table === 'sys_user' ? fake.rows.sys_user : [] } }) as never);
            const overview = await describeInstance({ applications: 0 });
            expect(overview.user).toBeUndefined();
            expect(overview.warnings.map(warning => warning.message).join(' ')).toContain('could not be identified');
        });
    });

    it('lets a policy refusal through, and a lost session', async () => {
        fake.failures.sys_properties = refusalFor('write', 'environment') as unknown as Error;
        await expect(describeInstance()).rejects.toMatchObject({ name: 'PolicyRefusalError' });
        fake.failures.sys_properties = 401;
        await expect(describeInstance()).rejects.toThrow();
    });

    it('never returns anything of the credential but the URL', async () => {
        expect(JSON.stringify(await describeInstance())).not.toContain('never-read');
    });

    it('works without an alias or a URL', async () => {
        expect((await new InstanceOverview(instance({})).describe({ applications: 0 })).instance).toEqual({});
    });
});
