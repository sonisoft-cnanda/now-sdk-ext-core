/**
 * Failure-path logging for flow authoring and test: GraphQL patches and ProcessFlow
 * test bodies can carry action inputs, definitions and subflow outputMap values.
 * These tests drive the real RequestHandler with synthetic payloads, logging enabled,
 * and a mocked fetch. No live instance.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { FlowRecordTester } from '../../../../src/sn/flow/FlowRecordTester';
import { ActionDesigner, ActionDesignError, type ActionDefinition } from '../../../../src/sn/flow/ActionDesigner';
import type { FlowEditLease } from '../../../../src/sn/flow/FlowSafeEdit';
import type { FlowPatch } from '../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandler } from '../../../../src/comm/http/RequestHandler';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { denyLayer, installPolicy, resetPolicyForTests } from '../../../../src/policy/Policy';
import { isPolicyRefusal } from '../../../../src/policy/PolicyRefusal';
import { configureLogging, flushLogs, getLogConfig, resetLoggingForTests } from '../../../../src/util/LogConfig';

jest.mock('../../../../src/auth/AuthenticationHandlerFactory');

const FLOW_ID = 'a96b7fd593d51b10aacd7bfdfaba1062';
const SUBFLOW_ID = 'b'.repeat(32);
const ACTION_ID = 'c'.repeat(32);
const ACTION_SCOPE = 'd'.repeat(32);
const STATUS_ID = 'e'.repeat(32);
const CONTEXT_ID = 'd99bb71994d51b10535eb8dd4aaafc73';
const RECORD_ID = '1d9b771993d51b10aacd7bfdfaba10f3';
const LOG_UI = '4285e9f2-538b-4bf2-8f0a-f1e411ec691a';
const SENTINEL = `flow-payload-sentinel-${Date.now()}`;
const LEASE: FlowEditLease = { flowSysId: FLOW_ID, kind: 'creation', obtainedAt: '2026-12-21T04:12:44.000Z' };
const PATCH: FlowPatch = {
    flowId: FLOW_ID,
    actions: {
        insert: [{
            actionTypeSysId: '0e0ae8c2531003003bf1d9109ec587c8', flowSysId: FLOW_ID, generationSource: '', type: 'action', order: '1',
            parent: '', uiUniqueIdentifier: LOG_UI, parentUiId: '', metadata: `{"log_message":"${SENTINEL}"}`, inputs: []
        }]
    }
};

class SessionAuth {
    public setRequestHandler(handler: RequestHandler): void {
        handler.setSession({
            instanceUrl: 'https://example.service-now.com',
            userToken: 'test-user-token'
        });
    }
    public isLoggedIn(): boolean {
        return true;
    }
    public ensureSession = jest.fn(async () => undefined);
    public doLogin = jest.fn(async () => undefined);
}

function jsonResponse(status: number, body: unknown): Response {
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
    });
}

describe('flow request failure logging', () => {
    let dir: string;
    let stderr: string[];
    let fetchSpy: jest.SpiedFunction<typeof fetch>;
    const instance = {
        getAlias: jest.fn().mockReturnValue('test-instance'),
        getHost: jest.fn().mockReturnValue('example.service-now.com')
    } as unknown as ServiceNowInstance;

    beforeEach(() => {
        jest.restoreAllMocks();
        SessionManager.resetInstance();
        resetPolicyForTests();
        dir = mkdtempSync(join(process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? tmpdir(), 'flow-log-'));
        configureLogging({ file: true, console: true, dir, level: 'debug', consoleLevel: 'error' });
        stderr = [];
        jest.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
            stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
            return true;
        }) as typeof process.stderr.write);
        jest.spyOn(AuthenticationHandlerFactory, 'createAuthHandler')
            .mockReturnValue(new SessionAuth() as unknown as ReturnType<typeof AuthenticationHandlerFactory.createAuthHandler>);
        fetchSpy = jest.spyOn(globalThis, 'fetch');
    });

    afterEach(async () => {
        resetPolicyForTests();
        SessionManager.resetInstance();
        await flushLogs();
        resetLoggingForTests();
        rmSync(dir, { recursive: true, force: true });
        jest.restoreAllMocks();
    });

    async function loggedText(): Promise<string> {
        await flushLogs();
        const file = readFileSync(join(getLogConfig().dir, 'nex.log'), 'utf8');
        return `${file}\n${stderr.join('')}`;
    }

    it('a GraphQL patch HTTP failure keeps the patch and response body out of stderr and the log file', async () => {
        fetchSpy.mockResolvedValue(jsonResponse(500, { error: SENTINEL, echo: SENTINEL }));
        const manager = new FlowAuthoringManager(instance);
        const result = await manager.applyFlowPatch(PATCH, LEASE);

        expect(result).toMatchObject({ success: false, outcome: 'unknown', httpStatus: 500 });
        expect(JSON.stringify(result)).not.toContain(SENTINEL);
        const sent = fetchSpy.mock.calls.map(call => String(call[1] && 'body' in (call[1] as object) ? (call[1] as { body?: unknown }).body : '')).join('\n');
        expect(sent).toContain(SENTINEL);
        const logs = await loggedText();
        expect(logs).toContain('/api/now/graphql');
        expect(logs).not.toContain(SENTINEL);
    });

    it('a GraphQL patch 4xx is still classified as rejected without logging the payload', async () => {
        fetchSpy.mockResolvedValue(jsonResponse(400, { errors: [{ message: SENTINEL }] }));
        const manager = new FlowAuthoringManager(instance);
        const result = await manager.applyFlowPatch(PATCH, LEASE);

        expect(result).toMatchObject({ success: false, outcome: 'rejected', httpStatus: 400 });
        expect(result.errorMessage).not.toContain(SENTINEL);
        const logs = await loggedText();
        expect(logs).not.toContain(SENTINEL);
    });

    it('a subflow test HTTP failure keeps outputMap and the response body out of stderr and the log file', async () => {
        fetchSpy.mockImplementation(async (input) => {
            const url = String(input);
            if (url.includes('/api/now/table/sys_hub_flow')) {
                return jsonResponse(200, { result: [{ sys_id: SUBFLOW_ID, name: 'Spike subflow', type: 'subflow', sys_scope: 'global' }] });
            }
            if (url.includes(`/api/now/processflow/flow/${SUBFLOW_ID}`) && !url.includes('/test')) {
                return jsonResponse(200, {
                    result: {
                        data: { id: SUBFLOW_ID, name: 'Spike subflow', type: 'subflow', scope: 'global', triggerInstances: [], inputs: [{ name: 'service_token' }] },
                        errorMessage: '',
                        errorCode: 0
                    }
                });
            }
            if (url.includes(`/api/now/processflow/flow/${SUBFLOW_ID}/test`)) {
                return jsonResponse(500, { error: SENTINEL, outputMap: { service_token: SENTINEL } });
            }
            throw new Error(`unexpected fetch ${url}`);
        });

        const tester = new FlowRecordTester(instance);
        const result = await tester.testSubflow({ flowId: SUBFLOW_ID, inputs: { service_token: SENTINEL } });

        expect(result).toMatchObject({ success: false, dispatched: true });
        expect(result.errorMessage).toMatch(/status 500/);
        expect(result.errorMessage).not.toContain(SENTINEL);
        const testCall = fetchSpy.mock.calls.find(call => String(call[0]).includes('/test'));
        expect(String(testCall?.[1] && 'body' in (testCall[1] as object) ? (testCall[1] as { body?: unknown }).body : '')).toContain(SENTINEL);
        const logs = await loggedText();
        expect(logs).toContain(`/api/now/processflow/flow/${SUBFLOW_ID}/test`);
        expect(logs).not.toContain(SENTINEL);
    });

    const actionDefinition = (): ActionDefinition => ({
        id: ACTION_ID,
        scope: ACTION_SCOPE,
        name: 'Synthetic REST action',
        displayName: 'Synthetic REST action',
        description: SENTINEL,
        internal_name: '',
        state: 'draft',
        master_snapshot: '',
        latest_snapshot: '',
        action_status_metadata: { sysId: STATUS_ID, actionTypeId: ACTION_ID },
        inputs: [{ name: 'service_token', type: 'string' }],
        outputs: [{ name: '__action_status__', type: 'object', id: STATUS_ID }],
        steps: [{
            cid: '11111111-2222-4333-8444-555555555555', step_type: 'SCRIPT', action: ACTION_ID,
            inputs: [], outputs: [], extended_inputs: [], extended_outputs: []
        }]
    });

    it('an action test HTTP failure keeps outputMap and the response body out of stderr and the log file', async () => {
        fetchSpy.mockImplementation(async (input, init) => {
            const url = String(input);
            if (url.includes('/api/now/table/sys_hub_action_type_definition')) {
                return jsonResponse(200, { result: [{ sys_id: ACTION_ID, sys_scope: ACTION_SCOPE, latest_snapshot: '', master_snapshot: '' }] });
            }
            if (url.includes('/api/now/table/sys_scope')) {
                return jsonResponse(200, { result: [{ sys_id: ACTION_SCOPE }] });
            }
            if (url.includes(`/action_types/${ACTION_ID}/test`)) {
                return jsonResponse(500, { error: SENTINEL, outputMap: { service_token: SENTINEL } });
            }
            throw new Error(`unexpected fetch ${String(init && 'method' in init ? init.method : '')} ${url}`);
        });
        const designer = new ActionDesigner(instance);
        const definition = actionDefinition();
        let thrown: unknown;
        try {
            await designer.testAction({ actionSysId: ACTION_ID, inputs: { service_token: SENTINEL }, definition, scope: ACTION_SCOPE });
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBeInstanceOf(ActionDesignError);
        expect((thrown as ActionDesignError).code).toBe('action_test_dispatch_failed');
        expect((thrown as ActionDesignError).detail?.httpStatus).toBe(500);
        expect(JSON.stringify(thrown)).not.toContain(SENTINEL);
        const testCall = fetchSpy.mock.calls.find(call => String(call[0]).includes('/test'));
        expect(String(testCall?.[1] && 'body' in (testCall[1] as object) ? (testCall[1] as { body?: unknown }).body : '')).toContain(SENTINEL);
        const logs = await loggedText();
        expect(logs).toContain(`/api/now/processflow/action/action_types/${ACTION_ID}/test`);
        expect(logs).not.toContain(SENTINEL);
    });

    it('an action definition GET failure keeps the response body out of stderr and the log file', async () => {
        fetchSpy.mockImplementation(async (input) => {
            const url = String(input);
            if (url.includes(`/api/now/processflow/action/action_types/${ACTION_ID}`) && !url.includes('/step_instances')) {
                return jsonResponse(500, { error: SENTINEL, definition: SENTINEL });
            }
            throw new Error(`unexpected fetch ${url}`);
        });
        const designer = new ActionDesigner(instance);
        let thrown: unknown;
        try {
            await designer.getDefinition(ACTION_ID, ACTION_SCOPE);
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBeInstanceOf(ActionDesignError);
        expect((thrown as ActionDesignError).detail?.httpStatus).toBe(500);
        expect((thrown as ActionDesignError).detail?.providerMessage).not.toContain(SENTINEL);
        const logs = await loggedText();
        expect(logs).toContain(`/api/now/processflow/action/action_types/${ACTION_ID}`);
        expect(logs).not.toContain(SENTINEL);
    });

    it('an action definition PUT failure keeps the definition out of stderr and the log file', async () => {
        const saved = actionDefinition();
        fetchSpy.mockImplementation(async (input, init) => {
            const url = String(input);
            const method = String(init && 'method' in init ? init.method : 'GET').toUpperCase();
            if (url.includes('/api/now/table/sys_hub_action_type_definition')) {
                return jsonResponse(200, { result: [{ sys_id: ACTION_ID, sys_scope: ACTION_SCOPE, latest_snapshot: '', master_snapshot: '' }] });
            }
            if (url.includes('/api/now/table/sys_scope')) {
                return jsonResponse(200, { result: [{ sys_id: ACTION_SCOPE }] });
            }
            if (method === 'PUT' && url.includes(`/action_types/${ACTION_ID}`)) {
                return jsonResponse(500, { error: SENTINEL });
            }
            if (url.includes(`/action_types/${ACTION_ID}/step_instances`)) {
                return jsonResponse(200, { result: { steps: saved.steps } });
            }
            if (url.includes(`/api/now/processflow/action/action_types/${ACTION_ID}`)) {
                const { steps: _steps, ...metadata } = saved;
                return jsonResponse(200, { result: metadata });
            }
            throw new Error(`unexpected fetch ${method} ${url}`);
        });
        const designer = new ActionDesigner(instance);
        let thrown: unknown;
        try {
            await designer.updateAction(ACTION_ID, saved, { scope: ACTION_SCOPE, verifyCapture: false });
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBeInstanceOf(ActionDesignError);
        expect((thrown as ActionDesignError).code).toBe('action_update_unverified');
        expect((thrown as ActionDesignError).detail?.httpStatus).toBe(500);
        expect(JSON.stringify((thrown as ActionDesignError).detail)).not.toContain(SENTINEL);
        const putCall = fetchSpy.mock.calls.find(call => String(call[1] && 'method' in (call[1] as object) ? (call[1] as { method?: string }).method : '').toUpperCase() === 'PUT');
        expect(String(putCall?.[1] && 'body' in (putCall[1] as object) ? (putCall[1] as { body?: unknown }).body : '')).toContain(SENTINEL);
        const logs = await loggedText();
        expect(logs).toContain(`/api/now/processflow/action/action_types/${ACTION_ID}`);
        expect(logs).not.toContain(SENTINEL);
    });

    it('a flow context GET failure keeps the result body out of stderr and the log file', async () => {
        fetchSpy.mockImplementation(async (input, init) => {
            const url = String(input);
            if (url.includes('/api/now/table/sys_hub_flow')) {
                return jsonResponse(200, { result: [{ sys_id: FLOW_ID, name: 'nexspike-flow', type: 'flow', sys_scope: 'global' }] });
            }
            if (url.includes(`/api/now/processflow/flow/${FLOW_ID}`) && !url.includes('/test')) {
                return jsonResponse(200, {
                    result: {
                        data: {
                            id: FLOW_ID, name: 'nexspike-flow', type: 'flow', scope: 'global',
                            triggerInstances: [{
                                id: '4b6bbfd593d51b10aacd7bfdfaba108b', type: 'record_create',
                                inputs: [{ name: 'table', value: 'incident' }]
                            }]
                        },
                        errorMessage: '', errorCode: 0
                    }
                });
            }
            if (url.includes('/api/now/table/incident')) {
                return jsonResponse(200, { result: [{ sys_id: RECORD_ID }] });
            }
            if (url.includes(`/api/now/processflow/flow/${FLOW_ID}/test`)) {
                return jsonResponse(200, { result: { data: CONTEXT_ID, errorMessage: '', errorCode: 0 } });
            }
            if (url.includes(`/api/now/table/sys_flow_context/${CONTEXT_ID}`)) {
                return jsonResponse(500, { error: SENTINEL, outputs: { token: SENTINEL } });
            }
            throw new Error(`unexpected fetch ${String(init && 'method' in init ? init.method : '')} ${url}`);
        });
        const tester = new FlowRecordTester(instance);
        const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
        expect(result.contextReadError).toMatch(/status 500/);
        expect(result.contextReadError).not.toContain(SENTINEL);
        const logs = await loggedText();
        expect(logs).toContain(`/api/now/table/sys_flow_context/${CONTEXT_ID}`);
        expect(logs).not.toContain(SENTINEL);
    });

    it('a policy refusal of a GraphQL patch is rethrown and the patch is not logged', async () => {
        installPolicy([denyLayer('read-only', ['write'])]);
        fetchSpy.mockResolvedValue(jsonResponse(200, { data: {} }));
        const manager = new FlowAuthoringManager(instance);
        let thrown: unknown;
        try {
            await manager.applyFlowPatch(PATCH, LEASE);
        } catch (error) {
            thrown = error;
        }
        expect(isPolicyRefusal(thrown)).toBe(true);
        expect(fetchSpy).not.toHaveBeenCalled();
        const logs = await loggedText();
        expect(logs).not.toContain(SENTINEL);
    });
});
