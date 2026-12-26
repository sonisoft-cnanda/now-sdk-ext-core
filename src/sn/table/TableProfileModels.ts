import type { BehaviorCategory, BehaviorReference } from '../behavior/BehaviorModels';
import type { TableAcl, TableAclRolesRead, TableWildcardAccess } from './TableAccessModels';
import type { TableFormResult } from './TableFormModels';
import type { EffectiveColumn, TableIdentity, TableWarning } from './TableModels';

/** A kind of thing configured on a table. */
export type TableFacetId = 'columns' | BehaviorCategory | 'acls' | 'form';

/**
 * Where a kind of thing takes effect. `server`: on every write or read of the record, whatever made it (a form,
 * the REST or SOAP API, an import, a script). `form`: only when a person works in a form or list in the browser;
 * an API call or an import never meets it. `n/a`: it is structure, not behaviour.
 */
export type TableFacetRuns = 'server' | 'form' | 'n/a';

/** One line of the index: how many of a kind exist for the table, and where they are defined. */
export interface TableFacet {
    id: TableFacetId;
    title: string;
    runs: TableFacetRuns;
    /**
     * `complete`: `total` is the number that exist. `partial`: some were read; `reason` says what is missing.
     * `unavailable`: nothing could be read, `total` is absent, and `reason` says why. Never read an unavailable
     * facet as zero.
     */
    status: 'complete' | 'partial' | 'unavailable';
    total?: number;
    /** True when more exist than were read; `total` is then a lower bound. */
    atLeast?: boolean;
    /** How many are defined on each table, the table itself first. `global` appears as a table. */
    byTable: Array<{ table: string; count: number; inherited: boolean }>;
    /**
     * A few facts about the kind as a whole: mandatory columns, field-level ACLs, the form's view. For business
     * rules and UI actions when global items are not listed: `globalNotListed`, how many exist on `global`, and for
     * business rules `globalWithOperation`, how many of those have insert, update, delete or query set (the rest
     * only define functions for other scripts to call).
     */
    summary?: Record<string, number | string | string[]>;
    reason?: string;
}

/** A business rule, policy, script, action, flow or workflow on the table, reduced to what decides its effect. */
export interface TableBehaviorSummary {
    category: BehaviorCategory;
    name: string;
    /** The table it is defined on; `global` for one that applies to every table. */
    table: string;
    inherited: boolean;
    active: boolean;
    /** What `getBehaviorDetails` takes to return its scripts and full definition. */
    reference: BehaviorReference;
    /**
     * Per category, as stored on the instance:
     * - business_rules: `when`, `order`, `operations`, `condition`, `scriptCondition`, `aborts`
     * - data_policies: `conditions`, `reverseIfFalse`, `enforceUi`, `applyImportSet`, `applySoap`, `fields`
     * - ui_policies: `conditions`, `onLoad`, `reverseIfFalse`, `view`, `global`, `runScripts`, `fields`
     * - client_scripts: `type`, `field`, `uiType`, `view`, `global`
     * - ui_actions: `actionName`, `condition`, `client`, `form`, `list`
     * - flows: `trigger`, `condition`, `on`
     * - workflows: `condition`
     * - state_models: `stateField`
     * A policy's `fields` holds `{field, mandatory, readOnly, visible}` with the stored `true`, `false` or `ignore`.
     */
    summary: Record<string, unknown>;
}

export interface TableProfileOptions {
    /** The kinds to read. Default: every kind. A kind left out is absent from the result, not zero. */
    facets?: TableFacetId[];
    /** Form view by name. Default: the Default view. */
    view?: string;
    /** Language of labels and choices. Default `en`. */
    language?: string;
    /** Choice lists up to this length come with their values. Default 12. */
    inlineChoices?: number;
    /**
     * Also list the business rules and UI actions defined on the `global` table. Default false: they are counted,
     * in the facet's `summary`, and not listed. They apply to every table, so they say little about this one, and
     * an out-of-box instance has about as many global business rules as incident and task have between them.
     */
    includeGlobal?: boolean;
    /** Also return inactive rules, policies, scripts and access controls. Default false. */
    includeInactive?: boolean;
    /** Count the table's records. Default true. One request; needs read access to the table's data. */
    records?: boolean;
}

/**
 * Everything configured on a table: an index of every kind of thing, and the things themselves at summary depth.
 * Script bodies are never included; a `reference` names what to ask the detail readers for.
 */
export interface TableProfileResult {
    table: TableIdentity;
    /** How many records the table holds. Absent when not asked for or not readable (see `warnings`). */
    records?: number;
    /** The index, in a fixed order: columns, then what runs on the server, then what runs only in a form. */
    facets: TableFacet[];
    columns?: EffectiveColumn[];
    behavior?: TableBehaviorSummary[];
    acls?: TableAcl[];
    /** The rules named `*` and `*.*`, which are for every table, and which operations they decide for this one. */
    wildcardAcls?: TableWildcardAccess;
    /**
     * Whether the roles of `acls` and `wildcardAcls` were all read. Unless it is `complete`, an access control with no
     * roles listed is not known to have none.
     */
    aclRolesRead?: TableAclRolesRead;
    /** sys_ids of roles an ACL requires that this session may not read by name; such a role is in `roles` by sys_id. */
    hiddenRoles?: string[];
    form?: TableFormResult;
    /** When this was read, ISO 8601. Nothing here is cached. */
    asOf: string;
    /** `partial` when any facet is partial or unavailable, or any warning was raised. */
    status: 'complete' | 'partial';
    warnings: TableWarning[];
}
