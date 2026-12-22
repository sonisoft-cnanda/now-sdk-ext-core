#!/usr/bin/env node
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

const root = resolve(new URL('..', import.meta.url).pathname);
// Versions come from this package's own manifest, so an SDK or sn-credstore bump needs
// no edit here: the opt-in fixture installs the lowest sn-credstore core accepts, and
// the downstream fixture checks the SDK core actually declares.
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const credstoreFloor = manifest.optionalDependencies['@sonisoft/sn-credstore'].replace(/^[\^~]/, '');
// Keep the release check on the declared floor. An explicit local pack lets
// sibling changes be exercised before their first coordinated publication.
const candidate = process.env.SDK_COMPAT_CREDSTORE_TARBALL;
const storeSpec = candidate ? resolve(candidate) : `@sonisoft/sn-credstore@${credstoreFloor}`;
const sdkPin = manifest.dependencies['@servicenow/sdk'];
const cliVersion = process.env.SDK_COMPAT_CLI_VERSION || 'latest';
const output = await mkdtemp(join(tmpdir(), 'sdk-compat-'));

function run(command, args, cwd, env = {}) {
    const result = spawnSync(command, args, {
        cwd,
        env: {...process.env, ...env},
        encoding: 'utf8',
        timeout: 300_000,
    });
    assert.equal(result.status, 0, `${command} failed (${result.status}): ${result.stderr}`);
    return result;
}

async function fixture(name) {
    const dir = join(output, name);
    await mkdir(dir, {recursive: true});
    await writeFile(join(dir, 'package.json'), JSON.stringify({private: true, type: 'module'}));
    return dir;
}

async function runConsumerSmoke() {
    if (process.argv[2] === '--self-test=success') {
        await writeFile(join(output, 'self-test-marker'), 'created');
        return;
    }
    if (process.argv[2] === '--self-test=failure') {
        await writeFile(join(output, 'self-test-marker'), 'created');
        throw new Error('Forced compatibility fixture failure');
    }

    run('npm', ['run', 'build'], root);
    const pack = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', output], root).stdout);
    assert.equal(pack.length, 1);
    const tarball = join(output, pack[0].filename);

    const bare = await fixture('bare');
    run('npm', ['install', '--ignore-scripts', tarball], bare);
    // Model a consumer/bundler that pruned only core's optional shim. npm's broad
    // --omit=optional also removes the SDK keyring's platform binary and does not
    // represent a valid native-SDK installation.
    await rm(join(bare, 'node_modules/@sonisoft/sn-credstore'), {recursive: true, force: true});
    await writeFile(join(bare, 'check.mjs'), `
import assert from 'node:assert/strict';
const before = process.env.SN_CREDSTORE_PATCHED;
const core = await import('@sonisoft/now-sdk-ext-core');
const sdkAuth = await import('@servicenow/sdk-cli/dist/auth/index.js');
assert.equal(process.env.SN_CREDSTORE_PATCHED, before);
assert.equal((await core.initCredentialStore()).reason, 'not-installed');
assert.equal(typeof core.ServiceNowRequest, 'function');
assert.equal(typeof sdkAuth.getCredentials, 'function');
`);
    run('node', ['check.mjs'], bare);

    const optIn = await fixture('opt-in');
    run('npm', ['install', '--ignore-scripts', tarball, storeSpec], optIn);
    const storePath = join(optIn, 'state', 'credentials.json');
    await writeFile(join(optIn, 'check.mjs'), `
import assert from 'node:assert/strict';
import '@sonisoft/sn-credstore/register';
import {loadConfig} from '@sonisoft/sn-credstore';
import {initCredentialStore} from '@sonisoft/now-sdk-ext-core';
import {getCredentials, storeCredentials} from '@servicenow/sdk-cli/dist/auth/index.js';
assert.equal(loadConfig().blobPath, process.env.SN_CRED_STORE_PATH);
assert.deepEqual(await initCredentialStore(), {active: true});
assert.equal(typeof getCredentials, 'function');
assert.equal(typeof storeCredentials, 'function');
`);
    run('node', ['check.mjs'], optIn, {
        SN_CRED_STORE: 'file',
        SN_CRED_STORE_ALLOW_PLAINTEXT: '1',
        SN_CRED_STORE_PATH: storePath,
    });

    // New process with no preload or shim. A fresh regular OAuth grant must be
    // usable even when the host has no display, SDK key or OAuth application secret.
    await writeFile(join(optIn, 'native.mjs'), `
import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {enableNativeCredentials, resolveSessionCredentials} from '@sonisoft/now-sdk-ext-core';
import {loadConfig} from '@sonisoft/sn-credstore';
const path = process.env.SN_CRED_STORE_PATH;
assert.equal(loadConfig().blobPath, path);
await mkdir(dirname(path), {recursive: true, mode: 0o700});
const creds = {type: 'oauth', instanceUrl: 'https://example.invalid', token_type: 'Bearer',
    access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_at: Math.floor(Date.now()/1000)+3600};
await writeFile(path, JSON.stringify({agent: {alias: 'agent', isDefault: true, creds}}), {mode: 0o600, flag: 'wx'});
globalThis.fetch = async () => { throw new Error('Fresh grant should not need a network request'); };
enableNativeCredentials();
const resolved = await resolveSessionCredentials('agent');
assert.ok(resolved.access_token === creds.access_token && resolved.refresh_token === creds.refresh_token);
`);
    const native = spawnSync(process.execPath, ['native.mjs'], {
        cwd: optIn, encoding: 'utf8', timeout: 30_000,
        env: {HOME: optIn, SN_CRED_STORE: 'file', SN_CRED_STORE_PATH: join(optIn, 'state', 'native.json')},
    });
    assert.equal(native.status, 0, native.stderr);

    const downstream = await fixture('cli');
    run('npm', ['install', '--ignore-scripts', `@sonisoft/now-sdk-ext-cli@${cliVersion}`, tarball], downstream);
    const installedCore = JSON.parse(await readFile(join(downstream, 'node_modules/@sonisoft/now-sdk-ext-core/package.json')));
    assert.equal(installedCore.dependencies['@servicenow/sdk'], sdkPin);
    run('node', ['node_modules/@sonisoft/now-sdk-ext-cli/bin/run.js', '--help'], downstream, {
        SN_CRED_STORE_DISABLE: '1',
    });

    process.stderr.write(`SDK compatibility consumer PASS (${candidate ? 'local candidate' : 'declared floor'}): bare import, opt-in backend, native user grant and nex CLI entrypoint.\n`);
}

try {
    await runConsumerSmoke();
} finally {
    if (process.env.SDK_COMPAT_KEEP_TEMP === '1') {
        process.stderr.write(`Preserving SDK compatibility fixture for diagnosis: ${output}\n`);
    } else {
        await rm(output, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
    }
}
