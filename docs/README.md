# ServiceNow SDK Extension Core

> A comprehensive TypeScript SDK for ServiceNow CI/CD operations, application management, and automated testing.

## Overview

The ServiceNow SDK Extension Core provides a powerful, type-safe interface for automating ServiceNow development workflows including:

- 🚀 **Application Management** - Install, publish, and validate ServiceNow applications
- 📦 **App Repository Operations** - Manage applications in your company's app repository
- 🧪 **Automated Testing** - Execute and manage ATF (Automated Test Framework) tests and suites
- ✅ **Batch Operations** - Install multiple applications in a single operation
- 📊 **Progress Monitoring** - Track long-running operations with built-in progress tracking
- 🔄 **Version Management** - Compare and validate application versions
- **Table Behavior Discovery** - Inspect table automation, policy requirements and state-transition gates before debugging or building ATF tests

## Installation

```bash
npm install @sonisoft/now-sdk-ext-core
```

## Quick Start

```typescript
import { 
    ServiceNowInstance, 
    ApplicationManager,
    AppRepoApplication,
    ATFTestExecutor 
} from '@sonisoft/now-sdk-ext-core';
import { getCredentials } from '@servicenow/sdk-cli/dist/auth/index.js';

// Setup instance connection
const credential = await getCredentials('my-instance-alias');
const instance = new ServiceNowInstance({
    alias: 'my-instance-alias',
    credential: credential
});

// Use the SDK
const appManager = new ApplicationManager(instance);
const appDetails = await appManager.getApplicationDetails('app-sys-id');
console.log(`Application: ${appDetails.name} v${appDetails.version}`);
```

## Core Components

### 1. Application Management

Manage ServiceNow applications with comprehensive validation and batch operations.

```typescript
const appManager = new ApplicationManager(instance);

// Validate batch installation
const validation = await appManager.validateBatchDefinition('./batch.json');
console.log(`${validation.alreadyValid} apps already valid`);
console.log(`${validation.needsInstallation} apps need installation`);

// Install batch
await appManager.installBatch('./batch.json');
```

[→ Full ApplicationManager Documentation](./ApplicationManager.md)

### 2. App Repository Operations

Install and publish applications to/from your company's app repository.

```typescript
const appRepo = new AppRepoApplication(instance);

// Publish to repository
const publishResult = await appRepo.publishToAppRepoAndWait({
    scope: 'x_my_app',
    sys_id: 'app-sys-id',
    version: '1.0.0',
    dev_notes: 'Initial release'
});

// Install from repository
const installResult = await appRepo.installFromAppRepoAndWait({
    scope: 'x_my_app',
    sys_id: 'app-sys-id',
    version: '1.0.0'
});
```

[→ Full AppRepoApplication Documentation](./AppRepoApplication.md)

### 3. Automated Test Framework (ATF)

Execute ATF tests and test suites programmatically.

```typescript
const testExecutor = new ATFTestExecutor(instance);

// Execute a single test
const testResult = await testExecutor.executeTest('test-sys-id');

// Execute a test suite
const suiteResult = await testExecutor.executeTestSuiteAndWait('suite-sys-id', {
    browser_name: 'chrome',
    run_in_cloud: false
});

console.log(`Tests: ${suiteResult.total_tests}, Passed: ${suiteResult.passed_tests}`);
```

[→ Full ATFTestExecutor Documentation](./ATFTestExecutor.md)

### 4. Table Behavior Discovery

`TableBehaviorDiscovery` complements field/schema discovery with business rules, UI actions, client scripts, UI/data policies, legacy workflows, record-triggered flows and generic state models.

```typescript
import { TableBehaviorDiscovery } from '@sonisoft/now-sdk-ext-core';

const behavior = new TableBehaviorDiscovery(instance);
const result = await behavior.discoverTableBehavior('change_request', {
    categories: ['business_rules', 'flows', 'state_models'],
    details: ['scripts', 'definitions', 'dependencies'],
    dependencyDepth: 1,
    maxBytes: 262144,
});
```

Active configuration and applicable ancestors are included by default. Summaries include conditions and field requirements; scripts, definitions and dependencies are optional. `getBehaviorDetails()` retrieves 1–50 known references without rediscovery. Follow category cursors and inspect warnings, omitted details and remaining references before treating a result as complete. These are read-only configuration reads, not execution predictions.

[→ Table Behavior guide](./TableBehaviorDiscovery.md) · [→ README examples and ATF workflow](../README.md#inspect-table-behavior)

## Key Features

### Type Safety

Full TypeScript support with comprehensive type definitions:

```typescript
interface ApplicationValidationResult {
    id: string;
    name?: string;
    requested_version: string;
    installed_version?: string;
    isInstalled: boolean;
    isVersionMatch: boolean;
    validationStatus: 'valid' | 'mismatch' | 'not_installed' | 'update_needed' | 'error';
    needsAction: boolean;
    error?: string;
}
```

### Progress Monitoring

Built-in progress tracking for long-running operations:

```typescript
const response = await appRepo.publishToAppRepo(request);
const progressId = response.links.progress.id;

let progress = await appRepo.getProgress(progressId);
while (progress.percent_complete < 100) {
    console.log(`Progress: ${progress.percent_complete}%`);
    await new Promise(resolve => setTimeout(resolve, 5000));
    progress = await appRepo.getProgress(progressId);
}
```

### Error Handling

Comprehensive error handling with detailed error messages:

```typescript
try {
    await appManager.validateBatchDefinition('./batch.json');
} catch (error) {
    console.error(`Validation failed: ${error.message}`);
}
```

## Documentation

- [Getting Started Guide](./GettingStarted.md) - Step-by-step setup and basic usage
- [Application Manager](./ApplicationManager.md) - Application management and validation
- [App Repository](./AppRepoApplication.md) - Repository install and publish operations
- [ATF Test Executor](./ATFTestExecutor.md) - Automated test execution
- [Flow Definitions](./FlowDefinitions.md) - Read flow, subflow and action definitions as JSON
- [Flow Authoring](./FlowAuthoring.md) - Create, edit, export, publish, test, copy and delete flows from a manifest; custom actions; why a flow ran
- [Update Set Promotion](./UpdateSetPromotion.md) - Load or retrieve an update set, preview it, decide its problems and commit it
- [Upgrade Review](./UpgradeReview.md) - List every customized file, and review what upgrades skipped
- [Access Analyzer](./AccessAnalyzer.md) - Explain what a user may do with a record or field, which rules guard a field, how a user holds a role, what stops a sign-in, who sees a catalog item or article, and why a field is read-only or hidden
- [User Impersonation](./UserImpersonation.md) - Read as another user, on a session of its own that is always ended
- [Record Recovery](./RecordRecovery.md) - List and restore deleted records; see what a delete would cascade to and what refers to a record; compare and revert versions; read field changes and journal
- [Background Scripts](./BackgroundScripts.md) - Record a run for rollback and undo it, cancel a run on the instance when it is stopped, run a stored fix script
- [Knowledge Article Lifecycle](./KnowledgeLifecycle.md) - Publish, retire, republish, recall and check out articles through the knowledge base's own flows and approvals
- [Table Behavior Discovery](./TableBehaviorDiscovery.md) - Table automation, field requirements, batched details and bounded dependencies
- [Workflow Manager](./WorkflowManager.md) - Check out, edit, add activities to and publish legacy workflows
- [Legacy Workflow Internals](./LegacyWorkflowInternals.md) - How legacy workflows and the Workflow Editor work underneath
- [Legacy Workflow → Flow Designer](./WorkflowToFlowConversion.md) - Outline and analyse a workflow, plan its Flow Designer version, generate a Fluent skeleton
- [FormRecordWriter](./FormRecordWriter.md) - Write records (including variables) through their classic form
- [Script Tracer](./script_tracer/README.md) - Real-time server-side script tracing
- [ActiveSessionRegistry](./ActiveSessionRegistry.md) - Stateful workflow sessions for MCP and CLI
- [API Reference](./APIReference.md) - Complete API documentation
- [Examples & Recipes](./Examples.md) - Common use cases and patterns

## Requirements

- Node.js 26+
- TypeScript 5.0+
- ServiceNow instance with CI/CD API enabled
- Valid ServiceNow credentials configured via `@servicenow/sdk-cli`

## Authentication

This SDK uses the ServiceNow CLI authentication system. Set up your credentials:

```bash
# Add instance credentials
npx @servicenow/sdk auth --add https://dev12345.service-now.com --alias my-instance --type oauth
```

Use the configured alias in your code:

```typescript
const credential = await getCredentials('my-instance');
```

## CI/CD Integration

Perfect for integration with CI/CD pipelines:

```typescript
// In your CI/CD script
async function deployApplication() {
    const appManager = new ApplicationManager(instance);
    
    // 1. Validate applications
    const validation = await appManager.validateBatchDefinition('./apps.json');
    if (!validation.isValid) {
        throw new Error('Validation failed');
    }
    
    // 2. Install only what's needed
    const needsAction = await appManager.getApplicationsNeedingAction('./apps.json');
    console.log(`Installing ${needsAction.length} applications`);
    
    // 3. Run tests
    const testExecutor = new ATFTestExecutor(instance);
    const testResults = await testExecutor.executeTestSuiteAndWait('test-suite-id');
    
    if (testResults.failed_tests > 0) {
        throw new Error(`${testResults.failed_tests} tests failed`);
    }
}
```

## Support

- [GitHub Issues](https://github.com/sonisoft-cnanda/nowsdk-ext-core/issues)
- [API Documentation](./APIReference.md)
- [Examples](./Examples.md)

## License

See [LICENSE](../LICENSE) file for details.

## Contributing

Contributions are welcome! Please see our contributing guidelines.

---

**Built with ❤️ for the ServiceNow Developer Community**
