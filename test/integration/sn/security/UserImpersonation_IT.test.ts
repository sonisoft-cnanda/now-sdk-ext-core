/**
 * Live test of read-only user impersonation (NSE-160), with a user that the test creates and removes.
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { AggregateQuery } from '../../../../src/sn/aggregate/AggregateQuery';
import { BackgroundScriptExecutor } from '../../../../src/sn/BackgroundScriptExecutor';
import { UserImpersonation } from '../../../../src/sn/security/UserImpersonation';
import type { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { ServiceNowRequest } from '../../../../src/comm/http/ServiceNowRequest';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { isPolicyRefusal } from '../../../../src/policy/PolicyRefusal';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`UserImpersonation_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;

(decision.run ? describe : describe.skip)('user impersonation (live)', () => {
    const name = `nexit.user.${Date.now()}`;
    let live: LiveContext, table: TableAPIRequest, user: string, impersonation: UserImpersonation;
    const whoIs = async (instance: ServiceNowInstance): Promise<string> =>
        (await new TableAPIRequest(instance).get<{ result: Row[] }>('sys_user', { sysparm_query: 'sys_id=javascript:gs.getUserID()', sysparm_fields: 'user_name' })).bodyObject.result[0]['user_name'];

    beforeAll(async () => {
        live = await connect();
        table = new TableAPIRequest(live.instance);
        impersonation = new UserImpersonation(live.instance);
        user = (await table.post<{ result: Row }>('sys_user', {}, { user_name: name, first_name: 'Nexit', last_name: 'Impersonation', active: 'true' })).bodyObject.result['sys_id'];
    }, 120000);
    afterAll(async () => {
        if (!live) return;
        await table.delete('sys_user', user);
        expect((await table.get<{ result: Row[] }>('sys_user', { sysparm_query: 'user_nameSTARTSWITHnexit', sysparm_fields: 'sys_id' })).bodyObject.result).toEqual([]);
    }, 120000);

    it('reads as the user on every session, changes nothing, and is over afterwards', async () => {
        const own = await whoIs(live.instance);
        let kept: ServiceNowInstance | undefined;
        const seen = await impersonation.withImpersonation(name, async (as, target) => {
            kept = as;
            expect(target).toEqual({ sysId: user, userName: name });
            for (const change of [() => new TableAPIRequest(as).post('incident', {}, { short_description: 'never' }), () => new BackgroundScriptExecutor(as, 'global').executeScript('gs.print(1);')]) {
                expect(isPolicyRefusal(await change().then(() => undefined, (e: unknown) => e))).toBe(true);
            }
            // A request object of its own opens a second session; a new user may not count users, so both are the user's.
            const second = await new ServiceNowRequest(as).get<{ result: Row[] }>({ path: '/api/now/table/sys_user', method: 'GET', headers: null, body: null, query: { sysparm_query: 'sys_id=javascript:gs.getUserID()', sysparm_fields: 'user_name' } });
            await expect(new AggregateQuery(as).count({ table: 'sys_user' })).rejects.toThrow(/403/);
            return { user: await whoIs(as), other: await whoIs(live.instance), second: second.bodyObject.result[0]['user_name'] };
        });
        console.log('seen', JSON.stringify(seen), 'own', own);
        expect(seen).toEqual({ user: name, other: own, second: name });
        await expect(whoIs(kept!)).rejects.toThrow();
        expect(await whoIs(live.instance)).toBe(own);
    }, 180000);

    it('ends the sessions when the work fails, and refuses users it cannot be', async () => {
        await expect(impersonation.withImpersonation(user, () => Promise.reject(new Error('mine')))).rejects.toThrow('mine');
        await expect(impersonation.withImpersonation('nexit.nobody', whoIs)).rejects.toMatchObject({ code: 'user_not_found' });
        await expect(impersonation.withImpersonation(await whoIs(live.instance), whoIs)).rejects.toMatchObject({ code: 'invalid_user' });
    }, 180000);
});
