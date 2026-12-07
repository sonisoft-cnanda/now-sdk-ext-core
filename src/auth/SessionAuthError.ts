/** Authentication failures safe to expose across CLI, MCP, and browser runners. */
export class SessionAuthError extends Error {
    constructor(
        public readonly code: 'NEX_AUTH_REAUTH_REQUIRED' | 'NEX_AUTH_TEMPORARY' |
            'NEX_SESSION_EXPIRED' | 'NEX_AUTH_INVALID' | 'NEX_AUTH_ORIGIN_CHANGED' |
            /** The alias is not in the credential store this process reads. Retrying will not help. */
            'NEX_AUTH_ALIAS_NOT_FOUND' |
            /** The credential store exists but cannot be read or written here. The credentials are intact. */
            'NEX_AUTH_STORE_UNAVAILABLE',
        public readonly remediation: string,
    ) {
        super(remediation);
        this.name = 'SessionAuthError';
    }
}
