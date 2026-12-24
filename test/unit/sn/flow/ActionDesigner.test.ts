/**
 * Unit tests for ActionDesigner (NSE-133 read, NSE-134 write, NSE-135 test).
 *
 * Fixtures:
 * - Real: fixtures/action-designer-log-action.json is wire.jsonl entry 3, the Phase 0 spike's
 *   `GET /api/now/processflow/action/action_types/<Log>?sysparm_transaction_scope=global` answer.
 * - Modelled (no custom action has been created live yet): the create/update fake server, the fresh
 *   `__action_status__` output, its persisted lifecycle form and the reference wrapper. The test endpoint,
 *   sys_flow_context and sys_flow_runtime_value shapes are modelled too.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import {
    ActionDesigner, ActionDesignError, ActionDefinition, ActionStep, validateActionDefinition, verifyActionDefinition
} from '../../../../src/sn/flow/ActionDesigner';
import { FlowCaptureVerifier, FlowCaptureContext } from '../../../../src/sn/flow/FlowCaptureVerifier';
import { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { policyRefusal, isPolicyRefusal } from '../../../../src/policy/PolicyRefusal';
import { denyLayer, allowAllLayer, installPolicy, resetPolicyForTests } from '../../../../src/policy/Policy';

jest.mock('../../../../src/auth/AuthenticationHandlerFactory');
jest.mock('../../../../src/comm/http/RequestHandlerFactory');

type Handler = (request: HTTPRequest) => Promise<IHttpResponse<unknown>>;
type Json = Record<string, unknown>;

class MockRequestHandler {
    get = jest.fn<Handler>();
    post = jest.fn<Handler>();
    put = jest.fn<Handler>();
    delete = jest.fn<Handler>();
}

const LOG_FIXTURE = (JSON.parse(readFileSync(new URL('./fixtures/action-designer-log-action.json', import.meta.url), 'utf8')) as
    { response: { result: Json } }).response;
const LOG_ID = '0e0ae8c2531003003bf1d9109ec587c8';

// Modelled identities.
const ID = 'a'.repeat(32);
const SCOPE = 'b'.repeat(32);
const ALIAS = 'c'.repeat(32);
const OTHER_ALIAS = 'd'.repeat(32);
const CID = '11111111-2222-4333-8444-555555555555';
const STATUS_ID = 'e'.repeat(32);
const DONT_ID = '9'.repeat(32);
const CONTEXT = '7'.repeat(32);
const UPDATE_SET = '2c3d4e5f60718293a4b5c6d7e8f90a1b';
const OTHER_SET = '3d4e5f60718293a4b5c6d7e8f90a1b2c';

const PF = '/api/now/processflow/action';
const TABLE = '/api/now/table';
const ACTION_PATH = `${PF}/action_types/${ID}`;
const TIMEOUT_ERROR = 'Encountered an error while accessing resource: example.service-now.com. Could be a network issue or an invalid URL';

const clone = <T>(value: T): T => structuredClone(value);

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function requestError(status: number, body: unknown = { error: { message: 'rejected' } }): Error {
    return new Error(`Error during request. Status: ${status} Body: ${JSON.stringify(body)}`);
}

// ---- modelled lifecycle shapes ----
const facet = (label: string, uiTypeLabel: string, uiType: string, order: number, maxLength: number) => JSON.stringify({
    uiTypeLabel, read_only: 'false', hint: '', uiType, default_value: '', label,
    action_error_output: 'true', mandatory: 'false', order: String(order), max_length: String(maxLength),
});
function statusValue(code = ''): string {
    return JSON.stringify({
        version: '1.0', serializationFormat: 'JSON',
        complexObject: { code: { $cv: { $c: 'java.lang.String', $v: code } }, message: { $cv: { $c: 'java.lang.String', $v: '' } } },
        complexObjectSchema: {
            'FlowDesigner:FDACTIONSTATUS': {
                code: 'Integer', 'code.$field_facets': { SimpleMapFacet: facet('Code', 'Integer', 'integer', 1, 40) },
                message: 'String', 'message.$field_facets': { SimpleMapFacet: facet('Message', 'String', 'string', 2, 4000) },
            },
            'FlowDesigner:FDACTIONSTATUS.$type_facets': {
                SimpleMapFacet: JSON.stringify({
                    default_value: '', label: 'Action Status', action_error_output: 'true', mandatory: 'false',
                    uiUniqueId: '4adfb7bc-9d67-498d-88d0-8d6c3d584fed', uiTypeLabel: 'Object', co_type_name: 'FDACTIONSTATUS',
                    element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper',
                    read_only: 'false', hint: null, uiType: 'object', order: '1', max_length: '65000',
                }),
            },
        },
    });
}
const statusChildren = [
    { name: 'code', type: 'integer', value: '', mandatory: false, scriptActive: false, script: {}, children: [], maxsize: 40, extended: false, local: false, attributes: {}, label: 'Code', order: 1 },
    { name: 'message', type: 'string', value: '', mandatory: false, scriptActive: false, script: {}, children: [], maxsize: 4000, extended: false, local: false, attributes: {}, label: 'Message', order: 2 },
];
const freshStatus: Json = {
    name: '__action_status__', type: 'object', id: STATUS_ID, value: '', complexObjectValue: null,
    script: null, scriptActive: false, scriptAsJsonString: null, maxsize: 0, mandatory: false, children: statusChildren,
    attributes: { uiTypeLabel: 'Object', co_type_name: 'FDACTIONSTATUS', uiType: 'object', action_error_output: 'true',
        element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper' },
};
const persistedStatus: Json = {
    ...freshStatus, script: {}, maxsize: 65000, value: statusValue(), display_value: statusValue(),
    complexObjectValue: {
        displayValue: null, parameter: null, name: '__action_status__', scriptAsJsonString: null, displayField: null, id: null,
        value: null, complexObjectAsJson: null, scriptActive: false, script: null,
        children: statusChildren.map((child, index) => ({
            displayValue: null, children: null, parameter: { ...child, help: '', complexObjectAsJson: null, label: index === 0 ? 'Code' : 'Message' },
            name: child.name, scriptAsJsonString: null, displayField: null, id: null, value: null, complexObjectAsJson: null,
            scriptActive: false, script: null,
        })),
    },
};
const freshDont: Json = { name: '__dont_treat_as_error__', type: 'boolean', id: DONT_ID, value: false, scriptActive: false, script: null, maxsize: 0, attributes: { visible_in_ui: 'false' } };

function source(): ActionDefinition {
    return {
        name: 'Synthetic REST action',
        description: 'Synthetic fixture for provider normalization',
        inputs: [{ name: 'message', type: 'string' }],
        outputs: [{ name: 'status_code', type: 'string', value: `{{step[${CID}].status_code}}` }],
        steps: [{
            cid: CID, step_type: 'REST', step_type_id: 'f'.repeat(32), order: 1,
            inputs: [
                { name: 'connection_alias', type: 'reference', reference: 'sys_alias', value: ALIAS, maxsize: 32, attributes: { connection: 'true' } },
                { name: 'resource_path', type: 'string', value: '/basic-auth/example-fixture/not-a-real-secret' },
            ],
            outputs: [], extended_inputs: [], extended_outputs: [],
        }],
    };
}

/** Stateful fake of the instance for one custom action. */
class FakeInstance {
    saved?: Json;
    fresh: Json = {
        id: ID, scope: SCOPE, name: 'Synthetic REST action', displayName: 'Synthetic REST action', description: '',
        internal_name: '', state: 'draft', master_snapshot: '', latest_snapshot: '',
        action_status_metadata: { sysId: STATUS_ID, actionTypeId: ID }, inputs: [], outputs: [clone(freshStatus)],
    };
    actionRows: Json[] = [];
    scopeRows: Json[] = [{ sys_id: SCOPE }];
    putCount = 0;
    sent: HTTPRequest[] = [];
    mutatePersisted: (saved: Json) => void = () => undefined;
    insert: () => IHttpResponse<unknown> = () => {
        this.actionRows = [{ sys_id: ID, sys_scope: SCOPE, name: 'Synthetic REST action', latest_snapshot: '', master_snapshot: '' }];
        return reply({ result: { sys_id: ID, sys_scope: { value: SCOPE, link: 'x' } } }, 201);
    };
    putBehaviour: (body: Json) => IHttpResponse<unknown> = body => this.persist(body);
    override?: (request: HTTPRequest) => IHttpResponse<unknown> | undefined;
    updateXml: Json[][] = [];

    persist(body: Json): IHttpResponse<unknown> {
        const saved = clone(body);
        saved['outputs'] = (saved['outputs'] as Json[]).map(o => o['name'] === '__action_status__' ? clone(persistedStatus) : o);
        for (const step of saved['steps'] as Json[]) {
            const alias = (step['inputs'] as Json[]).find(i => i['name'] === 'connection_alias');
            if (alias) {
                alias['display_value'] = 'x_synthetic.Alias';
                alias['value'] = JSON.stringify({ display: 'x_synthetic.Alias', value: alias['value'] });
            }
        }
        this.mutatePersisted(saved);
        this.saved = saved;
        return reply({ result: clone(saved) });
    }

    handle(method: string, request: HTTPRequest): IHttpResponse<unknown> {
        this.sent.push({ ...request, method });
        const custom = this.override?.(request);
        if (custom) return custom;
        const path = request.path;
        const query = (request.query ?? {}) as Record<string, string>;
        if (method === 'get' && path === `${TABLE}/sys_hub_action_type_definition`) return reply({ result: this.actionRows });
        if (method === 'get' && path === `${TABLE}/sys_scope`) return reply({ result: this.scopeRows });
        if (method === 'post' && path === `${TABLE}/sys_hub_action_type_definition`) return this.insert();
        if (method === 'get' && path === `${TABLE}/sys_update_xml`) return reply({ result: this.updateXml.shift() ?? [] });
        if (path === ACTION_PATH && method === 'get') {
            if (!this.saved) return reply({ result: clone(this.fresh) });
            const { steps: _steps, ...metadata } = this.saved;
            return reply({ result: clone(metadata) });
        }
        if (path === `${ACTION_PATH}/step_instances` && method === 'get') return reply({ result: { steps: clone(this.saved?.['steps'] ?? []) } });
        if (path === ACTION_PATH && method === 'put') {
            this.putCount++;
            expect(query).toEqual({ sysparm_transaction_scope: SCOPE });
            return this.putBehaviour(request.json as Json);
        }
        throw new Error(`Unexpected ${method} ${path}`);
    }
}

describe('ActionDesigner', () => {
    let handler: MockRequestHandler;
    let fake: FakeInstance;
    let designer: ActionDesigner;
    let instance: ServiceNowInstance;
    let clock: number;
    let sleeps: number[];

    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        resetPolicyForTests();
        SessionManager.resetInstance();
        handler = new MockRequestHandler();
        fake = new FakeInstance();
        for (const method of ['get', 'post', 'put', 'delete'] as const) {
            handler[method].mockImplementation(async (request: HTTPRequest) => fake.handle(method, request));
        }
        const auth = new MockAuthenticationHandler();
        jest.spyOn(AuthenticationHandlerFactory, 'createAuthHandler')
            .mockReturnValue(auth as unknown as ReturnType<typeof AuthenticationHandlerFactory.createAuthHandler>);
        jest.spyOn(RequestHandlerFactory, 'createRequestHandler')
            .mockReturnValue(handler as unknown as ReturnType<typeof RequestHandlerFactory.createRequestHandler>);
        instance = {
            getAlias: jest.fn().mockReturnValue('test-instance'),
            getHost: jest.fn().mockReturnValue('<servicenow_instance_url>')
        } as unknown as ServiceNowInstance;
        clock = 1_000_000;
        sleeps = [];
        designer = new ActionDesigner(instance, {
            now: () => clock,
            sleep: async (ms: number) => { sleeps.push(ms); clock += ms; }
        });
    });

    async function expectCode(promise: Promise<unknown>, code: string): Promise<ActionDesignError> {
        const error = await promise.then(() => undefined, (e: unknown) => e);
        expect(error).toBeInstanceOf(ActionDesignError);
        expect((error as ActionDesignError).code).toBe(code);
        return error as ActionDesignError;
    }
    const methods = () => fake.sent.map(r => r.method);
    const withRow = () => { fake.actionRows = [{ sys_id: ID, sys_scope: SCOPE, latest_snapshot: '', master_snapshot: '' }]; };

    // ================================================================
    // NSE-133 reads
    // ================================================================
    describe('getStepTypes', () => {
        const types = [{ id: 'f'.repeat(32), type: 'SCRIPT', name: 'Script', inputs: [], outputs: [] }];
        it.each([
            ['an array', types],
            ['step_types', { step_types: types }],
            ['stepTypes', { stepTypes: types }],
        ])('step types accept %s', async (_label, result) => {
            fake.override = r => r.path === `${PF}/step_types` ? reply({ result }) : undefined;
            await expect(designer.getStepTypes('global')).resolves.toEqual(types);
            expect(fake.sent[0].query).toEqual({ sysparm_transaction_scope: 'global' });
            expect(fake.sent[0].sensitive).toBe(true);
            expect(methods()).toEqual(['get']);
        });

        it('an empty or shapeless answer is action_definition_incomplete', async () => {
            fake.override = () => reply({ result: { step_types: [] } });
            await expectCode(designer.getStepTypes(SCOPE), 'action_definition_incomplete');
            fake.override = () => reply({ result: { other: types } });
            await expectCode(designer.getStepTypes(SCOPE), 'action_definition_incomplete');
        });

        it('errorCode "0" is success and 1 is action_api_error', async () => {
            fake.override = () => reply({ result: { errorCode: '0', step_types: types } });
            await expect(designer.getStepTypes('global')).resolves.toEqual(types);
            fake.override = () => reply({ result: { errorCode: 1, errorMessage: 'No access' } });
            const error = await expectCode(designer.getStepTypes('global'), 'action_api_error');
            expect(error.detail?.providerMessage).toBe('No access');
        });

        it('response.error, result.error and a null result are action_api_error', async () => {
            for (const body of [{ error: { message: 'bad' }, result: [] }, { result: { error: 'x' } }, { result: null }, {}]) {
                fake.override = () => reply(body);
                await expectCode(designer.getStepTypes('global'), 'action_api_error');
            }
        });

        it('refuses a scope display name without sending', async () => {
            await expectCode(designer.getStepTypes('Global'), 'invalid_input');
            expect(fake.sent).toHaveLength(0);
        });
    });

    describe('getDefinition', () => {
        const logStep = (): Json => ({ cid: 'log-1', step_type: 'LOG', inputs: [], outputs: [], extended_inputs: [], extended_outputs: [] });

        it('reads the real Log metadata (wire.jsonl entry 3) plus its steps with GETs only, and it validates', async () => {
            fake.override = r => r.path === `${PF}/action_types/${LOG_ID}` ? reply(clone(LOG_FIXTURE))
                : r.path === `${PF}/action_types/${LOG_ID}/step_instances` ? reply({ result: [logStep()] }) : undefined;
            const definition = await designer.getDefinition(LOG_ID, 'global');
            expect(definition.name).toBe('Log');
            expect(definition.steps).toEqual([logStep()]);
            expect(definition.outputs.map(o => o.name)).toEqual(['__action_status__', '__dont_treat_as_error__']);
            expect(methods()).toEqual(['get', 'get']);
            expect(fake.sent.every(r => r.sensitive === true)).toBe(true);
            expect(fake.sent.every(r => (r.query as Json)['sysparm_transaction_scope'] === 'global')).toBe(true);
            expect(() => validateActionDefinition(definition, { sysId: LOG_ID, scope: 'global' })).not.toThrow();
        });

        it('metadata with another id or scope is action_identity_mismatch', async () => {
            fake.override = r => r.path === `${PF}/action_types/${LOG_ID}` ? reply(clone(LOG_FIXTURE)) : undefined;
            await expectCode(designer.getDefinition(LOG_ID, SCOPE), 'action_identity_mismatch');
            const other = clone(LOG_FIXTURE);
            other.result['id'] = ID;
            fake.override = () => reply(other);
            const error = await expectCode(designer.getDefinition(LOG_ID, 'global'), 'action_identity_mismatch');
            expect(error.detail?.path).toBe('id');
        });

        it('step_instances without an array is action_definition_incomplete', async () => {
            fake.override = r => r.path === `${PF}/action_types/${LOG_ID}` ? reply(clone(LOG_FIXTURE)) : reply({ result: { steps: 'none' } });
            await expectCode(designer.getDefinition(LOG_ID, 'global'), 'action_definition_incomplete');
        });

        it('without a scope resolves it from the record first', async () => {
            fake.saved = { ...clone(fake.fresh), steps: [] };
            withRow();
            const definition = await designer.getDefinition(ID);
            expect(definition.id).toBe(ID);
            expect(fake.sent.map(r => r.path)).toEqual([`${TABLE}/sys_hub_action_type_definition`, `${TABLE}/sys_scope`, ACTION_PATH, `${ACTION_PATH}/step_instances`]);
        });

        it('an HTTP failure is action_api_error with the status and no body', async () => {
            fake.override = () => { throw requestError(404, { error: { message: 'secret row data' } }); };
            const error = await expectCode(designer.getDefinition(ID, SCOPE), 'action_api_error');
            expect(error.detail?.httpStatus).toBe(404);
            expect(error.detail?.providerMessage).not.toMatch(/secret/);
        });

        it('a sensitive HTTP failure still recovers the status', async () => {
            fake.override = () => { throw new Error('Sensitive request failed with status 404; no payload diagnostics retained'); };
            const error = await expectCode(designer.getDefinition(ID, SCOPE), 'action_api_error');
            expect(error.detail?.httpStatus).toBe(404);
            expect(fake.sent.every(r => r.sensitive === true)).toBe(true);
        });
    });

    describe('resolveScope', () => {
        it('returns the record scope after checking the scope row exists', async () => {
            withRow();
            await expect(designer.resolveScope(ID)).resolves.toBe(SCOPE);
            await expect(designer.resolveScope(ID, SCOPE)).resolves.toBe(SCOPE);
            expect(fake.sent[0].query).toMatchObject({ sysparm_query: `sys_id=${ID}`, sysparm_display_value: 'false' });
        });

        it('rejects a scope display name and a mismatching expected scope', async () => {
            fake.actionRows = [{ sys_id: ID, sys_scope: 'Global' }];
            await expectCode(designer.resolveScope(ID), 'scope_unknown');
            withRow();
            const error = await expectCode(designer.resolveScope(ID, 'global'), 'scope_mismatch');
            expect(error.detail).toMatchObject({ sysId: ID, scope: SCOPE });
            const before = fake.sent.length;
            await expectCode(designer.resolveScope(ID, 'Global'), 'invalid_input');
            expect(fake.sent).toHaveLength(before);
        });

        it('a missing record is action_not_found, a missing scope row scope_unknown', async () => {
            await expectCode(designer.resolveScope(ID), 'action_not_found');
            withRow();
            fake.scopeRows = [];
            await expectCode(designer.resolveScope(ID), 'scope_unknown');
        });
    });

    describe('validateActionDefinition', () => {
        const valid = (): ActionDefinition => ({ id: ID, scope: SCOPE, ...source(), steps: source().steps.map(s => ({ ...s, action: ID })) });
        const pathOf = (definition: unknown, expected?: { sysId?: string; scope?: string }): string | undefined => {
            try {
                validateActionDefinition(definition, expected);
                return undefined;
            } catch (error) {
                expect((error as ActionDesignError).code).toBe('definition_invalid');
                return (error as ActionDesignError).detail?.path ?? '';
            }
        };

        it('accepts a valid definition', () => {
            expect(pathOf(valid(), { sysId: ID, scope: SCOPE })).toBeUndefined();
        });
        it('missing steps array', () => {
            const d = valid() as Json; delete d['steps'];
            expect(pathOf(d)).toBe('steps');
            expect(pathOf('text')).toBe('');
        });
        it('duplicate input name', () => {
            const d = valid(); d.inputs.push({ name: 'message', type: 'string' });
            expect(pathOf(d)).toBe('inputs[1].name');
        });
        it('untyped output', () => {
            const d = valid(); d.outputs[0] = { name: 'x', type: '' };
            expect(pathOf(d)).toBe('outputs[0].type');
        });
        it('empty steps', () => {
            expect(pathOf({ ...valid(), steps: [] })).toBe('steps');
        });
        it('step without cid', () => {
            const d = valid(); d.steps[0].cid = '';
            expect(pathOf(d)).toBe('steps[0].cid');
        });
        it('step without step_type', () => {
            const d = valid(); d.steps[0].step_type = '';
            expect(pathOf(d)).toBe('steps[0].step_type');
        });
        it('step without an extended_inputs array, and an unnamed extended input', () => {
            const d = valid(); delete (d.steps[0] as Json)['extended_inputs'];
            expect(pathOf(d)).toBe('steps[0].extended_inputs');
            const e = valid(); e.steps.push({ ...clone(e.steps[0]), cid: 'two', extended_inputs: [{ name: '', type: 'string' }] });
            expect(pathOf(e)).toBe('steps[1].extended_inputs[0].name');
        });
        it('duplicate cid', () => {
            const d = valid(); d.steps.push(clone(d.steps[0]));
            expect(pathOf(d)).toBe('steps[1].cid');
        });
        it('step action differs from target', () => {
            const d = valid(); d.steps[0].action = OTHER_ALIAS;
            expect(pathOf(d, { sysId: ID })).toBe('steps[0].action');
        });
        it('definition id differs, and a set scope that differs', () => {
            expect(pathOf(valid(), { sysId: OTHER_ALIAS })).toBe('id');
            expect(pathOf(valid(), { scope: 'global' })).toBe('scope');
            const unscoped = valid(); delete unscoped.scope;
            expect(pathOf(unscoped, { scope: 'global' })).toBeUndefined();
        });
    });

    // ================================================================
    // NSE-134 verifier (pure)
    // ================================================================
    describe('verifyActionDefinition', () => {
        const base = (): ActionDefinition => ({
            id: ID, scope: SCOPE, name: 'A', action_status_metadata: { sysId: STATUS_ID, actionTypeId: ID },
            inputs: [{ name: 'message', type: 'string', attributes: { max: '4' } }],
            outputs: [clone(freshStatus) as ActionDefinition['outputs'][number], clone(freshDont) as ActionDefinition['outputs'][number]],
            steps: [{ cid: CID, step_type: 'SCRIPT', action: ID, order: 1, inputs: [{ name: 'script', type: 'script', value: 'a = 1;' }],
                outputs: [], extended_inputs: [], extended_outputs: [] }],
        });
        const inherited = new Set(['__action_status__', '__dont_treat_as_error__']);

        it('an identical read-back has no mismatches', () => {
            expect(verifyActionDefinition(base(), base())).toEqual([]);
        });

        it('accepts the platform default error_handling_type when none was sent, but not a changed chosen one (dev528548)', () => {
            const actual = base(); (actual.steps[0] as Record<string, unknown>)['error_handling_type'] = 'EVAL_ERRORS';
            expect(verifyActionDefinition(base(), actual)).toEqual([]);
            const chosen = base(); (chosen.steps[0] as Record<string, unknown>)['error_handling_type'] = 'IGNORE';
            expect(verifyActionDefinition(chosen, actual)).toEqual([`steps.${CID}.error_handling_type`]);
        });

        it('accepts a JSON-valued input the platform re-serialized, but not a changed one (dev528548)', () => {
            const expected = base(); expected.steps[0].inputs.push({ name: 'application', type: 'reference', value: '{"display":"ALL", "value":"35aa573fd7802200bdbaee5b5e610375"}' });
            const actual = base(); actual.steps[0].inputs.push({ name: 'application', type: 'reference', value: '{"display":"ALL","value":"35aa573fd7802200bdbaee5b5e610375"}' });
            expect(verifyActionDefinition(expected, actual)).toEqual([]);
            actual.steps[0].inputs[1].value = '{"display":"ALL","value":"0000573fd7802200bdbaee5b5e610375"}';
            expect(verifyActionDefinition(expected, actual)).toEqual([`steps.${CID}.inputs.application.value`]);
        });

        it('verifier ignores uiUniqueId attributes, not schema attributes', () => {
            const actual = base(); actual.inputs[0].attributes = { max: '4', uiUniqueId: 'u-1', uiType: 'string', element_mapping_provider: 'p' };
            expect(verifyActionDefinition(base(), actual)).toEqual([]);
            actual.inputs[0].attributes = { max: '5' };
            expect(verifyActionDefinition(base(), actual)).toEqual(['inputs.message.attributes']);
        });

        it('treats "", null, undefined and {} as no value, and mandatory as false by default', () => {
            const expected = base(); expected.inputs[0] = { ...expected.inputs[0], value: '', defaultValue: null, mandatory: false };
            const actual = base(); actual.inputs[0] = { ...actual.inputs[0], value: {}, label: 'ignored' };
            expect(verifyActionDefinition(expected, actual)).toEqual([]);
            actual.inputs[0].value = 'x';
            actual.inputs[0].mandatory = true;
            expect(verifyActionDefinition(expected, actual)).toEqual(['inputs.message.value', 'inputs.message.mandatory']);
        });

        it('verifier accepts the reference wrapper only for the authored sys_id', () => {
            const expected = base(); expected.steps[0].inputs = [{ name: 'alias', type: 'reference', value: ALIAS }];
            const actual = clone(expected);
            actual.steps[0].inputs[0].value = JSON.stringify({ display: 'x.Alias', value: ALIAS });
            expect(verifyActionDefinition(expected, actual)).toEqual([]);
            actual.steps[0].inputs[0].value = JSON.stringify({ display: 'x.Other', value: OTHER_ALIAS });
            expect(verifyActionDefinition(expected, actual)).toEqual([`steps.${CID}.inputs.alias.value`]);
            actual.steps[0].inputs[0].value = JSON.stringify({ display: 'x.Alias', value: ALIAS, extra: 1 });
            expect(verifyActionDefinition(expected, actual)).toEqual([`steps.${CID}.inputs.alias.value`]);
        });

        it('verifier accepts maxsize 40 only for inherited __dont_treat_as_error__', () => {
            const actual = base(); actual.outputs[1].maxsize = 40;
            expect(verifyActionDefinition(base(), actual, { inheritedReserved: inherited })).toEqual([]);
            expect(verifyActionDefinition(base(), actual, { inheritedReserved: new Set(['__action_status__']) }))
                .toEqual(['outputs.__dont_treat_as_error__.maxsize']);
            expect(verifyActionDefinition(base(), actual)).toEqual(['outputs.__dont_treat_as_error__.maxsize']);
        });

        it('accepts script null read back as {} only for an inherited reserved output', () => {
            const expected = base(); expected.outputs[1].script = null;
            const actual = base(); actual.outputs[1].script = {};
            expect(verifyActionDefinition(expected, actual, { inheritedReserved: inherited })).toEqual([]);
            // Without the lifecycle default, null and {} are the same "no value" anyway; a real script is not.
            actual.outputs[1].script = { value: 'x' };
            expect(verifyActionDefinition(expected, actual, { inheritedReserved: inherited })).toEqual(['outputs.__dont_treat_as_error__.script']);
        });

        it('accepts the serialized empty FDACTIONSTATUS for inherited __action_status__ only, and not a non-empty one', () => {
            const actual = base(); actual.outputs[0] = clone(persistedStatus) as ActionDefinition['outputs'][number];
            expect(verifyActionDefinition(base(), actual, { inheritedReserved: inherited })).toEqual([]);
            expect(verifyActionDefinition(base(), actual)).toEqual(expect.arrayContaining(['outputs.__action_status__.value', 'outputs.__action_status__.maxsize']));
            actual.outputs[0].value = statusValue('500');
            expect(verifyActionDefinition(base(), actual, { inheritedReserved: inherited }))
                .toEqual(['outputs.__action_status__.value', 'outputs.__action_status__.maxsize']);
        });

        it('verifier reports a changed script and a dropped step', () => {
            const actual = base(); actual.steps[0].inputs[0].value = 'a = 2;';
            expect(verifyActionDefinition(base(), actual)).toEqual([`steps.${CID}.inputs.script.value`]);
            expect(verifyActionDefinition(base(), { ...base(), steps: [] })).toEqual(['steps.length', `steps.${CID}`]);
        });

        it('on update a reserved output id must stay; on create the status row may be allocated', () => {
            const actual = base(); actual.outputs[0].id = 'f'.repeat(32);
            expect(verifyActionDefinition(base(), actual)).toEqual(['outputs.__action_status__.id']);
            const expected = base(); expected['action_status_metadata'] = { sysId: '', actionTypeId: ID };
            expect(verifyActionDefinition(expected, base(), { inheritedReserved: inherited })).toEqual([]);
            expect(verifyActionDefinition(expected, expected, { inheritedReserved: inherited })).toEqual(['action_status_metadata.sysId']);
            expect(verifyActionDefinition(expected, base())).toEqual(['action_status_metadata.sysId']);
        });

        it('compares top-level keys the expected document has, and step fields', () => {
            const actual = base(); actual.name = 'B'; actual.steps[0].order = 2;
            expect(verifyActionDefinition(base(), actual)).toEqual(['name', `steps.${CID}.order`]);
            const expected = base(); delete expected.name;
            expect(verifyActionDefinition(expected, { ...base(), name: 'B' })).toEqual([]);
        });
    });

    // ================================================================
    // NSE-134 create
    // ================================================================
    describe('createAction', () => {
        const create = (definition: ActionDefinition = source()) => designer.createAction(SCOPE, definition, { verifyCapture: false });

        it('creates the fixture action: reference wrapper and populated status metadata verify, one POST, one PUT, no DELETE', async () => {
            const result = await create();
            expect(result).toMatchObject({ sysId: ID, scope: SCOPE, status: 'verified', httpWriteConfirmed: true });
            expect(result.definition.steps[0].action).toBe(ID);
            expect(methods().filter(m => m === 'post')).toHaveLength(1);
            expect(fake.putCount).toBe(1);
            expect(methods()).not.toContain('delete');
            const insert = fake.sent.find(r => r.method === 'post');
            expect(insert?.query).toEqual({ sysparm_transaction_scope: SCOPE });
            expect(insert?.json).toEqual({ name: 'Synthetic REST action', description: 'Synthetic fixture for provider normalization', sys_scope: SCOPE });
            expect(fake.sent.find(r => r.method === 'put')?.sensitive).toBe(true);
        });

        it('create keeps the fresh reserved outputs first and drops source outputs starting with __', async () => {
            const definition = source();
            definition.outputs.unshift({ name: '__action_status__', type: 'object', id: 'f'.repeat(32) });
            await create(definition);
            const put = fake.sent.find(r => r.method === 'put')?.json as Json;
            expect((put['outputs'] as Json[]).map(o => [o['name'], o['id']])).toEqual([['__action_status__', STATUS_ID], ['status_code', undefined]]);
            expect(put['state']).toBe('draft');
            expect(put['displayName']).toBe('Synthetic REST action');
            expect(put['action_status_metadata']).toEqual({ sysId: STATUS_ID, actionTypeId: ID });
        });

        it('create sets action on every step', async () => {
            const definition = source();
            definition.steps.push({ ...clone(definition.steps[0]), cid: 'second', order: 2 });
            await create(definition);
            const put = fake.sent.find(r => r.method === 'put')?.json as { steps: ActionStep[] };
            expect(put.steps.map(s => s.action)).toEqual([ID, ID]);
        });

        it('create refuses steps with a step_id or action, and a nameless definition, before sending', async () => {
            const withStepId = source(); withStepId.steps[0].step_id = 'f'.repeat(32);
            expect((await expectCode(create(withStepId), 'definition_invalid')).detail?.path).toBe('steps[0].step_id');
            const withAction = source(); withAction.steps[0].action = ID;
            expect((await expectCode(create(withAction), 'definition_invalid')).detail?.path).toBe('steps[0].action');
            const nameless = source(); delete nameless.name;
            expect((await expectCode(create(nameless), 'definition_invalid')).detail?.path).toBe('name');
            expect(fake.sent).toHaveLength(0);
        });

        it('failed parent insert is unknown_parent, with the name, and nothing else is sent', async () => {
            fake.insert = () => { throw new Error(TIMEOUT_ERROR); };
            const error = await expectCode(create(), 'action_create_partial');
            expect(error.detail).toMatchObject({ status: 'unknown_parent', name: 'Synthetic REST action', scope: SCOPE });
            expect(error.detail?.sysId).toBeUndefined();
            expect(fake.putCount).toBe(0);
        });

        it('an insert answer without a sys_id is unknown_parent', async () => {
            fake.insert = () => reply({ result: {} }, 201);
            expect((await expectCode(create(), 'action_create_partial')).detail?.status).toBe('unknown_parent');
        });

        it('failed PUT after parent insert is parent_created_definition_unverified and no delete is sent', async () => {
            fake.putBehaviour = () => { throw requestError(400); };
            const error = await expectCode(create(), 'action_create_partial');
            expect(error.detail).toMatchObject({ sysId: ID, scope: SCOPE, status: 'parent_created_definition_unverified', httpStatus: 400 });
            expect(fake.putCount).toBe(1);
            expect(methods()).not.toContain('delete');
            // A rejected PUT is not reconciled: no read-back after it.
            expect(fake.sent.at(-1)?.method).toBe('put');
        });

        it.each([
            ['changed alias identity', (saved: Json) => {
                ((saved['steps'] as Json[])[0]['inputs'] as Json[])[0]['value'] = JSON.stringify({ display: 'x.Other', value: OTHER_ALIAS });
            }, `steps.${CID}.inputs.connection_alias.value`],
            ['dropped step', (saved: Json) => { saved['steps'] = []; }, 'steps.length'],
            ['changed authored input', (saved: Json) => {
                ((saved['steps'] as Json[])[0]['inputs'] as Json[])[1]['value'] = '/changed';
            }, `steps.${CID}.inputs.resource_path.value`],
        ])('create rejects a %s with the allocated id and no replay', async (_label, mutate, mismatch) => {
            fake.mutatePersisted = mutate;
            const error = await expectCode(create(), 'action_create_partial');
            expect(error.detail?.sysId).toBe(ID);
            expect(error.detail?.mismatches).toContain(mismatch);
            expect(fake.putCount).toBe(1);
            expect(methods()).not.toContain('delete');
        });

        it('a scope that does not exist is refused before the insert', async () => {
            fake.scopeRows = [];
            await expectCode(create(), 'scope_unknown');
            expect(methods()).toEqual(['get']);
        });

        it('under a deny-execute policy nothing is sent (no parent left behind)', async () => {
            installPolicy([denyLayer('deny-execute', ['execute']), allowAllLayer()]);
            const error = await create().then(() => undefined, (e: unknown) => e);
            expect(isPolicyRefusal(error)).toBe(true);
            expect(fake.sent).toHaveLength(0);
        });

        it('reports capture in the intended set (sys_update_xml read before the PUT, polled after)', async () => {
            const context = { intended: { sysId: UPDATE_SET, name: 'Set', state: 'in progress', application: SCOPE },
                effective: { sysId: UPDATE_SET, name: 'Set' }, aligned: true } as FlowCaptureContext;
            jest.spyOn(FlowCaptureVerifier.prototype, 'resolveContext').mockResolvedValue(context);
            const row = (modCount: string, set = UPDATE_SET) => ({ sys_id: '4'.repeat(32), name: `sys_hub_action_type_definition_${ID}`,
                action: 'INSERT_OR_UPDATE', update_set: set, sys_mod_count: modCount });
            fake.updateXml = [[row('0')], [row('0')], [row('1')]];
            const sleep = jest.fn(async () => undefined);
            const result = await designer.createAction(SCOPE, source(), { capture: { polls: 3, pollDelayMs: 10, sleep } });
            expect(result.capture).toMatchObject({ status: 'captured', attempts: 2, updateSetSysId: UPDATE_SET });
            expect(result.captureContext).toBe(context);
            expect(sleep).toHaveBeenCalledTimes(1);
            const putIndex = fake.sent.findIndex(r => r.method === 'put');
            expect(fake.sent[putIndex - 1].path).toBe(`${TABLE}/sys_update_xml`);
            expect(fake.sent[putIndex - 1].query).toMatchObject({ sysparm_query: `name=sys_hub_action_type_definition_${ID}` });
        });

        it('a row modified in another set is misrouted, reported as a warning', async () => {
            jest.spyOn(FlowCaptureVerifier.prototype, 'resolveContext').mockResolvedValue({
                intended: { sysId: UPDATE_SET, name: 'Set', state: 'in progress', application: SCOPE },
                effective: { sysId: UPDATE_SET, name: 'Set' }, aligned: true });
            fake.updateXml = [[], [{ sys_id: '4'.repeat(32), name: `sys_hub_action_type_definition_${ID}`, action: 'INSERT_OR_UPDATE',
                update_set: OTHER_SET, sys_mod_count: '0' }]];
            const result = await designer.createAction(SCOPE, source(), { capture: { polls: 2, pollDelayMs: 0 } });
            expect(result.status).toBe('verified');
            expect(result.capture?.status).toBe('misrouted');
            expect(result.warnings.join(' ')).toMatch(/captured outside/);
        });
    });

    // ================================================================
    // NSE-134 update
    // ================================================================
    describe('updateAction', () => {
        /** A created action, persisted, and the full read document of it. */
        async function savedDocument(): Promise<ActionDefinition> {
            await designer.createAction(SCOPE, source(), { verifyCapture: false });
            fake.sent = [];
            fake.putCount = 0;
            return designer.getDefinition(ID, SCOPE).then(d => { fake.sent = []; return d; });
        }
        const update = (definition: ActionDefinition) => designer.updateAction(ID, definition, { verifyCapture: false });

        it('saves an edited description and step input through one PUT and verifies the read-back', async () => {
            const document = await savedDocument();
            document['description'] = 'Changed';
            document.steps[0].inputs[1].value = '/changed';
            // The persisted alias reads back as its wrapper; send it as authored.
            document.steps[0].inputs[0].value = ALIAS;
            const result = await update(document);
            expect(result).toMatchObject({ sysId: ID, status: 'verified', httpWriteConfirmed: true });
            expect(result.definition['description']).toBe('Changed');
            expect(fake.putCount).toBe(1);
            expect(fake.sent.find(r => r.method === 'put')?.sensitive).toBe(true);
            expect(fake.sent.filter(r => r.path.startsWith(ACTION_PATH)).every(r => r.sensitive === true)).toBe(true);
        });

        it('update refuses a document missing a current top-level key', async () => {
            const document = await savedDocument();
            delete document['internal_name'];
            const error = await expectCode(update(document), 'not_full_document');
            expect(error.detail?.mismatches).toEqual(['internal_name']);
            expect(fake.putCount).toBe(0);
            const partial = await designer.getDefinition(ID, SCOPE);
            delete partial['master_snapshot'];
            expect((await expectCode(update(partial), 'not_full_document')).detail?.path).toBe('master_snapshot');
        });

        it('update refuses a changed latest_snapshot or status metadata id', async () => {
            const document = await savedDocument();
            document['latest_snapshot'] = 'f'.repeat(32);
            expect((await expectCode(update(document), 'target_owned_changed')).detail?.path).toBe('latest_snapshot');
            const other = await designer.getDefinition(ID, SCOPE);
            other['action_status_metadata'] = { sysId: 'f'.repeat(32), actionTypeId: ID };
            expect((await expectCode(update(other), 'target_owned_changed')).detail?.path).toBe('action_status_metadata.sysId');
            expect(fake.putCount).toBe(0);
        });

        it('update refuses a changed or removed reserved output id', async () => {
            const document = await savedDocument();
            document.outputs[0].id = 'f'.repeat(32);
            expect((await expectCode(update(document), 'target_owned_changed')).detail?.path).toBe('outputs.__action_status__.id');
            const removed = await designer.getDefinition(ID, SCOPE);
            removed.outputs = removed.outputs.filter(o => !o.name.startsWith('__'));
            await expectCode(update(removed), 'target_owned_changed');
            expect(fake.putCount).toBe(0);
        });

        it('PUT timeout with matching read-back is persisted_after_timeout (the exact request-layer error)', async () => {
            const document = await savedDocument();
            document['description'] = 'Changed';
            document.steps[0].inputs[0].value = ALIAS;
            fake.putBehaviour = body => { fake.persist(body); throw new Error(TIMEOUT_ERROR); };
            const result = await update(document);
            expect(result).toMatchObject({ status: 'persisted_after_timeout', httpWriteConfirmed: false });
            expect(fake.putCount).toBe(1);
            expect(fake.sent.slice(-2).map(r => r.path)).toEqual([ACTION_PATH, `${ACTION_PATH}/step_instances`]);
        });

        it('PUT timeout with differing read-back reports both messages', async () => {
            const document = await savedDocument();
            document['description'] = 'Changed';
            document.steps[0].inputs[0].value = ALIAS;
            fake.putBehaviour = () => { throw new Error(TIMEOUT_ERROR); };
            const error = await expectCode(update(document), 'action_verification_failed');
            expect(error.detail?.status).toBe('unverified');
            expect(error.detail?.mismatches).toContain('description');
            expect(error.detail?.providerMessage).toMatch(/Encountered an error while accessing resource.*Readback: action_verification_failed/);
            expect(fake.putCount).toBe(1);
        });

        it('a 504 is reconciled like a timeout; a 400 is not and is action_update_unverified', async () => {
            const document = await savedDocument();
            document.steps[0].inputs[0].value = ALIAS;
            fake.putBehaviour = body => { fake.persist(body); throw requestError(504); };
            await expect(update(document)).resolves.toMatchObject({ status: 'persisted_after_timeout' });
            fake.putBehaviour = () => { throw requestError(400); };
            fake.sent = [];
            const error = await expectCode(update(document), 'action_update_unverified');
            expect(error.detail).toMatchObject({ status: 'unverified', httpStatus: 400 });
            expect(fake.sent.at(-1)?.method).toBe('put');
            expect(fake.putCount).toBe(2);
            fake.putBehaviour = () => { throw new Error('Sensitive request failed with status 400; no payload diagnostics retained'); };
            const sensitive = await expectCode(update(document), 'action_update_unverified');
            expect(sensitive.detail).toMatchObject({ status: 'unverified', httpStatus: 400 });
        });

        it('an envelope error on the PUT is action_update_unverified, and a PUT echo of another id is refused', async () => {
            const document = await savedDocument();
            document.steps[0].inputs[0].value = ALIAS;
            fake.putBehaviour = () => reply({ result: { errorCode: 1, errorMessage: 'Invalid step' } });
            expect((await expectCode(update(document), 'action_update_unverified')).detail?.providerMessage).toMatch(/Invalid step/);
            fake.putBehaviour = body => { fake.persist(body); return reply({ result: { id: OTHER_ALIAS } }); };
            expect((await expectCode(update(document), 'action_update_unverified')).detail?.providerMessage).toMatch(/action_identity_mismatch/);
        });

        it('a policy refusal on the PUT is rethrown unchanged', async () => {
            const document = await savedDocument();
            document.steps[0].inputs[0].value = ALIAS;
            const refusal = policyRefusal({ allowed: false, verbs: ['execute'], decidingLayer: 'deny-execute' });
            fake.putBehaviour = () => { throw refusal; };
            await expect(update(document)).rejects.toBe(refusal);
        });
    });

    // ================================================================
    // delete
    // ================================================================
    describe('deleteAction', () => {
        it('deletes the parent and proves the row and its step instances are gone', async () => {
            fake.actionRows = [{ sys_id: ID, sys_scope: SCOPE, latest_snapshot: '5'.repeat(32), master_snapshot: '' }];
            let deleted = false;
            fake.override = r => {
                if (r.path === `${TABLE}/sys_hub_action_type_definition/${ID}`) { deleted = true; return reply(null, 204); }
                if (r.path === `${TABLE}/sys_hub_action_type_definition` && deleted) return reply({ result: [] });
                if (r.path === `${TABLE}/sys_hub_step_instance`) return reply({ result: [] });
                return undefined;
            };
            const result = await designer.deleteAction(ID);
            expect(result).toEqual({ sysId: ID, scope: SCOPE, deleted: true, stepInstancesRemaining: [], stepInstancesChecked: true, warnings: [] });
            const stepQuery = fake.sent.find(r => r.path === `${TABLE}/sys_hub_step_instance`)?.query as Json;
            expect(stepQuery['sysparm_query']).toBe(`actionIN${ID},${'5'.repeat(32)}`);
            expect(methods().filter(m => m === 'delete')).toHaveLength(1);
        });

        it('says when step instances could not be checked, so an empty list is not read as proof', async () => {
            withRow();
            let gone = false;
            fake.override = r => {
                if (r.path === `${TABLE}/sys_hub_action_type_definition/${ID}`) { gone = true; return reply(null, 204); }
                if (r.path === `${TABLE}/sys_hub_action_type_definition` && gone) return reply({ result: [] });
                if (r.path === `${TABLE}/sys_hub_step_instance`) throw requestError(403);
                return undefined;
            };
            const result = await designer.deleteAction(ID);
            expect(result).toMatchObject({ stepInstancesRemaining: [], stepInstancesChecked: false });
            expect(result.warnings.join()).toContain('could not be checked');
        });

        it('a row still readable after the delete is action_delete_unverified; leftover step instances are reported', async () => {
            withRow();
            fake.override = r => r.path === `${TABLE}/sys_hub_action_type_definition/${ID}` ? reply(null, 204) : undefined;
            await expectCode(designer.deleteAction(ID), 'action_delete_unverified');
            let gone = false;
            fake.override = r => {
                if (r.path === `${TABLE}/sys_hub_action_type_definition/${ID}`) { gone = true; throw requestError(404); }
                if (r.path === `${TABLE}/sys_hub_action_type_definition` && gone) return reply({ result: [] });
                if (r.path === `${TABLE}/sys_hub_step_instance`) return reply({ result: [{ sys_id: '6'.repeat(32), action: ID }] });
                return undefined;
            };
            const result = await designer.deleteAction(ID);
            expect(result.stepInstancesRemaining).toEqual(['6'.repeat(32)]);
            expect(result.warnings).toHaveLength(2);
        });
    });

    // ================================================================
    // NSE-135 test
    // ================================================================
    describe('testAction', () => {
        function savedAction(): void {
            withRow();
            fake.saved = {
                ...clone(fake.fresh), outputs: [clone(persistedStatus), { name: 'result', type: 'string' }],
                inputs: [{ name: 'message', type: 'string' }],
                steps: [{ cid: CID, step_type: 'SCRIPT', action: ID, inputs: [], outputs: [], extended_inputs: [], extended_outputs: [] }],
            };
        }
        type Context = { state: string; error_message?: string; sys_id?: string };
        function run(dispatch: unknown, contexts: Context[] = [], runtime: unknown = { result: [] }): void {
            fake.override = r => {
                if (r.path === `${ACTION_PATH}/test`) return reply(dispatch);
                if (r.path === `${TABLE}/sys_flow_context/${CONTEXT}`) {
                    const next = contexts.length > 1 ? contexts.shift() : contexts[0];
                    return reply({ result: { sys_id: CONTEXT, error_message: '', ...next } });
                }
                if (r.path === `${TABLE}/sys_flow_runtime_value`) return reply(runtime);
                return undefined;
            };
        }
        const dispatched = { result: { errorCode: 0, errorMessage: '', data: CONTEXT } };
        const runtimeRow = (map: Json, context = CONTEXT, type = 'output') => ({ context, type, value: JSON.stringify(map) });

        it('sends action, outputMap, runOnThread and tracingEnabled to the test endpoint in the action scope', async () => {
            savedAction();
            run(dispatched);
            const result = await designer.testAction({ actionSysId: ID, inputs: { message: 'hello' } });
            expect(result).toEqual({ contextId: CONTEXT, status: 'dispatched', state: 'DISPATCHED', outputs: null });
            const post = fake.sent.find(r => r.method === 'post');
            expect(post?.path).toBe(`${ACTION_PATH}/test`);
            expect(post?.query).toEqual({ sysparm_transaction_scope: SCOPE });
            expect(post?.sensitive).toBe(true);
            const body = post?.json as Json;
            expect(Object.keys(body)).toEqual(['action', 'outputMap', 'runOnThread', 'tracingEnabled']);
            expect(body).toMatchObject({ outputMap: { message: 'hello' }, runOnThread: true, tracingEnabled: false });
            expect((body['action'] as Json)['id']).toBe(ID);
            expect(((body['action'] as Json)['steps'] as Json[])[0]['cid']).toBe(CID);
        });

        it('tests a supplied definition without reading the saved one', async () => {
            withRow();
            run(dispatched);
            const definition: ActionDefinition = { id: ID, scope: SCOPE, inputs: [], outputs: [],
                steps: [{ cid: 'x', step_type: 'SCRIPT', inputs: [], outputs: [], extended_inputs: [], extended_outputs: [] }] };
            await designer.testAction({ actionSysId: ID, inputs: {}, definition, runOnThread: false, tracingEnabled: true });
            expect(fake.sent.some(r => r.path === ACTION_PATH)).toBe(false);
            expect(fake.sent.find(r => r.method === 'post')?.json).toMatchObject({ action: definition, runOnThread: false, tracingEnabled: true });
        });

        it('errorCode 1 is dispatch_failed, and so is a non-empty errorMessage or no context id', async () => {
            savedAction();
            for (const body of [{ result: { errorCode: 1, errorMessage: 'Action failed validation' } },
                { result: { errorCode: 0, errorMessage: 'warn', data: CONTEXT } }, { result: { errorCode: 0, data: 'nope' } }]) {
                run(body);
                await expectCode(designer.testAction({ actionSysId: ID, inputs: {} }), 'action_test_dispatch_failed');
            }
        });

        it('waits for COMPLETE and returns the runtime outputs; reserved __ outputs are not required', async () => {
            savedAction();
            run(dispatched, [{ state: 'IN_PROGRESS' }, { state: 'complete' }],
                { result: [runtimeRow({ result: { value: 'hello', displayValue: 'hello', hasValue: true } }),
                    runtimeRow({ __action_status__: { hasValue: false } })] });
            const result = await designer.testAction({ actionSysId: ID, inputs: { message: 'hello' }, wait: true });
            expect(result).toEqual({ contextId: CONTEXT, status: 'complete', state: 'COMPLETE',
                outputs: { result: { value: 'hello', displayValue: 'hello', hasValue: true } }, sensitiveOutputs: [] });
            expect(sleeps).toEqual([500]);
            const runtimeQuery = fake.sent.find(r => r.path === `${TABLE}/sys_flow_runtime_value`)?.query as Json;
            expect(runtimeQuery).toMatchObject({ sysparm_query: `context=${CONTEXT}^type=output`, sysparm_fields: 'context,type,value', sysparm_display_value: 'false' });
        });

        it('COMPLETE with error_message is action_test_failed', async () => {
            savedAction();
            run(dispatched, [{ state: 'COMPLETE', error_message: 'Script error' }]);
            const error = await expectCode(designer.testAction({ actionSysId: ID, inputs: {}, wait: true }), 'action_test_failed');
            expect(error.detail).toMatchObject({ contextId: CONTEXT, state: 'COMPLETE' });
        });

        it('FAILED state is action_test_failed', async () => {
            savedAction();
            run(dispatched, [{ state: 'FAILED' }]);
            await expectCode(designer.testAction({ actionSysId: ID, inputs: {}, wait: true }), 'action_test_failed');
        });

        it('a context row of another id is action_test_read_failed', async () => {
            savedAction();
            run(dispatched, [{ state: 'COMPLETE', sys_id: 'f'.repeat(32) }]);
            await expectCode(designer.testAction({ actionSysId: ID, inputs: {}, wait: true }), 'action_test_read_failed');
        });

        it('runtime value row of another context is outputs_invalid, and so is a value that is not a map', async () => {
            savedAction();
            run(dispatched, [{ state: 'COMPLETE' }], { result: [runtimeRow({ result: { value: 'x', hasValue: true } }, 'f'.repeat(32))] });
            await expectCode(designer.testAction({ actionSysId: ID, inputs: {}, wait: true }), 'action_test_outputs_invalid');
            run(dispatched, [{ state: 'COMPLETE' }], { result: [{ context: CONTEXT, type: 'output', value: 'not json' }] });
            await expectCode(designer.testAction({ actionSysId: ID, inputs: {}, wait: true }), 'action_test_outputs_invalid');
        });

        it('a declared output without hasValue is outputs_missing', async () => {
            savedAction();
            run(dispatched, [{ state: 'COMPLETE' }], { result: [runtimeRow({ result: { value: '', hasValue: false } })] });
            const error = await expectCode(designer.testAction({ actionSysId: ID, inputs: {}, wait: true }), 'action_test_outputs_missing');
            expect(error.detail?.missing).toEqual(['result']);
        });

        it('deadline is action_test_timeout with the context and last state, and no cancel request is sent', async () => {
            savedAction();
            run(dispatched, [{ state: 'IN_PROGRESS' }]);
            const error = await expectCode(designer.testAction({ actionSysId: ID, inputs: {}, wait: true, timeoutSeconds: 2 }), 'action_test_timeout');
            expect(error.detail).toMatchObject({ contextId: CONTEXT, state: 'IN_PROGRESS' });
            expect(sleeps).toEqual([500, 500, 500, 500]);
            expect(methods().filter(m => m !== 'get')).toEqual(['post']);
        });

        it('refuses bad options before sending', async () => {
            for (const options of [{ actionSysId: ID, inputs: [] }, { actionSysId: ID, inputs: {}, timeoutSeconds: 0 },
                { actionSysId: ID, inputs: {}, timeoutSeconds: 3601 }, { actionSysId: 'x', inputs: {} }]) {
                await expectCode(designer.testAction(options as never), 'invalid_input');
            }
            expect(fake.sent).toHaveLength(0);
        });

        it('policy refusal is rethrown: deny-execute refuses before anything is sent', async () => {
            savedAction();
            installPolicy([denyLayer('deny-execute', ['execute']), allowAllLayer()]);
            const error = await designer.testAction({ actionSysId: ID, inputs: {} }).then(() => undefined, (e: unknown) => e);
            expect(isPolicyRefusal(error)).toBe(true);
            expect(error).not.toBeInstanceOf(ActionDesignError);
            expect(fake.sent).toHaveLength(0);
        });

        it('a refusal raised by the request layer on the test POST is not turned into dispatch_failed', async () => {
            savedAction();
            const refusal = policyRefusal({ allowed: false, verbs: ['execute'], decidingLayer: 'deny-execute' });
            fake.override = r => { if (r.path === `${ACTION_PATH}/test`) throw refusal; return undefined; };
            await expect(designer.testAction({ actionSysId: ID, inputs: {} })).rejects.toBe(refusal);
        });
    });
});
