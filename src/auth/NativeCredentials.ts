import type { SessionCredentials } from './CredentialProvider';
import { SessionAuthError } from './SessionAuthError';

type OAuth = Extract<SessionCredentials, {type: 'oauth'}>;
const clientGrant = Symbol.for('@sonisoft/sn-credstore.client-grant');

// A process-local choice. An inherited environment variable must not silently
// change how an unrelated library consumer selects credentials.
const native = Symbol.for('@sonisoft/now-sdk-ext-core.native-credentials');
const state = globalThis as Record<symbol, unknown>;

export function enableNativeCredentials(): void {
    state[native] = true;
}

export function nativeEnabled(): boolean {
    return state[native] === true;
}

interface NativeStore {
    resolveCredential?: (alias: string) => Promise<SessionCredentials>;
    invalidateClientToken?: (credential: OAuth) => void;
}

// Core is also installed without optional dependencies. Keep SDK-only
// embedders working and never fall through to the SDK on a native failure.
let store: NativeStore | undefined;
export async function lookupNative(alias: string): Promise<SessionCredentials> {
    try {
        const specifier = '@sonisoft/sn-credstore';
        store ??= await import(specifier) as NativeStore;
    } catch {
        throw unavailable();
    }
    if (typeof store.resolveCredential !== 'function') throw unavailable();
    const credential = await store.resolveCredential(alias);
    // An older native resolver can return an unmarked machine token. Never use
    // that token to open a user session. Stored user OAuth grants have a refresh token.
    if (credential?.type === 'oauth' && credential.refresh_token === '' && !isClientGrant(credential)) {
        throw unavailable();
    }
    return credential;
}

function unavailable(): SessionAuthError {
    return new SessionAuthError('NEX_AUTH_STORE_UNAVAILABLE',
        'This installation lacks native credential support. Update the CLI or MCP package with its dependencies.');
}

/** Only the native store marks machine grants. A user may supply a standalone access token. */
export function isClientGrant(value: SessionCredentials): value is OAuth & {[clientGrant]: true} {
    return value?.type === 'oauth' && Object.getOwnPropertyDescriptor(value, clientGrant)?.value === true;
}

export function invalidateGrant(value: OAuth): void {
    store?.invalidateClientToken?.(value);
}
