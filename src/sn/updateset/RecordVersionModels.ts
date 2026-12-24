import type { PayloadRecordChange } from "./UpdatePayload";

/** The customization record versions belong to. */
export interface VersionedRecord {
    /** Its own class. */
    table: string;
    sysId: string;
    /** `sys_update_name`, the key of its versions. */
    updateName: string;
    label: string;
}

/** One version of a record. */
export interface RecordVersion {
    /** 1 is the newest; 0 when it is not among the newest 200. */
    number: number;
    sysId: string;
    /** `current` for the one in use. */
    state: string;
    action: string;
    /** Where it came from: an update set, a system upgrade (`sys_upgrade_history`) or an application. */
    source: { table: string; sysId: string; name: string };
    application: string;
    /** sys_id of the version this one restored. */
    revertedFrom: string | null;
    /** UTC. */
    createdOn: string;
    createdBy: string;
}

/** One capture of the record in an update set. */
export interface RecordCapture {
    /** `sys_update_xml` sys_id. */
    sysId: string;
    updateSet: { sysId: string; name: string; state: string };
    action: string;
    /** UTC. */
    updatedOn: string;
    updatedBy: string;
}

/** Result of `RecordVersionManager.listVersions`. */
export interface RecordVersionsResult {
    record: VersionedRecord;
    /** Newest first. */
    versions: RecordVersion[];
    hasMore: boolean;
    /** Newest first, up to 20. */
    captures: RecordCapture[];
    /** What an empty list does and does not say. */
    notes: string[];
}

/** Result of `RecordVersionManager.compareVersion`. */
export interface VersionComparison {
    record: VersionedRecord;
    version: RecordVersion;
    current: RecordVersion;
    /** From that version to the current one. Values are raw and can hold secrets. */
    changes: PayloadRecordChange[];
}

/** What to read back after a revert. */
export interface RevertCheck {
    table: string;
    sysId: string;
    /** The revert removes this record. */
    gone?: true;
    fields?: Record<string, string>;
}

/** What reverting a record would change. */
export interface RevertPlan {
    record: VersionedRecord;
    /** The record's sys_id afterwards. Another one for a layout, which is made anew with each save. */
    restoredSysId: string;
    /** The version in use now. */
    from: RecordVersion;
    /** The version to go back to. */
    to: RecordVersion;
    /** From the version in use to the target. Values are raw and can hold secrets. */
    changes: PayloadRecordChange[];
    /** Fields of the record itself that would change. */
    changedFields: string[];
    /** Fields whose live value is not the one of the version in use: something changed them without a version. The revert overwrites them. */
    drift: string[];
    checks: RevertCheck[];
    /** What the plan does not know. */
    notes: string[];
}

/** A revert that is proven by reading the record and its versions back. */
export interface RevertResult {
    reverted: true;
    /** With the sys_id it has now. */
    record: VersionedRecord;
    from: RecordVersion;
    to: RecordVersion;
    changedFields: string[];
    /** sys_id of the version the revert made. */
    newVersion: string;
    /** `table.field` of values you may not read, so they could not be checked. */
    unverified: string[];
    /** The script run, recorded for rollback. */
    executionId: string | null;
}
