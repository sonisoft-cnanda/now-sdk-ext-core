import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const sdk = jest.fn<() => Promise<unknown>>();
const resolve = jest.fn<(alias: string) => Promise<unknown>>();
const invalidate = jest.fn();
jest.unstable_mockModule('@servicenow/sdk-cli/dist/auth/index.js', () => ({getCredentials: sdk}));
jest.unstable_mockModule('@sonisoft/sn-credstore', () => ({resolveCredential: resolve, invalidateClientToken: invalidate}));

const { enableNativeCredentials } = await import('../../../src/auth/NativeCredentials');
const { resolveSessionCredentials } = await import('../../../src/auth/CredentialProvider');
const { ServiceNowInstance } = await import('../../../src/sn/ServiceNowInstance');
const { ServiceNowRequest } = await import('../../../src/comm/http/ServiceNowRequest');
const { SessionManager } = await import('../../../src/comm/http/SessionManager');
const { verifiedUserSession } = await import('../../../src/auth/BrowserSession');
const marker = Symbol.for('@sonisoft/now-sdk-ext-core.native-credentials');

const origin = 'https://example.invalid';
const token = (sequence = 1) => ({
    type: 'oauth' as const, instanceUrl: origin, refresh_token: '', access_token: 'synthetic-' + sequence,
    token_type: 'Bearer', expires_at: Math.floor(Date.now() / 1000) + 3600,
});
const request = {path: '/api/now/table/incident', headers: null, query: null, body: null};
const fixture = () => new ServiceNowInstance({alias: 'agent', credentialProvider: () => resolveSessionCredentials('agent')});
const ok = () => Response.json({result: []});

beforeEach(() => {
    jest.replaceProperty(process, 'env', {...process.env});
    for (const key of ['SN_SDK_SESSION_TOKEN', 'SN_SDK_SESSION_BEARER_TOKEN', 'SN_SDK_NODE_ENV']) delete process.env[key];
    resolve.mockReset().mockResolvedValue(token());
    sdk.mockReset();
    invalidate.mockClear();
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
});
afterEach(() => {
    jest.restoreAllMocks();
    Reflect.deleteProperty(globalThis, marker);
    SessionManager.resetInstance();
});

describe('native credential routing', () => {
    it('leaves SDK embedders alone, then coalesces native lookups separately from SDK lookups', async () => {
        sdk.mockResolvedValue({...token(), refresh_token: 'stored'});
        const pending = resolveSessionCredentials('agent');
        enableNativeCredentials();
        const lookups = Array.from({length: 20}, () => resolveSessionCredentials('agent'));
        expect((await pending).type).toBe('oauth');
        await Promise.all(lookups);
        expect(sdk).toHaveBeenCalledTimes(1);
        expect(resolve).toHaveBeenCalledTimes(1);
        expect(resolve).toHaveBeenCalledWith('agent');
    });

    it.each([
        ['AUTH_ALIAS_NOT_FOUND', 'NEX_AUTH_ALIAS_NOT_FOUND'],
        ['AUTH_INVALID_GRANT', 'NEX_AUTH_REAUTH_REQUIRED'],
        ['AUTH_CONFIG_INVALID', 'NEX_AUTH_INVALID'],
        ['AUTH_TOKEN_REQUEST_FAILED', 'NEX_AUTH_TEMPORARY'],
    ])('reports %s without sharing the original error or switching to the SDK', async (code, expected) => {
        enableNativeCredentials();
        resolve.mockRejectedValue(Object.assign(new Error('synthetic-sensitive'), {code}));
        const error: unknown = await resolveSessionCredentials('agent').catch(e => e);
        expect(error).toMatchObject({code: expected});
        expect(String(error)).not.toContain('synthetic');
        expect(error).not.toHaveProperty('cause');
        expect(sdk).not.toHaveBeenCalled();
    });

    it('requires an explicit alias and refuses SDK overrides', async () => {
        enableNativeCredentials();
        await expect(resolveSessionCredentials('')).rejects.toMatchObject({code:'NEX_AUTH_INVALID'});
        process.env.SN_SDK_NODE_ENV = 'SN_SDK_CI_INSTALL';
        await expect(resolveSessionCredentials('agent')).rejects.toMatchObject({code:'NEX_AUTH_INVALID'});
        expect(resolve).not.toHaveBeenCalled();
        expect(sdk).not.toHaveBeenCalled();
    });
});

describe('headless sessions with a stored user grant', () => {
    const user = (sequence: number) => ({...token(sequence), refresh_token: 'stored-' + sequence});
    beforeEach(() => {
        enableNativeCredentials();
        for (const key of Object.keys(process.env)) {
            if (key.startsWith('SN_CRED_STORE_') || key.startsWith('SN_SDK_OAUTH_') ||
                ['DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS'].includes(key)) delete process.env[key];
        }
        // Exercise the SDK's real user session bootstrap, mocking only HTTP and the vault.
        jest.mocked(fetch).mockImplementation(async input => {
            const url = new URL(String(input));
            if (url.origin === origin && url.pathname === '/angular.do') {
                return Response.json({userName: 'tester'}, {
                    headers: {'Set-Cookie': 'JSESSIONID=fixture; Path=/; HttpOnly; Secure'},
                });
            }
            return ok();
        });
    });

    it('renews a running user session once across concurrent reads and uses the new grant', async () => {
        const first = user(1);
        resolve.mockResolvedValueOnce(first).mockResolvedValue(user(2));
        const transport = await SessionManager.getInstance().getAuthenticatedRequest(fixture());
        await transport.get({...request});
        first.expires_at = Math.floor(Date.now() / 1000) - 1;
        await Promise.all(Array.from({length: 8}, () => transport.get({...request})));

        expect(resolve.mock.calls).toEqual([['agent'], ['agent']]);
        const calls = jest.mocked(fetch).mock.calls;
        const headersFor = (path: string) => calls.filter(([url]) => new URL(String(url)).pathname === path)
            .map(([, init]) => new Headers(init?.headers));
        expect(headersFor('/api/now/table/sys_scope').map(h => h.get('authorization')))
            .toEqual(['Bearer synthetic-1', 'Bearer synthetic-2']);
        const reads = headersFor(request.path);
        expect(reads).toHaveLength(9);
        expect(reads.every(h => !h.has('authorization') && h.get('cookie')?.includes('JSESSIONID=fixture'))).toBe(true);
        expect(invalidate).not.toHaveBeenCalled();
        expect(sdk).not.toHaveBeenCalled();
    });

    it.each(['revoked', 'machine substitution'])('stops before dispatch on %s during renewal', async scenario => {
        const first = user(1);
        resolve.mockResolvedValueOnce(first);
        const transport = await SessionManager.getInstance().getAuthenticatedRequest(fixture());
        first.expires_at = Math.floor(Date.now() / 1000) - 1;
        jest.mocked(fetch).mockClear();
        if (scenario === 'revoked') {
            resolve.mockRejectedValueOnce(Object.assign(new Error('private-response'), {code: 'AUTH_INVALID_GRANT'}));
        } else {
            resolve.mockResolvedValueOnce(token(2));
        }
        await expect(transport.get({...request})).rejects.toMatchObject({
            code: scenario === 'revoked' ? 'NEX_AUTH_REAUTH_REQUIRED' : 'NEX_AUTH_INVALID',
        });
        expect(fetch).not.toHaveBeenCalled();
        expect(sdk).not.toHaveBeenCalled();
    });
});

describe('client credentials via the REST transport', () => {
    beforeEach(() => enableNativeCredentials());
    it('uses one bearer request with no cookie exchange, including through SessionManager', async () => {
        const transport = await SessionManager.getInstance().getAuthenticatedRequest(fixture());
        await transport.get({...request});
        const calls = jest.mocked(fetch).mock.calls;
        expect(calls).toHaveLength(1);
        expect(String(calls[0][0])).toBe(origin + request.path);
        const headers = new Headers(calls[0][1]?.headers);
        expect(headers.get('Authorization') === 'Bearer ' + token().access_token).toBe(true);
        expect(headers.has('Cookie')).toBe(false);
        expect(calls[0][1]?.redirect).toBe('error');
        await expect(transport.getUserSession()).rejects.toMatchObject({code:'NEX_AUTH_INVALID'});
    });

    it('evicts the rejected grant, retries a read once and never replays a write', async () => {
        const transport = new ServiceNowRequest(fixture());
        resolve.mockResolvedValueOnce(token()).mockResolvedValueOnce(token(2));
        jest.mocked(fetch).mockResolvedValueOnce(new Response(null, {status: 401}));
        await transport.get({...request});
        expect(invalidate).toHaveBeenCalledTimes(1);
        expect(jest.mocked(fetch).mock.calls).toHaveLength(2);
        expect(new Headers(jest.mocked(fetch).mock.calls[1][1]?.headers).get('Authorization') === 'Bearer ' + token(2).access_token).toBe(true);
        jest.mocked(fetch).mockResolvedValueOnce(new Response(null, {status: 401}));
        await expect(transport.post({...request})).rejects.toMatchObject({code:'NEX_SESSION_EXPIRED'});
        expect(jest.mocked(fetch).mock.calls).toHaveLength(3);
        expect(invalidate).toHaveBeenCalledTimes(2);
    });

    it.each(['/angular.do', '//other.invalid/api/x', '/api/now/ui/impersonate/role'])('refuses %s before dispatch', async path => {
        await expect(new ServiceNowRequest(fixture()).get({...request, path})).rejects.toMatchObject({code:'NEX_AUTH_INVALID'});
        expect(fetch).not.toHaveBeenCalled();
    });

    it('rejects UI authentication and role elevation', async () => {
        const instance = new ServiceNowInstance({credential: token(), elevatedRoles: ['security_admin']});
        await expect(new ServiceNowRequest(instance).get({...request})).rejects.toMatchObject({code:'NEX_AUTH_INVALID'});
        await expect(verifiedUserSession(token())).rejects.toMatchObject({code:'NEX_AUTH_INVALID'});
        expect(fetch).not.toHaveBeenCalled();
    });
});
