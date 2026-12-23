// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const environment = { ...process.env };
delete environment.MANTA_MCP_KEY;
const launch = args => spawnSync(process.execPath, [
  fileURLToPath(new URL('../cli.mjs', import.meta.url)), ...args,
], { env: environment, encoding: 'utf8', timeout: 15_000 });

test('CLI argument failures report classification without connecting or creating tasks', () => {
  const body = ['--workspace', 'workspace', '--task-file', 'unused', '--new', '--body'];
  const inspect = ['--workspace', 'workspace', '--task-file', 'unused', '--task-id', 'id', '--inspect'];
  const page = ['--one-page', 'https://fixture.test/'];
  for (const args of [['--new', '--new'], ['--new', '--allow-halted'], ['--help', '--new'],
    [...body, '--script', '-'], [...body, '--body'], body, [...body, '--prepare'],
    [...body.slice(0, -1), ...page, '--script', 'script.mjs'], [...inspect.slice(0, -1), '--body', ...page],
    [...body, '--one-page', 'file:///test'], [...body, '--one-page', 'https://user:pass@fixture.test/'],
    [...inspect.slice(0, -1), '--body', '--open-workspace'],
    [...inspect.slice(0, -1), '--body', '--allow-halted', '--workspace-name', 'Team'],
    [...inspect, '--reacquire-expired'], [...inspect, '--body'], [...inspect, '--prepare'],
    [...inspect, '--finish-only'], [...inspect.slice(0, -1), '--finish-only', '--body']]) {
    const result = launch(args);
    assert.equal(result.status, 1); assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr);
    assert(['duplicate_argument', 'invalid_arguments'].includes(error.error));
    assert.equal(error.category, 'request'); assert.equal(error.automatic_retry, false);
    if (args.includes('--task-id') && args.some(s => ['--workspace-name', '--open-workspace', '--one-page'].includes(s))) {
      assert.match(error.message, /--task-id.*--workspace .*--task-file.*--new.*--one-page.*--workspace-name.*--open-workspace/);
      assert.doesNotMatch(error.message, /Team|fixture\.test/);
      assert.equal(error.may_have_effects, false);
    }
  }
});

// Replace fetch in the child only. No browser or listening port is needed.
function fixtureFetch({ native, trace, duplicate, preserve = true, failCleanup, pending, review, paused, readError, workflows },
    append, context = globalThis) {
  let running = false;
  context.fixtureCalls = [];
  context.fetch = async (_, options) => {
    const { method, id, params } = JSON.parse(options.body);
    if (method === 'notifications/initialized') return new Response();
    if (method === 'notifications/cancelled') {
      if (trace) append(trace, JSON.stringify({ name: method }) + '\n');
      return new Response();
    }
    if (method === 'tools/call') context.fixtureCalls.push(params.name);
    if (trace && method === 'tools/call') append(trace, JSON.stringify(params) + '\n');
    if (pending && params.name === 'page_snapshot') await new Promise(resolve => setTimeout(resolve, 60));
    const args = params.arguments;
    const tools = {
      capabilities_get: () => ({ api_version: 8, features: { task_runtime: true,
        ...(workflows ? { page_bind_compact: true, fill_form: true } : {}),
        ...(native ? { multi_page_tasks: true, page_bind: true, preserve_handoffs: preserve } : {}) } }),
      workspaces_list: () => ({ workspaces: [{ id: 'w', name: 'Team', running },
        ...(duplicate ? [{ id: 'other', name: 'Team', running: false }] : [])] }),
      workspace_open: () => { running = true; return {}; },
      runtime_identity_get: () => ({ installation_id: 'local', account_scope_id: 'a', browser_instance_id: 'b' }),
      task_open: () => ({ task_id: 'native' }),
      page_bind: () => ({ ...args, created: true, tab_id: 'bound', control_id: 'control', document_id: 'doc',
        value: { text: 'first view' } }),
      page_snapshot: () => ({ document_id: 'doc', value: { text: 'updated' } }),
      fill_form: () => ({ ...args, workflow: 'fill_form', task_id: 'native', label: 'main', completed_steps: 3,
        value: { fields: args.fields, buttons: [{ element_ref: 'expired', target: { name: 'Preview' } }] } }),
      page_evaluate: () => readError || { document_id: 'doc', value: { rows: [['Example']], rowCount: 1 } },
      task_inspect: () => ({ eligible: !paused, inspection_id: 'private',
        blocked: paused ? [{ label: 'main', error: 'human_control' }] : [], outcome_review_required: !!review,
        pages: { main: { tab_id: 'bound', control_id: 'control', paused: !!paused,
          snapshot: { document_id: 'doc', value: { text: 'private-content', elements: [], truncated: false } } } } }),
      task_recover: () => ({ eligible: true, blocked: [], pages: { main: { tab_id: 'bound', control_id: 'control' } } }),
      task_finish: () => ({ finished: !failCleanup, pages: { main: { status: failCleanup ? 'failed' : 'released' } } }),
      tabs_list: () => ({ tabs: [] }),
    };
    const result = method === 'initialize' ? { protocolVersion: '2025-11-25' } : { structuredContent: tools[params.name]() };
    return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'MCP-Session-Id': 'fixture' } });
  };
}
const fixtureCli = (args, input = '', options = {}, entry = 'cli.mjs') => spawnSync(process.execPath, [
  '--import', 'data:text/javascript,' + encodeURIComponent(
    "import { appendFileSync } from 'node:fs'; (" + fixtureFetch.toString() + ')(' + JSON.stringify(options) + ', appendFileSync)'),
  fileURLToPath(new URL('../' + entry, import.meta.url)), '--workspace', 'w', ...args,
], { input, env: { ...environment, MANTA_MCP_KEY: 'synthetic-key' }, encoding: 'utf8', timeout: 15_000 });

test('CLI prepares a workspace without a script or task file', () => {
  const checked = fixtureCli(['--prepare']);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).running, false);
  const result = fixtureCli(['--prepare', '--workspace-name', 'Team', '--open-workspace']);
  assert.equal(result.status, 0, result.stderr);
  const prepared = JSON.parse(result.stdout);
  assert.equal(prepared.workspace_id, 'w');
  assert.equal(prepared.running, true);
  assert.equal(prepared.opened, true);
  assert(!('task_id' in prepared));
});

test('CLI prepares and creates in one connection with no duplicate grant lookup or persisted status', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manta-preparation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'task.json');
  const args = ['--new', '--task-file', file, '--body', '--workspace-name', 'Team'];
  const result = fixtureCli([...args, '--open-workspace'], 'return globalThis.fixtureCalls');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.workspace.name, 'Team');
  assert.equal(output.workspace.opened, true);
  assert.equal(output.workspace.running, true);
  assert.deepEqual(output.result, ['capabilities_get', 'runtime_identity_get', 'workspaces_list',
    'workspace_open', 'workspaces_list']);
  const saved = await readFile(file, 'utf8');
  assert.equal(JSON.parse(saved).workspace_id, 'w');
  assert.doesNotMatch(saved, /Team|missing_features|preparedWorkspace/);
  const again = fixtureCli([...args, '--open-workspace'], 'throw Error("must not run")');
  assert.equal(JSON.parse(again.stderr).error, 'task_exists');
  assert.equal(await readFile(file, 'utf8'), saved);
});

test('CLI refuses a stopped or mismatched workspace before the task script runs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manta-refused-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'task.json');
  const args = ['--new', '--task-file', file, '--body', '--workspace-name'];
  const stopped = fixtureCli([...args, 'Team'], 'throw Error("must not run")');
  assert.equal(stopped.status, 1);
  assert.equal(JSON.parse(stopped.stderr).error, 'workspace_not_running');
  const mismatch = fixtureCli([...args, 'Different', '--open-workspace'], 'throw Error("must not run")');
  assert.equal(mismatch.status, 1);
  const error = JSON.parse(mismatch.stderr);
  assert.equal(error.error, 'workspace_identity_mismatch');
  assert.equal(error.reason, 'name_mismatch');
  assert.match(error.hint, /--workspace ID --prepare/);
  assert.doesNotMatch(mismatch.stderr, /--open-workspace|Team/);
  assert.equal(error.may_have_effects, false);
  assert.equal(error.automatic_retry, false);
  const duplicate = fixtureCli([...args, 'Team', '--open-workspace'], 'throw Error("must not run")', { duplicate: true });
  assert.equal(duplicate.status, 1);
  assert.equal(JSON.parse(duplicate.stderr).reason, 'duplicate_name');
  assert.doesNotMatch(duplicate.stderr, /--prepare|--open-workspace|Team|other/);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

async function onePageFixture(t, body, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'manta-single-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'task.json'), trace = join(dir, 'requests.jsonl');
  const url = 'https://fixture.test/path?q=sample';
  const result = fixtureCli(['--new', '--task-file', file, '--workspace-name', 'Team', '--open-workspace',
    '--one-page', url, '--body'], body, { native: true, ...options, trace });
  const calls = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const saved = await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  assert.doesNotMatch(saved || '', /fixture.test|first view|updated/);
  return { result, calls, url, saved: saved && JSON.parse(saved) };
}

test('CLI one-page binds once, awaits the returned evidence and preserves handoffs on finish', async t => {
  const { result, calls, url, saved } = await onePageFixture(t, 'return page.snapshot().then(s => s.value.text)');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.result, 'updated');
  assert.equal(output.workspace.opened, true);
  assert.equal(output.state, 'finished');
  assert.equal(saved.state, output.state);
  assert.equal(saved.task_id, output.task_id);
  assert.equal(saved.pages.main.tab_id, 'bound');
  assert.deepEqual(calls.map(c => c.name), ['capabilities_get', 'runtime_identity_get', 'workspaces_list',
    'workspace_open', 'workspaces_list', 'task_open', 'page_bind', 'page_snapshot', 'task_finish']);
  assert.deepEqual(calls.at(-3).arguments, { workspace_id: 'w', task_id: 'native', label: 'main', url });
  assert.deepEqual(calls.at(-1).arguments, { workspace_id: 'w', task_id: 'native',
    preserve_handoffs: true, close_created: false });
});

test('CLI one-page rejects unsupported cleanup before opening a workspace', async t => {
  const { result, calls, saved } = await onePageFixture(t, 'return 1', { preserve: false });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stderr).error, 'capability_unavailable');
  assert.deepEqual(calls.map(c => c.name), ['capabilities_get']);
  assert.equal(saved, undefined);
});

test('CLI one-page keeps the original binding when evidence is missing or still pending', async t => {
  for (const body of ['await page.snapshot()', 'page.snapshot(); return 1']) {
    const { result, calls, saved } = await onePageFixture(t, body, { pending: true });
    assert.equal(result.status, 1, result.stderr);
    const error = JSON.parse(result.stderr);
    assert.equal(error.error, 'result_unverified');
    assert.equal(error.task_id, saved.task_id);
    assert.equal(saved.state, 'halted');
    assert.equal(saved.pages.main.tab_id, 'bound');
    assert.equal(saved.failure.may_have_effects, true);
    assert.equal(error.automatic_retry, false);
    assert.deepEqual(calls.slice(6).map(c => c.name), ['page_bind', 'page_snapshot']);
  }
});

test('CLI one-page reports cleanup failure with the original task and never repeats the script', async t => {
  const { result, calls, saved } = await onePageFixture(t, 'return page.initialSnapshot.value', { failCleanup: true });
  assert.equal(result.status, 1);
  const error = JSON.parse(result.stderr);
  assert.equal(error.error, 'cleanup_failed');
  assert.equal(error.task_id, saved.task_id);
  assert.equal(error.state, 'cleanup_failed');
  assert.equal(error.next, 'finish_only');
  assert.equal(saved.state, error.state);
  assert.equal(error.may_have_effects, true);
  assert.equal(error.automatic_retry, false);
  assert.deepEqual(calls.slice(6).map(c => c.name), ['page_bind', 'task_finish']);
});

test('CLI reports the halted task ID and inspects without changing active or halted records', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manta-inspection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'task.json');
  const created = fixtureCli(['--task-file', file, '--new', '--body'], 'return null');
  assert.equal(created.status, 0, created.stderr);
  assert(!('workspace' in JSON.parse(created.stdout)));
  const { task_id } = JSON.parse(created.stdout);
  const args = ['--task-file', file, '--task-id', task_id];
  const active = await readFile(file, 'utf8');
  const refused = fixtureCli([...args, '--inspect']);
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stderr).error, 'task_not_halted');
  assert.equal(await readFile(file, 'utf8'), active);
  const failed = fixtureCli([...args, '--body'], "throw Error('test failure')");
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stderr).task_id, task_id);
  const halted = await readFile(file, 'utf8');
  const inspected = fixtureCli([...args, '--inspect']);
  assert.equal(inspected.status, 0, inspected.stderr);
  const summary = JSON.parse(inspected.stdout);
  assert.equal(summary.task_id, task_id);
  assert.equal(summary.state, 'halted');
  assert.equal(summary.result.outcome_review_required, true);
  assert.equal(summary.result.next, 'verify_outcome');
  assert.equal(summary.result.failure.code, 'script_error');
  assert(!('inspection_id' in summary.result));
  assert.equal(await readFile(file, 'utf8'), halted);
});

test('CLI finish-only preserves handoffs and never calls the original page again', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manta-finish-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'task.json'), trace = join(dir, 'trace');
  const options = { native: true, trace };
  const failed = fixtureCli(['--task-file', file, '--new', '--open-workspace',
    '--one-page', 'https://fixture.test/', '--body'], 'return page.snapshot()', { ...options, failCleanup: true });
  assert.equal(failed.status, 1);
  const { task_id } = JSON.parse(failed.stderr);
  const args = ['--task-file', file, '--task-id', task_id];
  const before = await readFile(file, 'utf8');
  const summary = fixtureCli([...args, '--inspect'], '', options);
  assert.equal(summary.status, 0, summary.stderr);
  assert.deepEqual(JSON.parse(summary.stdout).result, { cleanup_pending: true, next: 'finish_only' });
  assert.equal(await readFile(file, 'utf8'), before);
  const finished = fixtureCli([...args, '--finish-only'], '', options);
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal(JSON.parse(finished.stdout).state, 'finished');
  const calls = (await readFile(trace, 'utf8')).trim().split('\n').map(s => JSON.parse(s));
  assert.equal(calls.filter(c => c.name === 'page_snapshot').length, 1);
  assert.equal(calls.filter(c => c.name === 'page_bind').length, 1);
  const ends = calls.filter(c => c.name === 'task_finish');
  assert.equal(ends.length, 2);
  assert.deepEqual(ends[1].arguments, { workspace_id: 'w', task_id: 'native',
    close_created: false, preserve_handoffs: true });
});

const compactRequest = { job: 'sample', url: 'https://fixture.test/', selector: 'article', fields: { name: 'h2' } };
async function compactFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manta-compact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const trace = join(dir, 'requests.jsonl');
  const run = (flags, raw, options = {}) => fixtureCli(
    ['--workspace-name', 'Team', '--state-dir', dir, '--open-workspace', ...flags],
    raw, { native: true, trace, ...options }, 'compact.mjs');
  const call = (name, args, options) => {
    const child = run(['--call', name], JSON.stringify(args), options);
    assert.equal(child.stderr, '');
    const out = JSON.parse(child.stdout);
    assert.equal(child.status, out.error ? 1 : 0);
    return out;
  };
  return { call, run, file: join(dir, 'job-sample.json'),
    calls: async () => (await readFile(trace, 'utf8')).trim().split('\n').map(s => JSON.parse(s)) };
}

test('compact stdio advertises bounded tools and returns one verified result without script or duplicate dispatch', async t => {
  const { run, calls, file } = await compactFixture(t);
  const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const request = { name: 'read_records', arguments: compactRequest };
  const child = run(['--stdio'], [
    rpc(0, 'tools/list'), rpc(1, 'initialize'), rpc(undefined, 'notifications/initialized'),
    rpc(2, 'tools/list'), rpc(3, 'tools/call', { name: 'page_evaluate' }),
    rpc(4, 'tools/call', request), rpc(5, 'tools/call', request),
  ].join('\n'));
  assert.equal(child.status, 0, child.stderr);
  const replies = child.stdout.trim().split('\n').map(s => JSON.parse(s));
  assert.equal(replies.length, 6);
  const get = id => replies.find(v => v.id === id);
  assert.equal(get(0).error.code, -32002);
  assert.equal(get(1).result.protocolVersion, '2025-11-25');
  const listed = get(2).result.tools;
  assert.deepEqual(listed.map(t => t.name),
    ['sort_table', 'fill_form', 'read_table', 'read_records', 'inspect_task', 'release_task']);
  assert(listed.every(t => t.inputSchema.additionalProperties === false));
  assert.equal(get(3).error.code, -32602);
  assert.equal(get(5).error.code, -32000);
  assert.equal(get(4).result.isError, false);
  const data = JSON.parse(get(4).result.content[0].text);
  assert.equal(data.state, 'finished');
  assert.deepEqual(data.result, { rowCount: 1, rows: [{ name: 'Example' }], truncated: false });
  assert.equal(JSON.parse(await readFile(file, 'utf8')).task_id, data.task_id);
  assert.doesNotMatch(child.stdout, /synthetic-key|first view|control_id/);
  assert.deepEqual((await calls()).map(c => c.name), ['capabilities_get', 'runtime_identity_get',
    'workspaces_list', 'workspace_open', 'workspaces_list', 'task_open', 'page_bind', 'page_evaluate', 'task_finish']);
});

test('compact native workflow requests a preview and drops released references', async t => {
  const { call, calls } = await compactFixture(t);
  const fields = { Title: 'June' };
  const response = call('fill_form', { job: 'form', url: compactRequest.url, fields }, { workflows: true });
  assert.deepEqual(response.result, { fields, completed_steps: 3 });
  const trace = await calls();
  assert.equal(trace.find(c => c.name === 'page_bind').arguments.compact, true);
  assert.deepEqual(trace.slice(-3).map(c => c.name), ['page_bind', 'fill_form', 'task_finish']);
});

test('compact rejects untrusted overrides and malformed arguments before discovery or task creation', async t => {
  const { run, call, calls, file } = await compactFixture(t);
  for (const extra of [{ expression: '1' }, { workspace_id: 'other' }, { url: 'file:///local' },
    { url: 'https://user:password@fixture.test/' }, { job: '../other' }, { limit: 101 }, { fields: { a: false } },
    { fields: { a: 'a'.repeat(4097) } }]) {
    const result = call('read_records', { ...compactRequest, ...extra });
    assert.match(result.error, /^invalid_(arguments|url)$/);
    assert.equal(result.automatic_retry, false);
  }
  const bad = run(['--call', 'read_records', '--body'], 'throw Error()');
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(run(['--call', 'read_records'], '{').stdout).error, 'invalid_arguments');
  assert.equal(JSON.parse(run(['--call', 'read_records'], 'x'.repeat(150000)).stdout).error, 'invalid_arguments');
  const base = { job: 'sample', url: compactRequest.url };
  assert.equal(call('fill_form', { ...base, fields: { Note: 'x' }, fill_mode: 'copy' }).error,
    'invalid_arguments');
  assert.equal(call('sort_table', { ...base, column: 'Score', direction: 'ascending', search: 'x\ny' }).error,
    'invalid_arguments');
  await assert.rejects(calls(), { code: 'ENOENT' });
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const mismatch = call('read_records', compactRequest, { duplicate: true });
  assert.equal(mismatch.error, 'workspace_identity_mismatch');
  assert.deepEqual((await calls()).map(c => c.name), ['capabilities_get', 'runtime_identity_get', 'workspaces_list']);
});

test('compact refuses repeated jobs and only retries pending cleanup for the original task', async t => {
  const { call, calls } = await compactFixture(t);
  const failed = call('read_records', compactRequest, { failCleanup: true });
  assert.equal(failed.state, 'cleanup_failed');
  const job = { job: failed.job, task_id: failed.task_id };
  assert.equal(call('read_records', compactRequest).error, 'task_exists');
  assert.equal(call('release_task', { ...job, task_id: 'other' }).error, 'task_identity_mismatch');
  assert.equal(call('inspect_task', job).result.cleanup_pending, true);
  assert.equal(call('release_task', job).state, 'finished');
  const trace = await calls();
  for (const name of ['task_open', 'page_bind', 'workspace_open', 'page_evaluate'])
    assert.equal(trace.filter(c => c.name === name).length, 1);
  const finishes = trace.filter(c => c.name === 'task_finish');
  assert.equal(finishes.length, 2);
  assert(finishes.every(c => c.arguments.preserve_handoffs && !c.arguments.close_created));
});

test('compact task inspection cannot override native outcome review or authorize input', async t => {
  const { call, calls, file } = await compactFixture(t);
  const failed = call('read_records', compactRequest,
    { readError: { error: 'strict_locator', execution_status: 'not_dispatched' } });
  assert.equal(failed.state, 'halted');
  const job = { job: failed.job, task_id: failed.task_id };
  const saved = await readFile(file, 'utf8');
  const summary = call('inspect_task', job, { review: true });
  assert.equal(summary.result.outcome_review_required, true);
  assert.equal(summary.result.next, 'verify_outcome');
  assert.doesNotMatch(JSON.stringify(summary), /private|inspection_id|control_id/);
  const blocked = call('release_task', job, { review: true });
  assert.equal(blocked.error, 'outcome_review_required');
  assert.equal(blocked.may_have_effects, true);
  assert.equal(blocked.next, 'verify_outcome');
  assert.equal(await readFile(file, 'utf8'), saved);
  assert.equal(call('release_task', job).state, 'finished');
  const trace = await calls();
  assert.equal(trace.filter(c => c.name === 'task_inspect').length, 3);
  assert.equal(trace.filter(c => c.name === 'task_recover').length, 1);
  assert.equal(trace.at(-2).arguments.outcome, 'no_effects');
  assert.equal(trace.at(-1).name, 'task_finish');
  assert.equal(trace.filter(c => c.name === 'page_bind').length, 1);
});

test('compact tasks with uncertain effects cannot be released without full review', async t => {
  const { call, calls } = await compactFixture(t);
  const failed = call('read_records', compactRequest,
    { readError: { error: 'human_control', execution_status: 'dispatched', message: 'synthetic-key' } });
  assert.equal(failed.may_have_effects, true);
  assert.equal(failed.recovery, 'wait_for_user');
  assert.equal(failed.next, 'wait_for_user');
  assert.doesNotMatch(JSON.stringify(failed), /synthetic-key/);
  const decision = call('release_task', { job: failed.job, task_id: failed.task_id });
  assert.equal(decision.error, 'outcome_review_required');
  assert(!(await calls()).some(c => ['task_recover', 'task_finish', 'control_acquire'].includes(c.name)));
});

test('compact release freshly detects takeover even after an eligible summary', async t => {
  const { call, calls, file } = await compactFixture(t);
  const { job, task_id } = call('read_records', compactRequest,
    { readError: { error: 'strict_locator', execution_status: 'not_dispatched' } });
  const saved = await readFile(file, 'utf8');
  assert.equal(call('inspect_task', { job, task_id }).result.next, 'finish_only');
  const refused = call('release_task', { job, task_id }, { paused: true });
  assert.equal(refused.next, 'wait_for_user');
  assert.equal(refused.error, 'human_control');
  assert.equal(call('inspect_task', { job, task_id }, { paused: true }).result.next, 'wait_for_user');
  assert.equal(await readFile(file, 'utf8'), saved);
  assert(!(await calls()).some(c => ['task_recover', 'task_finish', 'control_acquire'].includes(c.name)));
});

test('compact cancellation stops a matching request before opening and ignores foreign IDs', async t => {
  const { run, calls } = await compactFixture(t);
  const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const child = run(['--stdio'], [
    rpc(0, 'initialize'), rpc(undefined, 'notifications/initialized'),
    rpc(1, 'tools/call', { name: 'read_records', arguments: compactRequest }),
    rpc(undefined, 'notifications/cancelled', { requestId: 7 }),
    rpc(2, 'ping'), rpc(undefined, 'notifications/cancelled', { requestId: 1 }),
  ].join('\n'));
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(child.stdout.trim().split('\n').map(s => JSON.parse(s).id), [0, 2]);
  await assert.rejects(calls(), { code: 'ENOENT' });
});

test('compact client caches capabilities but verifies workspace and runtime for every job', async t => {
  const { CompactSession } = await import('../compact-session.mjs');
  const { MantaClient } = await import('../index.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'manta-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const session = new CompactSession({ workspaceId: 'w', name: 'Team', open: true, directory: dir });
  const context = {};
  fixtureFetch({ native: true }, undefined, context);
  session.client = new MantaClient({ key: 'fixture', fetch: context.fetch });
  for (const job of ['first', 'second']) {
    const result = await session.run('read_records', { ...compactRequest, job }, new AbortController().signal);
    assert.equal(result.state, 'finished');
  }
  const names = context.fixtureCalls;
  assert.equal(names.filter(n => n === 'capabilities_get').length, 1);
  assert.equal(names.filter(n => n === 'workspace_open').length, 1);
  assert.equal(names.filter(n => n === 'runtime_identity_get').length, 2);
  assert.equal(names.filter(n => n === 'workspaces_list').length, 3);
});
