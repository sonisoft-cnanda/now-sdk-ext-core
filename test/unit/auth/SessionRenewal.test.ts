import {afterEach, beforeEach, describe, expect, it, jest} from '@jest/globals';
import {ServiceNowInstance} from '../../../src/sn/ServiceNowInstance';
import {ServiceNowRequest} from '../../../src/comm/http/ServiceNowRequest';
import {NowSDKAuthenticationHandler} from '../../../src/auth/NowSDKAuthenticationHandler';
import {Logger} from '../../../src/util/Logger';
import {verifiedUserSession} from '../../../src/auth/BrowserSession';
import type {SessionCredentials} from '../../../src/auth/CredentialProvider';

const instanceUrl = 'https://example.service-now.com';
const credential = (): SessionCredentials => ({
    type: 'oauth', instanceUrl, access_token: 'test-access', refresh_token: 'test-refresh',
    token_type: 'Bearer', expires_at: Math.floor(Date.now() / 1000) + 3600,
});
const read = {path: '/api/now/table/incident', headers: null, query: null, body: null};
let calls: Array<{path: string; headers: Headers}>;
let failReads: number;
let requests: number;
let anonymous: boolean;

beforeEach(() => {
    calls = []; failReads = 0; requests = 0; anonymous = false;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        calls.push({path: url.pathname, headers});
        if (url.pathname === '/angular.do') {
            return new Response(JSON.stringify(anonymous ? {userName: 'guest', userID: 'guest-id'} :
                {userID: 'test-user', userName: 'tester'}), {
                headers: {'Content-Type': 'application/json', 'Set-Cookie': 'JSESSIONID=test-session; Path=/; Secure; HttpOnly'},
            });
        }
        if (url.pathname === read.path || url.pathname.includes('/install') || url.pathname.includes('/impersonate')) {
            requests++;
            if (failReads-- > 0) return new Response('', {status: 401});
        }
        return new Response(JSON.stringify({result: []}), {headers: {'Content-Type': 'application/json'}});
    });
});
afterEach(() => jest.restoreAllMocks());

describe('SDK session renewal', () => {
    it('authenticates with a provider and no initial credential', async () => {
        const provider = jest.fn(async () => credential());
        const request = new ServiceNowRequest(new ServiceNowInstance({alias: 'test', credentialProvider: provider}));
        await request.get({...read});
        expect(provider).toHaveBeenCalledTimes(1);
        expect(request.isLoggedIn()).toBe(true);
        expect(requests).toBe(1);
    });

    it('pins the first provider origin even if its credential object is later mutated', async () => {
        const current = credential();
        const request = new ServiceNowRequest(new ServiceNowInstance({credentialProvider: async () => current}));
        await request.get({...read});
        current.instanceUrl = 'https://other.service-now.com';
        calls.length = 0;
        await expect((request.auth as NowSDKAuthenticationHandler).ensureSession(true))
            .rejects.toMatchObject({code: 'NEX_AUTH_ORIGIN_CHANGED'});
        expect(calls).toHaveLength(0);
    });

    it('refreshes before expiry and coalesces concurrent requests', async () => {
        const initial = credential();
        const provider = jest.fn(async () => initial);
        const request = new ServiceNowRequest(new ServiceNowInstance({credential: initial, credentialProvider: provider}));
        await request.get({...read});
        expect(provider).toHaveBeenCalledTimes(1);
        if (initial.type === 'oauth') initial.expires_at = Math.floor(Date.now() / 1000) + 30;
        let finish: (value: SessionCredentials) => void;
        provider.mockImplementation(() => new Promise<SessionCredentials>(resolve => { finish = resolve; }));
        const pending = Array.from({length: 20}, () => request.get({...read}));
        expect(provider).toHaveBeenCalledTimes(2);
        finish(credential());
        await Promise.all(pending);
        expect(provider).toHaveBeenCalledTimes(2);
    });

    it.each([['a provider that returns the same token', true], ['no provider', false]])('keeps its session while the token is close to expiry: %s', async (_name, withProvider) => {
        const initial = credential();
        if (initial.type === 'oauth') initial.expires_at = Math.floor(Date.now() / 1000) + 600;
        const provider = jest.fn(async () => ({...initial}));
        const request = new ServiceNowRequest(new ServiceNowInstance({credential: initial, ...(withProvider ? {credentialProvider: provider} : {})}));
        await request.get({...read});
        const session = request.auth.getSession(), logins = calls.filter(({path}) => path === '/angular.do').length;
        for (let i = 0; i < 5; i++) await request.get({...read});
        expect(request.auth.getSession()).toBe(session);
        expect(calls.filter(({path}) => path === '/angular.do')).toHaveLength(logins);
        expect(requests).toBe(6);
    });

    it('starts a new session once when the provider has a new token', async () => {
        let token = 'first', expires = Math.floor(Date.now() / 1000) + 600;
        const provider = jest.fn(async () => ({...credential(), access_token: token, expires_at: expires}) as SessionCredentials);
        const request = new ServiceNowRequest(new ServiceNowInstance({alias: 'test', credentialProvider: provider}));
        await request.get({...read});
        const first = request.auth.getSession();
        await request.get({...read});
        expect(request.auth.getSession()).toBe(first);
        token = 'second'; expires += 1800;
        await request.get({...read});
        const second = request.auth.getSession();
        expect(second).not.toBe(first);
        await request.get({...read});
        expect(request.auth.getSession()).toBe(second);
    });

    it('sends PATCH with its body, once, and never answers null for a method it does not know', async () => {
        const request = new ServiceNowRequest(new ServiceNowInstance({credential: credential()}));
        await request.executeRequest({...read, method: 'PATCH', json: {state: '2'}});
        const sent = jest.mocked(fetch).mock.calls.filter(([url]) => new URL(String(url)).pathname === read.path);
        expect(sent).toHaveLength(1);
        expect(sent[0][1]).toMatchObject({method: 'PATCH', body: JSON.stringify({state: '2'})});
        await expect(request.executeRequest({...read, method: 'MERGE'})).rejects.toThrow(/not supported. Nothing was sent/);
        await expect(request.executeRequest({...read, method: 'PATCH', json: {}, requires: undefined})).resolves.toMatchObject({status: 200});
    });

    it('logs a failure the caller expects at debug, and still throws it', async () => {
        const request = new ServiceNowRequest(new ServiceNowInstance({credential: credential()}));
        await request.get({...read});
        const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        const noted = jest.spyOn(Logger.prototype, 'info').mockImplementation(() => undefined);
        jest.mocked(fetch).mockImplementation(async () => new Response('{}', {status: 403}));
        await expect(request.get({...read, sensitive: true, expectedStatuses: [403]})).rejects.toThrow('status 403');
        const failures = () => noted.mock.calls.filter(([message]) => String(message).startsWith('Error during')).length;
        expect(logged).not.toHaveBeenCalled();
        expect(failures()).toBe(0);
        // Not the status it said to expect: noted at info. The error thrown carries it, so it is not an error line too.
        await expect(request.get({...read, sensitive: true, expectedStatuses: [404]})).rejects.toThrow('status 403');
        expect(logged).not.toHaveBeenCalled();
        expect(failures()).toBeGreaterThan(0);
    });

    it('renews and retries a read once after a 401', async () => {
        const provider = jest.fn(async () => credential());
        const request = new ServiceNowRequest(new ServiceNowInstance({credential: credential(), credentialProvider: provider}));
        failReads = 1;
        await request.get({...read});
        expect(provider).toHaveBeenCalledTimes(2);
        expect(requests).toBe(2);
    });

    it('stops after the second 401 without exposing the response', async () => {
        const request = new ServiceNowRequest(new ServiceNowInstance({credential: credential(), credentialProvider: async () => credential()}));
        failReads = 10;
        await expect(request.get({...read})).rejects.toMatchObject({code: 'NEX_SESSION_EXPIRED'});
        expect(requests).toBe(2);
    });

    it.each(['POST', 'GET'])('does not replay a mutating %s', async method => {
        const request = new ServiceNowRequest(new ServiceNowInstance({credential: credential(), credentialProvider: async () => credential()}));
        failReads = 1;
        const operation = method === 'POST' ? request.post({...read}) :
            request.get({...read, path: '/api/sn_appclient/appmanager/app/install'});
        await expect(operation).rejects.toMatchObject({code: 'NEX_SESSION_EXPIRED'});
        expect(requests).toBe(1);
    });

    it('refuses to renew a pinned impersonation session', async () => {
        const initial = credential();
        const request = new ServiceNowRequest(new ServiceNowInstance({credential: initial, credentialProvider: async () => credential()}));
        await request.post({...read, path: '/api/now/ui/impersonate/test-user'});
        await expect((request.auth as NowSDKAuthenticationHandler).ensureSession(true))
            .rejects.toMatchObject({code: 'NEX_SESSION_EXPIRED'});
    });

    it('requires a new instance to start a fresh workflow after pinned-session expiry', async () => {
        const initial = credential();
        const provider = jest.fn(async () => initial);
        const instance = new ServiceNowInstance({alias: 'test', credential: initial, credentialProvider: provider});
        const request = new ServiceNowRequest(instance);
        await request.post({...read, path: '/api/now/ui/impersonate/test-user'});
        if (initial.type === 'oauth') initial.expires_at = Math.floor(Date.now() / 1000) - 1;
        calls.length = 0;
        await expect(request.get({...read})).rejects.toMatchObject({code: 'NEX_SESSION_EXPIRED'});
        expect(provider).toHaveBeenCalledTimes(1);
        expect(calls).toHaveLength(0);

        const fresh = new ServiceNowRequest(new ServiceNowInstance({
            alias: 'test', credentialProvider: async () => credential(),
        }));
        await fresh.get({...read});
        expect(fresh.isLoggedIn()).toBe(true);
    });

    it('rejects an alias changing origins before sending requests there', async () => {
        const request = new ServiceNowRequest(new ServiceNowInstance({
            credential: credential(), credentialProvider: async () => ({...credential(), instanceUrl: 'https://other.service-now.com'}),
        }));
        await expect(request.get({...read})).rejects.toMatchObject({code: 'NEX_AUTH_ORIGIN_CHANGED'});
        expect(calls).toHaveLength(0);
    });

    it('verifies cookies without bearer auth, rejects anonymous cookies', async () => {
        const session = await verifiedUserSession(credential());
        expect(session.cookie.getCookiesSync(instanceUrl)).toHaveLength(1);
        expect(calls.at(-1)?.headers.has('Authorization')).toBe(false);
        anonymous = true;
        await expect(verifiedUserSession(credential())).rejects.toMatchObject({code: 'NEX_AUTH_INVALID'});
    });
});
