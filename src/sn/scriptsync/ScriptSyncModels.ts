export interface ScriptTypeConfig {
    table: string;
    label: string;
    nameField: string;
    scriptField: string;
    extension: string;
}

export const SCRIPT_TYPES: Record<string, ScriptTypeConfig> = {
    sys_script_include: { table: 'sys_script_include', label: 'Script Include', nameField: 'name', scriptField: 'script', extension: '.js' },
    sys_script: { table: 'sys_script', label: 'Business Rule', nameField: 'name', scriptField: 'script', extension: '.js' },
    sys_ui_script: { table: 'sys_ui_script', label: 'UI Script', nameField: 'name', scriptField: 'script', extension: '.js' },
    sys_ui_action: { table: 'sys_ui_action', label: 'UI Action', nameField: 'name', scriptField: 'script', extension: '.js' },
    sys_script_client: { table: 'sys_script_client', label: 'Client Script', nameField: 'name', scriptField: 'script', extension: '.js' },
};

export interface SyncScriptOptions {
    scriptName: string;
    scriptType: string;
    filePath: string;
    direction?: 'push' | 'pull';
    /**
     * The record's sys_id. Names it exactly, where a name may not: two business rules on different tables can
     * share one. When given, the record is found by it, and its name must be `scriptName`: with
     * another name nothing is read into the file or written to the record. An empty `scriptName` is not compared.
     */
    sysId?: string;
}

/** One of several records that share a name, with what tells them apart. */
export interface ScriptMatch {
    sysId: string;
    /** The table the record is for, where its type has one: a business rule's `collection`, a client script's `table`. */
    table?: string;
    /** Application scope, as the instance returned it. */
    scope?: string;
    active?: boolean;
    updatedOn?: string;
}

export interface SyncResult {
    scriptName: string;
    scriptType: string;
    filePath: string;
    direction: 'push' | 'pull';
    success: boolean;
    sysId?: string;
    message: string;
    error?: string;
    /**
     * Set when more than one record has the name: nothing was read or written, and these are the candidates
     * (the first few that were found). Run again with the `sysId` of the one meant.
     */
    matches?: ScriptMatch[];
    timestamp: string;
}

export interface SyncAllOptions {
    directory: string;
    scriptTypes?: string[];
}

export interface SyncAllResult {
    directory: string;
    scriptTypes: string[];
    totalFiles: number;
    synced: number;
    failed: number;
    scripts: SyncResult[];
    timestamp: string;
}

export interface ParsedFileName {
    isValid: boolean;
    scriptName?: string;
    scriptType?: string;
}

export interface ScriptRecord {
    sys_id: string;
    name: string;
    script: string;
    [key: string]: unknown;
}

export interface ScriptRecordResponse {
    result: ScriptRecord;
}

export interface ScriptRecordListResponse {
    result: ScriptRecord[];
}
