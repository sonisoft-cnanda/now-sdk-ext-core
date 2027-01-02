// Exercise both public diagnostics with the same stored values through the real HTTP stack.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { inspect } from 'node:util';
import { SchemaDiagnostics, ServiceNowInstance, installPolicy, denyLayer, allowAllLayer, configureLogging, flushLogs } from './dist/index.js';

assert.equal(process.cwd(), '/work');
configureLogging({ dir: '/work/logs', level: 'debug', console: false });
installPolicy([denyLayer('fixture', ['write', 'execute']), allowAllLayer()]);
const id = n => String(n).padStart(32, '0');
const marker = 'synthetic-private-content';
const token = 'synthetic-reader-only';
const field = 'assignment_group';
const group = { sys_id: id(4), name: 'task', element: field, active: 'true', reference: 'sys_user_group',
    internal_type: 'reference', mandatory: 'false', read_only: 'false', default_value: marker,
    use_dynamic_default: 'false', dynamic_default_value: '' };
const child = { ...group, sys_id: id(3), name: 'incident', active: 'false', reference: 'sys_user' };
const override = { sys_id: id(6), name: 'incident', element: field, mandatory_override: 'true', mandatory: 'true',
    read_only_override: 'false', read_only: 'false', default_value_override: 'true', default_value: '' };
const calls = [];
const pageSize = 500;
const wideTotal = 20_001;
let wideRows = 0;
let scenario;
const server = createServer({ key: readFileSync('key'), cert: readFileSync('cert') }, (req, res) => {
    const url = new URL(req.url, 'https://local-fixture.invalid');
    const table = url.pathname.split('/').at(-1);
    const query = url.searchParams.get('sysparm_query');
    const fields = new Set((url.searchParams.get('sysparm_fields') ?? '').split(','));
    calls.push(table);
    const reject = () => { res.writeHead(403); res.end('{}'); };
    if (req.method !== 'GET' || req.headers.authorization !== `Bearer ${token}` || url.search.includes(marker) ||
        url.pathname !== `/api/now/table/${table}` || !fields.has('sys_id')) return reject();
    if (scenario === `fail-${table}`) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `failure-${marker}` } }));
        return;
    }
    let rows;
    let hidden = 0;
    let total;
    if (table === 'sys_db_object' && query === 'name=incident') rows = [{ name: 'incident', label: `label-${marker}`, sys_id: id(1), super_class: id(2) }];
    else if (table === 'sys_db_object' && query === `sys_id=${id(2)}`) rows = [{ name: 'task', sys_id: id(2), super_class: '' }];
    else if (table === 'sys_dictionary' && query.startsWith('nameINincident,task^')) {
        const parent = { ...group };
        if (scenario === 'unknown') delete parent.active;
        rows = [child, parent];
        if (scenario === 'hidden') { rows.pop(); hidden++; }
        if (scenario === 'partial') { rows.shift(); hidden++; }
        if (query.includes('elementISNOTEMPTY')) {
            if (fields.has('default_value')) return reject();
            rows.push({ sys_id: id(5), name: 'task', element: 'sys_id', active: 'true', internal_type: 'GUID' });
            if (scenario === 'wide') {
                // The last row is beyond the scan budget. Only the first page witnesses the requested member.
                const offset = Number(url.searchParams.get('sysparm_offset'));
                if (offset !== wideRows || Number(url.searchParams.get('sysparm_limit')) !== pageSize) return reject();
                total = wideTotal;
                if (offset) rows = [];
                while (rows.length < pageSize && offset + rows.length < total) {
                    const n = offset + rows.length;
                    rows.push({ sys_id: id(n + 10), name: 'task', element: `u_cost_center_${String(n).padStart(5, '0')}`,
                        active: 'true', internal_type: 'string' });
                }
                wideRows += rows.length;
            }
        } else if (!query.includes(`element=${field}^`)) return reject();
    } else if (table === 'sys_dictionary_override' && query.includes(`element=${field}^`)) rows = [override];
    else return reject();
    const result = rows.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => fields.has(key))));
    res.writeHead(200, { 'content-type': 'application/json', 'x-total-count': String(total ?? (rows.length + hidden)) });
    res.end(JSON.stringify({ result }));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const credential = { [Symbol.for('@sonisoft/sn-credstore.client-grant')]: true, type: 'oauth',
    instanceUrl: `https://local-fixture.invalid:${server.address().port}`, token_type: 'Bearer', access_token: token,
    refresh_token: '', expires_at: Math.floor(Date.now() / 1000) + 3600 };
const instance = new ServiceNowInstance({ alias: 'diagnostics', credentialProvider: async () => ({ ...credential }) });
const diagnostics = new SchemaDiagnostics(instance);
function measure(report, kind) {
    const json = JSON.stringify(report);
    assert.ok(!json.includes(marker) && !json.includes(token) && !/[a-f0-9]{32}/i.test(json));
    const { evidence } = report;
    assert.equal(evidence.version, 1);
    assert.equal(evidence.kind, kind);
    assert.equal(evidence.delivery.state, 'full');
    assert.ok(Buffer.byteLength(JSON.stringify(evidence)) <= 16384);
    const bytes = Buffer.byteLength(JSON.stringify(evidence), 'utf8');
    return `${bytes} evidence bytes (${evidence.delivery.state})`;
}
try {
    for (scenario of ['visible', 'hidden', 'unknown', 'partial', 'wide']) {
        const wide = scenario === 'wide';
        const hierarchy = ['sys_db_object', 'sys_db_object'];
        const column = await diagnostics.explainColumn('incident', field);
        const fieldCalls = calls.splice(0);
        assert.deepEqual(fieldCalls, [...hierarchy, 'sys_dictionary', 'sys_dictionary_override']);
        const fieldSize = measure(column, 'field');
        const keys = await diagnostics.inspectKeys('incident', [field, 'assign']);
        const keyCalls = calls.splice(0);
        assert.deepEqual(keyCalls, [...hierarchy, ...Array(wide ? 40 : 1).fill('sys_dictionary')]);
        if (wide) {
            assert.equal(wideRows, 20_000);
            const source = keys.evidence.sources.find(s => s.id === 'd');
            assert.equal(source.coverage, 'partial');
            assert.equal(source.seen, wideRows);
            assert.equal(source.total, wideTotal);
            assert.equal(source.stop, 'limit');
        }
        const keySize = measure(keys, 'keys');
        const visible = scenario === 'visible';
        assert.deepEqual(keys.evidence.scope.tables, column.evidence.hierarchy.names);
        // A witnessed member is not necessarily the winning definition; a hidden competitor can change precedence.
        const { decisions } = keys.result;
        assert.deepEqual(decisions.map(d => d.field), [field, 'assign']);
        assert.equal(decisions[0].membership, visible || wide || scenario === 'partial' ? 'present' : 'unknown');
        assert.equal(decisions[1].membership, visible ? 'absent-in-scope' : 'unknown');
        if (!visible) assert.equal(keys.evidence.decisions[1].suggestions.uniqueness, 'unknown');
        const { selected, settings } = column.result;
        if (visible || wide) {
            const definition = column.evidence.definitions.find(d => d.row === selected.from);
            assert.equal(definition.table, 'task');
            assert.equal(keys.evidence.decisions[0].observations.find(o => o.active === true).owner, definition.table);
            assert.equal(settings.reference.value, 'sys_user_group');
            assert.equal(settings.mandatory.value, true);
            assert.equal(settings.default.value, 'cleared');
        } else {
            assert.equal(selected.basis, 'unknown');
            assert.equal(settings.reference.basis, 'unknown');
        }
        const scan = wide ? ` / ${wideRows} of ${wideTotal} rows` : '';
        console.log(`${scenario}: field ${fieldCalls.length} GETs / ${fieldSize}; keys ${keyCalls.length} GETs${scan} / ${keySize}`);
    }
    const assertClean = text => {
        for (const canary of [marker, token, id(2), id(4), id(6), 'u_cost_center_19999']) {
            assert.ok(!text.includes(canary), 'raw diagnostic data escaped into logs or errors');
        }
    };
    for (scenario of ['fail-sys_db_object', 'fail-sys_dictionary']) {
        for (const request of [() => diagnostics.explainColumn('incident', field), () => diagnostics.inspectKeys('incident', [field])]) {
            await assert.rejects(request, error => {
                assertClean(inspect(error, { showHidden: true, depth: null }));
                assert.match(error.message, /403/);
                return true;
            });
        }
    }
    scenario = 'fail-sys_dictionary_override';
    assertClean(JSON.stringify(await diagnostics.explainColumn('incident', field)));
    await flushLogs();
    const log = readFileSync('/work/logs/nex.log', 'utf8');
    assert.match(log, /Http SN GET Response Received/);
    assert.match(log, /Response Details:/);
    assertClean(log);
} finally {
    server.close();
    server.closeAllConnections();
}
