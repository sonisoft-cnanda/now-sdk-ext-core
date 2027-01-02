import { describe, it, expect } from '@jest/globals';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';

/**
 * Regression guard for the public API surface.
 *
 * The defect this exists for: `ScriptTracer` was exported while `AMBClient` —
 * required by its constructor — was not, so no consumer could construct one
 * through the package's public API. `MessageClientBuilder.createClient()` was
 * unreachable as a factory too, and README.md documented an import that could
 * not compile.
 *
 * WHY THIS INSPECTS dist/ RATHER THAN IMPORTING THE BARREL
 * -------------------------------------------------------
 * Importing `src/index` pulls in `sn/amb/AMBClient` -> `MessageClient` ->
 * `cometd`, which is `"type": "module"` and which jest cannot load under this
 * config ("SyntaxError: Unexpected token 'export'"). That is why the existing
 * test/unit/amb/AMBClient.test.ts inspects source text instead of importing.
 *
 * The original defect was a *missing export* — a compile-time failure — so
 * `dist/index.d.ts` is the right thing to check: it is the actual published
 * contract, and whatever it exports is what a consumer can import.
 *
 * Symbols are resolved with the TypeScript compiler API rather than by grepping
 * the .d.ts text. Text matching is not good enough here: an earlier version of
 * this test passed while `AMBClient` was NOT exported, because the name still
 * appeared inside ScriptTracer's constructor signature — and it also reported a
 * false failure by matching a doc comment that tsc had emitted into the .d.ts.
 *
 * CI builds before running unit tests, so dist/ is present. Locally it may not
 * be, in which case these skip loudly rather than passing silently.
 */
// `npm test` runs jest with --experimental-vm-modules, so this file executes as
// real ESM where __dirname does not exist. Same pattern as test/unit/amb/AMBClient.test.ts.
const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(here, '../../dist');
const barrel = path.join(distDir, 'index.d.ts');
const hasBuild = fs.existsSync(barrel);

if (!hasBuild) {
    console.warn(
        '[PublicApi.test] dist/index.d.ts not found — run `npm run build` first. ' +
            'Public API assertions skipped.',
    );
}

/** Names actually exported by the built barrel, per the TypeScript checker. */
function exportedNames(): string[] {
    const program = ts.createProgram([barrel], { declaration: true });
    const source = program.getSourceFile(barrel);
    if (!source) throw new Error(`could not load ${barrel}`);
    const checker = program.getTypeChecker();
    const moduleSymbol = checker.getSymbolAtLocation(source);
    if (!moduleSymbol) throw new Error(`${barrel} is not a module`);
    return checker.getExportsOfModule(moduleSymbol).map((s) => s.getName());
}

(hasBuild ? describe : describe.skip)('public API surface (dist/index.d.ts)', () => {
    it.each(['diagnostic-consumer.mts', 'schema-diagnostics.mts'])('compiles %s against the built SDK in strict mode', (file) => {
        const fixture = path.join(here, 'fixtures', file);
        const program = ts.createProgram([fixture], {
            module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022,
            noEmit: true, strict: true, skipLibCheck: true, types: []
        });
        expect(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
    });

    it('exports the import set preflight and map reference', () => {
        expect(exportedNames()).toEqual(expect.arrayContaining(['ImportSetManager', 'TransformMapRef', 'ImportMapsResult', 'ImportRunsResult', 'ImportSetRef', 'ImportSetRowRecord']));
    });

    it('exports metadata contracts but keeps the shared form seam internal', () => {
        const names = exportedNames();
        for (const name of ['MetadataFormWriter', 'MetadataScopeRef', 'MetadataWriteOptions', 'MetadataDeleteOptions',
            'MetadataWriteResult', 'CaptureReport', 'MetadataScopeError', 'MetadataVerificationError']) expect(names).toContain(name);
        for (const name of ['createFormTransport', 'FormTransportSnapshot', 'FormTransportLoadOptions', 'FormTransportSubmitOptions',
            'FormTransportResult', 'MetadataReader', 'comparePreferences', 'preferenceValue']) expect(names).not.toContain(name);
    });

    it('exports the NSE-15 lifecycle and layout contracts and keeps their helpers internal', () => {
        const names = exportedNames();
        for (const name of ['WorkingSetManager', 'WorkingSetError', 'WorkingSet', 'UpdateSetSummary', 'UseUpdateSetResult', 'RestoreWorkingSetResult',
            'MoveCaptureResult', 'FormLayoutWriter', 'FormLayout', 'FormLayoutWriteResult', 'StoreCustomizationOptions', 'CustomizationInventoryReport',
            'MetadataErrorDetail', 'ListLayoutWriter', 'ListLayout', 'ListLayoutWriteOptions', 'ListLayoutWriteResult',
            'ColumnWriter', 'ColumnWriteOptions', 'ColumnWriteResult', 'ColumnRemoveOptions', 'ColumnRemoveResult', 'ColumnRemovalLeftovers', 'ChoiceWriter', 'Choice', 'ChoiceColumn', 'ChoiceSetRef', 'ChoiceList',
            'ChoiceListOptions', 'ChoiceWriteOptions', 'ChoiceRemoveOptions', 'ChoiceWriteResult']) expect(names).toContain(name);
        for (const name of ['updateName', 'updateNameFields', 'parseSlushbucketPage', 'parseSectionChoices', 'joinLayoutValues',
            'resolveScope', 'customizationEvidence', 'columnName', 'ancestry', 'SCHEMA_TABLES', 'requirePlatformDelete', 'capturedChoices',
            'accessControlWriters']) expect(names).not.toContain(name);
    });

    it('exports update set export and its typed contracts', () => {
        const names = exportedNames();
        for (const name of ['UpdateSetExporter', 'UpdateSetExportError', 'UpdateSetExportOptions', 'UpdateSetExportResult',
            'ExportedUpdateSet', 'UpdateSetExportErrorCode', 'UpdateSetExportErrorDetail']) expect(names).toContain(name);
    });

    it('exports table behavior discovery and its typed contracts', () => {
        const names = exportedNames();
        for (const name of ['TableBehaviorDiscovery', 'BEHAVIOR_CATEGORIES', 'TableBehaviorOptions', 'TableBehaviorResult', 'BehaviorReference', 'BehaviorDetailsResult']) expect(names).toContain(name);
    });

    it('exports the table hierarchy reader and its contracts, and keeps its reader internal', () => {
        const names = exportedNames();
        for (const name of ['TableHierarchy', 'TableIdentity', 'TableRef', 'TableAccess', 'TableDisplayField', 'TableWarning', 'TableReadError', 'isTableReadError']) expect(names).toContain(name);
        for (const name of ['EffectiveSchema', 'EffectiveSchemaResult', 'EffectiveSchemaOptions', 'EffectiveColumn', 'ColumnChoices', 'ColumnDefault']) expect(names).toContain(name);
        for (const name of ['TableAccessControls', 'TableAccessResult', 'TableAcl', 'TableForm', 'TableFormResult', 'TableFormSection', 'TableFormElement']) expect(names).toContain(name);
        for (const name of ['TableProfile', 'TableProfileResult', 'TableProfileOptions', 'TableFacet', 'TableFacetId', 'TableBehaviorSummary']) expect(names).toContain(name);
        expect(names).not.toContain('TableReader');
    });

    it('exports schema diagnostics and their contracts but keeps the readers and helpers internal', () => {
        const names = exportedNames();
        for (const name of ['SchemaDiagnostics', 'ColumnDiagnostic', 'KeysDiagnostic', 'SchemaEvidence']) expect(names).toContain(name);
        for (const name of ['explainColumn', 'inspectKeys', 'identifier', 'stored', 'storedFlag', 'verifiedHierarchy',
            'suggestionTiers', 'observeCell', 'ReadCoverage']) expect(names).not.toContain(name);
    });

    it('exports the query field check, paging and record files, which the CLI and the MCP server import', () => {
        const names = exportedNames();
        for (const name of ['checkQueryFields', 'checkFields', 'queryFieldReader', 'queryFields', 'conditions', 'fieldList', 'nearestColumn']) expect(names).toContain(name);
        for (const name of ['RecordPages', 'RecordPageError', 'RecordFile', 'RecordFileError', 'RECORD_FILE_FORMATS', 'recordFileFormat', 'checkRecordFile', 'exportRecords', 'pageOf', 'recordWindowCoverage', 'RecordWindowCoverage', 'RecordTraversal', 'inStableOrder', 'pagesBySysId', 'queryAfter']) expect(names).toContain(name);
        for (const name of ['TableMatch', 'TableSearchResult', 'BUSINESS_RULE_WHEN', 'ScriptMatch']) expect(names).toContain(name);
        for (const name of ['hiddenRows', 'exactMatches', 'totalOf']) expect(names).not.toContain(name);
    });

    it('exports the text renderer of a table profile', () => {
        const names = exportedNames();
        for (const name of ['TableProfileText', 'TableProfileWording', 'TableProfileTextOptions', 'TableProfileNext', 'PLAIN_WORDING', 'TABLE_PROFILE_TEXT_BYTES']) expect(names).toContain(name);
    });

    it('exports the instance overview', () => {
        const names = exportedNames();
        for (const name of ['InstanceOverview', 'InstanceOverviewResult', 'InstanceOverviewOptions', 'InstanceUser', 'InstanceUpdateSet']) expect(names).toContain(name);
    });

    it('exports the AMB types needed to construct a ScriptTracer', () => {
        const names = exportedNames();
        for (const name of ['AMBClient', 'MessageClientBuilder', 'Channel', 'ChannelListener']) {
            expect(names).toContain(name);
        }
    });

    it('exports ScriptTracer alongside the type its constructor requires', () => {
        // Exporting one without the other is the exact shape of the original bug.
        const names = exportedNames();
        expect(names).toContain('ScriptTracer');
        expect(names).toContain('AMBClient');
    });

    it('still exports AuthenticatedWebSocket, which 3.9.0 published', () => {
        // Verified against the published 3.9.0 dist/index.d.ts — removing it
        // would break the existing public contract.
        expect(exportedNames()).toContain('AuthenticatedWebSocket');
    });

    it('exports StaleInstanceError so callers can identify a cross-instance refusal', () => {
        // The guard is only useful if consumers can distinguish it from a generic
        // failure — retrying is the right response to this error and the wrong
        // response to most others.
        const names = exportedNames();
        expect(names).toContain('StaleInstanceError');
        expect(names).toContain('isStaleInstanceError');
    });

    it('exports the progress callback surface for long-running operations', () => {
        // Consumers cannot pass onProgress to installStoreApplicationAndWait or
        // waitForTestSuiteCompletion without the type, and cannot build their own
        // dedupe without the emitter.
        const names = exportedNames();
        expect(names).toContain('createProgressEmitter');
        expect(names).toContain('OperationProgress');
        expect(names).toContain('OperationProgressCallback');
    });

    it('exports the cluster transaction manager and its supported contract', () => {
        const names = exportedNames();
        for (const name of [
            'ClusterTransactionManager',
            'ClusterTransaction',
            'GetTransactionsOptions',
            'KillTransactionOptions',
            'KillTransactionResult',
        ]) {
            expect(names).toContain(name);
        }
    });

    it('exports the flow debugger and its types', () => {
        const names = exportedNames();
        for (const name of ['FlowDebugger', 'FlowDebugError', 'FlowDebugCommand', 'FlowDebugState', 'FlowDebugStepRef',
            'FlowDebugStepInfo', 'FlowDebugLocation', 'FlowDebugBreakpoint', 'FlowDebugValue', 'FlowDebugStepData',
            'FlowDebugSnapshot', 'FlowDebugStartOptions', 'FlowDebugSession', 'FlowDebugWaitOptions', 'FlowDebugCancelResult',
            'FlowDebugRunToOptions', 'FlowDebugRunToResult', 'FlowDebugSessionSummary', 'FlowDebugListOptions',
            'FlowDebugErrorCode', 'FlowDebugErrorDetail']) expect(names).toContain(name);
    });

    it('exports store application repair and its types', () => {
        const names = exportedNames();
        for (const name of ['StoreAppRepairError', 'StoreAppRepairErrorDetail', 'StoreAppRepairErrorCode', 'StoreAppRepairOptions',
            'StoreAppRepairTarget', 'StoreAppRepairEndpoint', 'StoreAppRepairStart', 'StoreAppRepairCounts', 'StoreAppRepairSkippedFile',
            'StoreAppRepairHistory', 'StoreAppRepairResult', 'STORE_APP_REPAIR_SKIPPED_LIMIT']) expect(names).toContain(name);
    });

    it('exports role elevation and access control management', () => {
        const names = exportedNames();
        for (const name of ['ELEVATE_ROLE_PATH', 'RoleElevationError', 'RoleElevationErrorCode', 'ElevationStatus', 'ElevatableRole',
            'elevateSession', 'readElevation', 'normalizeRoles', 'parseElevation', 'RoleElevation', 'AclManager', 'AclError', 'AclErrorCode',
            'AclRecord', 'AclRole', 'AclListOptions', 'AclWriteTarget', 'AclCreateOptions', 'AclUpdateOptions', 'AclDeleteOptions',
            'AclWriteResult']) expect(names).toContain(name);
    });

    it('exports the flow design-time definition contract', () => {
        // getFlowArtifactDefinition/getActionDefinition are unusable from a typed
        // consumer without their result and option types — the same shape of gap
        // this file exists for.
        const names = exportedNames();
        for (const name of [
            'FlowManager',
            'FlowDefinitionOptions',
            'FlowDesignArtifactType',
            'FlowDefinitionFailureReason',
            'FlowArtifactDefinitionResult',
            'FlowArtifactSummary',
            'ActionDefinitionResult',
            'ActionDefinitionSummary',
            'ActionStepSummary',
        ]) {
            expect(names).toContain(name);
        }
    });

    it('still exports the pre-existing flow definition result types', () => {
        // AC7 of NEX-106: adding the typed definition API must not remove the
        // contract existing callers of getFlowDefinition/getFlowActions compile
        // against.
        const names = exportedNames();
        expect(names).toContain('FlowDefinitionResult');
        expect(names).toContain('FlowActionResult');
    });

    it('exports the script run options, stop error and canceller', () => {
        const names = exportedNames();
        for (const name of ['BackgroundScriptRunOptions', 'ScriptStoppedError', 'isScriptStoppedError', 'OwnTransactionCanceller', 'ScriptRollbackManager', 'ScriptRollbackPlan', 'RollbackOutcomeUnknownError', 'FixScriptRunner', 'detectPlatformScriptError', 'isCancelledByPlatform']) expect(names).toContain(name);
    });

    it('exports record recovery and history, and keeps their helpers internal', () => {
        const names = exportedNames();
        for (const name of ['DeletedRecordManager', 'DeletedRecordEntry', 'RelatedUndeletePlan', 'RecordHistoryReader', 'FieldChange', 'ReferenceFinder', 'ReferringRecord', 'DeleteCascadePreview', 'CascadePreviewResult']) expect(names).toContain(name);
        for (const name of ['TableReader', 'CountRunner', 'checkedLimit', 'sinceClause', 'RollbackWorkerClient']) expect(names).not.toContain(name);
    });

    it('exports update set promotion, and keeps the CICD client internal', () => {
        const names = exportedNames();
        for (const name of ['RetrievedUpdateSetManager', 'RetrievedUpdateSet', 'PromotionOptions', 'UpdateSetPromotionError', 'isUpdateSetPromotionError', 'inspectUpdateSetXml', 'UpdateSetXmlInspection']) expect(names).toContain(name);
        for (const name of ['CicdClient', 'CicdError', 'CicdFollowOptions']) expect(names).not.toContain(name);
    });

    it('exports the update set comparison and the recapture types', () => {
        const names = exportedNames();
        for (const name of ['UpdateSetComparison', 'UpdateSetComparisonReport', 'SetComparison', 'RecaptureResult']) expect(names).toContain(name);
    });

    it('exports the field rules and the role inspector', () => {
        const names = exportedNames();
        for (const name of ['FieldAccessRules', 'FieldAccessRulesResult', 'RoleInspector', 'RoleHolder', 'SignInState']) expect(names).toContain(name);
        expect(names).not.toContain('tableHierarchy');
    });

    it('exports role grants', () => {
        const names = exportedNames();
        for (const name of ['RoleGrants', 'RoleChange', 'RoleChangePlan', 'RoleChangeResult', 'RoleGrantError']) expect(names).toContain(name);
    });

    it('exports the visibility check and field behaviour', () => {
        const names = exportedNames();
        for (const name of ['VisibilityCheck', 'CatalogItemVisibility', 'KnowledgeVisibility', 'FieldBehavior', 'FieldBehaviorResult', 'FieldNameCheck']) expect(names).toContain(name);
    });

    it('exports the access analyzer', () => {
        const names = exportedNames();
        for (const name of ['AccessAnalyzer', 'AccessReport', 'CheckAccessOptions', 'AccessAnalyzerError', 'isAccessAnalyzerError', 'SavedAnalysis']) expect(names).toContain(name);
    });

    it('exports read-only impersonation', () => {
        const names = exportedNames();
        for (const name of ['UserImpersonation', 'ImpersonationError', 'ImpersonatedUser']) expect(names).toContain(name);
        for (const name of ['impersonateSession', 'endImpersonation']) expect(names).not.toContain(name);
    });

    it('exports the upgrade review', () => {
        const names = exportedNames();
        for (const name of ['SkippedUpdateReview', 'SkippedFinding', 'SkippedUpdateError', 'isSkippedUpdateError', 'CustomizationInventory', 'CustomizationInventoryReport', 'compareCustomizations']) expect(names).toContain(name);
    });

    it('exports record versions, the payload functions and the revert error', () => {
        const names = exportedNames();
        for (const name of ['RecordVersionManager', 'RevertPlan', 'RecordVersion', 'parseUpdatePayload', 'diffPayloads', 'lineDiff', 'RecordRevertError', 'isRecordRevertError']) expect(names).toContain(name);
    });

    it('exports the knowledge lifecycle types and keeps the script helper internal', () => {
        const names = exportedNames();
        for (const name of ['KnowledgeManager', 'KnowledgeLifecycleAction', 'KnowledgeLifecycleResult', 'KnowledgeLifecyclePreview']) expect(names).toContain(name);
        for (const name of ['MarkerScriptRunner', 'decodeScriptOutput']) expect(names).not.toContain(name);
    });

    it('exports the planned-change masking helper beside FlowChange', () => {
        const names = exportedNames();
        expect(names).toContain('FlowChange');
        expect(names).toContain('maskSensitiveChanges');
    });

    it('exports the GraphQL transport and keeps its document classifier internal (NSE-113)', () => {
        const names = exportedNames();
        for (const name of ['GraphQLRequest', 'GraphQLRequestError', 'GraphQLError', 'GraphQLResponse', 'GraphQLQueryOptions',
            'GraphQLMutateOptions', 'graphQLErrors', 'assertGraphQLSuccess', 'toGraphQLLiteral', 'toGraphQLInputObject'])
            expect(names).toContain(name);
        expect(names).not.toContain('isReadOnlyGraphQLDocument');
    });

    it('exports the flow authoring primitives and their contracts (NSE-114, 115, 124, 125, 126, 132)', () => {
        const names = exportedNames();
        for (const name of [
            'FlowAuthoringManager', 'CreateFlowDraftOptions', 'CreateFlowDraftResult', 'DeleteFlowDraftResult', 'FlowPatch',
            'FlowPatchResult', 'FlowDefinitionReadResult', 'ApplyFlowPatchOptions', 'buildFlowPatchDocument', 'extractInsertedIdentities',
            'FlowPatchError', 'isFlowPatchError', 'verifyStepReadback', 'verifyInsertedIdentities',
            'FlowEditLease', 'FlowSafeEdit', 'FlowSafeEditError', 'FlowSafeEditStatus', 'FlowSafeEditErrorCode', 'FlowCreateLeaseOutcome',
            'FlowVersions', 'FlowVersionError', 'FlowVersionRecord', 'CreateFlowVersionOptions',
            'FlowCaptureVerifier', 'FlowCaptureError', 'FlowCaptureReport', 'FlowCaptureStatus', 'FlowCaptureContext',
            'FlowRemover', 'FlowDeleteError', 'DeleteFlowOptions', 'DeleteFlowResult', 'FlowOwnedCounts', 'FLOW_INVENTORY_TABLES',
        ]) expect(names).toContain(name);
        expect(names).not.toContain('readProcessFlowResult');
    });

    it('exports flow step builders and the manifest composer (NSE-116..NSE-123)', () => {
        const names = exportedNames();
        for (const name of [
            'buildTypedInputs', 'buildActionInsert', 'resolveActionType', 'flowDesignParameter', 'FLOW_DESIGN_PARAMETER_FIELDS',
            'buildTriggerInputs', 'buildTriggerInsert', 'SUPPORTED_TRIGGER_TYPES', 'UnresolvedPillError', 'AmbiguousPillError',
            'planLabelCache', 'FLOW_LOGIC_DEFINITIONS', 'planFlowLogicInserts', 'buildSubflowInputInserts', 'resolveSubflow',
            'buildFlowVariableInserts', 'buildStageInserts', 'validateFlowManifest', 'FlowManifest', 'CreateFlowFromManifestOptions',
            'CreateFlowFromManifestResult',
        ]) expect(names).toContain(name);
    });

    it('exports flow publishing, health and record tests (NSE-130, NSE-131, NSE-140)', () => {
        const names = exportedNames();
        for (const name of ['FlowPublisher', 'FlowPublishError', 'PublishFlowOptions', 'PublishFlowResult', 'ActivateArtifactsResult',
            'FlowHealth', 'FlowHealthError', 'FlowStatusResult', 'FlowPublishReadiness', 'StoredFlowTrigger', 'decodeGzipJson',
            'FlowRecordTester', 'TestFlowWithRecordOptions', 'TestSubflowOptions', 'FlowTestOutcome', 'FlowTestPayloadShape'])
            expect(names).toContain(name);
        expect(names).not.toContain('requestErrorBody');
    });

    it('exports draft flow editing and manifest export (NSE-127, NSE-136)', () => {
        const names = exportedNames();
        for (const name of ['FlowUpdater', 'FlowUpdateError', 'FlowChangeSet', 'FlowUpdateOptions', 'FlowUpdateResult', 'FlowUpdateTarget',
            'verifyFlowReadback', 'FlowManifestExporter', 'exportDefinitionToManifest', 'toCreateManifest', 'FlowExportResult'])
            expect(names).toContain(name);
    });

    it('exports manifest updates and published-flow edits (NSE-128, NSE-129)', () => {
        const names = exportedNames();
        for (const name of ['FlowManifestUpdater', 'FlowUpdatePlanner', 'planFlowUpdate', 'reduceFlowManifest', 'validateFlowUpdateManifest',
            'updateFlowFromManifest', 'FlowUpdatePlan', 'FlowChange', 'readFlowRuntimeState', 'compareFlowRuntime', 'FlowRuntimeState',
            'FlowRuntimeComparison']) expect(names).toContain(name);
    });

    it('exports custom actions, flow diagnostics, settings and verified copy (NSE-133..NSE-141)', () => {
        const names = exportedNames();
        for (const name of ['ActionDesigner', 'ActionDesignError', 'validateActionDefinition', 'verifyActionDefinition', 'ActionDefinition',
            'ActionSaveResult', 'ActionTestResult', 'FlowWhy', 'FlowWhyError', 'FlowWhyResult', 'analyzeTriggerCondition', 'FlowExecutionReporter',
            'FlowExecutionReportResult', 'FlowExecutionSettings', 'FlowSettingsError', 'FlowSettingsResult', 'FlowCopier', 'FlowCopyError',
            'FlowCopyVerifiedResult']) expect(names).toContain(name);
    });

    it('does not export SessionManager', () => {
        // Deliberately internal (removed from the barrel in f5379e4). ctix used
        // to re-add it on every full build; the barrel is hand-authored now so
        // that cannot happen silently.
        expect(exportedNames()).not.toContain('SessionManager');
    });

    it('exports browser sessions and alias-bound credential renewal', () => {
        const names = exportedNames();
        for (const name of ['createBrowserSession', 'BrowserSession', 'CredentialProvider',
            'enableNativeCredentials', 'resolveSessionCredentials', 'classifyCredentialLookupFailure', 'SessionAuthError', 'injectBrowserSessionCdp',
            'DesktopBrowserError', 'isDesktopBrowserError']) expect(names).toContain(name);
    });

    it('does not leak the CometD transport internals', () => {
        // These are ~2,900 lines of protocol plumbing. Publishing them would
        // make every refactor semver-major, and exporting `XMLHttpRequest`
        // would shadow the DOM global for `import * as core`.
        const names = exportedNames();
        for (const internal of ['XMLHttpRequest', 'ServerConnection', 'SubscriptionCommandSender']) {
            expect(names).not.toContain(internal);
        }
    });
});
