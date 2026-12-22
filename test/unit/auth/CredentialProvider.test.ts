import {afterEach, beforeEach, describe, expect, it, jest} from '@jest/globals';

const lookup = jest.fn<() => Promise<unknown>>();
jest.unstable_mockModule('@servicenow/sdk-cli/dist/auth/index.js', () => ({getCredentials: lookup}));
const {resolveSessionCredentials} = await import('../../../src/auth/CredentialProvider');
const fresh = {
    type: 'oauth', instanceUrl: 'https://example.service-now.com',
    access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', token_type: 'Bearer',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
};
afterEach(() => {
    lookup.mockReset();
    delete process.env.SN_SDK_SESSION_BEARER_TOKEN;
    delete process.env.SN_SDK_SESSION_TOKEN;
    delete process.env.SN_SDK_NODE_ENV;
});

describe('SDK credential provider', () => {
    it('coalesces concurrent lookup and returns fresh SDK credentials', async () => {
        let finish: (value: unknown) => void;
        lookup.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const pending = Array.from({length: 20}, () => resolveSessionCredentials('fixture'));
        expect(lookup).toHaveBeenCalledTimes(1);
        finish(fresh);
        await expect(Promise.all(pending)).resolves.toHaveLength(20);
    });
    it('distinguishes rejected renewal from temporary failure without leaking causes', async () => {
        lookup.mockRejectedValue(new Error('synthetic-access', {cause: {error: 'invalid_grant'}}));
        await expect(resolveSessionCredentials('fixture')).rejects.toMatchObject({code: 'NEX_AUTH_REAUTH_REQUIRED'});
        lookup.mockRejectedValue(new Error('synthetic-refresh'));
        try { await resolveSessionCredentials('fixture'); }
        catch (error: unknown) {
            expect(error).toMatchObject({code: 'NEX_AUTH_TEMPORARY'});
            expect(String(error)).not.toContain('synthetic');
            expect(error).not.toHaveProperty('cause');
        }
    });
    it('refuses stale SDK output and environment alias overrides', async () => {
        lookup.mockResolvedValue({...fresh, expires_at: 1});
        await expect(resolveSessionCredentials('fixture')).rejects.toMatchObject({code: 'NEX_AUTH_TEMPORARY'});
        lookup.mockClear();
        process.env.SN_SDK_SESSION_BEARER_TOKEN = 'synthetic-override';
        await expect(resolveSessionCredentials('fixture')).rejects.toMatchObject({code: 'NEX_AUTH_INVALID'});
        expect(lookup).not.toHaveBeenCalled();
    });
    it('rejects a blank alias and other SDK session overrides', async () => {
        await expect(resolveSessionCredentials('')).rejects.toMatchObject({code: 'NEX_AUTH_INVALID'});
        await expect(resolveSessionCredentials('  ')).rejects.toMatchObject({code: 'NEX_AUTH_INVALID'});
        expect(lookup).not.toHaveBeenCalled();
        process.env.SN_SDK_SESSION_TOKEN = 'synthetic-override';
        await expect(resolveSessionCredentials('fixture')).rejects.toMatchObject({code: 'NEX_AUTH_INVALID'});
        delete process.env.SN_SDK_SESSION_TOKEN;
        process.env.SN_SDK_NODE_ENV = 'SN_SDK_CI_INSTALL';
        await expect(resolveSessionCredentials('fixture')).rejects.toMatchObject({code: 'NEX_AUTH_INVALID'});
        expect(lookup).not.toHaveBeenCalled();
    });
    it('accepts stored basic credentials', async () => {
        lookup.mockResolvedValue({
            type: 'basic', instanceUrl: 'https://example.service-now.com',
            username: 'tester', password: 'synthetic-password',
        });
        await expect(resolveSessionCredentials('fixture')).resolves.toMatchObject({type: 'basic', username: 'tester'});
    });
});

/**
 * The SDK throws plain Errors, so these are classified by message. Each message
 * below is what @servicenow/sdk-cli 4.14.4 throws, verbatim apart from the path;
 * the source test at the end of this file fails if a bump rewords one.
 */
const SDK_STORE_PATH = '/home/synthetic/.now-sdk/credentials.enc';
const SDK_MESSAGES = {
    aliasMissing: 'Could not find stored credentials for alias: fixture, Please check the alias provided or save an alias using "$now-sdk auth --add <instance>" command',
    keyUnreadable: `Stored credentials at ${SDK_STORE_PATH} could not be read. Run 'now-sdk auth --delete all' and re-authenticate to reset.`,
    resetDeclined: `Stored credentials at ${SDK_STORE_PATH} were not reset. Re-run the command to try again, or run 'now-sdk auth --delete all' to reset them.`,
    keyringWriteFailed: 'Could not write the credential encryption key to the OS keyring: synthetic-cause. If the OS keyring is unavailable or unreliable (e.g. a container, CI, or a Linux Secret Service backend that is not binary-safe), set SN_SDK_KEY_SOURCE=env and provide a key in SN_SDK_ENCRYPTION_KEY instead.',
    envKeyMissing: `SN_SDK_ENCRYPTION_KEY is not set, but encrypted credentials exist at ${SDK_STORE_PATH}. Set it to the key they were encrypted with. The stored credentials were not modified.`,
    envKeyWrong: `Could not decrypt the stored credentials at ${SDK_STORE_PATH} with SN_SDK_ENCRYPTION_KEY: the key doesn't match, or the file is corrupted. The stored credentials were not reset. Set SN_SDK_ENCRYPTION_KEY to the original key, or delete that file to start over.`,
    envKeyMalformed: 'SN_SDK_ENCRYPTION_KEY must be a base64-encoded 32-byte key.',
    envKeyAbsent: 'No encryption key found in SN_SDK_ENCRYPTION_KEY. Generate one and set it as SN_SDK_ENCRYPTION_KEY before running now-sdk auth.',
    unknownSource: 'Unknown SN_SDK_KEY_SOURCE "vault". Expected one of: keyring, env.',
    preAuthenticated: 'Pre-authenticated sessions do not expose raw credentials. Use credentialProvider instead.',
    sessionIncomplete: 'Session auth is missing required environment variable: SN_SDK_INSTANCE_URL',
    ciBasicIncomplete: 'CI basic auth is missing required environment variables: SN_SDK_USER, SN_SDK_USER_PWD',
    ciOAuthIncomplete: 'CI OAuth client_credentials is missing required environment variables: SN_SDK_OAUTH_CLIENT_SECRET',
    ciAuthType: 'Unsupported value for SN_SDK_AUTH_TYPE: "synthetic-misplaced-secret". Expected "basic" or "oauth".',
    ciClientRejected: 'OAuth client_credentials token request failed: 401 Unauthorized — {"error":"invalid_client","synthetic-body":"x"}',
    newerFormat: 'Stored credentials were written in format version 2, but this version of now-sdk only supports up to version 1. Upgrade now-sdk to read them.',
};

async function failureFor(error: unknown, alias = 'fixture'): Promise<{code: string; remediation: string}> {
    lookup.mockRejectedValue(error);
    try {
        await resolveSessionCredentials(alias);
    } catch (thrown: unknown) {
        return thrown as {code: string; remediation: string};
    }
    throw new Error('expected the lookup to fail');
}

/** sn-credstore 1.6+ marks the process whose SDK storage its shim owns. */
const CREDSTORE_ACTIVE = Symbol.for('@sonisoft/sn-credstore.active');
type Owner = 'sdk' | 'sn-credstore' | 'inherited marker';
function runAs(owner: Owner): void {
    const marks = globalThis as Record<symbol, unknown>;
    delete marks[CREDSTORE_ACTIVE];
    delete process.env.NOW_SDK_KEYCHAIN_PATCHED;
    if (owner !== 'sdk') process.env.NOW_SDK_KEYCHAIN_PATCHED = '1';
    if (owner === 'sn-credstore') marks[CREDSTORE_ACTIVE] = true;
}

describe('SDK 4.14 credential-store failures', () => {
    // Before each test too: a marker inherited from the shell running Jest must not
    // turn the native-store tests into ownership-unknown ones.
    beforeEach(() => runAs('sdk'));
    afterEach(() => runAs('sdk'));

    it('reports a missing alias as not found, not as a temporary failure', async () => {
        const failure = await failureFor(new Error(SDK_MESSAGES.aliasMissing));
        expect(failure.code).toBe('NEX_AUTH_ALIAS_NOT_FOUND');
        expect(failure.remediation).toMatch(/^No stored credentials for alias "fixture"/);
        // Named once: the alias is not prefixed onto a text that already names it.
        expect(failure.remediation.match(/"fixture"/g)).toHaveLength(1);
        expect(failure.remediation).toContain('now-sdk auth --add <instance> --alias fixture');
        expect(failure.remediation).toContain('credentials.enc');
        // A locked keyring reads as an empty legacy store, so "missing" may not be.
        expect(failure.remediation).toContain('cannot unlock the OS keyring');
    });

    it('points a missing alias at sn-credstore when its shim owns storage', async () => {
        runAs('sn-credstore');
        const failure = await failureFor(new Error(SDK_MESSAGES.aliasMissing));
        expect(failure.code).toBe('NEX_AUTH_ALIAS_NOT_FOUND');
        expect(failure.remediation).toContain('sn-credstore store this process uses');
        expect(failure.remediation).toContain('sn-credstore import --from now-sdk');
        expect(failure.remediation).not.toContain('now-sdk auth --add');
    });

    it('does not trust a shim marker inherited from a parent process', async () => {
        // A shimmed parent can launch a child that runs the SDK natively.
        runAs('inherited marker');
        const failure = await failureFor(new Error(SDK_MESSAGES.aliasMissing));
        expect(failure.code).toBe('NEX_AUTH_ALIAS_NOT_FOUND');
        expect(failure.remediation).toContain('cannot confirm that sn-credstore owns');
        expect(failure.remediation).toContain('sn-credstore list');
        expect(failure.remediation).toContain('now-sdk auth --add <instance> --alias fixture');
        expect(failure.remediation).not.toMatch(/SN_CRED_STORE_ENABLE|--cred-store/);
        // Natively, a locked legacy keyring still reads as a missing alias.
        expect(failure.remediation).toContain('cannot unlock the OS keyring');
    });

    it('classifies a lookup a caller made itself, without the SDK text or its delete advice', async () => {
        const {classifyCredentialLookupFailure} = await import('../../../src/auth/CredentialProvider');
        const failure = classifyCredentialLookupFailure('fixture', new Error(SDK_MESSAGES.keyUnreadable));
        expect(failure.code).toBe('NEX_AUTH_STORE_UNAVAILABLE');
        expect(failure.remediation).not.toContain('--delete');
        expect(failure.remediation).not.toContain(SDK_STORE_PATH);
        const echoed = classifyCredentialLookupFailure('fixture', new Error(SDK_MESSAGES.unknownSource));
        expect(echoed.remediation).not.toContain('vault');
    });

    it('reports a credential directory it cannot write as an unavailable store, without its path', async () => {
        const denied = Object.assign(new Error(`EROFS: read-only file system, open '${SDK_STORE_PATH}.tmp'`),
            {code: 'EROFS', syscall: 'open', path: `${SDK_STORE_PATH}.tmp`});
        const failure = await failureFor(denied);
        expect(failure.code).toBe('NEX_AUTH_STORE_UNAVAILABLE');
        expect(failure.remediation).toContain('could not be read or written here');
        expect(failure.remediation).not.toContain(SDK_STORE_PATH);
        // A socket error sharing the code is not a store failure.
        const socket = Object.assign(new Error('connect EACCES 127.0.0.1:443'), {code: 'EACCES', syscall: 'connect'});
        expect((await failureFor(socket)).code).toBe('NEX_AUTH_TEMPORARY');
    });

    it('reports an unreadable credentials.enc behind an env key as a file-system failure, not a wrong key', async () => {
        // now-sdk wraps the read error in its env-key decrypt message and keeps it as the cause.
        const denied = Object.assign(new Error(`EACCES: permission denied, open '${SDK_STORE_PATH}'`),
            {code: 'EACCES', syscall: 'open', path: SDK_STORE_PATH});
        const wrapped = new Error(SDK_MESSAGES.envKeyWrong, {cause: denied});
        const failure = await failureFor(wrapped);
        expect(failure.code).toBe('NEX_AUTH_STORE_UNAVAILABLE');
        expect(failure.remediation).toContain('could not be read or written here');
        expect(failure.remediation).not.toContain('SN_SDK_ENCRYPTION_KEY');
        expect(failure.remediation).not.toContain(SDK_STORE_PATH);
        // Without a file-system cause the same message is still the key advice.
        expect((await failureFor(new Error(SDK_MESSAGES.envKeyWrong))).remediation).toContain('SN_SDK_ENCRYPTION_KEY');
    });

    it('never puts an alias a shell would split or expand, or the CLI read as an option, into a command', async () => {
        for (const alias of ['qa west', 'x;rm -rf ~', '$(id)', 'a`b`', '--help', '-a1']) {
            for (const owner of ['sdk', 'sn-credstore', 'inherited marker'] as const) {
                runAs(owner);
                const failure = await failureFor(new Error(SDK_MESSAGES.aliasMissing.replace('fixture', alias)), alias);
                expect(failure.code).toBe('NEX_AUTH_ALIAS_NOT_FOUND');
                expect(failure.remediation).toContain('--alias <alias>`');
                // Named once, JSON-quoted, in the opening description; nowhere after it.
                const description = `No stored credentials for alias ${JSON.stringify(alias)} in the `;
                expect(failure.remediation.startsWith(description)).toBe(true);
                expect(failure.remediation.slice(description.length)).not.toContain(alias);
            }
        }
    });

    it('reports a key that could not be saved as a failed migration, not an unreadable store', async () => {
        const failure = await failureFor(new Error(SDK_MESSAGES.keyringWriteFailed));
        expect(failure.code).toBe('NEX_AUTH_STORE_UNAVAILABLE');
        expect(failure.remediation).toContain('moved nothing');
        expect(failure.remediation).not.toContain('could not be read');
        // With an env key now-sdk never reads the keyring copy, so the alias would look missing.
        expect(failure.remediation).not.toMatch(/\bset SN_SDK_KEY_SOURCE=env/i);
        expect(failure.remediation).toContain('SN_SDK_KEY_SOURCE=env does not help here');
    });

    it('classifies the format-version errors the installed SDK actually constructs', async () => {
        const {join} = await import('node:path');
        const {createRequire} = await import('node:module');
        const sdkRequire = createRequire(join(process.cwd(), 'package.json'));
        const {UnsupportedFormatVersionError} = sdkRequire('@servicenow/sdk-cli/dist/auth/credential-store/file-store.js') as
            {UnsupportedFormatVersionError: new (found: unknown) => Error};
        expect((await failureFor(new UnsupportedFormatVersionError(2))).remediation).toContain('written by a newer now-sdk');
        for (const found of [Number.NaN, 0, undefined]) {
            const failure = await failureFor(new UnsupportedFormatVersionError(found));
            expect(failure.code).toBe('NEX_AUTH_STORE_UNAVAILABLE');
            expect(failure.remediation).toContain('most likely damaged');
        }
    });

    it('calls only a higher format version newer; any other unreadable version is damage', async () => {
        const formatFailure = (found: string): Promise<{code: string; remediation: string}> => failureFor(new Error(
            `Stored credentials were written in format version ${found}, but this version of now-sdk only supports up to version 1. Upgrade now-sdk to read them.`));
        expect((await formatFailure('2')).remediation).toContain('written by a newer now-sdk');
        for (const found of ['NaN', '0', 'undefined', '-1', '1.5']) {
            const failure = await formatFailure(found);
            expect(failure.code).toBe('NEX_AUTH_STORE_UNAVAILABLE');
            expect(failure.remediation).toContain('most likely damaged');
            expect(failure.remediation).not.toContain('Upgrade');
        }
    });

    it.each(['preAuthenticated', 'sessionIncomplete'] as const)('reports the %s session override as a configuration error, not a retry', async (name) => {
        const failure = await failureFor(new Error(SDK_MESSAGES[name]));
        expect(failure.code).toBe('NEX_AUTH_INVALID');
        expect(failure.remediation).toContain('Unset those variables');
    });

    it.each([
        ['ciBasicIncomplete', 'set SN_SDK_USER, SN_SDK_USER_PWD'],
        ['ciOAuthIncomplete', 'set SN_SDK_OAUTH_CLIENT_SECRET'],
        ['ciAuthType', 'SN_SDK_AUTH_TYPE must be "basic" or "oauth"'],
    ] as const)('reports incomplete CI-install credentials (%s) as a configuration error naming only variables', async (name, advice) => {
        const failure = await failureFor(new Error(SDK_MESSAGES[name]));
        expect(failure.code).toBe('NEX_AUTH_INVALID');
        expect(failure.remediation).toContain(advice);
        expect(failure.remediation).toContain('unset SN_SDK_NODE_ENV');
        expect(failure.remediation).not.toContain('synthetic-misplaced-secret');
    });

    it('reports a rejected CI-install OAuth client as a configuration error, without the response body', async () => {
        const failure = await failureFor(new Error(SDK_MESSAGES.ciClientRejected));
        expect(failure.code).toBe('NEX_AUTH_INVALID');
        expect(failure.remediation).toContain('rejected the CI-install OAuth client credentials');
        expect(failure.remediation).not.toMatch(/synthetic-body|invalid_client/);
        // An instance outage is still worth retrying.
        const outage = await failureFor(new Error('OAuth client_credentials token request failed: 503 Service Unavailable — synthetic'));
        expect(outage.code).toBe('NEX_AUTH_TEMPORARY');
    });

    it.each(Object.entries(SDK_MESSAGES).filter(([name]) => !['aliasMissing', 'preAuthenticated', 'sessionIncomplete', 'ciBasicIncomplete', 'ciOAuthIncomplete', 'ciAuthType', 'ciClientRejected'].includes(name)))(
        'reports %s as an unavailable store, without the SDK text or its delete advice',
        async (_name, message) => {
            const failure = await failureFor(new Error(message));
            expect(failure.code).toBe('NEX_AUTH_STORE_UNAVAILABLE');
            // `auth --delete all` would wipe credentials the right key can still read.
            expect(failure.remediation).not.toContain('--delete');
            expect(failure.remediation).not.toMatch(/delete that file|start over/i);
            expect(failure.remediation).not.toContain(SDK_STORE_PATH);
            expect(failure.remediation).not.toContain('synthetic-cause');
            expect(failure.remediation).not.toContain('vault');
        },
    );

    it('tells a session without a keyring how to proceed', async () => {
        const failure = await failureFor(new Error(SDK_MESSAGES.keyUnreadable));
        // What the lookup did, not a promise: a damaged file fails the same way.
        expect(failure.remediation).toContain('left the stored credentials unchanged');
        expect(failure.remediation).not.toContain('intact');
        expect(failure.remediation).toContain('SN_SDK_KEY_SOURCE=env');
    });

    it.each([
        ['keyUnreadable', 'now-sdk'],
        ['resetDeclined', 'now-sdk'],
        ['keyringWriteFailed', 'keyring'],
    ] as const)('gives current bundled and standalone migration steps for %s', async (name, source) => {
        const failure = await failureFor(new Error(SDK_MESSAGES[name]));
        expect(failure.code).toBe('NEX_AUTH_STORE_UNAVAILABLE');
        expect(failure.remediation).toContain(`nex auth import --from ${source}`);
        expect(failure.remediation).toContain(`nex-mcp-auth import --from ${source}`);
        expect(failure.remediation).toContain('Unset `SN_CRED_STORE_DISABLE` in the Nex or MCP environment');
        expect(failure.remediation).toContain(`sn-credstore import --from ${source}`);
        expect(failure.remediation).not.toMatch(/SN_CRED_STORE_ENABLE|--cred-store/);
    });

    it('forwards the remediation of typed sn-credstore errors, not their message', async () => {
        const credstoreError = (code: string): Error => Object.assign(new Error('synthetic-detail'), {code, remediation: `remedy for ${code}`});
        const unavailable = await failureFor(credstoreError('STORE_DECRYPT_FAILED'));
        expect(unavailable).toMatchObject({code: 'NEX_AUTH_STORE_UNAVAILABLE', remediation: 'Alias "fixture": remedy for STORE_DECRYPT_FAILED'});
        const contended = await failureFor(credstoreError('LOCK_TIMEOUT'));
        expect(contended).toMatchObject({code: 'NEX_AUTH_TEMPORARY', remediation: 'Alias "fixture": remedy for LOCK_TIMEOUT'});
        // An unknown code is not trusted to carry a safe remediation.
        const unknown = await failureFor(credstoreError('SOMETHING_ELSE'));
        expect(unknown.code).toBe('NEX_AUTH_TEMPORARY');
        expect(unknown.remediation).not.toContain('remedy');
    });

    it('still matches the messages the installed SDK throws', async () => {
        const {readFile} = await import('node:fs/promises');
        const {dirname, join} = await import('node:path');
        const {createRequire} = await import('node:module');
        const auth = dirname(createRequire(join(process.cwd(), 'package.json')).resolve('@servicenow/sdk-cli/dist/auth/index.js'));
        const source = (await Promise.all(['index.js', 'credential-store/index.js', 'credential-store/key-provider.js', 'credential-store/file-store.js', 'OAuth/ClientCredentials.js']
            .map(file => readFile(join(auth, file), 'utf8')))).join('\n');
        for (const fragment of [
            'Could not find stored credentials for alias: ',
            '`Stored credentials at ${(0, file_store_1.credentialsFilePath)()} could not be read. `',
            '`Stored credentials at ${(0, file_store_1.credentialsFilePath)()} were not reset. `',
            '`Could not write the credential encryption key to the OS keyring: ',
            '} is not set, but encrypted credentials exist at ',
            '`Could not decrypt the stored credentials at ${(0, file_store_1.credentialsFilePath)()} with ${key_provider_1.KEY_ENV_VAR}: `',
            '} must be a base64-encoded 32-byte key.`',
            '`No encryption key found in ${exports.KEY_ENV_VAR}. `',
            '`Unknown ${KEY_SOURCE_ENV_VAR} "${source}".',
            "'Pre-authenticated sessions do not expose raw credentials. Use credentialProvider instead.'",
            "'Session auth is missing required environment variable: SN_SDK_INSTANCE_URL'",
            "`CI basic auth is missing required environment variables: ${missing.join(', ')}`",
            "`CI OAuth client_credentials is missing required environment variables: ${missing.join(', ')}`",
            "`Unsupported value for SN_SDK_AUTH_TYPE: ",
            '`OAuth client_credentials token request failed: ${response.status} ${response.statusText} — ${preview}`',
            // CI_VARIABLES must cover every name these errors can list.
            "['SN_SDK_INSTANCE_URL', 'SN_SDK_USER', 'SN_SDK_USER_PWD']",
            "['SN_SDK_INSTANCE_URL', 'SN_SDK_OAUTH_CLIENT_ID', 'SN_SDK_OAUTH_CLIENT_SECRET']",
            '`Stored credentials were written in format version ${foundVersion}, but this version of now-sdk `',
            '`only supports up to version ${FORMAT_VERSION}. ',
            // The templates above interpolate these; the patterns match their values.
            "const KEY_SOURCE_ENV_VAR = 'SN_SDK_KEY_SOURCE';",
            "exports.KEY_ENV_VAR = 'SN_SDK_ENCRYPTION_KEY';",
        ]) {
            expect(source).toContain(fragment);
        }
    });
});
