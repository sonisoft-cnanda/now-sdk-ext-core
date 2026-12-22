import { getCredentials } from '@servicenow/sdk-cli/dist/auth/index.js';
import type { Creds } from '@servicenow/sdk-cli-core/dist/auth/index.js';
import { lookupNative, nativeEnabled } from './NativeCredentials';
import { SessionAuthError } from './SessionAuthError';

/** SDK-compatible credentials; refresh tokens remain private to the caller. */
export type SessionCredentials = Creds;
/** Obtain current credentials, persisting SDK rotation through the configured store. */
export type CredentialProvider = () => Promise<SessionCredentials>;

const lookups = new Map<string, Promise<SessionCredentials>>();

function invalidGrant(error: unknown, depth = 0): boolean {
    if (!error || typeof error !== 'object' || depth > 4) return false;
    const value = error as { error?: unknown; code?: unknown; cause?: unknown };
    return value.error === 'invalid_grant' || value.code === 'invalid_grant' ||
        invalidGrant(value.cause, depth + 1);
}

/**
 * Set in this process by @sonisoft/sn-credstore 1.6+ once its shim owns the SDK's
 * credential storage. Only an in-process mark proves that: the environment variable
 * it also sets is inherited by child processes that run without the shim.
 */
const CREDSTORE_ACTIVE_SYMBOL = Symbol.for('@sonisoft/sn-credstore.active');
const CREDSTORE_ACTIVE_ENV_VAR = 'NOW_SDK_KEYCHAIN_PATCHED';
/** Which store a lookup in this process used: sn-credstore's, the SDK's own, or not known. */
function storageOwner(): 'sn-credstore' | 'sdk' | 'unknown' {
    if ((globalThis as Record<symbol, unknown>)[CREDSTORE_ACTIVE_SYMBOL] === true) return 'sn-credstore';
    // The variable without the mark: inherited from a shimmed parent, or an sn-credstore
    // older than 1.6. Either way the advice cannot assume one store.
    return process.env[CREDSTORE_ACTIVE_ENV_VAR] === '1' ? 'unknown' : 'sdk';
}

/** Where the SDK 4.14+ keeps its credentials when sn-credstore is not in use. */
const SDK_STORE = '~/.now-sdk/credentials.enc (or SN_SDK_CREDENTIALS_DIR)';
/** The SDK's legacy keyring read swallows a locked-keyring error and reports the store empty. */
const LOCKED_LEGACY_KEYRING = 'If the alias was stored by now-sdk 4.13 or older and this session cannot unlock ' +
    'the OS keyring (SSH, systemd, CI, a locked wallet), the SDK reports it as missing: run from a session where the ' +
    'keyring unlocks.';

function headlessHint(source: 'now-sdk' | 'keyring'): string {
    return 'For headless use, import from a session that can read the SDK credentials. ' +
        `Run \`nex auth import --from ${source}\` for Nex or \`nex-mcp-auth import --from ${source}\` for MCP. ` +
        'Unset `SN_CRED_STORE_DISABLE` in the Nex or MCP environment to use the bundled store. ' +
        `For standalone use, run \`sn-credstore import --from ${source}\` and configure the application to use sn-credstore.`;
}

/**
 * The alias as a command argument: itself when a shell passes it through
 * unchanged and the CLI cannot take it for an option, otherwise a placeholder.
 * An alias with a space, a shell metacharacter or a leading `-` must not be
 * pasted into a command line as-is.
 */
const aliasArg = (alias: string): string => /^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(alias) ? alias : '<alias>';

/**
 * SDK failures that retrying cannot fix, matched on the SDK's own message text
 * (the SDK throws plain Errors). The texts are pinned by CredentialProvider.test.ts
 * against @servicenow/sdk-cli 4.14.4.
 *
 * The SDK's own advice for an unreadable store is `now-sdk auth --delete all`.
 * That wipes credentials the right key can still decrypt, so none of the
 * remediations below repeat it.
 */
/** The variables now-sdk's CI-install credentials read; the only names repeated from its errors. */
const CI_VARIABLES = new Set(['SN_SDK_INSTANCE_URL', 'SN_SDK_USER', 'SN_SDK_USER_PWD', 'SN_SDK_OAUTH_CLIENT_ID',
    'SN_SDK_OAUTH_CLIENT_SECRET']);

const SDK_FAILURES: ReadonlyArray<{
    pattern: RegExp;
    code: 'NEX_AUTH_ALIAS_NOT_FOUND' | 'NEX_AUTH_STORE_UNAVAILABLE' | 'NEX_AUTH_INVALID';
    remediation: (alias: string, match: RegExpExecArray) => string;
}> = [
    {
        pattern: /Could not find stored credentials for alias/,
        code: 'NEX_AUTH_ALIAS_NOT_FOUND',
        remediation: alias => {
            const missing = `No stored credentials for alias ${JSON.stringify(alias)} in the`;
            const credstore = 'with `sn-credstore list`. Import aliases added with now-sdk via ' +
                `\`sn-credstore import --from now-sdk\` when ${SDK_STORE} exists, otherwise \`--from keyring\`, or add ` +
                `it with \`now-sdk-x auth --add <instance> --alias ${aliasArg(alias)}\`.`;
            switch (storageOwner()) {
            case 'sn-credstore':
                return `${missing} sn-credstore store this process uses. Check ${credstore}`;
            case 'unknown':
                return `${missing} credential store this process reads. ${CREDSTORE_ACTIVE_ENV_VAR} is set, but this ` +
                    'process cannot confirm that sn-credstore owns its credential storage; the variable may be inherited ' +
                    `from a parent that ran with it. If the sn-credstore shim is active, check ${credstore} ` +
                    `To add the alias to the SDK store, use \`now-sdk auth --add <instance> --alias ${aliasArg(alias)}\`. ` +
                    LOCKED_LEGACY_KEYRING;
            default:
                // Ambiguous without the shim: a locked legacy keyring looks exactly like a missing alias.
                return `${missing} SDK credential store. ${LOCKED_LEGACY_KEYRING} ` +
                    `Otherwise add it with \`now-sdk auth --add <instance> --alias ${aliasArg(alias)}\`. now-sdk 4.14+ ` +
                    `keeps credentials in ${SDK_STORE} and stops reading the OS keyring once that file exists, so an alias ` +
                    'added later by now-sdk 4.13 or older is not visible here: add it again with now-sdk 4.14 or newer.';
            }
        },
    },
    {
        // SN_SDK_INSTANCE_URL with a session or bearer token: the SDK refuses to hand
        // raw credentials to a caller. A configuration error; retrying cannot help.
        pattern: /Pre-authenticated sessions do not expose raw credentials|Session auth is missing required environment variable: SN_SDK_INSTANCE_URL/,
        code: 'NEX_AUTH_INVALID',
        remediation: () => 'A pre-authenticated now-sdk session (SN_SDK_SESSION_TOKEN or SN_SDK_SESSION_BEARER_TOKEN, ' +
            'with SN_SDK_INSTANCE_URL) is set, and it does not expose credentials to this caller. Unset those ' +
            'variables to use the stored alias.',
    },
    {
        // CI-install credentials (SN_SDK_NODE_ENV=SN_SDK_CI_INSTALL) with a variable
        // missing, or an unknown SN_SDK_AUTH_TYPE: the same environment fails every
        // time. Only recognised names are repeated; the SDK quotes SN_SDK_AUTH_TYPE's
        // value, which may be a secret set in the wrong variable.
        pattern: /CI (?:basic auth|OAuth client_credentials) is missing required environment variables: ([A-Z_, ]+)|Unsupported value for SN_SDK_AUTH_TYPE/,
        code: 'NEX_AUTH_INVALID',
        remediation: (_alias, [, names]) => {
            const missing = (names ?? '').split(',').map(name => name.trim()).filter(name => CI_VARIABLES.has(name));
            return 'CI-install credentials are selected (SN_SDK_NODE_ENV=SN_SDK_CI_INSTALL) but incomplete: ' +
                (missing.length > 0 ? `set ${missing.join(', ')}` : 'SN_SDK_AUTH_TYPE must be "basic" or "oauth"') +
                ', or unset SN_SDK_NODE_ENV to use the stored alias.';
        },
    },
    {
        // The instance refused the CI-install OAuth client (a 400/401 from the token
        // endpoint): retrying sends the same rejected secret. The SDK's message ends
        // with a preview of the response body, which is never repeated. A 5xx stays
        // a retryable failure.
        pattern: /OAuth client_credentials token request failed: 40[01]\b/,
        code: 'NEX_AUTH_INVALID',
        remediation: () => 'The instance rejected the CI-install OAuth client credentials (SN_SDK_OAUTH_CLIENT_ID and ' +
            'SN_SDK_OAUTH_CLIENT_SECRET, with SN_SDK_NODE_ENV=SN_SDK_CI_INSTALL). Check both and that the OAuth ' +
            'application on the instance is active, or unset SN_SDK_NODE_ENV to use the stored alias.',
    },
    {
        // Key unavailable in a non-interactive session (credential-store read/write),
        // or the reset prompt declined in an interactive one.
        pattern: /Stored credentials at .* (?:could not be read|were not reset)/,
        code: 'NEX_AUTH_STORE_UNAVAILABLE',
        // Usually a key this session cannot reach; a damaged file fails the same
        // way, so this says what the lookup did rather than promising the data is good.
        remediation: () => `The SDK credential store ${SDK_STORE} could not be read here. Most often its encryption ` +
            'key is in an OS keyring this session cannot unlock (SSH, systemd, CI, a container, or a locked wallet). ' +
            'The lookup left the stored credentials unchanged; do not delete them. Run from a session where the ' +
            'keyring unlocks, or, if now-sdk was set up with SN_SDK_KEY_SOURCE=env, set the same SN_SDK_KEY_SOURCE ' +
            `and SN_SDK_ENCRYPTION_KEY for this process. ${headlessHint('now-sdk')}`,
    },
    {
        // A lookup reaches this from the SDK's first-run migration: it read the pre-4.14
        // keyring copy, wrote credentials.enc, failed to save the new key, and removed
        // the file again. Nothing was read wrongly, and the keyring copy is untouched.
        pattern: /Could not write the credential encryption key to the OS keyring/,
        code: 'NEX_AUTH_STORE_UNAVAILABLE',
        // Not the SDK's own SN_SDK_KEY_SOURCE=env advice: with an env key, now-sdk never
        // reads the older keyring copy, so the same alias would then look missing.
        remediation: () => 'now-sdk 4.14+ could not save its encryption key to the OS keyring while moving the ' +
            `credentials into ${SDK_STORE}, so it moved nothing; the credentials stored by the older now-sdk are ` +
            'still in the OS keyring. Run once from a session where the keyring is writable. Switching now-sdk to ' +
            'SN_SDK_KEY_SOURCE=env does not help here because now-sdk only reads that older copy in keyring mode. ' +
            headlessHint('keyring'),
    },
    {
        pattern: /is not set, but encrypted credentials exist at|Could not decrypt the stored credentials at .* with SN_SDK_ENCRYPTION_KEY/,
        code: 'NEX_AUTH_STORE_UNAVAILABLE',
        remediation: () => `SN_SDK_KEY_SOURCE=env is set, but ${SDK_STORE} could not be read with SN_SDK_ENCRYPTION_KEY: ` +
            'the key is missing or is not the one the file was written with, or the file is damaged. Set it to the ' +
            'same key now-sdk uses. The lookup left the stored credentials unchanged.',
    },
    {
        pattern: /SN_SDK_ENCRYPTION_KEY must be a base64-encoded 32-byte key|No encryption key found in SN_SDK_ENCRYPTION_KEY|Unknown SN_SDK_KEY_SOURCE/,
        code: 'NEX_AUTH_STORE_UNAVAILABLE',
        remediation: () => 'The SDK key settings are invalid: SN_SDK_KEY_SOURCE must be "keyring" (the default) or "env", ' +
            'and with "env", SN_SDK_ENCRYPTION_KEY must be the base64-encoded 32-byte key the credentials were written with.',
    },
    {
        pattern: /Stored credentials were written in format version (.*?), but this version of now-sdk only supports up to version (\d+)\./,
        code: 'NEX_AUTH_STORE_UNAVAILABLE',
        // The SDK reports any version it cannot read this way, including a missing or
        // invalid one (NaN, 0). Only a higher version is a newer now-sdk's; the value
        // itself is file content, so it is never repeated.
        remediation: (_alias, [, found, supported]) => /^\d+$/.test(found) && Number(found) > Number(supported)
            ? `${SDK_STORE} was written by a newer now-sdk than the one bundled here. Upgrade this tool. ` +
              'The stored credentials were not modified.'
            : `${SDK_STORE} has no valid format version, so the file is most likely damaged. The lookup left it ` +
              'unchanged; do not delete it before checking whether another now-sdk or tool on this host still reads it.',
    },
];

/**
 * A file-system error from reading or writing a credential file: a directory this
 * process cannot write, a read-only mount, a full disk. The SDK raises these raw,
 * for example while migrating to credentials.enc or saving a rotated token.
 * Matched on the syscall too, so a socket error that shares a code is not one.
 */
const FS_STORE_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT']);
const FS_SYSCALLS = new Set(['open', 'read', 'write', 'rename', 'mkdir', 'mkdtemp', 'chmod', 'fchmod', 'unlink',
    'rmdir', 'stat', 'lstat', 'access', 'fsync', 'copyfile', 'utime']);
function fileSystemFailure(error: unknown): boolean {
    const value = error as { code?: unknown; syscall?: unknown } | undefined;
    return typeof value?.code === 'string' && FS_STORE_CODES.has(value.code) &&
        typeof value.syscall === 'string' && FS_SYSCALLS.has(value.syscall);
}

/**
 * The failure itself or the one it wraps. With SN_SDK_KEY_SOURCE=env, now-sdk reports
 * an unreadable credentials.enc as "Could not decrypt ... with SN_SDK_ENCRYPTION_KEY"
 * and keeps the EACCES only as the cause; that is not a key problem.
 */
function fileSystemFailureOrCause(error: unknown): boolean {
    return fileSystemFailure(error) || fileSystemFailure((error as { cause?: unknown } | undefined)?.cause);
}

/** sn-credstore errors carry a typed code and a remediation written for the operator. */
const CREDSTORE_TRANSIENT = new Set(['LOCK_TIMEOUT', 'CREDENTIAL_CONFLICT']);
const CREDSTORE_UNAVAILABLE = new Set(['STORE_UNAVAILABLE', 'STORE_DECRYPT_FAILED', 'STORE_CORRUPT',
    'PLAINTEXT_NOT_PERMITTED', 'READ_ONLY_STORE', 'CLOBBER_REFUSED', 'SHIM_PRECONDITION_FAILED']);

/**
 * Map an SDK or credential-store failure to a code a caller can act on. Never
 * includes the original message: it can carry instance paths or token fragments.
 */
function classifyLookupFailure(alias: string, error: unknown): SessionAuthError {
    const label = `Alias ${JSON.stringify(alias)}`;
    if (invalidGrant(error)) {
        return new SessionAuthError('NEX_AUTH_REAUTH_REQUIRED', 'OAuth renewal was rejected. Reauthenticate this alias using now-sdk-x auth --add <instance>.');
    }
    const typed = error as { code?: unknown; remediation?: unknown } | undefined;
    if (typeof typed?.code === 'string' && typeof typed.remediation === 'string') {
        if (CREDSTORE_TRANSIENT.has(typed.code)) return new SessionAuthError('NEX_AUTH_TEMPORARY', `${label}: ${typed.remediation}`);
        if (CREDSTORE_UNAVAILABLE.has(typed.code)) return new SessionAuthError('NEX_AUTH_STORE_UNAVAILABLE', `${label}: ${typed.remediation}`);
    }
    if (fileSystemFailureOrCause(error)) {
        // The path and message are not repeated: they can name another user's directory.
        return new SessionAuthError('NEX_AUTH_STORE_UNAVAILABLE', `${label}: the credential store could not be read ` +
            'or written here (a file-system permission, read-only or full-disk error). Check that this process can ' +
            `read and write it and its directory: ${SDK_STORE} for now-sdk's own store, or sn-credstore's store path when it is ` +
            'in use (`sn-credstore doctor`). Use a private directory: now-sdk restricts the one it writes to its owner.');
    }
    const message = error instanceof Error ? error.message : '';
    for (const known of SDK_FAILURES) {
        const match = known.pattern.exec(message);
        if (match === null) continue;
        // The not-found text names the alias itself; the others need the label.
        const remediation = known.remediation(alias, match);
        return new SessionAuthError(known.code, known.code === 'NEX_AUTH_ALIAS_NOT_FOUND' ? remediation : `${label}: ${remediation}`);
    }
    return new SessionAuthError('NEX_AUTH_TEMPORARY', `Credential lookup or renewal failed for alias ${JSON.stringify(alias)}. Check the backend and instance connectivity, then retry.`);
}

/**
 * The safe report of a failed SDK credential lookup, for a caller that calls
 * `getCredentials()` itself (for example to keep the SDK's CI-install
 * credentials, which `resolveSessionCredentials` refuses). Never repeats the SDK's
 * message: it can suggest `now-sdk auth --delete all`, or quote an invalid key
 * setting.
 */
export function classifyCredentialLookupFailure(alias: string, error: unknown): SessionAuthError {
    return error instanceof SessionAuthError ? error : classifyLookupFailure(alias, error);
}

/** Validate untyped credentials without including credential material in errors. */
export function sessionCredentials(value: unknown): SessionCredentials {
    if (value && typeof value === 'object') {
        const c = value as Partial<SessionCredentials> & Record<string, unknown>;
        if (typeof c.instanceUrl === 'string' &&
            ((c.type === 'oauth' && typeof c.access_token === 'string' &&
                typeof c.refresh_token === 'string' && typeof c.token_type === 'string' &&
                typeof c.expires_at === 'number' && Number.isFinite(c.expires_at)) ||
             (c.type === 'basic' && typeof c.username === 'string' && typeof c.password === 'string'))) {
            return c as SessionCredentials;
        }
    }
    throw new SessionAuthError('NEX_AUTH_INVALID', 'Expected stored SDK credentials. Check the selected alias and credential backend.');
}

/** Resolve an explicit alias. CLI/MCP activate native mode before the first lookup. */
export async function resolveSessionCredentials(alias: string): Promise<SessionCredentials> {
    if (!alias.trim()) throw new SessionAuthError('NEX_AUTH_INVALID', 'An explicit credential alias is required.');
    // SDK environment credentials override aliases; an alias-bound operation must not use them.
    if (process.env.SN_SDK_SESSION_TOKEN || process.env.SN_SDK_SESSION_BEARER_TOKEN ||
        process.env.SN_SDK_NODE_ENV === 'SN_SDK_CI_INSTALL') {
        throw new SessionAuthError('NEX_AUTH_INVALID', 'Unset SDK session/CI credential overrides before resolving a stored alias.');
    }
    const native = nativeEnabled();
    const key = (native ? 'native:' : 'sdk:') + alias;
    const existing = lookups.get(key);
    if (existing !== undefined) return existing;
    const lookup = (async (): Promise<SessionCredentials> => {
        try {
            const credentials = sessionCredentials(native ? await lookupNative(alias) : await getCredentials(alias));
            if (credentials.type === 'oauth' && credentials.expires_at <= Date.now() / 1000) {
                throw new SessionAuthError('NEX_AUTH_TEMPORARY', 'The credential provider returned an expired access token. Retry after checking instance connectivity.');
            }
            return credentials;
        } catch (error: unknown) {
            if (error instanceof SessionAuthError) {
                throw new SessionAuthError(error.code, `Alias ${JSON.stringify(alias)}: ${error.remediation}`);
            }
            if (native) {
                // Never include a token endpoint's body, cause or exception in CLI/MCP output.
                switch ((error as { code?: unknown })?.code) {
                case 'AUTH_ALIAS_NOT_FOUND':
                    throw new SessionAuthError('NEX_AUTH_ALIAS_NOT_FOUND',
                        'No native credential found for this alias. Check nex auth list or nex-mcp-auth list.');
                case 'AUTH_INVALID_GRANT':
                    throw new SessionAuthError('NEX_AUTH_REAUTH_REQUIRED',
                        'OAuth renewal was rejected. Sign in again using nex auth add or nex-mcp-auth add.');
                case 'AUTH_CONFIG_INVALID':
                    throw new SessionAuthError('NEX_AUTH_INVALID',
                        'Check the machine alias, HTTPS instance origin, client ID and client secret source.');
                case 'AUTH_TOKEN_REQUEST_FAILED':
                    throw new SessionAuthError('NEX_AUTH_TEMPORARY',
                        'The OAuth token request failed. Check the instance and OAuth application configuration.');
                }
            }
            throw classifyLookupFailure(alias, error);
        }
    })();
    lookups.set(key, lookup);
    try { return await lookup; }
    finally { if (lookups.get(key) === lookup) lookups.delete(key); }
}
