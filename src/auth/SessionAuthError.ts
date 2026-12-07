/** Authentication failures safe to expose across CLI, MCP, and browser runners. */
export class SessionAuthError extends Error {
    constructor(
        public readonly code: 'NEX_AUTH_REAUTH_REQUIRED' | 'NEX_AUTH_TEMPORARY' |
            'NEX_SESSION_EXPIRED' | 'NEX_AUTH_INVALID' | 'NEX_AUTH_ORIGIN_CHANGED' |
            /**
             * The alias is not in the credential store this process read. Retrying the
             * same lookup will not help — unless the store is the OS keyring of a
             * pre-4.14 now-sdk and this session could not unlock it, which the SDK
             * reports the same way.
             */
            'NEX_AUTH_ALIAS_NOT_FOUND' |
            /**
             * The credential store cannot be read or written here. The lookup did not
             * modify it; whether its contents are sound is not known.
             */
            'NEX_AUTH_STORE_UNAVAILABLE',
        public readonly remediation: string,
    ) {
        super(remediation);
        this.name = 'SessionAuthError';
    }
}
