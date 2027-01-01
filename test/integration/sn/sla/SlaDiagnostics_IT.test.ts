import { expect, it } from '@jest/globals';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { denyLayer, grantLayer, installPolicy, resetPolicyForTests } from '../../../../src/policy/Policy';
import { SlaDiagnostics } from '../../../../src/sn/sla/SlaDiagnostics';

const alias = 'dev528548';
const live = process.env.SLA_DIAGNOSTICS_LIVE === '1' && process.env.SN_INSTANCE_ALIAS === alias;

(live ? it : it.skip)('compares diagnosis with task_sla under deny-write on a temporary priority-one incident', async () => {
    // Load the host and admin guard only after explicit opt-in for this alias.
    const { connect } = await import('../flow/authoring/guard');
    const { instance } = await connect(alias);
    const api = new TableAPIRequest(instance);
    const created = await api.post<{ result: { sys_id: string; number: string; priority: string } }>('incident', {
        sysparm_fields: 'sys_id,number,priority',
    }, { short_description: 'Temporary SLA diagnostics test', priority: '1', impact: '1', urgency: '1' });
    const incident = created.bodyObject?.result;
    expect(incident?.sys_id).toMatch(/^[0-9a-f]{32}$/);
    try {
        expect(incident.priority).toBe('1');
        installPolicy([denyLayer('diagnose', ['write']), grantLayer('diagnose', ['execute'])]);
        const result = await new SlaDiagnostics(instance).why({ task: incident.number });
        expect(result.task.sysId).toBe(incident.sys_id);
        expect(result.definitions.length).toBeGreaterThan(0);
        expect(typeof result.caseSensitive).toBe('boolean');
        expect(result.moreTaskSlas).toBe(false);
        const response = await api.get<{ result: Array<{ sys_id: string; active: string; sla: string }> }>('task_sla', {
            sysparm_query: `task=${incident.sys_id}`, sysparm_fields: 'sys_id,active,sla', sysparm_exclude_reference_link: 'true', sysparm_limit: 101,
        });
        const rows = response.bodyObject.result;
        expect(result.attached).toBe(rows.filter(row => row.active === 'true').length);
        for (const def of result.definitions) {
            expect(def.table).toBe('incident');
            expect([true, false, null]).toContain(def.conditions.start);
            const linked = rows.filter(row => row.sla === def.sysId);
            expect(def.taskSlas.map(row => row.sysId).sort()).toEqual(linked.map(row => row.sys_id).sort());
            if (linked.some(row => row.active === 'true')) expect(def.verdict).toBe('attached');
        }
    } finally {
        resetPolicyForTests();
        await api.delete('incident', incident.sys_id);
    }
}, 120000);
