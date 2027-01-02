export interface ImportSetRef {
    sys_id: string; number: string; table_name: string; state: string; mode: string; data_source: string; sys_created_on: string;
}

/** Row status only; intentionally excludes source payload and free-text comments. */
export interface ImportSetRowRecord {
    sys_id: string; sys_import_row: string; sys_import_state: string; sys_target_sys_id: string;
    sys_target_table: string; sys_transform_map: string; import_set_run: string; sys_row_error: string;
}

/** Raw Table API values; script bodies are absent unless explicitly requested. */
export interface ImportMapsResult {
    matchedBy: 'source_table' | 'name' | 'sys_id';
    maps: Array<TransformMapRef & {
        source_table: string;
        active: string;
        order: string;
        run_script: string;
        script?: string;
        entries: Array<{
            sys_id: string; map: string; source_field: string; target_field: string; coalesce: string;
            coalesce_empty_fields: string; use_source_script: string; choice_action: string; date_format: string;
            source_script?: string;
        }>;
        scripts: Array<{ sys_id: string; map: string; when: string; order: string; active: string; script?: string }>;
    }>;
}

/** Visible runs only. Errors are scoped to the newest run's set, not necessarily that run. */
export interface ImportRunsResult {
    target: { type: 'import_set' | 'data_source'; sys_id: string; name: string };
    source: { sys_id: string; name: string; type: string; format: string } | null;
    runs: Array<{
        sys_id: string; number: string; set: string; setNumber: string; sys_transform_map: string; state: string;
        total: string; processed: string; inserts: string; updates: string; ignored: string; skipped: string;
        errors: string; completed: string; run_time: string; sys_created_on: string;
    }>;
    hasMore: boolean;
    errorRows: null | {
        set: string;
        hasMore: boolean;
        rows: Array<{
            sys_id: string; sys_import_row: string; import_set_run: string; sys_row_error: string;
            detail: { code: string; message: string } | null;
        }>;
    };
}

/** A transform map visible to the current session. */
export interface TransformMapRef {
    sys_id: string;
    name: string;
    target_table: string;
}
