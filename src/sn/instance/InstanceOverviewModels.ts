import type { TableWarning } from '../table/TableModels';

/** The signed-in user, and what they may do. */
export interface InstanceUser {
    sysId: string;
    userName: string;
    name: string;
    /** Active roles, granted and inherited, by name, sorted. Absent when the roles could not be read. */
    roles?: string[];
}

/** The instance's release, from its system properties. Each is absent when the instance did not return it. */
export interface InstanceVersion {
    /** Release family: `Xanadu`, `Yokohama`. */
    family?: string;
    /** The build, as `glide.war` names it. */
    build?: string;
    buildTag?: string;
    buildDate?: string;
}

/** The application that new work is created in. */
export interface InstanceApplication {
    sysId: string;
    name: string;
    /** Scope name: `global`, or `x_acme_app`. */
    scope: string;
}

/** The update set that captures changes. */
export interface InstanceUpdateSet {
    sysId: string;
    name: string;
    /** `in progress`, `complete`, `ignore`. Absent when the record could not be read. */
    state?: string;
    /** True for the Default update set of its application: changes captured there are not meant to move. */
    isDefault?: boolean;
}

/** An application developed on this instance (sys_app). */
export interface InstanceCustomApplication {
    sysId: string;
    name: string;
    scope: string;
    version?: string;
}

export interface InstanceOverviewOptions {
    /** How many custom applications to list. Default 25, at most 200. */
    applications?: number;
}

/**
 * Where a caller is and what it is working in: the instance, the user, the release, the current application and
 * update set, and the applications developed here. A part that could not be read is absent and has a warning;
 * it is never an empty value.
 */
export interface InstanceOverviewResult {
    instance: { alias?: string; url?: string };
    user?: InstanceUser;
    version?: InstanceVersion;
    application?: InstanceApplication;
    updateSet?: InstanceUpdateSet;
    /** `count` is exact unless `truncated`; `listed` holds the first by name. */
    customApplications?: { count: number; listed: InstanceCustomApplication[]; truncated: boolean };
    status: 'complete' | 'partial';
    warnings: TableWarning[];
}
