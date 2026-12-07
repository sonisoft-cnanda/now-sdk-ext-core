import { getCredentials } from '@servicenow/sdk-cli/dist/auth/index.js';
import type { Creds } from '@servicenow/sdk-cli-core/dist/auth/index.js';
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

/** Set by @sonisoft/sn-credstore once its shim owns the SDK's credential storage. */
const CREDSTORE_ACTIVE_ENV_VAR = 'NOW_SDK_KEYCHAIN_PATCHED';
const credstoreActive = (): boolean => process.env[CREDSTORE_ACTIVE_ENV_VAR] === '1';

/** Where the SDK 4.14+ keeps its credentials when sn-credstore is not in use. */
const SDK_STORE = '~/.now-sdk/credentials.enc (or SN_SDK_CREDENTIALS_DIR)';
const HEADLESS_HINT = 'For headless use, import the credentials once from a desktop session with ' +
    '`sn-credstore import --from now-sdk` and run with sn-credstore (nex --cred-store, or SN_CRED_STORE_ENABLE=1 for the MCP server).';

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
const SDK_FAILURES: ReadonlyArray<{
    pattern: RegExp;
    code: 'NEX_AUTH_ALIAS_NOT_FOUND' | 'NEX_AUTH_STORE_UNAVAILABLE';
    remediation: (alias: string) => string;
}> = [
    {
        pattern: /Could not find stored credentials for alias/,
        code: 'NEX_AUTH_ALIAS_NOT_FOUND',
        remediation: alias => credstoreActive()
            ? `No stored credentials for alias ${JSON.stringify(alias)} in the sn-credstore store this process uses. Check with ` +
              '`sn-credstore list`; import aliases added with now-sdk via `sn-credstore import --from now-sdk` ' +
              '(now-sdk 4.14+) or `--from keyring` (4.13 and older), or add it with ' +
              `\`now-sdk-x auth --add <instance> --alias ${aliasArg(alias)}\`.`
            // Ambiguous without the shim: the SDK's legacy keyring read swallows a
            // locked-keyring error and reports the store empty, exactly like a missing alias.
            : `No stored credentials for alias ${JSON.stringify(alias)} in the SDK credential store. If the alias was ` +
              'stored by now-sdk 4.13 or older and this session cannot unlock the OS keyring (SSH, systemd, CI, a ' +
              'locked wallet), the SDK reports it as missing: run from a session where the keyring unlocks. ' +
              `Otherwise add it with \`now-sdk auth --add <instance> --alias ${aliasArg(alias)}\`. now-sdk 4.14+ ` +
              `keeps credentials in ${SDK_STORE} and stops reading the OS keyring once that file exists, so an alias ` +
              'added later by now-sdk 4.13 or older is not visible here: add it again with now-sdk 4.14 or newer.',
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
            `and SN_SDK_ENCRYPTION_KEY for this process. ${HEADLESS_HINT}`,
    },
    {
        // A lookup reaches this from the SDK's first-run migration: it read the pre-4.14
        // keyring copy, wrote credentials.enc, failed to save the new key, and removed
        // the file again. Nothing was read wrongly, and the keyring copy is untouched.
        pattern: /Could not write the credential encryption key to the OS keyring/,
        code: 'NEX_AUTH_STORE_UNAVAILABLE',
        remediation: () => 'now-sdk 4.14+ could not save its encryption key to the OS keyring while moving the ' +
            `credentials into ${SDK_STORE}, so it moved nothing; the credentials stored by the older now-sdk are ` +
            'still in the OS keyring. Run once from a session where the keyring is writable, or set ' +
            'SN_SDK_KEY_SOURCE=env with a base64-encoded 32-byte SN_SDK_ENCRYPTION_KEY. For headless use, import ' +
            'them once from a desktop session with `sn-credstore import --from keyring` and run with sn-credstore ' +
            '(nex --cred-store, or SN_CRED_STORE_ENABLE=1 for the MCP server).',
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
        pattern: /Stored credentials were written in format version \d+/,
        code: 'NEX_AUTH_STORE_UNAVAILABLE',
        remediation: () => `${SDK_STORE} was written by a newer now-sdk than the one bundled here. Upgrade this tool. ` +
            'The stored credentials were not modified.',
    },
];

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
    const message = error instanceof Error ? error.message : '';
    const known = SDK_FAILURES.find(failure => failure.pattern.test(message));
    if (known) {
        // The not-found text names the alias itself; the others need the label.
        const remediation = known.remediation(alias);
        return new SessionAuthError(known.code, known.code === 'NEX_AUTH_ALIAS_NOT_FOUND' ? remediation : `${label}: ${remediation}`);
    }
    return new SessionAuthError('NEX_AUTH_TEMPORARY', `Credential lookup or renewal failed for alias ${JSON.stringify(alias)}. Check the backend and instance connectivity, then retry.`);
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

/** Resolve an explicit alias through the SDK's existing refresh and persistence path. */
export async function resolveSessionCredentials(alias: string): Promise<SessionCredentials> {
    if (!alias.trim()) throw new SessionAuthError('NEX_AUTH_INVALID', 'An explicit credential alias is required.');
    // SDK environment credentials override aliases; an alias-bound operation must not use them.
    if (process.env.SN_SDK_SESSION_TOKEN || process.env.SN_SDK_SESSION_BEARER_TOKEN ||
        process.env.SN_SDK_NODE_ENV === 'SN_SDK_CI_INSTALL') {
        throw new SessionAuthError('NEX_AUTH_INVALID', 'Unset SDK session/CI credential overrides before resolving a stored alias.');
    }
    const existing = lookups.get(alias);
    if (existing !== undefined) return existing;
    const lookup = (async (): Promise<SessionCredentials> => {
        try {
            const credentials = sessionCredentials(await getCredentials(alias));
            if (credentials.type === 'oauth' && credentials.expires_at <= Date.now() / 1000) {
                throw new SessionAuthError('NEX_AUTH_TEMPORARY', 'The SDK returned an expired access token. Retry after checking instance connectivity.');
            }
            return credentials;
        } catch (error: unknown) {
            if (error instanceof SessionAuthError) {
                throw new SessionAuthError(error.code, `Alias ${JSON.stringify(alias)}: ${error.remediation}`);
            }
            throw classifyLookupFailure(alias, error);
        }
    })();
    lookups.set(alias, lookup);
    try { return await lookup; }
    finally { if (lookups.get(alias) === lookup) lookups.delete(alias); }
}
