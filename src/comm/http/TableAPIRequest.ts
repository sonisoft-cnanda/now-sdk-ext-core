

import { IServiceNowInstance } from "../../sn/IServiceNowInstance";
import { ServiceNowInstance } from "../../sn/ServiceNowInstance";
import { HTTPRequest } from "./HTTPRequest";
import { IHttpResponse } from "./IHttpResponse";
import { SessionManager } from "./SessionManager";

export class TableAPIRequest{

    private _headers:object = {
        "Content-Type":"application/json",
        "Accept": "application/json"
    };

    private _apiBase = "/api/now/table/{table_name}";

    private _snInstance: IServiceNowInstance;
    public get snInstance(): IServiceNowInstance {
        return this._snInstance;
    }
    public set snInstance(value: IServiceNowInstance) {
        this._snInstance = value;
    }

    public constructor(instance:IServiceNowInstance){
        this.snInstance = instance;
    }

    public async get<T>(tableName:string, query:object, sensitive?: boolean): Promise<IHttpResponse<T>>{
       
        const uri:string = this.replaceVar(this._apiBase, {table_name:tableName});

        return await this._doRequest<T>(uri, "get", query, null, sensitive);
    }

    public async post<T>(tableName:string, query:object, body:object, sensitive?: boolean): Promise<IHttpResponse<T>>{
       
        const uri:string = this.replaceVar(this._apiBase, {table_name:tableName});

        return await this._doRequest<T>(uri, "post", query, body, sensitive);
    }

    public async put<T>(tableName:string, sysId:string, body:object, sensitive?: boolean): Promise<IHttpResponse<T>>{
       
        const uri:string = this.replaceVar(this._apiBase, {table_name:tableName}) + '/' + sysId;

        return await this._doRequest<T>(uri, "put", null, body, sensitive);
    }

    public async patch<T>(tableName:string, sysId:string, body:object, sensitive?: boolean): Promise<IHttpResponse<T>>{
       
        const uri:string = this.replaceVar(this._apiBase, {table_name:tableName}) + '/' + sysId;

        return await this._doRequest<T>(uri, "patch", null, body, sensitive);
    }

    /**
     * DELETE one record: `DELETE /api/now/table/{tableName}/{sysId}`, no query and no body.
     *
     * ServiceNow answers 204 with an empty body on success; any non-2xx is thrown by the
     * request layer as `Error during request. Status: <n> Body: <body>`. This method does
     * not verify that the row is gone: callers that need proof must read it back.
     *
     * @param tableName Table name, for example `sys_hub_flow`
     * @param sysId sys_id of the record to delete
     */
    public async delete<T>(tableName:string, sysId:string, sensitive?: boolean): Promise<IHttpResponse<T>>{
        if (!tableName || !sysId || tableName.trim().length === 0 || sysId.trim().length === 0) {
            throw new Error('Table name and sys_id are required for a delete');
        }
        const uri:string = this.replaceVar(this._apiBase, {table_name:tableName}) + '/' + encodeURIComponent(sysId);

        return await this._doRequest<T>(uri, "delete", null, null, sensitive);
    }

    private async _doRequest<T>(uri:string, httpMethod:string, query: object | null, bodyData:object | null, sensitive?: boolean) : Promise<IHttpResponse<T>>{
        const req = SessionManager.getInstance().getRequest(this.snInstance as ServiceNowInstance);
        const request:HTTPRequest = { path: uri, method: httpMethod, headers: this._headers, query: query, body: null, json: bodyData};
        if (sensitive) {
            request.sensitive = true;
        }
        return await req.executeRequest<T>(request);
    }


    private replaceVar(strBaseString:string, variables:object):string{
       let strNewString:string = strBaseString;
        for(const prop in variables){
            strNewString = strNewString.replace("{"+prop+"}", variables[prop] as string);
        }

        return strNewString;
    }
}