import { afterEach, expect, it, jest } from '@jest/globals';
import { SessionAuthError } from '../../../../src/auth/SessionAuthError';
import { refusalFor } from '../../../../src/policy/PolicyRefusal';
import type { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SchemaDiagnostics } from '../../../../src/sn/schema/SchemaDiagnostics';
import { checkProjection } from '../../../../src/sn/schema/internal/ProjectDiagnostics';
import { fakeTableApi, id, tableRows } from '../table/fixtures/fakeTableApi';

const sdk = new SchemaDiagnostics({} as ServiceNowInstance);
const column = () => sdk.explainColumn('incident', 'owner');
const keys = () => sdk.inspectKeys('incident', ['owner', 'other']);
function fixture() {
    const definition = { sys_id: id(1), element: 'owner', name: 'task', active: true, internal_type: 'reference',
        reference: 'sys_user', mandatory: false, read_only: false, use_dynamic_default: false, dynamic_default_value: '',
        default_value: 'javascript:private_canary()', comments: 'private_canary' };
    return fakeTableApi({ sys_db_object: tableRows(['incident', 'task']), sys_dictionary: [definition,
        { sys_id: id(2), name: 'task', element: 'sys_id', internal_type: 'GUID', active: true }] });
}
afterEach(() => { jest.restoreAllMocks(); });

it('projects only eligible facts, not raw IDs, scripts or record contents', async () => {
    fixture();
    const report = await column();
    expect(report.result.settings).toMatchObject({ mandatory: { value: false }, default: { value: 'configured' } });
    expect(report.evidence.delivery).toEqual({ state: 'full' });
    expect(JSON.stringify(report)).not.toMatch(/private_canary|javascript:|[a-f0-9]{32}/i);
});

it('does not conflate a table named empty with an explicitly empty reference', async () => {
    const api = fixture();
    for (const reference of ['', 'empty']) {
        api.rows.sys_dictionary[0].reference = reference;
        expect((await column()).result.settings.reference).toMatchObject({ basis: 'observed', value: reference || null });
    }
});

it('withholds sensitive targets and entire ranking groups, not sanitized replacement names', async () => {
    const api = fixture();
    api.rows.sys_dictionary[0].reference = 'u_secret_canary';
    api.rows.sys_dictionary.push({ sys_id: id(3), name: 'task', element: 'other_password', active: true, internal_type: 'string' });
    const report = await column();
    expect(report.result.settings.reference).toEqual({ basis: 'unknown', reason: 'redacted' });
    const inspected = await keys();
    expect(inspected.evidence.decisions[1]).not.toHaveProperty('suggestions');
    for (const data of [report, inspected]) {
        expect(data.evidence.delivery.state).toBe('reduced');
        expect(JSON.stringify(data)).not.toMatch(/secret_canary|password/);
    }
});

it.each([
    ['permission_denied', undefined],
    ['malformed_response', 'invalid_reference']
])('withholds returned ancestor names from both diagnostics on %s', async (code, parent) => {
    const rows = tableRows(['incident', 'u_secret_canary']);
    rows[1].super_class = parent;
    fakeTableApi({ sys_db_object: rows });
    for (const inspect of [column, keys]) {
        const result = inspect();
        await expect(result).rejects.toMatchObject({
            name: 'TableReadError', warning: { code, sourceTable: 'sys_db_object' }
        });
        await expect(result).rejects.toHaveProperty('message', expect.not.stringContaining('u_secret_canary'));
        await expect(result).rejects.toHaveProperty('warning.message', expect.not.stringContaining('u_secret_canary'));
    }
});

it('never reads payloads, accessors or inherited keys and skips all reads for withheld inputs', async () => {
    const api = fixture();
    const fields = ['password', 'constructor', '__proto__', 'bad^query', `u_${id(1)}`, 'x\n'];
    Object.defineProperty(fields, '6', { enumerable: true, get: () => { throw new Error('accessed'); } });
    const result = await sdk.inspectKeys('incident', fields);
    expect(result.result).toEqual({ decisions: [], omitted: { unsafe: 7, budget: 0 } });
    expect(result.evidence.sources.every(s => s.coverage === 'not-requested')).toBe(true);
    await expect(sdk.inspectKeys('incident', { owner: 'canary' } as any)).rejects.toThrow();
    await expect(sdk.explainColumn('incident', 'access_token')).rejects.toThrow();
    expect(api.calls).toHaveLength(0);
});

it('retains winning references while removing excess field context', async () => {
    const api = fixture();
    for (let i = 3; i < 700; i++) api.rows.sys_dictionary.push({ ...api.rows.sys_dictionary[0], sys_id: id(i), active: false });
    const report = await column();
    expect(report.evidence.sources[1]).toMatchObject({ coverage: 'complete', seen: 698 });
    expect(report.evidence.delivery).toEqual({ state: 'reduced', omitted: [{ section: 'context', count: 697, reason: 'budget' }] });
    expect(report.evidence.definitions).toHaveLength(1);
    expect(report.result.selected).toMatchObject({ from: report.evidence.definitions[0].row });
    expect(Buffer.byteLength(JSON.stringify(report.evidence))).toBeLessThanOrEqual(16384);
});

it('drops whole dependent groups, retaining source counts, duplicate policy and omission reasons', async () => {
    const api = fixture();
    const fields = Array.from({ length: 41 }, (_, i) => `u_${'x'.repeat(73)}_${i}`);
    fields.forEach((element, i) => api.rows.sys_dictionary.push({ ...api.rows.sys_dictionary[0], sys_id: id(3 + i), element }));
    const { result, evidence } = await sdk.inspectKeys('incident', [...fields, 'password', fields[0]]);
    expect(result.omitted).toEqual({ unsafe: 1, budget: 9 });
    expect(evidence.delivery.state).toBe('reduced');
    expect(evidence.decisions.map(d => d.field)).toEqual(fields.slice(0, 32));
    expect(evidence.sources[1]).toMatchObject({ coverage: 'complete', seen: 43 });
    expect(Buffer.byteLength(JSON.stringify(evidence))).toBeLessThanOrEqual(16384);
});

it('rejects damaged versions, joins, scope, references and counts at final projection', async () => {
    fixture();
    const initial = await column();
    for (const mutate of [
        (r: any) => r.evidence.version++, (r: any) => r.evidence.scope.table = 'task',
        (r: any) => r.evidence.hierarchy.edges[0].rowRef = 't1', (r: any) => r.evidence.sources[1].total++,
        (r: any) => r.result.selected.from = 'dr88', (r: any) => r.result.settings.reference.from = 'or1',
        (r: any) => r.evidence.definitions[0].active = false, (r: any) => r.evidence.definitions.pop()
    ]) {
        const copy = structuredClone(initial);
        mutate(copy);
        expect(() => checkProjection(copy, 'incident', 'owner')).toThrow();
    }
    const inspected = await keys();
    inspected.evidence.decisions[0].observations = [];
    expect(() => checkProjection(inspected, 'incident', ['owner', 'other'])).toThrow();
});

it('marks every hierarchy, dictionary and override GET sensitive, including default values', async () => {
    const api = fixture();
    await column();
    await keys();
    expect(api.calls.map(c => c.table)).toEqual([
        'sys_db_object', 'sys_db_object', 'sys_dictionary', 'sys_dictionary_override',
        'sys_db_object', 'sys_db_object', 'sys_dictionary'
    ]);
    for (const call of api.calls) expect(call.sensitive).toBe(true);
    for (const call of api.calls.slice(2, 4)) expect(call.fields).toContain('default_value');
});

it('does not downgrade policy or authentication failures on optional overrides', async () => {
    const api = fixture();
    for (const error of [refusalFor('write', 'fixture'), new SessionAuthError('NEX_AUTH_INVALID', 'Renew access.')]) {
        api.failures.sys_dictionary_override = error;
        await expect(column()).rejects.toBe(error);
    }
});
