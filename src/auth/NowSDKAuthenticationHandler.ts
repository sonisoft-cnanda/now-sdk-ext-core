import { IRequestHandler } from '../comm/http/IRequestHandler';
import { Logger } from '../util/Logger';
import { IAuthenticationHandler } from './IAuthenticationHandler';
import { ICookieStore } from '../comm/http/ICookieStore';
import { ServiceNowInstance } from '../sn/ServiceNowInstance';
import { getUserSession } from '@servicenow/sdk-cli-core/dist/auth/index.js';
import type { UserSession } from '@servicenow/sdk-cli-core/dist/auth/index.js';
import { sessionCredentials, SessionCredentials } from './CredentialProvider';
import { invalidateGrant, isClientGrant } from './NativeCredentials';
import { SessionAuthError } from './SessionAuthError';
import { elevateSession, RoleElevationError } from './SessionElevation';
import { assertImpersonationOpen, ImpersonationError, impersonateSession } from './SessionImpersonation';

/** Ask the provider for a newer token this long before the current one expires. */
const RENEW_BEFORE_SECONDS = 15 * 60;

export class NowSDKAuthenticationHandler implements IAuthenticationHandler {
    private _requestHandler: IRequestHandler;
    private _isLoggedIn = false;
    private _session: UserSession | undefined;
    private _credentials: SessionCredentials | undefined;
    private _origin: string | undefined;
    private _pending: Promise<void> | undefined;
    private _pinned = false;
    private _logger = new Logger('NowSDKAuthenticationHandler');

    constructor(private readonly _instance: ServiceNowInstance) {}

    public async doLogin(): Promise<UserSession> {
        return this.ensureSession(true);
    }

    public async ensureSession(force = false): Promise<UserSession> {
        await this.ensureTransport(force);
        if (!this._session) {
            throw new SessionAuthError('NEX_AUTH_INVALID', 'This operation requires a user session. Client credentials are REST-only.');
        }
        return this._session;
    }

    public rejectTransport(auth: unknown): void {
        const credential = this._credentials;
        // A new transport wrapper may still carry the same cached grant.
        if (isClientGrant(credential) && auth && typeof auth === 'object' &&
            'type' in auth && auth.type === 'oauth' &&
            'instanceUrl' in auth && auth.instanceUrl === this._origin &&
            'access_token' in auth && auth.access_token === credential.access_token) {
            invalidateGrant(credential);
            this._isLoggedIn = false;
        }
    }

    public async ensureTransport(force = false): Promise<void> {
        if (this._pending !== undefined) return this._pending;
        const credentials = this._credentials;
        const due = credentials?.type === 'oauth' &&
            credentials.expires_at - Date.now() / 1000 <= RENEW_BEFORE_SECONDS;
        if (!force && this._isLoggedIn && !due) return;
        if (this._pinned && this._session) {
            if (!force && credentials?.type === 'oauth' && credentials.expires_at > Date.now() / 1000) {
                return;
            }
            throw new SessionAuthError('NEX_SESSION_EXPIRED', 'A stateful session expired. Restart the workflow at a safe boundary; it was not replayed.');
        }
        const pending = this.login(!force && this._isLoggedIn);
        this._pending = pending;
        try { return await pending; }
        finally { if (this._pending === pending) this._pending = undefined; }
    }

    /**
     * @param renewing The session works and its token is only close to expiry. Providers return that token until it
     *                 expires; logging in again with it would start a new server session for every request, and lose
     *                 what is tied to the current one: CSRF tokens, the current update set, a running transaction.
     */
    private async login(renewing: boolean): Promise<void> {
        try {
            if (this._instance.impersonate) assertImpersonationOpen(this._instance);
            const provider = this._instance.credentialProvider;
            const credentials = sessionCredentials(provider
                ? await provider()
                : this._instance.credential);
            const origin = new URL(credentials.instanceUrl).origin;
            const expectedOrigin = this._origin ?? new URL(
                sessionCredentials(this._instance.credential ?? credentials).instanceUrl,
            ).origin;
            if (origin !== expectedOrigin) {
                throw new SessionAuthError('NEX_AUTH_ORIGIN_CHANGED', 'The alias now resolves to another instance. Create a new connection explicitly.');
            }
            if (credentials.type === 'oauth' && credentials.expires_at <= Date.now() / 1000) {
                throw new SessionAuthError('NEX_SESSION_EXPIRED', 'Access token expired. Supply an alias-bound credentialProvider to enable automatic SDK renewal.');
            }
            const previous = this._credentials ?? this._instance.credential as SessionCredentials | undefined;
            if (previous && isClientGrant(previous) !== isClientGrant(credentials)) {
                throw new SessionAuthError('NEX_AUTH_INVALID', 'Authentication mode changed. Create a new connection explicitly.');
            }
            if (renewing && credentials.type === 'oauth' && this._credentials?.type === 'oauth' &&
                credentials.access_token === this._credentials.access_token) {
                this._credentials = credentials;
                return;
            }
            if (isClientGrant(credentials)) {
                if (this._instance.elevatedRoles?.length || this._instance.impersonate || !origin.startsWith('https://') ||
                    credentials.token_type.toLowerCase() !== 'bearer' || !credentials.access_token) {
                    throw new SessionAuthError('NEX_AUTH_INVALID', 'Client credentials require HTTPS and a bearer token and cannot elevate a user session.');
                }
                // Supply the transport only the fields it needs. Never mint or expose UI cookies.
                const bearer = { type: 'oauth', instanceUrl: origin, token_type: 'Bearer', access_token: credentials.access_token };
                this._requestHandler.setSession(bearer, this._instance);
                this._credentials = credentials;
                this._origin = origin;
                this._isLoggedIn = true;
                return;
            }
            const value: unknown = await getUserSession(credentials);
            if (!value || typeof value !== 'object' || !('cookie' in value) || !value.cookie) {
                throw new SessionAuthError('NEX_AUTH_TEMPORARY', 'The SDK did not create a session. Check connectivity and retry.');
            }
            const session = value as UserSession;
            // Elevation lives in the server session, so a renewed session must elevate again.
            const roles = this._instance.elevatedRoles ?? [];
            if (roles.length) {
                await elevateSession(session, roles);
                this._logger.info(`Session elevated to ${roles.join(', ')}`);
            }
            if (this._instance.impersonate) {
                await impersonateSession(session, this._instance, this._instance.impersonate);
                // A new login would silently be the own user again: an expired session has to fail instead.
                this._pinned = true;
            }
            this._requestHandler.setSession(session, this._instance);
            this._session = session;
            this._credentials = credentials;
            this._origin = origin;
            this._isLoggedIn = true;
        } catch (error: unknown) {
            this._isLoggedIn = false;
            if (error instanceof SessionAuthError || error instanceof RoleElevationError || error instanceof ImpersonationError) throw error;
            throw new SessionAuthError('NEX_AUTH_TEMPORARY', 'Session renewal failed. Check credential storage and instance connectivity, then retry.');
        }
    }

    public pinSession(): void { this._pinned = true; }
    public getRequestHandler(): IRequestHandler { return this._requestHandler; }
    public setRequestHandler(handler: IRequestHandler): void { this._requestHandler = handler; }
    public isLoggedIn(): boolean { return this._isLoggedIn; }
    public setLoggedIn(value: boolean): void { this._isLoggedIn = value; }
    public getToken(): string { return this._session?.userToken ?? ''; }
    public getCookies(): ICookieStore { return this._session?.cookie; }
    public getSession(): UserSession | undefined { return this._session; }
}
