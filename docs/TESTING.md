# Testing Guide

## Overview

The project has a comprehensive test suite separated into **unit tests** and **integration tests**.

## Test Scripts

### Quick Reference

```bash
npm test                    # Run unit tests only (fast, no credentials)
npm run test:unit           # Run unit tests only (same as npm test)
npm run test:integration    # Run integration tests (requires credentials)
npm run test:all            # Run ALL tests (unit + integration)
npm run watch-test          # Watch mode for unit tests
npm run watch-test:integration  # Watch mode for integration tests
```

## Unit Tests

### Location
`test/unit/`

### Characteristics
- ✅ **Fast**: ~2-3 seconds for 180+ tests
- ✅ **No credentials required**: Uses mocks
- ✅ **Deterministic**: Same results every time
- ✅ **CI/CD ready**: Runs anywhere
- ✅ **Test logic and structure**: Focus on code behavior

### Running Unit Tests

```bash
# Run all unit tests (default)
npm test

# Or explicitly
npm run test:unit

# Run specific unit test file
npm test -- test/unit/ATFTestExecutor.test.ts

# Run unit tests in a directory
npm test -- test/unit/sn/

# Watch mode for TDD
npm run watch-test

# With coverage
npm test -- --coverage
```

### Unit Test Structure

```typescript
import { createGetCredentialsMock } from './__mocks__/servicenow-sdk-mocks';

const mockGetCredentials = createGetCredentialsMock();
jest.mock('@servicenow/sdk-cli/dist/auth/index.js', () => ({
    getCredentials: mockGetCredentials
}));

describe('ClassName - Unit Tests', () => {
    beforeEach(async () => {
        const credential = await mockGetCredentials('test-instance');
        // Setup with mocks
    });
    
    it('should test behavior', () => {
        // Test with mocks
    });
});
```

## Integration Tests

### Location
`test/integration/`

### Characteristics
- ⚠️ **Requires credentials**: Real ServiceNow instance access
- ⏱️ **Slower**: Seconds to minutes (network calls)
- 🌍 **Environment-dependent**: Requires instance availability
- ✅ **Real validation**: Tests actual API behavior
- ✅ **End-to-end**: Complete workflows

### Running Integration Tests

```bash
# First, configure ServiceNow credentials
snc configure profile set

# Run all integration tests
npm run test:integration

# Run specific integration test
npm run test:integration -- ATFTestExecutor_IT.test.ts

# Run integration tests in a directory
npm run test:integration -- test/integration/sn/

# Watch mode
npm run watch-test:integration
```

### Integration Test Structure

```typescript
import { getCredentials } from '@servicenow/sdk-cli/dist/auth/index.js';

describe('ClassName - Integration Tests', () => {
    beforeEach(async () => {
        const credential = await getCredentials('real-instance-alias');
        // Setup with real credentials
    });
    
    it('should test real API', async () => {
        // Test with real ServiceNow instance
    }, 60000); // Long timeout for network calls
});
```

## Test Categories

### Unit Tests (180 tests)

| Category | Tests | Files |
|----------|-------|-------|
| HTTP Layer | 87 | 3 files |
| Authentication | 11 | 1 file |
| Application Management | 30 | 3 files |
| Background Scripts | 9 | 1 file |
| ATF Testing | 9 | 1 file |
| Syslog | 19 | 1 file |
| Progress | 5 | 1 file |
| AMB | 2 | 1 file |
| Others | 8 | 2 files |

### Integration Tests (25+ files)

| Category | Files |
|----------|-------|
| AMB | 17 files |
| Application Management | 3 files |
| Authentication | 1 file |
| Background Scripts | 1 file |
| ATF | 1 file |
| Syslog | 1 file |
| Progress | 1 file |

## CI/CD Integration

### GitHub Actions / GitLab CI Example

```yaml
test:
  script:
    # Run unit tests (fast, no credentials)
    - npm run test:unit
    
    # Optionally run integration tests if credentials available
    - if [ -n "$SERVICENOW_CREDENTIALS" ]; then
        npm run test:integration;
      fi
```

### Recommended Pipeline

```yaml
stages:
  - test-unit
  - test-integration
  - build

unit-tests:
  stage: test-unit
  script:
    - npm run test:unit
  # Runs on every commit

integration-tests:
  stage: test-integration
  script:
    - snc configure profile set --profile $INSTANCE_ALIAS
    - npm run test:integration
  # Only on main branch or tags
  only:
    - main
    - tags
```

## Test Development Workflow

### TDD (Test-Driven Development)

```bash
# 1. Start watch mode
npm run watch-test

# 2. Create/modify test
# 3. Watch test fail
# 4. Implement feature
# 5. Watch test pass
# 6. Refactor
```

### Adding New Tests

#### Unit Test
1. Create test file in `test/unit/`
2. Use mocks from `test/unit/__mocks__/servicenow-sdk-mocks.ts`
3. Test logic and structure
4. Run `npm test` to verify

#### Integration Test
1. Create test file in `test/integration/` with `_IT` suffix
2. Use real `getCredentials()`
3. Test actual API behavior
4. Run `npm run test:integration` to verify

## Mocking Guide

### Available Mocks

```typescript
import {
    createGetCredentialsMock,
    createGetSafeUserSessionMock,
    createMockServiceNowInstance,
    createSuccessResponse,
    createErrorResponse,
    MockAuthenticationHandler,
    MockLogger
} from './__mocks__/servicenow-sdk-mocks';
```

### Using Mocks

#### Mock Credentials

```typescript
const mockGetCredentials = createGetCredentialsMock();
jest.mock('@servicenow/sdk-cli/dist/auth/index.js', () => ({
    getCredentials: mockGetCredentials
}));

// In test
const credential = await mockGetCredentials('my-instance');
// Returns complete mock credential object
```

#### Mock Session

```typescript
const mockGetSafeUserSession = createGetSafeUserSessionMock();
jest.mock('@servicenow/sdk-cli-core/dist/util/sessionToken.js', () => ({
    getSafeUserSession: mockGetSafeUserSession
}));

// In test
const session = await mockGetSafeUserSession(auth, logger);
// Returns mock session with all methods
```

#### Mock Instance

```typescript
const mockInstance = createMockServiceNowInstance('test-instance');
// mockInstance has getAlias(), getHost(), etc.
```

### Complete Example

```typescript
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { MyClass } from '../../src/MyClass';
import { ServiceNowInstance, ServiceNowSettingsInstance } from '../../src/sn/ServiceNowInstance';
import { createGetCredentialsMock } from './__mocks__/servicenow-sdk-mocks';

const mockGetCredentials = createGetCredentialsMock();
jest.mock('@servicenow/sdk-cli/dist/auth/index.js', () => ({
    getCredentials: mockGetCredentials
}));

describe('MyClass - Unit Tests', () => {
    let instance: ServiceNowInstance;
    let myClass: MyClass;

    beforeEach(async () => {
        const credential = await mockGetCredentials('test-instance');
        const snSettings: ServiceNowSettingsInstance = {
            alias: 'test-instance',
            credential: credential
        };
        instance = new ServiceNowInstance(snSettings);
        myClass = new MyClass(instance);
    });

    it('should initialize correctly', () => {
        expect(myClass).toBeInstanceOf(MyClass);
    });
});
```

## Troubleshooting

### "Cannot locate module" errors

**Problem**: Jest can't find modules with `.js` extension

**Solution**: Some existing AMB tests have module resolution issues. These are pre-existing and being addressed separately.

### "No credentials found" in unit tests

**Problem**: Unit test is trying to use real credentials

**Solution**: Make sure you're using mocks:
```typescript
const mockGetCredentials = createGetCredentialsMock();
jest.mock('@servicenow/sdk-cli/dist/auth/index.js', () => ({
    getCredentials: mockGetCredentials
}));
```

### Integration tests fail with auth errors

**Problem**: Credentials not configured

**Solution**:
```bash
snc configure profile set --profile your-instance
```

### Tests timeout

**Problem**: Default timeout too short for integration tests

**Solution**: Integration test script already has `--testTimeout=120000` (2 minutes)

Or in test:
```typescript
it('should complete long operation', async () => {
    // test code
}, 180000); // 3 minutes
```

## Best Practices

### Unit Tests
1. ✅ Use mocks for all external dependencies
2. ✅ Test one thing at a time
3. ✅ Keep tests fast (< 100ms each)
4. ✅ Test edge cases and error handling
5. ✅ Use descriptive test names

### Integration Tests
1. ✅ Test complete workflows
2. ✅ Use realistic data
3. ✅ Clean up after tests (delete created records)
4. ✅ Use appropriate timeouts
5. ✅ Skip with `.skip()` if instance unavailable

### General
1. ✅ Name unit tests: `ClassName.test.ts`
2. ✅ Name integration tests: `ClassName_IT.test.ts`
3. ✅ Group related tests with `describe()`
4. ✅ Use `beforeEach()` for setup
5. ✅ Clear mocks between tests

## Test Coverage

### Current Coverage
- **Statements**: 10.56%
- **Branches**: 7.39%
- **Functions**: 8.77%
- **Lines**: 10.59%

### Improving Coverage

```bash
# Run tests with coverage report
npm test -- --coverage

# See detailed coverage
open coverage/index.html
```

### Coverage Goals
- Unit tests should cover logic and structure
- Integration tests validate real-world usage
- Combined coverage target: 70%+

## FAQ

### Q: When should I write a unit test vs integration test?

**Unit Test when:**
- Testing logic and algorithms
- Testing error handling
- Testing state management
- Fast feedback needed
- No ServiceNow instance required

**Integration Test when:**
- Testing API interactions
- Testing end-to-end workflows
- Validating ServiceNow-specific behavior
- Testing with real data

### Q: Can I run both test types together?

Yes:
```bash
npm run test:all
```

### Q: How do I debug a failing test?

```bash
# Run specific test with verbose output
npm test -- path/to/test.ts --verbose

# Use Node debugger
node --inspect-brk node_modules/.bin/jest --runInBand path/to/test.ts
```

### Q: Can I run tests in parallel?

Yes, Jest runs tests in parallel by default. To run serially:
```bash
npm test -- --runInBand
```

## Performance

### Unit Tests
- **Average**: ~2-3 seconds for 180 tests
- **Per test**: ~13-17ms average
- **Suitable for**: Every commit, PR checks, pre-push hooks

### Integration Tests
- **Average**: Varies (seconds to minutes)
- **Per test**: Depends on API complexity
- **Suitable for**: Main branch, releases, nightly builds

## Next Steps

1. Review unit test coverage
2. Add more unit tests for uncovered code
3. Run integration tests on CI/CD
4. Set up coverage thresholds
5. Add performance benchmarks

## Flow authoring live suites

Seven integration suites under `test/integration/sn/flow/` exercise the flow authoring API
([FlowAuthoring.md](./FlowAuthoring.md)) against a real instance. They create, publish and run
flows, and insert incidents, so they are **opt-in** and are **skipped** by a plain
`npm run test:integration`.

### Running them

```bash
SN_CRED_STORE=file FLOW_AUTHORING_LIVE=1 SN_INSTANCE_ALIAS=dev528548 \
  npm run test:integration -- test/integration/sn/flow/FlowRun_IT.test.ts
```

| Variable | Purpose |
| --- | --- |
| `FLOW_AUTHORING_LIVE=1` | The opt-in. Without it, each suite logs `skipped: FLOW_AUTHORING_LIVE is not 1` and runs as `describe.skip`. |
| `SN_INSTANCE_ALIAS` | The credential alias to use. It must be in the allow-list. The default (`test/test_utils/test_config.ts`) is `dev206299`. |
| `SN_CRED_STORE=file` | Reads the alias from the sn-credstore file store, as for other live checks (see [SDK_UPGRADE_ROUTINE.md](./SDK_UPGRADE_ROUTINE.md)). |

Pass several suite paths to run them together. Each scenario has a timeout of one to five minutes.

`test/integration/sn/knowledge/KnowledgeLifecycle_IT.test.ts` uses the same opt-in and guard. It publishes, checks
out, retires, republishes and recalls test articles, and deletes them. The platform does not allow article
approvals to be deleted, so each run leaves one cancelled `sysapproval_approver` row.

`test/integration/sn/script/ScriptSafety_IT.test.ts` uses the same opt-in and guard. It records runs and rolls
them back, fails and cancels scripts, runs a fix script, and deletes the `cmn_location` rows it makes.

`test/integration/sn/recovery/RecordRecovery_IT.test.ts` and `DeleteImpact_IT.test.ts` use the same opt-in and guard. It deletes, restores and
changes its own incidents, and deletes them.

`test/integration/sn/updateset/RecordVersions_IT.test.ts` uses the same opt-in and guard. It changes and reverts its own
script include and list layout, and removes them and their captures from the current update set.

`test/integration/sn/updateset/UpdateSetPromotion_IT.test.ts` uses the same opt-in and guard. It loads, previews and
commits its own small sets on one instance and removes what they made. Retrieving from a source needs a second instance
and is not covered.

`test/integration/sn/upgrade/UpgradeReview_IT.test.ts` uses the same opt-in and guard. It makes its own script include,
base version and finding, and removes them; it only reads real findings.

`test/integration/sn/updateset/UpdateSetCompare_IT.test.ts` uses the same opt-in and guard. It compares one instance with
itself, by exporting its own set and loading it again, and restores the working set.

`test/integration/sn/security/UserImpersonation_IT.test.ts`, `AccessAnalyzer_IT.test.ts`, `RolesAndRules_IT.test.ts` and `RoleGrants_IT.test.ts` use
the same opt-in and guard. They create a user, read as that user, and delete it. `Visibility_IT.test.ts` also needs a
knowledge base. Nobody can delete one, so it keeps `Automated test knowledge base (now-sdk-ext)`, inactive between runs.

### The guard

`test/integration/sn/flow/authoring/guard.ts` decides whether a suite may run.

- **`preflight` (before any instance call).** It requires `FLOW_AUTHORING_LIVE=1`, and the alias
  must be in `ALLOWED_ALIASES`, a constant in that file (currently `dev528548` and `dev206299`).
  The credential store on a workstation also holds customer aliases, so the allow-list is a
  reviewed code change and never an environment variable.
- **`connect` (before any write).** It throws unless all three of these hold:
  - the alias resolves to `https://<alias>.service-now.com`;
  - that host is a personal developer instance (`dev<digits>.service-now.com`);
  - the signed-in user holds an active `admin` role.

  It does not use `glide.installation.production`, because developer instances report it as
  `true`.

### What each suite creates

| Suite | Exercises | Creates |
| --- | --- | --- |
| `FlowAuthoring_IT` | The primitives: a draft shell; a patch under the creation lease; an Autosave version and its capture; a patch refused once the lease is released; a stage under an acquired lease; delete with inventory (only a `DELETE` row stays in the set) | One draft flow |
| `FlowManifest_IT` | `createFlowFromManifest`: a dry run (writes nothing); an invalid input refused before any write; trigger, actions and pills; If with a nested action; stages; `errorHandling`; a flow variable; a subflow and a flow that calls it | Seven draft flows and subflows (the dry run and the refused manifest create none) |
| `FlowRun_IT` | Health of a draft; test-run against an incident (both payload shapes); publish readiness; publish refused under deny-execute; publish and capture; a real incident insert runs it; a non-matching one does not; republish; subflow publish | One flow, one subflow, their snapshots, incidents and flow contexts |
| `FlowEdit_IT` | `FlowUpdater`: preview, action input, trigger condition, inserted action. Export and re-create. `FlowManifestUpdater`: unchanged, one change, step kept, partial. Refusing a published flow | Three flows (one published), one snapshot |
| `FlowPublishedEdit_IT` | `allowPublished`: the published behaviour still runs after the edit, and the edited behaviour runs after a republish | One published flow, its snapshot, incidents and contexts |
| `FlowDiagnose_IT` | `FlowWhy` on a matching record, a non-matching record and a record created before publish; `FlowExecutionReporter` report and list | One published flow, its snapshot, three incidents and contexts |
| `FlowExtras_IT` | `FlowExecutionSettings` (preview, FULL, back to BASIC); `FlowCopier.copyVerified`; `ActionDesigner` create, read, update, test and delete of a script-step action | Two flows (source and copy), a `sys_flow_execution_setting` row, a custom action and its test context |

### Cleanup

`test/integration/sn/flow/authoring/markers.ts` holds the cleanup rules:

- **One update set per run.** Each suite saves the user's working set, creates
  `nex-it flow <marker> (test only, do not promote)` and makes it current.
- **Every record is marked.** Each record the suite creates carries the run marker
  `nexit-flow-<yyyymmddhhmmss>-<4 hex>` in its name or short description.
- **Every record is registered by exact sys_id** (`CreatedRegistry`) as soon as the id is known,
  so cleanup still works after a failure part-way through a step. Cleanup never deletes by query.
- **Deletion follows dependency order:** `sys_flow_context`, then `incident`,
  `sys_flow_execution_setting`, `sys_hub_flow`, `sys_hub_flow_snapshot`, and
  `sys_hub_action_type_definition`. Within one table, the newest record goes first, because the
  instance refuses to delete a subflow that is still called.
- **How records are removed:**
  - flows through `FlowRemover.delete` with `allowActive`;
  - custom actions through `ActionDesigner.deleteAction`;
  - everything else through the Table API.
- **`runAll` runs every cleanup step** even when one fails, then rethrows the first failure with a
  count of the others.
- **At the end**, the run's update set is set to **Ignore**, the previous working set is restored,
  and the suite asserts that none of its marked records (flows, and as applicable snapshots, incidents or actions) is left.

---

For more information, see:
- **Mock Documentation**: `test/unit/__mocks__/README.md`
- **Test Reorganization**: `docs/TEST_REORGANIZATION_SUMMARY.md`
- **Migration Summary**: `TEST_MIGRATION_COMPLETE.md`

