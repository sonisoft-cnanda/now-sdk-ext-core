
import { IServiceNowInstance } from "../../sn/IServiceNowInstance";
import { ServiceNowInstance } from "../../sn/ServiceNowInstance";
import { HTTPRequest } from "./HTTPRequest";
import { IHttpResponse } from "./IHttpResponse";
import { ServiceNowRequest } from "./ServiceNowRequest";
import { PROCESSFLOW_API_BASE } from "../../constants/ServiceNow";
import { Requirement } from "../../policy/PolicyTypes";

/**
 * HTTP wrapper for the ServiceNow ProcessFlow REST API (`/api/now/processflow/`).
 *
 * Provides typed GET, POST, PUT and DELETE methods with path interpolation for
 * operations such as retrieving flow definitions, testing flows, creating flow
 * shells and flow versions, and other Flow Designer REST interactions.
 *
 * POST and PUT accept an optional `requires` declaration that is copied onto the
 * request for the permission gate (`policy/internal/Classify.ts`). Leave it unset
 * for a write; set it only where the verb would classify the call wrongly.
 *
 * Usage:
 * ```ts
 * const pfr = new ProcessFlowRequest(instance);
 * const def = await pfr.get<FlowDefResponse>('flow/{flow_sys_id}', { flow_sys_id: id }, queryParams);
 * const res = await pfr.post<TestResponse>('flow/{flow_sys_id}/test', { flow_sys_id: id }, queryParams, body);
 * ```
 *
 * Note: The `as ServiceNowInstance` cast in `_doRequest` mirrors the pattern
 * used by TableAPIRequest. The root fix (accepting IServiceNowInstance in
 * ServiceNowRequest's constructor) is a broader refactor tracked separately.
 */
export class ProcessFlowRequest {

    private _headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Accept": "application/json"
    };

    private _snInstance: IServiceNowInstance;

    public constructor(instance: IServiceNowInstance) {
        this._snInstance = instance;
    }

    /**
     * GET a resource from the processflow API.
     * @param pathTemplate Path template relative to /api/now/processflow/ (e.g. "flow/{flow_sys_id}")
     * @param pathVars Variables to interpolate into the path template
     * @param query Optional query parameters
     * @param sensitive When true, a failure logs only method and path, not the payload
     */
    public async get<T>(pathTemplate: string, pathVars: Record<string, string>, query?: Record<string, string>, sensitive?: boolean): Promise<IHttpResponse<T>> {
        const uri = this._buildUri(pathTemplate, pathVars);
        return this._doRequest<T>(uri, "get", query ?? null, null, undefined, sensitive);
    }

    /**
     * POST to a resource on the processflow API.
     * @param pathTemplate Path template relative to /api/now/processflow/ (e.g. "flow/{flow_sys_id}/test")
     * @param pathVars Variables to interpolate into the path template
     * @param query Optional query parameters
     * @param body JSON body to send
     * @param requires Optional permission declaration for the gate; unset means the verb default (write)
     * @param sensitive When true, a failure logs only method and path, not the payload
     */
    public async post<T>(pathTemplate: string, pathVars: Record<string, string>, query?: Record<string, string>, body?: object, requires?: Requirement, sensitive?: boolean): Promise<IHttpResponse<T>> {
        const uri = this._buildUri(pathTemplate, pathVars);
        return this._doRequest<T>(uri, "post", query ?? null, body ?? null, requires, sensitive);
    }

    /**
     * PUT to a resource on the processflow API. Same shape as {@link post}.
     * @param pathTemplate Path template relative to /api/now/processflow/
     * @param pathVars Variables to interpolate into the path template
     * @param query Optional query parameters
     * @param body JSON body to send
     * @param requires Optional permission declaration for the gate; unset means the verb default (write)
     * @param sensitive When true, a failure logs only method and path, not the payload
     */
    public async put<T>(pathTemplate: string, pathVars: Record<string, string>, query?: Record<string, string>, body?: object, requires?: Requirement, sensitive?: boolean): Promise<IHttpResponse<T>> {
        const uri = this._buildUri(pathTemplate, pathVars);
        return this._doRequest<T>(uri, "put", query ?? null, body ?? null, requires, sensitive);
    }

    /**
     * DELETE a resource on the processflow API. Sends no body; classified as a write.
     * @param pathTemplate Path template relative to /api/now/processflow/
     * @param pathVars Variables to interpolate into the path template
     * @param query Optional query parameters
     * @param sensitive When true, a failure logs only method and path, not the payload
     */
    public async delete<T>(pathTemplate: string, pathVars: Record<string, string>, query?: Record<string, string>, sensitive?: boolean): Promise<IHttpResponse<T>> {
        const uri = this._buildUri(pathTemplate, pathVars);
        return this._doRequest<T>(uri, "delete", query ?? null, null, undefined, sensitive);
    }

    private _doRequest<T>(uri: string, httpMethod: string, query: Record<string, string> | null, bodyData: object | null, requires?: Requirement, sensitive?: boolean): Promise<IHttpResponse<T>> {
        const req: ServiceNowRequest = new ServiceNowRequest(this._snInstance as ServiceNowInstance);
        const request: HTTPRequest = { path: uri, method: httpMethod, headers: this._headers, query: query, body: null, json: bodyData };
        if (requires) {
            request.requires = requires;
        }
        if (sensitive) {
            request.sensitive = true;
        }
        return req.executeRequest<T>(request);
    }

    private _buildUri(pathTemplate: string, pathVars: Record<string, string>): string {
        let path = pathTemplate;
        for (const [key, value] of Object.entries(pathVars)) {
            path = path.replaceAll(`{${key}}`, encodeURIComponent(value));
        }
        return `${PROCESSFLOW_API_BASE}/${path}`;
    }
}
