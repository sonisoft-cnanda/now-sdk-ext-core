import { isPolicyRefusal } from '../../policy/PolicyRefusal';
import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { ServiceNowRequest } from "../../comm/http/ServiceNowRequest";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { totalOf } from "../internal/ListTotal";
import {
    TableSchemaOptions,
    FieldSchema,
    TableSchema,
    FieldExplanation,
    ValidationIssue,
    CatalogValidationResult,
    SysDbObjectRecord,
    SysDbObjectResponse,
    SysDictionaryRecord,
    SysDictionaryResponse,
    SysChoiceRecord,
    CatalogItemOptionRecord,
    CatalogUIPolicyRecord
} from './SchemaModels';

/**
 * SchemaDiscovery provides operations for discovering ServiceNow table schemas,
 * explaining fields, and validating catalog configurations.
 */
export class SchemaDiscovery {
    private static readonly SYS_DB_OBJECT_TABLE = 'sys_db_object';
    private static readonly SYS_DICTIONARY_TABLE = 'sys_dictionary';
    private static readonly SYS_CHOICE_TABLE = 'sys_choice';
    private static readonly ITEM_OPTION_NEW_TABLE = 'item_option_new';
    private static readonly CATALOG_UI_POLICY_TABLE = 'catalog_ui_policy';
    private static readonly CATALOG_ITEM_TABLE = 'sc_cat_item';
    private static readonly PAGE_SIZE = 500;
    private static readonly PAGE_LIMIT = 20;

    private _logger: Logger = new Logger("SchemaDiscovery");
    private _req: ServiceNowRequest;
    private _tableAPI: TableAPIRequest;
    private _instance: ServiceNowInstance;

    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
        this._req = new ServiceNowRequest(instance);
        this._tableAPI = new TableAPIRequest(instance);
    }

    /**
     * Discover the schema for a ServiceNow table.
     * Queries sys_db_object for table info and sys_dictionary for field definitions.
     * Optionally includes choice tables, relationships, UI policies, and business rules.
     *
     * @param tableName The name of the table to discover
     * @param options Optional flags to include additional information
     * @returns TableSchema with all discovered information
     * @throws Error if tableName is empty or the table is not found
     */
    public async discoverTableSchema(tableName: string, options: TableSchemaOptions = {}): Promise<TableSchema> {
        if (!tableName || tableName.trim().length === 0) {
            throw new Error('Table name is required');
        }

        this._logger.info(`Discovering schema for table: ${tableName}`);

        // Query sys_db_object for the table record
        // super_class is a reference: without the dot-walk it arrives as {link, value}, and the value is a sys_id.
        const tableQuery: Record<string, string | number> = {
            sysparm_query: `name=${tableName}`,
            sysparm_fields: 'sys_id,name,label,super_class,super_class.name',
            sysparm_limit: 1
        };

        const tableResp: IHttpResponse<SysDbObjectResponse> = await this._tableAPI.get<SysDbObjectResponse>(
            SchemaDiscovery.SYS_DB_OBJECT_TABLE,
            tableQuery
        );

        if (!tableResp || tableResp.status !== 200 || !tableResp.bodyObject?.result || tableResp.bodyObject.result.length === 0) {
            throw new Error(`Table '${tableName}' not found in sys_db_object`);
        }

        const tableRecord = tableResp.bodyObject.result[0];

        // Field definitions, read to the end. A failed read is an error: it used to give a table with no columns.
        const warnings: string[] = [];
        const dictRecords = await this._readAll<SysDictionaryRecord>(SchemaDiscovery.SYS_DICTIONARY_TABLE, `name=${tableName}^elementISNOTEMPTY`,
            `the columns of ${tableName}`, warnings, true);

        // Build field schemas
        const fields: FieldSchema[] = dictRecords.map((record: SysDictionaryRecord) => {
            const internalType = typeof record.internal_type === 'object' && record.internal_type !== null
                ? (record.internal_type as { value: string }).value || ''
                : (record.internal_type || '') as string;

            const referenceTable = typeof record.reference === 'object' && record.reference !== null
                ? (record.reference as { value: string }).value || undefined
                : (record.reference || undefined) as string | undefined;

            return {
                name: record.element,
                label: record.column_label || record.element,
                internalType: internalType,
                maxLength: parseInt(record.max_length || '0', 10),
                mandatory: record.mandatory === 'true',
                readOnly: record.read_only === 'true',
                referenceTable: referenceTable,
                defaultValue: record.default_value || undefined
            };
        });

        // The parent table by name. The reference itself is the fallback for a response without the dot-walked field.
        let superClass: string | undefined = tableRecord['super_class.name'] || undefined;
        if (!superClass && tableRecord.super_class) {
            superClass = typeof tableRecord.super_class === 'object' && tableRecord.super_class !== null
                ? (tableRecord.super_class as { display_value?: string; value: string }).display_value || (tableRecord.super_class as { value: string }).value
                : tableRecord.super_class as string;
        }

        const schema: TableSchema = {
            table: tableName,
            label: tableRecord.label || tableName,
            superClass,
            fields
        };

        // Optionally include choice tables
        if (options.includeChoiceTables) {
            schema.choiceTables = await this._getChoicesForTable(tableName, options.language ?? 'en', warnings);
        }

        // Optionally include relationships
        if (options.includeRelationships) {
            schema.relationships = this._extractRelationships(fields);
        }

        // Optionally include UI policies
        if (options.includeUIPolicies) {
            schema.uiPolicies = await this._getUIPoliciesForTable(tableName, warnings);
        }

        // Optionally include business rules
        if (options.includeBusinessRules) {
            schema.businessRules = await this._getBusinessRulesForTable(tableName, warnings);
        }

        if (warnings.length) schema.warnings = warnings;
        this._logger.info(`Discovered schema for ${tableName}: ${fields.length} fields`);
        return schema;
    }

    /**
     * Explain a specific field on a table.
     * Queries sys_dictionary for the field definition and sys_choice for available choices.
     *
     * @param tableName The table containing the field
     * @param fieldName The field name to explain
     * @returns Detailed FieldExplanation
     * @throws Error if tableName or fieldName is empty, or the field is not found
     */
    public async explainField(tableName: string, fieldName: string): Promise<FieldExplanation> {
        if (!tableName || tableName.trim().length === 0) {
            throw new Error('Table name is required');
        }
        if (!fieldName || fieldName.trim().length === 0) {
            throw new Error('Field name is required');
        }

        this._logger.info(`Explaining field: ${tableName}.${fieldName}`);

        // Query sys_dictionary for the specific field
        const dictQuery: Record<string, string | number> = {
            sysparm_query: `name=${tableName}^element=${fieldName}`,
            sysparm_limit: 1
        };

        const dictResp: IHttpResponse<SysDictionaryResponse> = await this._tableAPI.get<SysDictionaryResponse>(
            SchemaDiscovery.SYS_DICTIONARY_TABLE,
            dictQuery
        );

        if (!dictResp || dictResp.status !== 200 || !dictResp.bodyObject?.result || dictResp.bodyObject.result.length === 0) {
            throw new Error(`Field '${fieldName}' not found on table '${tableName}'`);
        }

        const record = dictResp.bodyObject.result[0];

        const internalType = typeof record.internal_type === 'object' && record.internal_type !== null
            ? (record.internal_type as { value: string }).value || ''
            : (record.internal_type || '') as string;

        const referenceTable = typeof record.reference === 'object' && record.reference !== null
            ? (record.reference as { value: string }).value || undefined
            : (record.reference || undefined) as string | undefined;

        // Read as the table's lists are: active, one language, in list order, without the platform's marker rows.
        const warnings: string[] = [];
        const listed = await this._getChoicesForTable(tableName, 'en', warnings, fieldName);
        for (const warning of warnings) this._logger.warn(warning);
        const choices = listed.find(entry => entry.field === fieldName)?.choices;

        // A column's help text is kept with its label, in sys_documentation (hint: the tooltip; help: the longer
        // text). It was read from the dictionary record, where it is not, so it was always empty.
        let help: string | undefined;
        try {
            const docResp = await this._tableAPI.get<{ result: Array<{ hint?: string; help?: string; language?: string }> }>('sys_documentation', {
                sysparm_query: `name=${tableName}^element=${fieldName}^language=en`,
                sysparm_fields: 'hint,help,language',
                sysparm_limit: 1
            });
            const doc = docResp?.status === 200 ? docResp.bodyObject?.result?.[0] : undefined;
            help = doc?.help || doc?.hint || undefined;
        } catch (error) {
            this._logger.debug('The help text of the field could not be read.', { status: (error as { status?: number }).status });
        }

        this._logger.info(`Explained field: ${tableName}.${fieldName}`);

        return {
            field: fieldName,
            table: tableName,
            label: record.column_label || fieldName,
            type: internalType,
            maxLength: parseInt(record.max_length || '0', 10),
            mandatory: record.mandatory === 'true',
            readOnly: record.read_only === 'true',
            comments: record.comments || undefined,
            help: help ?? (record.help || undefined),
            referenceTable,
            choices
        };
    }

    /**
     * Validate a catalog item configuration.
     * Checks variables (item_option_new) and UI policies (catalog_ui_policy) for integrity issues.
     *
     * @param catalogItemSysId The sys_id of the catalog item to validate
     * @returns Validation result with issues, warnings, and errors
     * @throws Error if catalogItemSysId is empty
     */
    public async validateCatalogConfiguration(catalogItemSysId: string): Promise<CatalogValidationResult> {
        if (!catalogItemSysId || catalogItemSysId.trim().length === 0) {
            throw new Error('Catalog item sys_id is required');
        }

        this._logger.info(`Validating catalog configuration for: ${catalogItemSysId}`);

        const issues: ValidationIssue[] = [];

        // The item has to exist. A sys_id that names nothing has no variables and no policies, and that used to be
        // reported as valid. The value also goes into two queries, so it has to be an identifier.
        if (!/^[A-Za-z0-9_]{1,32}$/.test(catalogItemSysId)) {
            throw new Error(`"${catalogItemSysId}" is not a sys_id`);
        }
        const itemResp: IHttpResponse<{ result: Array<{ sys_id: string }> }> = await this._tableAPI.get<{ result: Array<{ sys_id: string }> }>(
            SchemaDiscovery.CATALOG_ITEM_TABLE, { sysparm_query: `sys_id=${catalogItemSysId}`, sysparm_fields: 'sys_id', sysparm_limit: 1 });
        if (!itemResp || itemResp.status !== 200 || !Array.isArray(itemResp.bodyObject?.result)) {
            throw new Error(`Could not read catalog item ${catalogItemSysId} (${SchemaDiscovery.CATALOG_ITEM_TABLE}, HTTP ${itemResp?.status ?? 'no response'}).`);
        }
        if (!itemResp.bodyObject.result.some(row => row.sys_id === catalogItemSysId)) {
            throw new Error(`No catalog item with sys_id ${catalogItemSysId}.`);
        }

        // A validation that could not read what it validates cannot say "valid": both reads throw when they fail.
        const cut: string[] = [];
        const variables = await this._readAll<CatalogItemOptionRecord>(SchemaDiscovery.ITEM_OPTION_NEW_TABLE, `cat_item=${catalogItemSysId}`,
            'the variables of the catalog item', cut, true);

        // Validate variables
        const variableNames = new Set<string>();
        for (const variable of variables) {
            // Check for missing name
            if (!variable.name || variable.name.trim().length === 0) {
                issues.push({
                    severity: 'error',
                    component: 'variable',
                    sys_id: variable.sys_id,
                    issue: 'Variable has no name',
                    fix: 'Set a unique variable name'
                });
            } else {
                // Check for duplicate names
                if (variableNames.has(variable.name)) {
                    issues.push({
                        severity: 'error',
                        component: 'variable',
                        sys_id: variable.sys_id,
                        issue: `Duplicate variable name: ${variable.name}`,
                        fix: 'Rename the variable to be unique within the catalog item'
                    });
                }
                variableNames.add(variable.name);
            }

            // Check for missing question text
            if (!variable.question_text || variable.question_text.trim().length === 0) {
                issues.push({
                    severity: 'warning',
                    component: 'variable',
                    sys_id: variable.sys_id,
                    issue: `Variable '${variable.name || 'unnamed'}' has no question text`,
                    fix: 'Add a descriptive question text for the variable'
                });
            }

            // Check for inactive mandatory variables
            if (variable.mandatory === 'true' && variable.active === 'false') {
                issues.push({
                    severity: 'warning',
                    component: 'variable',
                    sys_id: variable.sys_id,
                    issue: `Mandatory variable '${variable.name || 'unnamed'}' is inactive`,
                    fix: 'Either activate the variable or remove the mandatory flag'
                });
            }
        }

        const policies = await this._readAll<CatalogUIPolicyRecord>(SchemaDiscovery.CATALOG_UI_POLICY_TABLE, `catalog_item=${catalogItemSysId}`,
            'the UI policies of the catalog item', cut, true);
        if (cut.length) throw new Error(cut.join(' '));

        // Validate UI policies
        for (const policy of policies) {
            if (!policy.short_description || policy.short_description.trim().length === 0) {
                issues.push({
                    severity: 'warning',
                    component: 'ui_policy',
                    sys_id: policy.sys_id,
                    issue: 'UI policy has no short description',
                    fix: 'Add a descriptive short description to the UI policy'
                });
            }
        }

        const errorCount = issues.filter(i => i.severity === 'error').length;
        const warningCount = issues.filter(i => i.severity === 'warning').length;

        this._logger.info(`Validation complete: ${errorCount} errors, ${warningCount} warnings`);

        return {
            valid: errorCount === 0,
            issues,
            warnings: warningCount,
            errors: errorCount
        };
    }

    /**
     * Get choice values for all fields on a table, or for one of them.
     * @private
     */
    private async _getChoicesForTable(tableName: string, language: string, warnings: string[], fieldName?: string): Promise<Array<{ field: string; choices: Array<{ label: string; value: string }> }>> {
        // Active choices of one language, in list order. Every language and every inactive value used to come
        // back mixed and unmarked, cut at 1000 rows. `!=true` and not `=false`: a choice whose inactive flag was
        // never set is active.
        if (!/^[A-Za-z]{2,3}(?:[_-][A-Za-z0-9]{2,8})?$/.test(language)) throw new Error(`"${language}" is not a language code`);
        const rows = await this._readAll<SysChoiceRecord>(SchemaDiscovery.SYS_CHOICE_TABLE, `name=${tableName}${fieldName ? `^element=${fieldName}` : ''}^inactive!=true^language=${language}`,
            `the choices of ${tableName}`, warnings, false, 'element,sequence,sys_id');

        // Group choices by field
        const fieldChoices = new Map<string, Array<{ label: string; value: string }>>();
        for (const choice of rows) {
            // The platform's own marker row, not a value a record can hold.
            if (choice.value === 'NULL_OVERRIDE') continue;
            if (!fieldChoices.has(choice.element)) {
                fieldChoices.set(choice.element, []);
            }
            fieldChoices.get(choice.element)!.push({
                label: choice.label,
                value: choice.value
            });
        }

        return Array.from(fieldChoices.entries()).map(([field, choices]) => ({
            field,
            choices
        }));
    }

    /**
     * Extract relationship information from field schemas (reference fields).
     * @private
     */
    private _extractRelationships(fields: FieldSchema[]): Array<{ name: string; type: string; relatedTable: string }> {
        return fields
            .filter(f => f.referenceTable)
            .map(f => ({
                name: f.name,
                type: 'reference',
                relatedTable: f.referenceTable!
            }));
    }

    /**
     * Get UI policies for a table.
     * @private
     */
    private async _getUIPoliciesForTable(tableName: string, warnings: string[]): Promise<Array<{ sys_id: string; short_description: string; active: boolean }>> {
        const rows = await this._readAll<{ sys_id: string; short_description?: string; active?: string }>('sys_ui_policy', `table=${tableName}`,
            `the UI policies of ${tableName}`, warnings, false);

        return rows.map(policy => ({
            sys_id: policy.sys_id,
            short_description: policy.short_description || '',
            active: policy.active === 'true'
        }));
    }

    /**
     * Get business rules for a table.
     * @private
     */
    private async _getBusinessRulesForTable(tableName: string, warnings: string[]): Promise<Array<{ sys_id: string; name: string; when: string; active: boolean }>> {
        const rows = await this._readAll<{ sys_id: string; name?: string; when?: string; active?: string }>('sys_script', `collection=${tableName}`,
            `the business rules of ${tableName}`, warnings, false);

        return rows.map(rule => ({
            sys_id: rule.sys_id,
            name: rule.name || '',
            when: rule.when || '',
            active: rule.active === 'true'
        }));
    }

    /**
     * A read whose failure is an answer. The request layer throws for every status that is not 2xx, so a 403 on an
     * optional part ended the whole call: the warning for it could not appear. A refusal by policy, a lost session
     * (401) and a failure without a status (no connection) are not answers about this table, and are thrown.
     */
    private async _answered<T>(table: string, params: Record<string, string | number>, essential = false): Promise<IHttpResponse<{ result: T[] }>> {
        try {
            return await this._tableAPI.get<{ result: T[] }>(table, params);
        } catch (error) {
            const status = isPolicyRefusal(error) ? undefined : /\bstatus:? (\d{3})\b/i.exec((error as Error)?.message ?? '')?.[1];
            // Of a part that cannot be done without, the instance's own message is what the caller needs.
            if (!status || status === '401' || essential) throw error;
            return { status: Number(status) } as IHttpResponse<{ result: T[] }>;
        }
    }

    /**
     * Every row of a query, a page at a time, in a fixed order.
     *
     * These reads used to be one request with a limit of 500 or 1000 and no order: a longer list was cut with
     * nothing to say so, and a response that was not a 200 became an empty list, so "none" and "could not be
     * read" looked the same. Now a read that fails throws when `essential`, and otherwise leaves a warning; a
     * list longer than PAGE_LIMIT pages leaves a warning with the number read. One more row is asked for to know
     * that: a list of exactly that many is complete.
     */
    private async _readAll<T>(table: string, query: string, what: string, warnings: string[], essential: boolean, orderBy = 'sys_id'): Promise<T[]> {
        const rows: T[] = [];
        const order = orderBy.split(',').map(field => `^ORDERBY${field}`).join('');
        for (let page = 0; page < SchemaDiscovery.PAGE_LIMIT; page++) {
            const response: IHttpResponse<{ result: T[] }> = await this._answered<T>(table, {
                sysparm_query: `${query}${order}`,
                sysparm_limit: SchemaDiscovery.PAGE_SIZE,
                sysparm_offset: page * SchemaDiscovery.PAGE_SIZE
            }, essential);
            if (!response || response.status !== 200 || !Array.isArray(response.bodyObject?.result)) {
                const message = `Could not read ${what} (${table}, HTTP ${response?.status ?? 'no response'}).`;
                if (essential) throw new Error(message);
                warnings.push(`${message} ${rows.length ? `${rows.length} were read before the failure.` : 'None are listed: that does not mean there are none.'}`);
                return rows;
            }
            rows.push(...response.bodyObject.result);
            // By the number of matches, not by a short page: rows this user may not read are left out after the limit.
            const total = totalOf(response.headers);
            if (total === undefined ? response.bodyObject.result.length < SchemaDiscovery.PAGE_SIZE : (page + 1) * SchemaDiscovery.PAGE_SIZE >= total) return rows;
        }
        const next: IHttpResponse<{ result: T[] }> = await this._answered<T>(table, {
            sysparm_query: `${query}${order}`,
            sysparm_limit: 1,
            sysparm_offset: SchemaDiscovery.PAGE_LIMIT * SchemaDiscovery.PAGE_SIZE
        });
        const known = next?.status === 200 && Array.isArray(next.bodyObject?.result);
        // The total also counts a next row this user may not read, which the list leaves out.
        if (known && next.bodyObject.result.length === 0 && (totalOf(next.headers) ?? 0) <= SchemaDiscovery.PAGE_LIMIT * SchemaDiscovery.PAGE_SIZE) return rows;
        warnings.push(`Only the first ${rows.length} of ${what} were read (${table}); ${known ? 'there are more' : 'whether there are more could not be read'}.`);
        return rows;
    }
}
