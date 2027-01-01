export type SlaConditionName = 'start' | 'pause' | 'resume' | 'stop' | 'cancel';

export interface SlaDefinitionSummary {
    sysId: string;
    name: string;
    table: string;
    active: boolean;
    type: string | null;
    target: string | null;
    durationType: string | null;
    duration: string | null;
    scheduleSource: string | null;
    schedule: string | null;
    scheduleSourceField: string | null;
    scope: string | null;
}

export interface SlaDefinitionDetail extends SlaDefinitionSummary {
    relativeDurationWorksOn: string | null;
    timezoneSource: string | null;
    timezone: string | null;
    retroactive: boolean | null;
    setStartTo: string | null;
    retroactivePause: boolean | null;
    startCondition: string | null;
    pauseCondition: string | null;
    whenToResume: string | null;
    resumeCondition: string | null;
    stopCondition: string | null;
    resetCondition: string | null;
    resetAction: string | null;
    cancelCondition: string | null;
    whenToCancel: string | null;
    conditionClass: string | null;
    flow: string | null;
    workflow: string | null;
}

export interface SlaTaskRef {
    sysId: string;
    number: string;
    table: string;
}

export interface TaskSlaRow {
    sysId: string;
    definition: { sysId: string; name: string | null } | null;
    stage: string | null;
    hasBreached: boolean | null;
    active: boolean;
    startTime: string | null;
    endTime: string | null;
    plannedEndTime: string | null;
    businessDuration: string | null;
    businessPercentage: string | null;
    businessTimeLeft: string | null;
}

/** Observed rows only. Absence is never evidence that attachment was impossible. */
export type SlaAttachment = 'active' | 'historical' | 'not_observed' | 'unknown';
export type SlaVerdictCode = 'attached' | 'historically_attached' | 'definition_inactive' | 'other_table'
    | 'no_start_condition' | 'start_no_match' | 'stop_matches' | 'cancel_matches' | 'should_attach' | 'indeterminate';
export type SlaReason = Exclude<SlaVerdictCode, 'indeterminate' | 'should_attach'> | 'matches_now'
    | 'custom_class' | 'change_dependent' | 'condition_error' | 'incomplete_evidence';
export type SlaNextCheck = 'inspect_task_sla' | 'review_definition' | 'review_task_history' | 'inspect_condition_class'
    | 'inspect_condition_errors' | 'verify_visibility_and_limits' | 'review_engine_processing';

export interface SlaWhyDefinition {
    sysId: string;
    name: string;
    table: string;
    active: boolean;
    conditionClass: string;
    conditions: Partial<Record<SlaConditionName, boolean | null>>;
    untestable: SlaConditionName[];
    errored: SlaConditionName[];
    taskSlas: TaskSlaRow[];
    attachment: SlaAttachment;
    /** should_attach describes only the current filter snapshot, not a past or future engine decision. */
    verdict: SlaVerdictCode;
    reason: SlaReason;
    nextCheck: SlaNextCheck;
}

export interface SlaWhyResult {
    task: SlaTaskRef;
    caseSensitive: boolean | null;
    definitions: SlaWhyDefinition[];
    /** Active task SLA rows observed across the task, including definitions outside the selected set. */
    attached: number;
    moreDefinitions: boolean;
    moreTaskSlas: boolean;
    visibilityNote?: string;
}
