// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { MantaClient, MantaTask, MantaError } from '../index.mjs';

class FixtureClient {
  endpoint = 'http://127.0.0.1:19463/mcp';
  identity = { installation_id: 'installation', account_scope_id: 'account', browser_instance_id: 'instance' };
  calls = []; paused = false; expired = false; unknown = false; next = 0; created = false;
  async tool(name, args = {}) {
    this.calls.push({ name, ...args });
    if (name === 'runtime_identity_get') return { ...this.identity };
    if (name === 'workspaces_list') return { workspaces: [{ id: 'workspace' }] };
    if (name === 'tabs_list') return { tabs: [{ id: 'user-tab', controlled: false, ready: true }, ...(this.created ? [{ id: 'created-tab', controlled: false, ready: true }] : [])] };
    if (name === 'tab_create') { this.created = true; return { tab_id: 'created-tab' }; }
    if (name === 'control_status') {
      if (this.expired) throw new MantaError('invalid_control');
      return { paused: this.paused, ...(this.pauseReason && { pause_reason: this.pauseReason }) };
    }
    if (name === 'control_acquire') {
      if (this.paused) throw new MantaError('human_control');
      this.expired = false; return { control_id: `control-${++this.next}` };
    }
    if (name === 'page_snapshot') return { document_id: 'fresh-document', value: { elements: [] } };
    if (name === 'page_act' && this.unknown) throw new MantaError('outcome_unknown');
    return { document_id: 'fresh-document' };
  }
  async cancelPending() { this.calls.push({ name: 'cancelPending' }); }
}
const fixture = async (t, configure = () => {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'Manta 任务 '));
  const tasks = [];
  t.after(async () => { try { for (const item of tasks.reverse()) await item.close(); } finally { await rm(dir, { recursive: true, force: true }); } });
  const client = new FixtureClient();
  configure(client);
  const file = join(dir, '草稿 state.json');
  const task = await MantaTask.open(client, { file, workspaceId: 'workspace', create: true });
  tasks.push(task);
  return { client, file, task, track: value => tasks.push(value) };
};

test('goto only forwards an explicit init script to a capable browser', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('start', { tabId: 'user-tab' });
  const url = 'https://a.test/';
  const init_script = 'window.marker = "early"';
  const before = client.calls.length;
  await assert.rejects(page.goto(url, { init_script }), { code: 'capability_unavailable' });
  assert.equal(client.calls.length, before);
  client.capabilities = { features: { page_navigate_init_script: true } };
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    const result = await original(name, args);
    return name === 'page_navigate' && args.init_script
      ? { document_id: 'initialized', init_script_status: 'executed' } : result;
  };
  await page.goto(url, { init_script, wait_until: 'load' });
  await page.goto(url);
  const [first, second] = client.calls.slice(before);
  assert.equal(first.name, 'page_navigate');
  assert.equal(first.init_script, init_script);
  assert.equal(first.document_id, 'fresh-document');
  assert.equal(second.name, 'page_navigate');
  assert.equal(second.document_id, 'initialized');
  assert.equal(Object.hasOwn(second, 'init_script'), false);
  client.tool = original;
  await assert.rejects(page.goto(url, { init_script }),
    { code: 'invalid_tool_response', mayHaveEffects: true, automaticRetry: false });
  assert.equal(client.calls.filter(c => c.name === 'page_navigate').length, 3);
  assert.equal(task.record.state, 'halted');
});

test('semantic observation consumes cursors and follows same-origin documents', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('watch', { tabId: 'user-tab' });
  client.capabilities = { features: { semantic_subscriptions: true, same_origin_semantic_observation: true } };
  const original = client.tool.bind(client);
  const results = [
    { cursor: 3, event: { method: 'Manta.semantic_changed', sequence: 3, metadata: { watch_id: 'other', satisfied: true } } },
    { observation_status: 'idle', timed_out: true },
    { document_id: 'new-document', cursor: 4, event: { method: 'Manta.semantic_changed', sequence: 4, metadata: { watch_id: 'ready', document_id: 'new-document', satisfied: false } } },
    { document_id: 'new-document', cursor: 5, event: { method: 'Manta.semantic_changed', sequence: 5, metadata: { watch_id: 'ready', document_id: 'new-document', satisfied: true } } },
  ];
  client.tool = async (name, args) => {
    if (name !== 'page_wait_event') return original(name, args);
    client.calls.push({ name, ...args });
    return results.shift();
  };
  const condition = { type: 'element', selector: '#ready', state: 'attached' };
  const result = await page.observe(condition, { id: 'ready', lifetime: 'same_origin', timeoutMs: 1000, replaceSubscriptions: true });
  assert.equal(result.cursor, 5);
  assert.equal(page.document, 'new-document');
  const calls = client.calls.filter(c => c.name === 'page_wait_event');
  assert.deepEqual(calls.map(c => c.after), [0, 3, 3, 4]);
  assert.equal(calls.at(-1).document_id, 'new-document');
  const subscription = client.calls.find(c => c.name === 'page_subscribe');
  assert.deepEqual(subscription.semantic, [{ id: 'ready', condition }]);
  assert.equal(subscription.semantic_lifetime, 'same_origin');
});

test('semantic observation stops on retirement, timeout, and unknown transport', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('watch', { tabId: 'user-tab' });
  client.capabilities = { features: { semantic_subscriptions: true } };
  const original = client.tool.bind(client);
  let mode = 'retired';
  client.tool = async (name, args) => {
    if (name !== 'page_wait_event') return original(name, args);
    client.calls.push({ name, ...args });
    if (mode === 'retired') return { observation_status: 'retired', document_id: 'changed', needs_observation: true };
    if (mode === 'idle') { await new Promise(resolve => setTimeout(resolve, 5)); return { observation_status: 'idle', timed_out: true }; }
    throw new MantaError('transport_unknown');
  };
  const condition = { type: 'element', selector: '#ready', state: 'attached' };
  assert.equal((await page.observe(condition, { replaceSubscriptions: true })).observation_status, 'retired');
  assert.equal(page.document, null);
  await page.snapshot();
  mode = 'idle';
  assert.deepEqual(await page.observe(condition, { timeoutMs: 1, replaceSubscriptions: true }),
    { observation_status: 'idle', timed_out: true, deadlineReached: true });
  mode = 'unknown';
  const before = client.calls.filter(c => c.name === 'page_wait_event').length;
  await assert.rejects(page.observe(condition, { replaceSubscriptions: true }), { code: 'transport_unknown' });
  assert.equal(client.calls.filter(c => c.name === 'page_wait_event').length, before + 1);
  assert.equal(task.record.state, 'halted');
});

test('semantic observation rejects unsupported capabilities before subscription', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('watch', { tabId: 'user-tab' });
  assert.throws(() => page.observe({ type: 'url', value: '/ready' }, { replaceSubscriptions: true }),
    { code: 'capability_unavailable' });
  client.capabilities = { features: { semantic_subscriptions: true } };
  assert.throws(() => page.observe({ type: 'url', value: '/ready' }, { replaceSubscriptions: true, lifetime: 'same_origin' }),
    { code: 'capability_unavailable', detail: { feature: 'same_origin_semantic_observation' } });
  assert.equal(client.calls.some(c => c.name === 'page_subscribe'), false);
});

test('semantic observation rejects a concurrent observer and releases its local owner', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('watch', { tabId: 'user-tab' });
  client.capabilities = { features: { semantic_subscriptions: true } };
  const original = client.tool.bind(client);
  let entered, complete;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { complete = resolve; });
  client.tool = async (name, args) => {
    if (name !== 'page_wait_event') return original(name, args);
    client.calls.push({ name, ...args }); entered(); return pending;
  };
  const condition = { type: 'url', value: '/ready' };
  const first = page.observe(condition, { replaceSubscriptions: true });
  await started;
  assert.throws(() => page.observe(condition, { replaceSubscriptions: true }), { code: 'observation_in_progress' });
  assert.throws(() => page.subscribe({ network: true }), { code: 'observation_in_progress' });
  assert.equal(client.calls.filter(c => c.name === 'page_subscribe').length, 1);
  complete({ observation_status: 'retired' });
  await first;
  assert.equal(task.observations.size, 0);
});

test('semantic observation rejects an earlier subscription still in flight', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('watch', { tabId: 'user-tab' });
  client.capabilities = { features: { semantic_subscriptions: true } };
  const original = client.tool.bind(client);
  let complete;
  const pending = new Promise(resolve => { complete = resolve; });
  client.tool = async (name, args) => {
    if (name === 'page_subscribe' && args.network) {
      client.calls.push({ name, ...args }); return pending;
    }
    if (name === 'page_wait_event') return { observation_status: 'retired' };
    return original(name, args);
  };
  const subscribing = page.subscribe({ network: true });
  assert.throws(() => page.observe({ type: 'url', value: '/ready' }, { replaceSubscriptions: true }),
    { code: 'subscription_in_progress' });
  assert.throws(() => page.subscribe({ dialogs: true }), { code: 'subscription_in_progress' });
  assert.equal(client.calls.filter(c => c.name === 'page_subscribe').length, 1);
  complete({ document_id: 'fresh-document' });
  await subscribing;
  assert.equal(task.subscriptions.size, 0);
  assert.equal((await page.observe({ type: 'url', value: '/ready' }, { replaceSubscriptions: true })).observation_status, 'retired');
});

test('semantic observation consumes old-document events without reviving their refs', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('watch', { tabId: 'user-tab' });
  client.capabilities = { features: { semantic_subscriptions: true, same_origin_semantic_observation: true } };
  const original = client.tool.bind(client);
  let waits = 0;
  client.tool = async (name, args) => {
    if (name !== 'page_wait_event') return original(name, args);
    client.calls.push({ name, ...args });
    if (++waits === 2) assert.equal(args.document_id, 'current-document');
    return { document_id: 'current-document', cursor: waits,
      event: { method: 'Manta.semantic_changed', sequence: waits,
        metadata: { watch_id: 'ready', document_id: waits === 1 ? 'old-document' : 'current-document', satisfied: true } } };
  };
  const result = await page.observe({ type: 'element', selector: '#ready', state: 'actionable' },
    { id: 'ready', lifetime: 'same_origin', replaceSubscriptions: true });
  assert.equal(result.cursor, 2);
  assert.equal(page.document, 'current-document');
  assert.deepEqual(client.calls.filter(c => c.name === 'page_wait_event').map(c => c.after), [0, 1]);
});

test('semantic observation does not continue when the task closes during subscription', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('watch', { tabId: 'user-tab' });
  client.capabilities = { features: { semantic_subscriptions: true } };
  const original = client.tool.bind(client);
  let entered, complete;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { complete = resolve; });
  client.tool = async (name, args) => {
    if (name !== 'page_subscribe') return original(name, args);
    client.calls.push({ name, ...args }); entered(); return pending;
  };
  const observing = page.observe({ type: 'url', value: '/ready' }, { replaceSubscriptions: true });
  await started;
  await task.close();
  complete({ document_id: 'fresh-document' });
  await assert.rejects(observing, { code: 'task_inactive' });
  assert.equal(page.document, null);
  assert.equal(task.observations.size, 0);
  assert.equal(client.calls.some(c => c.name === 'page_wait_event'), false);
});

test('semantic observation does not reissue waits while task finish drains calls', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('watch', { tabId: 'user-tab' });
  client.capabilities = { features: { semantic_subscriptions: true } };
  const original = client.tool.bind(client);
  let entered, complete;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { complete = resolve; });
  client.tool = async (name, args) => {
    if (name !== 'page_wait_event') return original(name, args);
    client.calls.push({ name, ...args }); entered(); return pending;
  };
  const observing = page.observe({ type: 'url', value: '/ready' }, { replaceSubscriptions: true });
  await started;
  const finishing = task.finish();
  complete({ observation_status: 'idle', timed_out: true });
  await assert.rejects(observing, { code: 'task_inactive' });
  await finishing;
  assert.equal(client.calls.filter(c => c.name === 'page_wait_event').length, 1);
  assert.equal(client.calls.filter(c => c.name === 'page_subscribe').length, 1);
  assert.equal(task.observations.size, 0);
});

test('semantic observation rejects malformed event identities and cursors', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('watch', { tabId: 'user-tab' });
  client.capabilities = { features: { semantic_subscriptions: true } };
  const original = client.tool.bind(client);
  let event;
  client.tool = async (name, args) => name === 'page_wait_event' ? event : original(name, args);
  for (const invalid of [
    { cursor: 1, event: { method: 'Manta.dialog_opened', sequence: 1, metadata: { watch_id: 'ready', satisfied: true } } },
    { cursor: 2, event: { method: 'Manta.semantic_changed', sequence: 1, metadata: { watch_id: 'ready', satisfied: true } } },
    { cursor: 0, event: { method: 'Manta.semantic_changed', sequence: 0, metadata: { watch_id: 'ready', satisfied: true } } },
    { document_id: 'fresh-document', cursor: 1, event: { method: 'Manta.semantic_changed', sequence: 1, metadata: { watch_id: 'ready', satisfied: true } } },
  ]) {
    event = invalid;
    await assert.rejects(page.observe({ type: 'url', value: '/ready' }, { id: 'ready', replaceSubscriptions: true }),
      { code: 'invalid_tool_response' });
  }
});

test('semantic observation deadline includes subscription time', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('watch', { tabId: 'user-tab' });
  client.capabilities = { features: { semantic_subscriptions: true } };
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    if (name === 'page_subscribe') await new Promise(resolve => setTimeout(resolve, 5));
    return original(name, args);
  };
  assert.deepEqual(await page.observe({ type: 'url', value: '/ready' }, { timeoutMs: 1, replaceSubscriptions: true }),
    { observation_status: 'idle', timed_out: true, deadlineReached: true });
  assert.equal(client.calls.some(c => c.name === 'page_wait_event'), false);
  const subscriptions = client.calls.filter(c => c.name === 'page_subscribe');
  assert.equal(subscriptions.length, 2);
  assert.equal(subscriptions[1].semantic, undefined);
  assert.equal(task.observations.size, 0);
});

test('semantic observation reports cleanup failure without replay', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('watch', { tabId: 'user-tab' });
  client.capabilities = { features: { semantic_subscriptions: true } };
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    if (name === 'page_subscribe' && !args.semantic) {
      client.calls.push({ name, ...args });
      throw new MantaError('transport_unknown');
    }
    if (name === 'page_subscribe') await new Promise(resolve => setTimeout(resolve, 5));
    return original(name, args);
  };
  await assert.rejects(page.observe({ type: 'url', value: '/ready' }, { timeoutMs: 1, replaceSubscriptions: true }),
    { code: 'transport_unknown' });
  assert.equal(client.calls.filter(c => c.name === 'page_subscribe').length, 2);
  assert.equal(task.observations.size, 0);
  assert.equal(task.record.state, 'halted');
});

test('network body helpers bind observed responses and keep payloads out of task records', async t => {
  const { client, file, task } = await fixture(t);
  const page = await task.page('network', { tabId: 'user-tab' });
  await assert.rejects(async () => page.subscribe({ network: true, network_bodies: true }), { code: 'capability_unavailable' });
  client.capabilities = { features: { network_response_bodies: true } };
  await page.subscribe({ network: true, network_bodies: true });
  const filter = { url: 'https://account.example.test/api/me', method: 'GET', frame: 'main' };
  const subscriptions = () => client.calls.filter(c => c.name === 'page_subscribe');
  const previous = subscriptions().length;
  await assert.rejects(async () => page.subscribe({ network: true, network_bodies: true, network_body_filter: filter }),
    { code: 'capability_unavailable' });
  assert.equal(subscriptions().length, previous);
  client.capabilities.features.network_body_filter = true;
  await page.subscribe({ network: true, network_bodies: true, network_body_filter: filter });
  assert.deepEqual(subscriptions().at(-1).network_body_filter, filter);
  const literal = { ...filter, url: filter.url + '?z=private-query-marker&z=%26&a=' };
  const reference = { ...filter, query_ref: '01234567-89ab-4def-8abc-0123456789ab' };
  const subscribe = value => page.subscribe({ network: true, network_bodies: true, network_body_filter: value });
  for (const value of [literal, reference]) {
    await assert.rejects(async () => subscribe(value), { code: 'capability_unavailable',
      detail: { feature: 'network_body_filter_query' } });
  }
  client.capabilities.features.network_body_filter_query = true;
  for (const value of [{ ...literal, query_ref: reference.query_ref },
    { ...reference, query_ref: reference.query_ref.toUpperCase() }, { ...reference, query_ref: null }]) {
    await assert.rejects(async () => subscribe(value), { code: 'invalid_tool_arguments' });
  }
  assert.equal(subscriptions().length, previous + 1);
  for (const value of [literal, reference]) {
    await subscribe(value);
    assert.deepEqual(subscriptions().at(-1).network_body_filter, value);
  }
  await assert.rejects(async () => page.networkBody('response', { response_id: 'other' }), { code: 'reserved_option' });
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    const result = await original(name, args);
    return name === 'page_network_body' ? { ...result, body: 'synthetic-response-private', base64_encoded: false } : result;
  };
  const result = await page.networkBody('response', { max_bytes: 1024 });
  assert.equal(result.body, 'synthetic-response-private');
  assert.equal(client.calls.at(-1).response_id, 'response');
  assert.equal(client.calls.at(-1).max_bytes, 1024);
  assert.equal(client.calls.at(-1).document_id, 'fresh-document');
  assert.equal(client.calls.filter(c => c.name === 'page_network_body').length, 1);
  const record = await readFile(file, 'utf8');
  assert(!record.includes('synthetic-response-private'));
  assert(!record.includes('private-query-marker'));
  assert(!record.includes(reference.query_ref));
  assert(!record.includes('response_id'));
});

test('account route discovery only dispatches metadata-only subscriptions on supporting servers', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('routes', { tabId: 'user-tab' });
  const options = { network: true, network_account_routes: true };
  const subscriptions = () => client.calls.filter(c => c.name === 'page_subscribe');
  const previous = subscriptions().length;
  await assert.rejects(async () => page.subscribe(options), { code: 'capability_unavailable' });
  client.capabilities = { features: { network_account_routes: true } };
  for (const invalid of [
    { network_account_routes: true },
    { ...options, network_bodies: true },
    { ...options, network_body_filter: { url: 'https://account.test/me', method: 'GET', frame: 'main' } },
  ]) {
    await assert.rejects(async () => page.subscribe(invalid), { code: 'invalid_tool_arguments' });
  }
  assert.equal(subscriptions().length, previous);
  await page.subscribe(options);
  assert.equal(subscriptions().at(-1).network_account_routes, true);
  assert.equal(subscriptions().at(-1).network, true);
  assert.equal(subscriptions().at(-1).network_bodies, undefined);
  const selected = { ...options, network_account_route_origin: 'https://api.example.test/' };
  await assert.rejects(async () => page.subscribe(selected), { code: 'capability_unavailable' });
  client.capabilities.features.network_account_route_origin = true;
  for (const invalid of [
    { ...selected, network_account_routes: false },
    { ...selected, network: false },
    { ...selected, network_bodies: true },
    { ...selected, network_account_route_origin: 'https://user@api.example.test' },
    { ...selected, network_account_route_origin: 'https://api.example.test:443' },
    { ...selected, network_account_route_origin: 'https://api.example.test/?' },
    { ...selected, network_account_route_origin: 'https://api.example.test/path' },
  ]) {
    await assert.rejects(async () => page.subscribe(invalid), { code: 'invalid_tool_arguments' });
  }
  assert.equal(subscriptions().length, previous + 1);
  await page.subscribe(selected);
  assert.equal(subscriptions().at(-1).network_account_route_origin, selected.network_account_route_origin);
});

test('a lost network body read is harmless and is never automatically replayed', async t => {
  const { client, task } = await fixture(t);
  client.capabilities = { features: { network_response_bodies: true } };
  const page = await task.page('network', { tabId: 'user-tab' });
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'page_network_body') throw new MantaError('transport_unknown');
    return result;
  };
  await assert.rejects(page.networkBody('response'), error => error.code === 'transport_unknown' &&
    error.category === 'observation' && error.mayHaveEffects === false);
  assert.equal(task.record.state, 'halted');
  assert.equal(client.calls.filter(c => c.name === 'page_network_body').length, 1);
});

test('a task resumes the same explicit page in another client round without persisting refs', async t => {
  const { client, file, task, track } = await fixture(t);
  const page = await task.page('draft', { tabId: 'user-tab' });
  await page.fill('#title', 'synthetic-private-text');
  const record = await readFile(file, 'utf8');
  assert(!record.includes('synthetic-private-text')); assert(!record.includes('fresh-document'));
  if (process.platform === 'win32') {
    const check = fileURLToPath(new URL('../scripts/check_private_windows_path.ps1', import.meta.url));
    const acl = JSON.parse(execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-File', check, '-LiteralPath', file,
    ], { encoding: 'utf8' }));
    assert.equal(acl.private, true, JSON.stringify(acl));
    const lockAcl = JSON.parse(execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-File', check, '-LiteralPath', `${file}.lock`,
    ], { encoding: 'utf8' }));
    assert.equal(lockAcl.private, true, JSON.stringify(lockAcl));
  } else assert.equal((await stat(file)).mode & 0o777, 0o600);
  await assert.rejects(MantaTask.open(client, { file, workspaceId: 'workspace', taskId: task.record.task_id }), { code: 'task_locked' });
  await task.close();
  client.expired = true;
  await assert.rejects(MantaTask.open(client, { file, workspaceId: 'workspace', taskId: task.record.task_id }), { code: 'invalid_control' });
  assert.equal(client.calls.filter(c => c.name === 'control_acquire').length, 1);
  const resumed = await MantaTask.open(client, { file, workspaceId: 'workspace', taskId: task.record.task_id, reacquireExpired: true });
  track(resumed);
  const restored = await resumed.page('draft', { snapshot: { max_nodes: 5 } });
  assert.equal(client.calls.at(-1).max_nodes, 5);
  assert.equal(restored.initialSnapshot.document_id, 'fresh-document');
  assert.equal(restored.binding.tab_id, 'user-tab'); assert.equal(restored.document, 'fresh-document');
  await restored.click('#save');
  assert.equal(restored.initialSnapshot, null);
  assert.equal(client.calls.filter(c => c.name === 'control_acquire').length, 2);
  assert.equal(client.calls.at(-1).document_id, 'fresh-document');
});

test('workspace preparation cannot open a workspace on a duplicate task or resume', async t => {
  const { client, file, task } = await fixture(t);
  const taskId = task.record.task_id;
  await task.close();
  let attempted = false;
  client.prepareWorkspace = async () => { attempted = true; return { running: true }; };
  const options = { file, workspaceId: 'workspace', prepare: { name: 'Team', open: true } };
  await assert.rejects(MantaTask.open(client, { ...options, create: true }), { code: 'task_exists' });
  await assert.rejects(MantaTask.open(client, { ...options, taskId }), { code: 'invalid_task_options' });
  assert.equal(attempted, false);
});

test('browser, account, workspace and task identity mismatches cannot restore writable pages', async t => {
  const { client, file, task } = await fixture(t);
  await task.page('draft', { tabId: 'user-tab' }); await task.close();
  for (const [field, value] of [['browser_instance_id', 'restarted'], ['account_scope_id', 'other-account'], ['installation_id', 'other-installation']]) {
    const previous = client.identity[field]; client.identity[field] = value;
    await assert.rejects(MantaTask.open(client, { file, workspaceId: 'workspace', taskId: task.record.task_id }), { code: 'task_identity_mismatch' });
    client.identity[field] = previous;
  }
  await assert.rejects(MantaTask.open(client, { file, workspaceId: 'workspace', taskId: 'wrong-task' }), { code: 'task_identity_mismatch' });
  await assert.rejects(MantaTask.open(client, { file, workspaceId: 'other-workspace', taskId: task.record.task_id }), { code: 'workspace_not_authorized' });
  assert.equal(client.calls.filter(c => c.name === 'control_acquire').length, 1);
});

test('paused targets and native human protection never trigger automatic takeover', async t => {
  const { client, file, task } = await fixture(t);
  await task.page('draft', { tabId: 'user-tab' }); await task.close();
  client.paused = true;
  client.pauseReason = 'confirmation_timeout';
  await assert.rejects(MantaTask.open(client, { file, workspaceId: 'workspace', taskId: task.record.task_id }),
    { code: 'human_control', detail: { pause_reason: 'confirmation_timeout' } });
  assert.equal(client.calls.filter(c => c.name === 'control_acquire').length, 1);
  client.expired = true;
  await assert.rejects(MantaTask.open(client, { file, workspaceId: 'workspace', taskId: task.record.task_id }), { code: 'invalid_control' });
  assert.equal(client.calls.filter(c => c.name === 'control_acquire').length, 1);
  await assert.rejects(MantaTask.open(client, { file, workspaceId: 'workspace', taskId: task.record.task_id, reacquireExpired: true }), { code: 'human_control' });
  assert.equal(client.calls.filter(c => c.name === 'control_acquire').length, 2);
  assert.equal(client.calls.filter(c => c.name === 'page_act').length, 0);
});

test('unknown outcomes stop later mutations and are never replayed', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('draft', { tabId: 'user-tab' });
  client.unknown = true;
  await assert.rejects(page.click('#publish'), { code: 'outcome_unknown' });
  await assert.rejects(page.fill('#title', 'retry'), { code: 'task_inactive' });
  assert.equal(client.calls.filter(c => c.name === 'page_act').length, 1);
  assert.equal(task.record.state, 'halted');
});

test('finish preserves user pages and only explicitly closes task-created pages', async t => {
  const { client, task } = await fixture(t);
  const user = await task.page('user', { tabId: 'user-tab' });
  await task.page('created', { url: 'http://fixture.test/editor' });
  await task.finish({ closeCreated: true });
  assert(client.calls.some(c => c.name === 'control_release' && c.tab_id === 'user-tab'));
  assert(client.calls.some(c => c.name === 'tab_close' && c.tab_id === 'created-tab'));
  assert(!client.calls.some(c => c.name === 'tab_close' && c.tab_id === 'user-tab'));
  await assert.rejects(user.click('#save'), { code: 'task_inactive' });
});

test('cancellation hands off every bound page and rejects later steps', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('user', { tabId: 'user-tab' });
  await task.page('created', { url: 'http://fixture.test/editor' });
  await task.cancel();
  assert.equal(client.calls.filter(c => c.name === 'control_handoff').length, 2);
  await assert.rejects(page.evaluate('window.saved++'), { code: 'task_inactive' });
});


test('page handles reject target overrides and concurrent duplicate ownership', async t => {
  const { client, task } = await fixture(t);
  const pending = task.page('draft', { tabId: 'user-tab' });
  await assert.rejects(task.page('draft', { tabId: 'other-tab' }), { code: 'page_binding_pending' });
  const page = await pending;
  await assert.rejects(page.click('#save', { tab_id: 'other-tab' }), { code: 'bound_target_override' });
  await assert.rejects(task.page('__proto__', { tabId: 'user-tab' }), { code: 'invalid_page_options' });
  assert.equal(client.calls.filter(c => c.name === 'control_acquire').length, 1);
  assert.equal(client.calls.filter(c => c.name === 'page_act').length, 0);
});


test('finish drains pending page bindings before releasing their controls', async t => {
  const { client, task } = await fixture(t);
  const original = client.tool.bind(client);
  let complete, acquired;
  const entered = new Promise(resolve => acquired = resolve);
  client.tool = async (name, args) => {
    if (name === 'control_acquire') {
      acquired(); await new Promise(resolve => complete = resolve);
    }
    return original(name, args);
  };
  const pending = task.page('late', { tabId: 'user-tab' });
  const rejected = assert.rejects(pending, { code: 'task_inactive' });
  await entered;
  const finished = task.finish();
  complete(); await finished; await rejected;
  assert(client.calls.some(c => c.name === 'control_release' && c.tab_id === 'user-tab'));
  assert.equal(task.record.state, 'finished');
});


test('new pages wait for committed readiness before acquiring exactly once', async t => {
  const { client, task } = await fixture(t);
  const original = client.tool.bind(client); let reads = 0;
  client.tool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'tabs_list') {
      ++reads;
      for (const tab of result.tabs) if (tab.id === 'created-tab') tab.ready = reads > 1;
    }
    return result;
  };
  await task.page('new', { url: 'http://fixture.test/editor' });
  assert.equal(reads, 2);
  assert.equal(client.calls.filter(c => c.name === 'control_acquire').length, 1);
  assert.equal(client.calls.filter(c => c.name === 'tab_create').length, 1);
  assert.equal(task.record.pages.new.created, true);
});

test('native binding uses one call per new label and keeps observed documents out of task files', async t => {
  const { client, file, task } = await fixture(t);
  client.capabilities = { features: { page_bind: true } };
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    const result = await original(name, args);
    if (name !== 'page_bind') return result;
    const tab = args.tab_id || 'created-tab';
    return { workspace_id: args.workspace_id, tab_id: tab, control_id: 'control-' + tab,
      created: !!args.url, document_id: 'observed-' + tab, value: { text: 'private fixture' } };
  };
  const start = client.calls.length;
  const existing = await task.page('existing', { tabId: 'user-tab' });
  const url = 'https://fixture.test';
  const snapshot = { scope: 'subtree', selector: '#title', max_nodes: 2 };
  const wait_for = { type: 'element', selector: '#title', state: 'editable' };
  await assert.rejects(task.page('created', { url, wait_for }), { code: 'capability_unavailable' });
  await assert.rejects(task.page('created', { url, snapshot: { tab_id: 'other-tab' } }),
    { code: 'invalid_page_options' });
  client.capabilities.features.page_bind_readiness = true;
  const created = await task.page('created', { url, snapshot, wait_for, wait_until: 'domcontentloaded', timeout_ms: 5000 });
  assert.deepEqual(client.calls.at(-1), { name: 'page_bind', workspace_id: 'workspace', url,
    ...snapshot, wait_for, wait_until: 'domcontentloaded', timeout_ms: 5000 });
  assert.equal((await task.page('created')).initialSnapshot.value.text, 'private fixture');
  await assert.rejects(task.page('created', { snapshot }), { code: 'page_already_bound' });
  assert.deepEqual(client.calls.slice(start).map(call => call.name), ['page_bind', 'page_bind']);
  assert.equal(existing.binding.created, false);
  assert.equal(created.binding.created, true);
  await created.fill('#title', 'draft');
  assert.equal(created.initialSnapshot, null);
  assert.equal(client.calls.at(-1).document_id, 'observed-created-tab');
  assert.equal(existing.initialSnapshot.document_id, 'observed-user-tab');
  assert.equal((await existing.snapshot()).document_id, 'fresh-document');
  assert.equal(existing.initialSnapshot, null);
  const record = await readFile(file, 'utf8');
  assert(!record.includes('observed-') && !record.includes('private fixture'));
});

test('DOM name projection preserves native evidence and stays local on older servers', async t => {
  const { client, task, file } = await fixture(t);
  client.capabilities = { features: { page_bind: true, page_flow: true, flow_observation: true } };
  const node = { name: 'Open dialog', ref: 'first', target: { name: 'Open dialog', role: 'button' } };
  const list = [node, { ...node, name: 'open exact', ref: 'skip' }, { ...node, ref: 'second' }];
  const frame = { frame_id: 'frame', frame_document_id: 'epoch',
    value: { elements: list, text: 'unfiltered text', truncated: true },
    snapshot: { id: 'original', refs: { first: 11, skip: 22, second: 33 } } };
  const missing = { status: 'unavailable', error: 'document_changed' };
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    const result = await original(name, args);
    if (!['page_bind', 'page_snapshot', 'page_flow'].includes(name)) return result;
    const filter = args.name_contains ?? args.steps?.at(-1).name_contains;
    return { ...result, workspace_id: 'workspace', tab_id: 'created-tab', control_id: 'c', created: true,
      snapshot: { id: 'original', ...(filter ? { name_filter: { captured: 40, matched: 1, name_contains: filter } } : {}) },
      value: { elements: filter ? [node] : list, text: 'page text', truncated: true, child_frames: [frame, missing] } };
  };
  const start = client.calls.length;
  const url = 'https://fixture.test/';
  for (const name_contains of ['', 1, 'a'.repeat(240) + '名'])
    await assert.rejects(task.page('main', { url, snapshot: { name_contains } }), { code: 'invalid_page_options' });
  const snapshot = { name_contains: 'Open' };
  const page = await task.page('main', { url, snapshot });
  const initial = page.initialSnapshot;
  assert.deepEqual(initial.value.elements, [node, list[2]]);
  assert.equal(initial.value.truncated, true);
  assert.equal(initial.value.text, 'page text');
  assert.deepEqual(initial.snapshot.name_filter, { name_contains: 'Open', captured: 3, matched: 2 });
  assert.equal(initial.value.child_frames[0].frame_document_id, 'epoch');
  assert.equal(initial.value.child_frames[0].value.elements.length, 2);
  assert.deepEqual(initial.value.child_frames[0].snapshot.refs, { first: 11, second: 33 });
  assert.equal(frame.snapshot.refs.skip, 22);
  assert.deepEqual(initial.value.child_frames[1], missing);
  assert.equal(list.length, 3);
  const noMatch = await page.snapshot({ name_contains: 'absent' });
  assert.equal(noMatch.snapshot.name_filter.matched, 0);
  assert.deepEqual(noMatch.value.child_frames[0].snapshot.refs, {});
  assert.equal(noMatch.value.truncated, true);
  const steps = [{ action: 'wait', condition: { type: 'url', value: url } }];
  const result = await page.flow(steps, { observe: snapshot });
  assert.equal(result.value.elements.length, 2);
  assert.deepEqual(client.calls.slice(start).map(c => c.name), ['page_bind', 'page_snapshot', 'page_flow']);
  assert(!JSON.stringify(client.calls).includes('name_contains'));
  assert.equal(snapshot.name_contains, 'Open');
  client.capabilities.features.snapshot_name_filter = true;
  const native = await page.snapshot(snapshot);
  assert.equal(client.calls.at(-1).name_contains, 'Open');
  assert.equal(native.snapshot.name_filter.captured, 40);
  await page.flow(steps, { observe: snapshot });
  assert.equal(client.calls.at(-1).steps.at(-1).name_contains, 'Open');
  const before = client.calls.length;
  await assert.rejects(page.flow([{ action: 'click', element_ref: 'first' }],
    { observe: { ...snapshot, mode: 'semantic' } }), { code: 'invalid_page_options' });
  assert.equal(client.calls.length, before);
  assert(!(await readFile(file, 'utf8')).includes('Open dialog'));
});

test('a conflicting snapshot binding cannot retarget the alias or permit later input', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('main', { tabId: 'user-tab' });
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    const result = await original(name, args);
    return name === 'page_snapshot' ? { ...result, tab_id: 'different', label: 'main' } : result;
  };
  await assert.rejects(page.snapshot(), { code: 'invalid_tool_response' });
  assert.equal(page.binding.tab_id, 'user-tab');
  assert.equal(page.initialSnapshot, null);
  assert.equal(task.record.state, 'halted');
  await assert.rejects(page.click('#save'), { code: 'task_inactive' });
  assert.equal(client.calls.filter(c => c.name === 'page_act').length, 0);
});

test('conditional snapshots wait and observe in the original document on pre-readiness servers', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('table', { tabId: 'user-tab' });
  const start = client.calls.length;
  const wait_for = { type: 'element', selector: 'input', state: 'editable' };
  const frame = { frame_id: 'frame', frame_document_id: 'epoch' };
  const observe = { scope: 'subtree', selector: 'form', max_nodes: 4 };
  const options = { ...frame, ...observe, timeout_ms: 4200, wait_for };
  await assert.rejects(page.snapshot(options), { code: 'capability_unavailable' });
  client.capabilities = { features: { page_flow: true, flow_observation: true } };
  await assert.rejects(page.snapshot({ ...options, document_id: 'other' }), { code: 'invalid_page_options' });
  await page.snapshot(options);
  assert.deepEqual(client.calls.slice(start), [{ name: 'page_flow', workspace_id: 'workspace', tab_id: 'user-tab',
    control_id: 'control-1', document_id: 'fresh-document', ...frame, timeout_ms: 4200,
    steps: [{ action: 'wait', condition: wait_for }, { action: 'observe', ...observe }] }]);
  assert.equal(page.initialSnapshot, null);
});

test('flow appends a scoped observation without reissuing input or allowing identity overrides', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('draft', { tabId: 'user-tab' });
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    const result = await original(name, args);
    return name === 'page_flow' ? { ...result, value: { text: 'saved' }, completed_steps: 2 } : result;
  };
  client.capabilities = { features: { page_flow: true, value_conditions: true } };
  const steps = [{ action: 'fill', element_ref: 'field', text: 'draft',
    wait_for: { type: 'value', selector: '#title', value: 'draft' } }];
  const observe = { scope: 'subtree', selector: '#preview', max_nodes: 5 };
  const start = client.calls.length;
  await assert.rejects(page.flow(steps, { observe }), { code: 'capability_unavailable' });
  client.capabilities.features.flow_observation = true;
  for (const invalid of [{ action: 'click' }, { control_id: 'other' }, { frame_id: 'other' }])
    await assert.rejects(page.flow(steps, { observe: invalid }), { code: 'invalid_page_options' });
  await assert.rejects(page.flow([{ action: 'observe' }], { observe }), { code: 'invalid_page_options' });
  await assert.rejects(page.flow([{ action: 'click', element_ref: 'link', wait_until: 'load' }],
    { observe }), { code: 'invalid_page_options' });
  const result = await page.flow(steps, { observe, timeout_ms: 8000 });
  assert.equal(steps.length, 1);
  assert.equal(page.initialSnapshot, null);
  assert.equal(result.value.text, 'saved');
  assert.deepEqual(client.calls.slice(start), [{ name: 'page_flow', workspace_id: 'workspace', tab_id: 'user-tab',
    control_id: 'control-1', document_id: 'fresh-document', timeout_ms: 8000,
    steps: [...steps, { action: 'observe', ...observe }] }]);
});

async function workflowFixture(t, initial, respond) {
  const { client, task, file } = await fixture(t);
  client.capabilities = { features: { page_bind: true, page_flow: true, flow_observation: true,
    composite_conditions: true, reference_conditions: true, value_conditions: true, count_conditions: true,
    semantic_snapshot: true, checked_state: true, target_assertions: true, flow_binding_conditions: true } };
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'page_bind') return { ...result, workspace_id: args.workspace_id, tab_id: args.tab_id,
      control_id: 'control', created: false, snapshot: { scope: 'document' }, ...initial };
    return { ...result, ...respond(name, args) };
  };
  const page = await task.page('main', { tabId: 'user-tab' });
  const start = client.calls.length;
  return { task, file, page, calls: () => client.calls.slice(start) };
}

function nativeReceipt(workflow, args, value, completed_steps = 0) {
  const { workspace_id, tab_id, control_id, document_id } = args;
  return { workflow, workspace_id, tab_id, control_id, document_id, value, completed_steps };
}

test('native workflows dispatch once per operation and preserve evidence on a bound page', async t => {
  const buttons = [{ element_ref: 'fresh', target: { role: 'button', name: 'Preview' } }];
  const table = { headers: ['Name', 'Score'], columns: ['Name'], rows: [['East']], rowCount: 3, truncated: true };
  const sort = { column: 'Score', direction: 'ascending', before: 'unknown', source: 'rows',
    clicks: 1, rowsChecked: 3, topNVerified: true };
  const fields = { Title: 'June', Public: false, Region: 'East' };
  const replies = {
    read_table: { ...table, sort: null },
    sort_table: { ...table, sort, search: { id: 'scores', value: 'East' } },
    read_records: { rowCount: 1, truncated: false, rows: [{ name: 'Alpha' }] },
    fill_form: { fields, buttons },
  };
  const { page, task, calls } = await workflowFixture(t, {}, (name, args) =>
    nativeReceipt(name, args, replies[name], name === 'fill_form' ? 5 : 0));
  task.client.capabilities.features = Object.fromEntries(Object.keys(replies).map(k => [k, true]));
  const options = { columns: ['Name'], limit: 1, timeout_ms: 8000 };
  assert.deepEqual(await page.readTable(options), replies.read_table);
  assert.deepEqual(await page.sortTable('Score', 'ascending', { ...options, search: 'East' }), replies.sort_table);
  assert.deepEqual(await page.readRecords('article', { name: 'h2' }), replies.read_records);
  assert.deepEqual(await page.fillForm(fields, { selector: '#editor' }), { fields, buttons, completed_steps: 5 });
  assert.deepEqual(calls().map(c => c.name), Object.keys(replies));
  for (const call of calls()) {
    assert.equal(call.document_id, 'fresh-document');
    assert.equal(call.control_id, 'control');
    assert.equal(call.tab_id, 'user-tab');
    assert(!('url' in call));
    assert(call.timeout_ms > 0 && call.timeout_ms <= 30000);
  }
  assert(!('selector' in calls()[1]));
  assert.equal(calls()[1].search, 'East');
  assert(calls()[1].timeout_ms <= 8000);
  assert.deepEqual(calls()[3].fields, fields);
  assert.equal(calls()[3].selector, '#editor');
});

test('native workflows accept only a marked search navigation on the same binding', async t => {
  const { page, task, calls } = await workflowFixture(t, {}, (tool, args) => ({
    ...nativeReceipt(tool, args, { text: 'Matches' }),
    ...(tool === 'search_page' ? { document_changed: true, document_id: 'results' } : {}),
  }));
  await page.call('search_page', { query: 'cards' });
  await page.call('extract_content', { heading: 'Matches' });
  assert.deepEqual(calls().map(c => c.document_id), ['fresh-document', 'results']);
  assert.equal(task.record.state, 'active');
  for (const [name, change] of [
    ['search_page', { document_id: 'unmarked' }],
    ['search_page', { document_changed: true, document_id: 'other', control_id: 'changed' }],
    ['extract_content', { document_changed: true, document_id: 'other' }],
  ]) {
    const bad = await workflowFixture(t, {}, (tool, args) => ({ ...nativeReceipt(tool, args, {}), ...change }));
    await assert.rejects(bad.page.call(name), { code: 'invalid_tool_response' });
    assert.equal(bad.task.record.state, 'halted');
    assert.equal(bad.calls().length, 1);
  }
});

test('native workflows reject incomplete row evidence and never repeat a sort', async t => {
  const { page, task, calls } = await workflowFixture(t, {}, (tool, args) =>
    nativeReceipt(tool, args, {
      headers: ['Score'], columns: ['Score'], rows: [['1']], rowCount: 4, truncated: true,
      sort: { column: 'Score', direction: 'ascending', rowsChecked: 2, topNVerified: true },
    }, 1));
  task.client.capabilities.features.sort_table = true;
  await assert.rejects(page.sortTable('Score', 'ascending', { limit: 1 }),
    { code: 'result_unverified', automaticRetry: false, mayHaveEffects: true });
  assert.equal(task.record.state, 'halted');
  assert.deepEqual(calls().map(c => c.name), ['sort_table']);
});

test('native workflows halt on takeover, changed identity or wrong readback without replay', async t => {
  for (const [reason, reply, expected] of [
    ['document', () => ({ document_id: 'changed' }), 'invalid_tool_response'],
    ['control', () => ({ control_id: 'changed' }), 'invalid_tool_response'],
    ['verify', () => ({ value: { fields: { Title: 'Other' } } }), 'result_unverified'],
    ['takeover', () => { throw new MantaError('human_control', { may_have_effects: true }); }, 'human_control'],
  ]) {
    const { page, task, calls } = await workflowFixture(t, {}, (tool, args) => ({
      ...nativeReceipt(tool, args, { fields: args.fields }, 3), ...reply(),
    }));
    Object.assign(task.client.capabilities.features, { fill_form: true, sort_table: true });
    const action = reason === 'takeover' ? page.sortTable('Score', 'ascending') : page.fillForm({ Title: 'June' });
    await assert.rejects(action, { code: expected, mayHaveEffects: true, automaticRetry: false });
    assert.equal(task.record.state, 'halted');
    assert.equal(calls().length, 1);
  }
});

test('ordinary snapshots reuse the bind text, keep fresh controls and isolate raw or filtered reads', async t => {
  const { task, file } = await fixture(t);
  const requests = [];
  const client = new MantaClient({ key: 'fixture', fetch: async (_, options) => {
    const { id, params } = JSON.parse(options.body);
    requests.push(params);
    const snapshot = { snapshot_id: 's' + requests.length };
    const value = params._meta?.['manta/text_since'] === 's1' ?
      { text_patch: { base_id: 's1', start: 2, delete_count: 3, insert: 'new' },
        elements: [{ ref: 'current' }] } : { text: '💡old' };
    const structuredContent = { workspace_id: 'workspace', tab_id: 'user-tab', created: false,
      control_id: 'control', document_id: 'doc', snapshot, value };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { structuredContent } }));
  } });
  client.session = 'initial';
  client.capabilities = { features: { page_bind: true, snapshot_auto_delta: true,
    structured_only: true, semantic_snapshot: true } };
  task.client = client;
  const page = await task.page('main', { tabId: 'user-tab' });
  page.initialSnapshot.value.text = 'edited';
  await client.tool('page_snapshot', task.args(page.binding));
  await page.snapshot({ mode: 'semantic' });
  assert.deepEqual((await page.snapshot()).value, { text: '💡new', elements: [{ ref: 'current' }] });
  client.session = 'reconnected';
  assert.equal((await page.snapshot()).value.text, '💡old');
  assert.deepEqual(requests.map(r => r._meta['manta/text_since']),
    ['start', undefined, undefined, 's1', 'start']);
  assert(requests.every(r => r._meta['manta/structured_only'] && !('text_since' in r.arguments)));
  assert.doesNotMatch(await readFile(file, 'utf8'), /💡|edited|current/);
});

test('readText reconstructs UTF-16 changes, accepts full fallback and never persists page text', async t => {
  const { task, page, calls, file } = await workflowFixture(t, {}, (name, args) => {
    const first = args.text_since === 'start';
    const snapshot = { snapshot_id: first ? 's1' : 's2', data_only: true };
    const value = first ? { text: 'secret💡one' } : { text_patch: {
      base_id: 's1', start: 8, delete_count: 3, insert: 'two' } };
    return args.text_since === 's2' ? { document_id: 'new', snapshot: { snapshot_id: 's3' },
      value: { text: 'new document' } } : { document_id: 'd', snapshot, value };
  });
  Object.assign(task.client.capabilities.features, { snapshot_data_only: true, snapshot_text_delta: true });
  const first = await page.readText();
  first.value.text = 'caller changed the returned object';
  assert.deepEqual((await page.readText()).value, { text: 'secret💡two' });
  assert.equal((await page.readText()).value.text, 'new document');
  task.client.session = 'reconnected';
  await page.readText();
  assert.deepEqual(calls().map(c => c.text_since), ['start', 's1', 's2', 'start']);
  assert(calls().every(c => c.include_frames === 'none' && c.data_only === true));
  assert.doesNotMatch(await readFile(file, 'utf8'), /secret|s1|new document/);
  await assert.rejects(page.readText({ frame_id: 'other' }), { code: 'invalid_page_options' });
});

test('readText rejects a patch from a different document without a retry', async t => {
  const { task, page, calls } = await workflowFixture(t, {}, (name, args) =>
    args.text_since === 'start' ? { document_id: 'a', snapshot: { snapshot_id: 'id1' }, value: { text: 'old' } } :
      { document_id: 'b', snapshot: { snapshot_id: 'id2' }, value: { text_patch: {
        base_id: 'id1', start: 0, delete_count: 0, insert: 'invalid' } } });
  Object.assign(task.client.capabilities.features, { snapshot_data_only: true, snapshot_text_delta: true });
  await page.readText();
  await assert.rejects(page.readText(), { code: 'invalid_tool_response' });
  assert.equal(task.record.state, 'halted');
  assert.equal(calls().length, 2);
});

test('observed click requires capability and a matching target; legacy text reads remain available', async t => {
  const { task, page, calls } = await workflowFixture(t, {}, (name, args) =>
    name === 'page_act' ? { document_id: args.document_id, completed_steps: 2,
      snapshot: { data_only: true }, value: { text: 'done' } } : { value: { text: 'before' } });
  assert.equal((await page.readText()).value.text, 'before');
  assert.equal(calls()[0].text_since, undefined);
  const locator = { element_ref: 'r' }, opts = { target: { name: 'Preview' }, observe: 'text' };
  await assert.rejects(page.click(locator, opts), { code: 'capability_unavailable' });
  task.client.capabilities.features.action_observe = true;
  await assert.rejects(page.click(locator, { ...opts, wait_until: 'load' }), { code: 'invalid_page_options' });
  await assert.rejects(page.click(locator, { observe: 'text' }), { code: 'invalid_page_options' });
  assert.equal((await page.click(locator, opts)).value.text, 'done');
  assert.deepEqual(calls().map(c => c.name), ['page_snapshot', 'page_act']);
});

test('data-only snapshots and flow observations require their own declared support', async t => {
  const { task, page, calls } = await workflowFixture(t, {}, () => ({}));
  const observe = { data_only: true };
  const steps = [{ action: 'wait', condition: { type: 'url', value: 'https://example.org/' } }];
  await assert.rejects(page.snapshot(observe), { code: 'capability_unavailable' });
  await assert.rejects(page.snapshot({ ...observe, name_contains: 'Open' }), { code: 'invalid_page_options' });
  task.client.capabilities.features.snapshot_data_only = true;
  await assert.rejects(page.flow(steps, { observe }), { code: 'capability_unavailable' });
  assert.equal(calls().length, 0);
  await page.snapshot(observe);
  task.client.capabilities.features.flow_data_only = true;
  await page.flow(steps, { observe });
  assert.equal(calls()[0].data_only, true);
  assert.deepEqual(calls()[1].steps.at(-1), { action: 'observe', data_only: true });
});

function field(tag, name, role, extra = {}) {
  return { tag, name, target: { name, role, context: 'Settings' }, ref: 'ref-' + name,
    disabled: false, ...extra };
}
const titleField = field('input', 'Title', 'textbox', { type: 'text' });
const regionField = field('select', 'Region North South', 'combobox', { options_complete: true, option_count: 2,
  options: [{ label: 'North', value: 'n', disabled: false }, { label: 'South', value: 's', disabled: false }] });

test('fillForm verifies original controls and returns observed values in a single flow', async t => {
  const elements = [titleField, field('textarea', 'Note', 'textbox'), regionField,
    field('input', 'Share', 'checkbox', { type: 'checkbox' }), field('input', 'Blue', 'radio', { type: 'radio' })];
  const fields = { Title: 'local draft', Note: '海洋', Region: 'South', Share: false, Blue: true };
  const nodes = elements.map((item, i) => ({ ...item, ref: 'new-' + i, ...[
    { value: 'local draft' }, { value: '海洋' },
    { name: 'Region', options: regionField.options.map(o => ({ ...o, selected: o.value === 's' })) },
    { checked: false }, { checked: true }][i] }));
  const { page, calls, file } = await workflowFixture(t, { value: { elements, truncated: false } },
    () => ({ completed_steps: 7, value: { nodes, truncated: false } }));
  assert.deepEqual(await page.fillForm(fields), { fields, completed_steps: 7 });
  assert.equal(calls().length, 1);
  const [flow] = calls();
  assert.equal(flow.name, 'page_flow');
  assert.equal(flow.document_id, 'fresh-document');
  assert.deepEqual(flow.steps.map(s => s.action), ['fill', 'fill', 'select', 'set_checked', 'set_checked', 'wait', 'observe']);
  assert.equal(flow.steps[2].value, 's');
  assert.deepEqual(flow.steps.slice(0, 5).map(s => s.target), elements.map(n => n.target));
  const check = flow.steps.at(-2).condition;
  assert.equal(check.type, 'all');
  assert.deepEqual(check.conditions.map(c => c.element_ref), elements.map(n => n.ref));
  assert.deepEqual(check.conditions.map(c => c.value ?? c.expected), ['local draft', '海洋', 's', false, true]);
  assert.equal(flow.steps.at(-1).mode, 'semantic');
  assert.equal(page.initialSnapshot, null);
  assert.doesNotMatch(await readFile(file, 'utf8'), /local draft|ref-Title|South/);
});

test('fillForm uses compact native fields only when advertised and verifies the same binding', async t => {
  const elements = [titleField, regionField, field('input', 'Share', 'checkbox', { type: 'checkbox' })];
  const nodes = [{ ...titleField, value: 'x' },
    { ...regionField, options: regionField.options.map(o => ({ ...o, selected: o.value === 's' })) },
    { ...elements[2], checked: false }];
  const reply = { completed_steps: 5, value: { nodes, truncated: false } };
  const { page, task, calls } = await workflowFixture(t, { value: { elements, truncated: false } },
    name => name === 'page_flow' ? { value: { elements, truncated: false } } : reply);
  task.client.capabilities.features.page_fill_fields = true;
  const fields = { Title: 'x', Region: 'South', Share: false };
  assert.deepEqual(await page.fillForm(fields), { fields, completed_steps: 5 });
  const [form] = calls();
  assert.equal(form.name, 'page_fill_fields');
  assert.equal(form.document_id, 'fresh-document');
  assert.deepEqual(form.fields, elements.map((n, i) =>
    ({ element_ref: n.ref, target: n.target, ...[{ text: 'x' }, { value: 's' }, { checked: false }][i] })));
  assert.equal(page.initialSnapshot, null);
  reply.tab_id = 'foreign';
  await assert.rejects(page.fillForm(fields), { code: 'invalid_tool_response', mayHaveEffects: true });
  assert.equal(task.record.state, 'halted');
  assert.deepEqual(calls().map(c => c.name), ['page_fill_fields', 'page_flow', 'page_fill_fields']);
  assert.deepEqual(calls()[1].steps.map(s => s.action), ['wait', 'observe']);
});

test('fillForm applies an explicit mode only to text and checks service support before input', async t => {
  const elements = [titleField, regionField];
  const nodes = [{ ...titleField, value: 'abc' },
    { ...regionField, options: regionField.options.map(o => ({ ...o, selected: o.value === 's' })) }];
  const { page, task, calls } = await workflowFixture(t, { value: { elements, truncated: false } },
    () => ({ completed_steps: 4, value: { nodes, truncated: false } }));
  const fields = { Title: 'abc', Region: 'South' };
  const features = task.client.capabilities.features;
  features.page_fill_fields = features.page_batch = true;
  const options = { fill_mode: 'paste' };
  await assert.rejects(page.fillForm(fields, options), { code: 'capability_unavailable' });
  await assert.rejects(page.fill('#title', 'abc', options), { code: 'capability_unavailable' });
  const step = { action: 'fill', element_ref: 'r', text: 'abc', ...options };
  await assert.rejects(page.flow([step]), { code: 'capability_unavailable' });
  await assert.rejects(page.batch([step]), { code: 'capability_unavailable' });
  features.adaptive_fill = true;
  await assert.rejects(page.fillForm(fields, { fill_mode: 'copy' }), { code: 'invalid_fill_mode' });
  await assert.rejects(page.fillForm({ Title: '' }, options), { code: 'invalid_fill_text' });
  await assert.rejects(page.batch([step], { humanize: false }), { code: 'invalid_fill_mode' });
  await assert.rejects(page.type('#title', 'abc', options), { code: 'invalid_fill_mode' });
  assert.equal(calls().length, 0);
  await page.fillForm(fields, options);
  assert.deepEqual(calls()[0].fields.map(f => f.fill_mode), ['paste', undefined]);
  await page.fill('#title', 'abc', { fill_mode: 'type' });
  assert.equal(calls()[1].fill_mode, 'type');
  await page.batch([step]);
  assert.equal(calls()[2].steps[0].fill_mode, 'paste');
  const compose = { fill_mode: 'composition' };
  await assert.rejects(page.fill('#title', '你好', compose), { code: 'capability_unavailable' });
  features.composition_fill = true;
  await page.fill('#title', '你好', compose);
  assert.equal(calls()[3].fill_mode, 'composition');
});

test('fillForm halts on an intercepted paste in a scoped flow without retrying', async t => {
  const { page, task, calls } = await workflowFixture(t,
    { value: { elements: [titleField], truncated: false } },
    () => { throw new MantaError('fill_value_mismatch', { execution_status: 'dispatched' }); });
  task.client.capabilities.features.adaptive_fill = true;
  await assert.rejects(page.fillForm({ Title: 'draft' }, { fill_mode: 'auto' }),
    { code: 'fill_value_mismatch', category: 'result_unverified', mayHaveEffects: true, automaticRetry: false });
  assert.deepEqual(calls().map(c => c.name), ['page_flow']);
  assert.equal(calls()[0].steps[0].fill_mode, 'auto');
  assert.equal(task.record.state, 'halted');
});

test('fillForm never retries partial compact input as a flow after takeover', async t => {
  const { page, task, calls } = await workflowFixture(t,
    { value: { elements: [titleField], truncated: false } },
    () => { throw new MantaError('human_control', { may_have_effects: true }); });
  task.client.capabilities.features.page_fill_fields = true;
  await assert.rejects(page.fillForm({ Title: 'draft' }), { code: 'human_control', mayHaveEffects: true });
  assert.deepEqual(calls().map(c => c.name), ['page_fill_fields']);
  assert.equal(task.record.failure.may_have_effects, true);
});

test('fillForm rejects incomplete or ambiguous plans before the first input', async t => {
  const value = { elements: [titleField, regionField], truncated: false };
  const { page, calls } = await workflowFixture(t, { value }, () => ({}));
  const plan = { Title: 'draft', Region: 'South' };
  await assert.rejects(page.fillForm(plan, { tab_id: 'other' }), { code: 'invalid_page_options' });
  await assert.rejects(page.fillForm({ Title: 'draft', Reg: 'South' }), { code: 'strict_locator' });
  value.truncated = true;
  await assert.rejects(page.fillForm(plan), { code: 'condition_limit' });
  value.truncated = false;
  value.elements.push({ ...titleField, ref: 'duplicate' });
  await assert.rejects(page.fillForm(plan), { code: 'strict_locator' });
  value.elements.pop();
  value.elements[1] = { ...regionField, options: regionField.options.map(o => ({ ...o, value: 's' })) };
  await assert.rejects(page.fillForm(plan), { code: 'selection_options_changed' });
  value.elements[1] = field('input', 'Region', 'textbox', { type: 'password' });
  await assert.rejects(page.fillForm(plan), { code: 'invalid_fill_text' });
  assert.equal(calls().length, 0);
});

test('fillForm rejects a later field that cannot be typed or fully read back before writing earlier fields', async t => {
  const elements = [regionField, titleField, field('textarea', 'Note', 'textbox')];
  const { page, calls } = await workflowFixture(t, { value: { elements, truncated: false } }, () => ({}));
  await assert.rejects(page.fillForm({ Region: 'South', Title: 'a\nb' }), { code: 'invalid_fill_text' });
  await assert.rejects(page.fillForm({ Region: 'South', Note: 'a\tb' }), { code: 'invalid_fill_text' });
  await assert.rejects(page.fillForm({ Region: 'South', Note: '海'.repeat(167) }), { code: 'condition_limit' });
  assert.equal(calls().length, 0);
});

test('fillForm waits for a blank first view and halts on a mismatched readback without replay', async t => {
  const { task, page, calls } = await workflowFixture(t, { value: { elements: [], truncated: false } },
    (name, args) => args.steps[0].action === 'wait'
      ? { value: { elements: [titleField], truncated: false } }
      : { completed_steps: 3, value: { nodes: [{ ...titleField, value: 'changed' }], truncated: false } });
  await assert.rejects(page.fillForm({ Title: 'draft' }, { selector: '#editor' }),
    { code: 'result_unverified', mayHaveEffects: true, automaticRetry: false });
  assert.equal(task.record.state, 'halted');
  assert.equal(task.record.failure.may_have_effects, true);
  await assert.rejects(page.fillForm({ Title: 'draft' }), { code: 'task_inactive' });
  assert.deepEqual(calls().map(c => c.steps.map(s => s.action)), [['wait', 'observe'], ['fill', 'wait', 'observe']]);
  assert(calls().every(c => c.steps.at(-1).selector === '#editor'));
});

const anchor = (name, ref) => field('a', name, 'link', { ref, interaction: { click: 'supported' } });
const linkView = (text, ...elements) => ({ snapshot: { scope: 'document', mode: 'dom' },
  value: { text, elements, truncated: false } });

test('followLink uses each document once and keeps the next targets private to the original page', async t => {
  const entry = anchor('Catalog', 'start-ref'), item = anchor('Item 9', 'row-ref');
  const listing = ' 1\nresult.\nItem 9\t\u00a042\n';
  const { page, file, calls } = await workflowFixture(t, linkView('Index', entry), (name, args) => {
    if (name === 'page_act') return { wait_until: 'load', execution_status: 'completed',
      document_id: args.element_ref === entry.ref ? 'list' : 'detail' };
    assert.equal(name, 'page_snapshot');
    return { document_id: args.document_id, ...(args.document_id === 'list'
      ? linkView(listing, anchor('', 'photo-ref'), item) : linkView('Details')) };
  });
  const view = await page.followLink('Catalog', { timeout_ms: 5000 });
  assert.equal(view.normalizedText, '1 result. Item 9 42');
  assert.equal(view.text, listing);
  assert.deepEqual(JSON.parse(JSON.stringify(view)), { text: listing, links: ['Item 9'], truncated: false });
  assert.equal(page.initialSnapshot, null);
  view.links[0] = 'Unrelated';
  assert.deepEqual(await page.followLink('Item 9'), { text: 'Details', links: [], truncated: false });
  assert.deepEqual(calls().map(c => [c.name, c.document_id]), [
    ['page_act', 'fresh-document'], ['page_snapshot', 'list'],
    ['page_act', 'list'], ['page_snapshot', 'detail'],
  ]);
  assert(calls()[0].timeout_ms > 0 && calls()[0].timeout_ms <= 5000);
  for (const [i, node] of [[0, entry], [2, item]]) {
    const click = calls()[i];
    assert.equal(click.action, 'click');
    assert.equal(click.wait_until, 'load');
    assert.equal(click.element_ref, node.ref);
    assert.equal(click.humanize, undefined);
    assert.deepEqual(click.target, node.target);
    assert.equal(calls()[i + 1].include_frames, 'none');
  }
  assert(calls().every(c => c.tab_id === 'user-tab' && c.control_id === 'control'));
  assert.doesNotMatch(await readFile(file, 'utf8'), /Catalog|Item 9|row-ref|Details/);
});

test('followLink waits on a blank bind and discards cached links on an intervening page call', async t => {
  let doc = 'fresh-document';
  const { page, calls } = await workflowFixture(t, linkView(''), (name, args) => {
    if (name === 'page_flow') return { document_id: doc, completed_steps: 2,
      ...linkView('current', anchor('Next', 'ref-' + doc)) };
    if (name === 'page_act') doc = doc === 'fresh-document' ? 'second' : 'third';
    if (name === 'page_snapshot') return { document_id: doc, ...linkView('ready', anchor('Next', 'retired')) };
    return { document_id: doc };
  });
  await page.followLink('Next');
  await page.snapshot();
  await page.followLink('Next');
  const waits = calls().filter(c => c.name === 'page_flow');
  assert.deepEqual(waits.map(c => c.document_id), ['fresh-document', 'second']);
  assert.deepEqual(waits[0].steps, [{ action: 'wait', condition: { type: 'element',
    locator: { role: 'link', name: 'Next', exact: true }, state: 'visible' } },
  { action: 'observe', scope: 'document', include_frames: 'none' }]);
  assert.deepEqual(calls().filter(c => c.action === 'click').map(c => c.element_ref), ['ref-fresh-document', 'ref-second']);
});

test('followLink rejects ambiguous or unsupported names and incomplete observations before input', async t => {
  const link = anchor('Next', 'link');
  const { page, calls } = await workflowFixture(t, linkView('Index', link, anchor('Next', 'other')), () => ({}));
  await assert.rejects(page.followLink('Next', { document_id: 'other' }), { code: 'invalid_page_options' });
  await assert.rejects(page.followLink('Next'), { code: 'strict_locator' });
  assert.deepEqual(calls(), []);
  const blocked = await workflowFixture(t, linkView('Index', { ...link, interaction: { click: 'candidate' } }), () => ({}));
  await assert.rejects(blocked.page.followLink('Next'), { code: 'interaction_not_supported' });
  assert.deepEqual(blocked.calls(), []);
  const partial = await workflowFixture(t, linkView(''), () => ({
    completed_steps: 2, value: { text: 'Next', elements: [link], truncated: true },
  }));
  await assert.rejects(partial.page.followLink('Next'), { code: 'condition_limit' });
  assert.deepEqual(partial.calls().map(c => c.name), ['page_flow']);
});

test('followLink stops at a missing navigation, second navigation or incomplete destination without replay', async t => {
  for (const [click, read, count] of [
    [{ document_id: 'fresh-document' }, {}, 0],
    [{ document_id: 'dest' }, { document_id: 'unexpected' }, 1],
    [{ document_id: 'dest' }, { value: { text: 'partial', elements: [], truncated: true } }, 1],
    [{ document_id: 'dest' }, { tab_id: 'other' }, 1],
  ]) {
    const { task, page, calls } = await workflowFixture(t, linkView('Index', anchor('Next', 'entry')),
      name => name === 'page_act' ? click : { document_id: 'dest', ...linkView('Result'), ...read });
    await assert.rejects(page.followLink('Next'), { code: 'result_unverified', mayHaveEffects: true, automaticRetry: false });
    assert.equal(task.record.state, 'halted');
    assert.equal(task.record.failure.may_have_effects, true);
    await assert.rejects(page.followLink('Next'), { code: 'task_inactive' });
    assert.equal(calls().filter(c => c.name === 'page_act').length, 1);
    assert.equal(calls().filter(c => c.name === 'page_snapshot').length, count);
  }
});

test('followLink preserves human takeover after a click and records the dispatched input', async t => {
  const { task, page, calls } = await workflowFixture(t, linkView('Index', anchor('Next', 'ref')), name => {
    if (name === 'page_act') return { document_id: 'detail' };
    throw new MantaError('human_control', { execution_status: 'not_dispatched' });
  });
  await assert.rejects(page.followLink('Next'), { code: 'human_control', recovery: 'wait_for_user',
    mayHaveEffects: true, automaticRetry: false });
  assert.equal(task.record.state, 'halted');
  assert.equal(task.record.failure.category, 'human_control');
  assert.equal(task.record.failure.may_have_effects, true);
  assert.deepEqual(calls().map(c => c.name), ['page_act', 'page_snapshot']);
});

test('followLink never reads another tab when navigation returns a conflicting identity', async t => {
  const { task, page, calls } = await workflowFixture(t, linkView('Index', anchor('Next', 'ref')),
    () => ({ document_id: 'detail', tab_id: 'popup' }));
  await assert.rejects(page.followLink('Next'), { code: 'invalid_tool_response', mayHaveEffects: true });
  assert.equal(task.record.state, 'halted');
  assert.equal(page.binding.tab_id, 'user-tab');
  assert.deepEqual(calls().map(c => c.name), ['page_act']);
});

function recordFixture(t, containers, selector = 'article') {
  const document = { querySelectorAll(css) {
    assert.equal(css, selector);
    return containers;
  } };
  return workflowFixture(t, linkView('Directory'), (name, args) => {
    assert.equal(name, 'page_evaluate');
    return { value: structuredClone(runInNewContext(args.expression, { document })) };
  });
}

function card(fields, visible = true) {
  return { checkVisibility: () => visible, querySelectorAll(css) {
    if (css === '[') throw new DOMException('invalid CSS', 'SyntaxError');
    return (fields[css] || []).map(innerText => ({ innerText, checkVisibility: () => true }));
  } };
}

test('readRecords projects visible cards in order with row-local fields and a single bounded read', async t => {
  const selector = 'article[data-type="a\\\"b"]';
  const fields = { title: 'h2', amount: '.amount' };
  const cards = [card({ h2: ['  North\n  Hall'], '.amount': ['£4'] }), card({}, false),
    card({ h2: ['East'], '.amount': ['£3'] }), card({ h2: ['West'], '.amount': ['£2'] })];
  const { page, file, calls } = await recordFixture(t, cards, selector);
  assert.deepEqual(await page.readRecords(selector, fields, { limit: 2, timeout_ms: 1000 }), {
    rows: [{ title: 'North Hall', amount: '£4' }, { title: 'East', amount: '£3' }],
    rowCount: 3, truncated: true,
  });
  assert.equal(calls().length, 1);
  assert.equal(calls()[0].document_id, 'fresh-document');
  assert.equal(calls()[0].tab_id, 'user-tab');
  assert.doesNotMatch(await readFile(file, 'utf8'), /North Hall|£3/);
});

test('readRecords selects the legacy reader before dispatch for keys over the native UTF-8 limit', async t => {
  const { page, task, calls } = await recordFixture(t, [card({ h2: ['East'] })]);
  task.client.capabilities.features.read_records = true;
  const key = '名'.repeat(81);
  const result = await page.readRecords('article', { [key]: 'h2' });
  assert.deepEqual(result.rows, [{ [key]: 'East' }]);
  assert.deepEqual(calls().map(c => c.name), ['page_evaluate']);
});

test('readRecords rejects invalid plans before reading and never pairs missing, duplicated or nested cells', async t => {
  const fields = { title: 'h2' };
  const cards = [card({ h2: ['A'] }), card({})];
  const { page, calls } = await recordFixture(t, cards);
  await assert.rejects(page.readRecords('article', {}), { code: 'invalid_page_options' });
  await assert.rejects(page.readRecords('article', fields, { limit: 0 }), { code: 'invalid_page_options' });
  await assert.rejects(page.readRecords('article', fields, { tab_id: 'other' }), { code: 'invalid_page_options' });
  assert.equal(calls().length, 0);
  await assert.rejects(page.readRecords('article', fields), { code: 'strict_locator' });
  cards[1] = card({ h2: ['B', 'C'] });
  await assert.rejects(page.readRecords('article', fields), { code: 'strict_locator' });
  cards[1] = card({ h2: ['B'] });
  cards[1].parentElement = cards[0];
  await assert.rejects(page.readRecords('article', fields), { code: 'strict_locator' });
  cards.pop();
  await assert.rejects(page.readRecords('article', { title: '[' }), { code: 'invalid_selector' });
  cards[0] = card({ h2: ['a'.repeat(501)] });
  await assert.rejects(page.readRecords('article', fields), { code: 'condition_limit' });
});

test('readRecords rejects conflicting page identity before publishing records or accepting more input', async t => {
  for (const [change, code] of [[{ tab_id: 'other' }, 'invalid_tool_response'],
    [{ document_id: 'other' }, 'stale_document']]) {
    const { page, task, calls } = await workflowFixture(t, linkView('Directory'),
      () => ({ ...change, value: { rows: [['Other']], rowCount: 1 } }));
    await assert.rejects(page.readRecords('article', { title: 'h2' }), { code });
    assert.equal(task.record.state, 'halted');
    assert.equal(page.document, null);
    await assert.rejects(page.click({ element_ref: 'other' }), { code: 'task_inactive' });
    assert.equal(calls().length, 1);
  }
});

function tableFixture(t, { direction, replace = false, takeover = false, duplicate = false,
  searchCount = 1, clearFilter = false, busy = false, busyAfterClick = false, reads = [], customize } = {}) {
  const cell = (innerText, localName = 'td') => ({ innerText, localName, colSpan: 1, rowSpan: 1,
    checkVisibility: () => true, hasAttribute: () => false });
  const header = { ...cell('Score', 'th'), hasAttribute: key => key === 'aria-sort' && !!direction,
    getAttribute: () => direction };
  const input = { value: '' };
  const table = { localName: 'table', id: 'scores', checkVisibility: () => true, matches: () => !busy,
    tHead: { rows: [{ cells: [cell('Name', 'th'), header] }] },
    tBodies: [{ get rows() {
      const rows = [['West', '5'], ['East', '12']].map(pair =>
        ({ cells: pair.map(s => cell(s)), checkVisibility: () => true }));
      if (input.value) return rows.filter(row => row.cells[0].innerText === input.value);
      return direction === 'descending' ? rows.reverse() : rows;
    } }], getAttribute: () => 'status' };
  const document = { querySelectorAll: selector => selector === 'input[type="search"][aria-controls="scores"]'
    ? Array(searchCount).fill(input) : duplicate ? [table, table] : [table],
    getElementById: () => cell('1–2 of 25') };
  customize?.(table, document);
  const node = field('th', 'Score', '', { interaction: { click: 'supported' } });
  return workflowFixture(t, { value: { elements: [], text: '', truncated: false } }, (name, args) => {
    if (name === 'page_flow') {
      if (args.steps[0].action === 'bind') {
        input.value = args.steps[1].text;
        node.ref = 'fresh-column';
      }
      return { completed_steps: args.steps.length, value: { elements: [{ ...node }], truncated: false } };
    }
    if (name === 'page_evaluate') {
      const value = structuredClone(runInNewContext(args.expression, { document }));
      reads.push(value);
      return { value };
    }
    if (name === 'page_wait') { busy = false; return { value: true }; }
    if (name !== 'page_act') throw Error('unexpected operation');
    if (takeover) throw new MantaError('human_control');
    if (clearFilter) input.value = '';
    if (busyAfterClick) busy = true;
    direction = direction === 'ascending' ? 'descending' : 'ascending';
    return { condition_satisfied: true, condition: { conditions: args.wait_for.conditions.map(c => ({
      complete: true, count: 1, satisfied: c.selector.endsWith('[aria-sort="' + direction + '"]'),
      targets: [{ ref: replace ? 'other' : node.ref }],
    })) } };
  });
}

test('sortTable verifies each native transition and returns projected rows in displayed order', async t => {
  const { page, calls } = await tableFixture(t);
  const sorted = await page.sortTable('Score', 'descending', { selector: '#results', columns: ['Score', 'Name'], limit: 1 });
  assert.deepEqual(sorted, { headers: ['Name', 'Score'], columns: ['Score', 'Name'], rows: [['12', 'East']],
    sort: { column: 'Score', direction: 'descending' }, rowCount: 2, truncated: true, description: '1–2 of 25' });
  assert.deepEqual(calls().map(c => c.name), ['page_flow', 'page_evaluate', 'page_act', 'page_evaluate',
    'page_act', 'page_evaluate']);
  for (const c of calls()) {
    assert.equal(c.document_id, 'fresh-document');
    if (c.name === 'page_act') {
      assert.equal(c.action, 'click'); assert.equal(c.element_ref, 'ref-Score');
      assert.equal(c.target.name, 'Score');
    }
  }
  const again = await page.sortTable('Score', 'descending');
  assert.equal(again.truncated, false);
  assert.deepEqual(again.rows, [['East', '12'], ['West', '5']]);
  assert.equal(calls().filter(c => c.name === 'page_act').length, 2);
});

test('sortTable waits through a blank bind, filters the associated search once and uses new header refs', async t => {
  const reads = [];
  const { page, calls } = await tableFixture(t, { reads });
  const result = await page.sortTable('Score', 'descending', { search: 'East' });
  assert.deepEqual(result.search, { id: 'scores', value: 'East' });
  assert.equal(result.rowCount, 1);
  assert.deepEqual(result.rows, [['East', '12']]);
  assert.equal(result.sort.direction, 'descending');
  const flows = calls().filter(c => c.name === 'page_flow');
  assert.equal(flows.length, 2);
  assert.equal(flows[0].steps[0].condition.conditions[1].selector, 'input[type="search"][aria-controls]');
  assert.deepEqual(flows[1].steps.map(s => s.action), ['bind', 'fill', 'observe']);
  assert.equal(flows[1].steps[0].bindings.search.selector, 'input[type="search"][aria-controls="scores"]');
  const ready = flows[0].steps[0].condition.conditions[0];
  assert.match(ready.selector, /:not\(\[aria-busy="true" i\]\)/);
  assert.match(ready.selector, /tbody\[aria-busy="true" i\]/);
  assert.deepEqual(flows[1].steps[1].wait_for, { type: 'all', conditions: [
    { type: 'value', binding: 'search', value: 'East', match: 'equals' }, ready] });
  const clicks = calls().filter(c => c.name === 'page_act');
  assert.deepEqual(clicks.map(c => c.element_ref), ['fresh-column', 'fresh-column']);
  assert(clicks.every(c => c.wait_for.conditions.every(branch => branch.selector.startsWith(ready.selector))));
  assert.equal(reads.length, 4);
  assert(reads.slice(0, -1).every(r => r.intermediate && !('rows' in r) && !('description' in r)));
  assert.equal(reads.at(-1), result);
  assert(!calls().some(c => c.name === 'page_wait'));
});

test('readTable only waits on a busy table, using the original document and remaining budget', async t => {
  const { page, calls } = await tableFixture(t, { busy: true });
  const view = await page.readTable({ selector: '#scores', timeout_ms: 3200 });
  assert.deepEqual(view.rows, [['West', '5'], ['East', '12']]);
  assert.deepEqual(calls().map(c => c.name), ['page_evaluate', 'page_wait', 'page_evaluate']);
  const wait = calls()[1];
  assert.equal(wait.document_id, 'fresh-document');
  assert(wait.timeout_ms > 0 && wait.timeout_ms <= 3200);
  assert.match(wait.condition.selector, /^:is\(#scores\).*aria-busy/);
  assert.equal(wait.condition.state, 'visible');
});

test('sortTable stops without a second click if the table becomes busy again at readback', async t => {
  const { page, task, calls } = await tableFixture(t, { busyAfterClick: true });
  await assert.rejects(page.sortTable('Score', 'descending'), {
    code: 'result_unverified', mayHaveEffects: true, automaticRetry: false,
  });
  assert.equal(task.record.state, 'halted');
  assert.equal(calls().filter(c => c.name === 'page_act').length, 1);
});

test('sortTable does not type into ambiguous searches or invert after the filter disappears', async t => {
  const ambiguous = await tableFixture(t, { searchCount: 2 });
  await assert.rejects(ambiguous.page.sortTable('Score', 'descending', { search: 'East\nWest' }),
    { code: 'invalid_fill_text' });
  const features = ambiguous.task.client.capabilities.features;
  features.flow_binding_conditions = false;
  await assert.rejects(ambiguous.page.sortTable('Score', 'descending', { search: 'East' }),
    { code: 'capability_unavailable', detail: { feature: 'flow_binding_conditions' } });
  assert.equal(ambiguous.calls().length, 0);
  features.flow_binding_conditions = true;
  await assert.rejects(ambiguous.page.sortTable('Score', 'descending', { search: 'East' }), { code: 'strict_locator' });
  assert.deepEqual(ambiguous.calls().map(c => c.name), ['page_flow', 'page_evaluate']);
  const cleared = await tableFixture(t, { clearFilter: true });
  await assert.rejects(cleared.page.sortTable('Score', 'descending', { search: 'East' }),
    { code: 'result_unverified', mayHaveEffects: true });
  assert.equal(cleared.task.record.state, 'halted');
  assert.equal(cleared.calls().filter(c => c.name === 'page_act').length, 1);
});

test('readTable preserves page order and rejects ambiguous tables or invalid projections', async t => {
  const { page, calls } = await tableFixture(t);
  await assert.rejects(page.readTable({ document_id: 'other' }), { code: 'invalid_page_options' });
  await assert.rejects(page.readTable({ limit: 101 }), { code: 'invalid_page_options' });
  assert.equal(calls().length, 0);
  assert.deepEqual((await page.readTable({ columns: ['Name'] })).rows, [['West'], ['East']]);
  await assert.rejects(page.readTable({ columns: ['Unknown'] }), { code: 'table_column_not_found' });
  const duplicate = await tableFixture(t, { duplicate: true });
  await assert.rejects(duplicate.page.sortTable('Score', 'ascending'), { code: 'strict_locator' });
  assert(!duplicate.calls().some(c => c.name === 'page_act'));
});

test('readTable preserves quoted data and marks clipped cells and descriptions independently', async t => {
  const column = 'Unit "A" (\'net\')';
  const long = '分'.repeat(501);
  let status = 'short';
  const { page } = await tableFixture(t, { customize(table, document) {
    table.tHead.rows[0].cells[0].innerText = column;
    const rows = table.tBodies[0].rows;
    rows[0].cells[0].innerText = long;
    table.tBodies[0] = { rows };
    document.getElementById = () => ({ innerText: status, checkVisibility: () => true });
  } });
  const result = await page.readTable({ columns: [column] });
  assert.deepEqual(result.rows, [[long.slice(0, 500)], ['East']]);
  assert.equal(result.description, status);
  assert.equal(result.truncated, true);
  status = long;
  const scores = await page.readTable({ columns: ['Score'] });
  assert.equal(scores.description, long.slice(0, 500));
  assert.equal(scores.truncated, true);
});

test('sortTable rejects a replaced table ID before typing or clicking', async t => {
  const { page, calls } = await tableFixture(t, { customize(table, document) {
    const query = document.querySelectorAll;
    document.querySelectorAll = css => css === '[id="scores"]' ? [{ ...table }] : query(css);
  } });
  await assert.rejects(page.sortTable('Score', 'ascending', { search: 'East' }), { code: 'strict_locator' });
  assert.deepEqual(calls().map(c => c.name), ['page_flow', 'page_evaluate']);
});

test('sortTable retains dispatched filtering when takeover prevents the first header click', async t => {
  const { page, task, calls } = await tableFixture(t, { takeover: true });
  await assert.rejects(page.sortTable('Score', 'descending', { search: 'East' }),
    { code: 'human_control', recovery: 'wait_for_user', mayHaveEffects: true, automaticRetry: false });
  assert.equal(task.record.failure.may_have_effects, true);
  assert.equal(task.record.failure.execution_status, 'dispatched');
  assert.equal(calls().filter(c => c.steps?.some(s => s.action === 'fill')).length, 1);
  assert.equal(calls().filter(c => c.name === 'page_act').length, 1);
});

test('sortTable never inverts a replacement header or resumes after human takeover', async t => {
  for (const [options, code] of [[{ replace: true }, 'result_unverified'], [{ takeover: true }, 'human_control']]) {
    const { page, calls, task } = await tableFixture(t, options);
    await assert.rejects(page.sortTable('Score', 'descending'), { code, automaticRetry: false });
    assert.equal(task.record.state, 'halted');
    assert.equal(calls().filter(c => c.name === 'page_act').length, 1);
  }
});

test('failed native observation records the created tab and never retries the bind', async t => {
  const { client, task } = await fixture(t);
  client.capabilities = { features: { page_bind: true } };
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'page_bind') throw new MantaError('operation_timeout',
      { workspace_id: args.workspace_id, tab_id: 'created-tab', created: true }, { tool: name });
    return result;
  };
  const start = client.calls.length;
  await assert.rejects(task.page('created', { url: 'https://fixture.test' }), { code: 'operation_timeout' });
  assert.deepEqual(client.calls.slice(start).map(call => call.name), ['page_bind']);
  assert.deepEqual(task.record.pages.created, { tab_id: 'created-tab', control_id: null, created: true });
  assert.equal(task.record.failure.may_have_effects, true);
  assert.equal(task.record.state, 'halted');
});

test('lost native bind reply keeps the original target without reacquiring', async t => {
  const { client, task } = await fixture(t);
  client.capabilities = { features: { page_bind: true } };
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    await original(name, args);
    throw new MantaError('transport_unknown', {}, { tool: name });
  };
  const start = client.calls.length;
  await assert.rejects(task.page('existing', { tabId: 'user-tab' }), { code: 'transport_unknown' });
  assert.deepEqual(client.calls.slice(start).map(call => call.name), ['page_bind']);
  assert.deepEqual(task.record.pages.existing, { tab_id: 'user-tab', control_id: null, created: false });
  assert.equal(task.record.failure.may_have_effects, true);
});

test('finish drains a pending native bind and releases its returned control', async t => {
  const { client, task } = await fixture(t);
  client.capabilities = { features: { page_bind: true } };
  const original = client.tool.bind(client);
  let entered, resume;
  const waiting = new Promise(resolve => entered = resolve);
  client.tool = async (name, args) => {
    const result = await original(name, args);
    if (name !== 'page_bind') return result;
    entered(); await new Promise(resolve => resume = resolve);
    return { workspace_id: args.workspace_id, tab_id: args.tab_id, control_id: 'new-control',
      document_id: 'observed-document', created: false };
  };
  const start = client.calls.length;
  const rejected = assert.rejects(task.page('editor', { tabId: 'user-tab' }), { code: 'task_inactive' });
  await waiting;
  const finished = task.finish();
  resume();
  await Promise.all([rejected, finished]);
  assert.deepEqual(client.calls.slice(start).map(call => call.name), ['page_bind', 'control_release']);
  assert.equal(client.calls.at(-1).control_id, 'new-control');
  assert.equal(task.record.state, 'finished');
});

test('resource wait bounds each read by remaining time and cancels only its task on failure', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('draft', { tabId: 'user-tab' });
  const original = client.tool.bind(client); let reads = 0, cancellation;
  client.cancelPending = async options => { cancellation = options; };
  client.tool = async (name, args, options) => {
    if (name === 'page_events') {
      ++reads;
      assert.equal(options.taskId, task.record.task_id);
      assert(options.timeoutMs > 0 && options.timeoutMs <= 1000);
      throw new MantaError('transport_unknown');
    }
    return original(name, args, options);
  };
  await assert.rejects(page.waitEvent('dialog', { timeoutMs: 1000 }), { code: 'transport_unknown' });
  assert.equal(reads, 1); assert.deepEqual(cancellation, { taskId: task.record.task_id });
  assert.equal(task.record.state, 'halted');
  assert(client.calls.some(call => call.name === 'control_handoff'));
});

test('shadow uploads require native support and preserve the observed selector', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('upload', { tabId: 'user-tab' });
  const before = client.calls.length;
  await assert.rejects(page.upload('input[type=file]', ['/fixture/video.mp4'], { pierce_shadow: true }),
    { code: 'capability_unavailable' });
  assert.equal(client.calls.length, before);
  client.capabilities = { features: { shadow_uploads: true } };
  await page.upload('input[type=file]', ['/fixture/video.mp4'], { pierce_shadow: true });
  assert.equal(client.calls.at(-1).name, 'page_upload');
  assert.equal(client.calls.at(-1).pierce_shadow, true);
  assert.equal(client.calls.at(-1).selector, 'input[type=file]');
  assert.equal(client.calls.at(-1).document_id, 'fresh-document');
});

test('batch press carries target evidence and structured confirmation waits', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('tags', { tabId: 'user-tab' });
  client.capabilities = { features: { page_batch: true } };
  const target = { name: 'Tags', role: 'textbox', context: 'Draft' };
  const wait = { type: 'count', selector: '.tag', value: 1, visible: true, pierce_shadow: true };
  const steps = [{ action: 'fill', element_ref: 'field', target, text: 'MCP' },
    { action: 'press', element_ref: 'field', target, key: 'Enter', wait_for: wait }];
  const start = client.calls.length;
  await assert.rejects(page.batch(steps), { code: 'capability_unavailable' });
  client.capabilities.features.batch_press = true;
  await assert.rejects(page.batch(steps), { code: 'capability_unavailable' });
  assert.equal(client.calls.length, start);
  client.capabilities.features.batch_waits = true;
  Object.assign(client.capabilities.features, { target_assertions: true, count_conditions: true,
    shadow_conditions: true, visible_conditions: true });
  await page.batch(steps);
  assert.equal(client.calls.at(-1).name, 'page_batch');
  assert.deepEqual(client.calls.at(-1).steps, steps);
  assert.equal(client.calls.at(-1).document_id, 'fresh-document');
});

test('native finish pins beforeunload to an approved created document before cleanup', async t => {
  let stale = true;
  const { client, task } = await fixture(t, client => {
    client.capabilities = { features: { page_bind: true, multi_page_tasks: true } };
    const original = client.tool.bind(client);
    client.tool = async (name, args) => {
      const result = await original(name, args);
      if (name === 'task_open') return { task_id: 'native' };
      if (name === 'page_bind') return { tab_id: 'created-tab', control_id: 'control',
        workspace_id: 'workspace', created: true, document_id: 'approved' };
      if (name === 'task_finish') {
        if (stale) throw new MantaError('beforeunload_unavailable');
        return { finished: true, approved_pages_closed: false, pages: { draft: {
          status: 'close_requested', close_state: 'still_open', beforeunload_sent: false,
          beforeunload_frame: 'subframe', beforeunload_status: 'frame_not_approved' } } };
      }
      return result;
    };
  });
  const page = await task.page('draft', { url: 'https://a.test/' });
  const entry = { label: page.label, documentId: page.document, reason: 'saved' };
  const options = { closeCreated: true, beforeUnload: [entry] };
  await assert.rejects(task.finish(options), { code: 'capability_unavailable' });
  client.capabilities.features.task_beforeunload = true;
  for (const invalid of [{ beforeUnload: [entry] }, { ...options, beforeUnload: [entry, entry] },
    { ...options, beforeUnload: [{ ...entry, reason: 'guess' }] }])
    await assert.rejects(task.finish(invalid), { code: 'invalid_beforeunload' });
  assert.equal(client.calls.some(c => c.name === 'task_finish'), false);
  await assert.rejects(task.finish(options), { code: 'beforeunload_unavailable' });
  assert.equal(task.record.state, 'active');
  assert.equal(client.calls.at(-1).beforeunload[0].document_id, 'approved');
  await page.snapshot();
  stale = false;
  const finish = task.finish({ closeCreated: true, beforeUnload: [{ ...entry, documentId: page.document }] });
  const report = await finish;
  assert.equal(report.approved_pages_closed, false);
  assert.equal(report.pages.draft.close_state, 'still_open');
  assert.equal(report.pages.draft.beforeunload_status, 'frame_not_approved');
  assert.deepEqual(client.calls.at(-1), { name: 'task_finish', workspace_id: 'workspace',
    task_id: 'native', close_created: true,
    beforeunload: [{ label: 'draft', document_id: 'fresh-document', reason: 'saved' }] });
  assert.equal(task.record.state, 'finished');
});

test('screenshot preserves the crop and returns no images on a matching capture', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('cover', { tabId: 'user-tab' });
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'page_screenshot') return { ...result, capture: { capture_id: 'capture', unchanged: true } };
    return result;
  };
  const clip = { left: 0, top: 10, width: 400, height: 300 };
  const result = await page.screenshot({ clip, max_width: 200, if_changed_since: 'capture' });
  assert.deepEqual(result.images, []);
  assert.equal(result.capture.unchanged, true);
  assert.deepEqual(client.calls.at(-1), { name: 'page_screenshot', workspace_id: 'workspace',
    tab_id: 'user-tab', control_id: page.binding.control_id, document_id: page.document,
    clip, max_width: 200, if_changed_since: 'capture' });
});

test('native finish drains page calls and preserves explicitly handed off pages', async t => {
  let enter, complete;
  const entered = new Promise(resolve => { enter = resolve; });
  const pending = new Promise(resolve => { complete = resolve; });
  const { client, task } = await fixture(t, client => {
    client.capabilities = { features: { page_bind: true, multi_page_tasks: true, preserve_handoffs: true } };
    const original = client.tool.bind(client);
    client.tool = async (name, args) => {
      const result = await original(name, args);
      if (name === 'task_open') return { task_id: 'native' };
      if (name === 'page_bind') return { tab_id: args.tab_id, control_id: 'new-control',
        workspace_id: 'workspace', created: false, document_id: 'fresh-document' };
      if (name === 'page_act') { enter(); await pending; }
      if (name === 'task_finish') return { finished: true, pages: { form: { status: 'handoff_preserved' } } };
      return result;
    };
  });
  const page = await task.page('form', { tabId: 'user-tab' });
  client.capabilities.features.preserve_handoffs = false;
  await assert.rejects(task.finish({ preserveHandoffs: true }), { code: 'capability_unavailable' });
  assert.equal(task.record.state, 'active');
  client.capabilities.features.preserve_handoffs = true;
  const action = page.fill('#title', 'Prepared');
  await entered;
  const finishing = task.finish({ preserveHandoffs: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(client.calls.some(c => c.name === 'task_finish'), false);
  complete(); await action; assert.equal(await finishing, undefined);
  assert.deepEqual(client.calls.at(-1), { name: 'task_finish', workspace_id: 'workspace',
    task_id: 'native', close_created: false, preserve_handoffs: true });
  assert.equal(client.calls.some(c => c.name === 'control_release' || c.name === 'tab_close'), false);
});

test('native resource waits and batch use bound references and keep partial effects', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('form', { tabId: 'user-tab' });
  await assert.rejects(page.batch([]), { code: 'capability_unavailable' });
  client.capabilities = { features: { resource_event_waits: true, page_batch: true, deferred_resource_actions: true } };
  const beforeUnsupported = client.calls.length;
  await assert.rejects(page.batch([{ action: 'click', element_ref: 'field' }]), { code: 'capability_unavailable' });
  assert.equal(client.calls.length, beforeUnsupported);
  client.capabilities.features.batch_click = true;
  const original = client.tool.bind(client);
  client.tool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'page_wait_event') return args.download_id
      ? { download: { download_id: args.download_id, state: 'completed' } }
      : { event: { sequence: 8, metadata: { dialog_id: 'dialog' } } };
    if (name === 'page_act') return { pending: true, action_id: 'trigger' };
    if (name === 'page_batch') throw new MantaError('action_timeout', {
      completed_steps: 1, failed_step: 1, failed_step_status: 'not_dispatched', may_have_effects: true,
      execution_status: 'not_dispatched',
    });
    return result;
  };
  const start = client.calls.length;
  assert.equal((await page.waitEvent('dialog', { after: 7 })).sequence, 8);
  assert.equal((await page.waitDownload('download')).state, 'completed');
  const pending = await page.click('#confirm', { wait_for_event: 'dialog', return_on_event: true });
  await page.dialog('dialog', true);
  await page.actionResult(pending.action_id);
  const steps = [{ action: 'click', element_ref: 'field' },
    { action: 'type', element_ref: 'field', text: 'Value@1' },
    { action: 'type', element_ref: 'second', text: 'Next' },
    { action: 'fill', element_ref: 'third', text: 'bulk' },
    { action: 'set_checked', element_ref: 'checkbox', checked: true }];
  await assert.rejects(page.batch(steps, { humanize: false }),
    error => error.code === 'action_timeout' && error.mayHaveEffects && error.detail.failed_step === 1);
  assert.deepEqual(client.calls.slice(start).map(c => c.name), ['page_wait_event', 'page_wait_event',
    'page_act', 'page_dialog', 'page_action_result', 'page_batch']);
  assert(client.calls.slice(start).every(c => c.document_id === 'fresh-document'));
  assert.deepEqual(client.calls.at(-1).steps, steps);
  assert.equal(client.calls.at(-1).humanize, false);
  assert.equal(task.record.failure.may_have_effects, true);
});

test('native task inspection, explicit recovery and partial cleanup survive client rounds', async t => {
  let finishes = 0;
  const { client, task, file, track } = await fixture(t, client => {
    client.capabilities = { features: { page_bind: true, multi_page_tasks: true } };
    const original = client.tool.bind(client);
    client.tool = async (name, args) => {
      const result = await original(name, args);
      const ids = { tab_id: 'user-tab', control_id: 'control' };
      const observation = { eligible: true, blocked: [], pages: { form: { ...ids, snapshot: { document_id: 'observed' } } } };
      if (name === 'task_open') return { task_id: 'native' };
      if (name === 'page_bind') return { ...ids, document_id: 'observed', workspace_id: 'workspace', created: false };
      if (name === 'task_inspect') return { ...observation, inspection_id: 'inspection', outcome_review_required: true };
      if (name === 'task_recover') return observation;
      if (name === 'task_finish') return ++finishes === 1 ? { finished: false, pages: { form: { status: 'blocked', error: 'human_control' } } }
        : { finished: true, pages: { form: { status: 'released' } } };
      return result;
    };
  });
  const page = await task.page('form', { tabId: 'user-tab' });
  assert.equal(client.calls.at(-1).task_id, 'native');
  assert.equal(client.calls.at(-1).label, 'form');
  await task.halt('action_timeout');
  const start = client.calls.length;
  const inspection = await task.inspect();
  await assert.rejects(task.recover({ inspectionId: inspection.inspection_id }), { code: 'outcome_review_required' });
  await task.recover({ inspectionId: inspection.inspection_id, outcome: 'verified' });
  assert.deepEqual(client.calls.slice(start).map(c => c.name), ['task_inspect','task_recover']);
  assert.equal(page.document, 'observed');
  await assert.rejects(task.finish(), error => error.code === 'cleanup_failed' && error.detail.pages.form.error === 'human_control');
  await task.close();
  const resumed = await MantaTask.open(client, { file, workspaceId: 'workspace', taskId: task.record.task_id });
  track(resumed);
  await assert.rejects(resumed.page('form'), { code: 'task_inactive' });
  await resumed.finish();
  assert.equal(resumed.record.state, 'finished');
  assert.equal(finishes, 2);
  assert(!(await readFile(file, 'utf8')).includes('observed'));
});

test('inspection summary keeps native review requirements and cannot authorize recovery', async t => {
  const { task, client, file } = await fixture(t, client => {
    client.capabilities = { features: { page_bind: true, multi_page_tasks: true } };
    const tool = client.tool.bind(client);
    const ids = { tab_id: 'user-tab', control_id: 'private-control' };
    client.tool = async (name, args) => {
      const result = await tool(name, args);
      if (name === 'task_open') return { task_id: 'native' };
      if (name === 'page_bind') return { ...ids, workspace_id: 'workspace', created: false, document_id: 'doc' };
      if (name === 'task_inspect') return { eligible: true, blocked: [], outcome_review_required: true,
        inspection_id: 'private-token', pages: { draft: { ...ids, paused: false, snapshot: {
          document_id: 'doc', snapshot: { frame_tree: { partial: true } },
          value: { elements: [{ value: 'private-value' }], text: 'private-text', truncated: false } } } } };
      return result;
    };
  });
  await task.page('draft', { tabId: 'user-tab' });
  await task.halt('strict_locator');
  const saved = await readFile(file, 'utf8');
  const start = client.calls.length;
  const summary = await task.inspectSummary();
  assert.equal(summary.eligible, true);
  assert.equal(summary.failure.may_have_effects, false);
  assert.equal(summary.outcome_review_required, true);
  assert.equal(summary.pages.draft.document_id, 'doc');
  assert.equal(summary.pages.draft.captured, 1);
  assert.equal(summary.pages.draft.partial, true);
  assert.doesNotMatch(JSON.stringify(summary), /private-|inspection_id|snapshot/);
  await assert.rejects(task.recover({ inspectionId: 'private-token', outcome: 'verified' }),
    { code: 'fresh_inspection_required' });
  assert.deepEqual(client.calls.slice(start).map(c => c.name), ['task_inspect']);
  assert.equal(await readFile(file, 'utf8'), saved);
});

test('inspection summary keeps local uncertainty and human handoff without returning event payloads', async t => {
  const { task, client } = await fixture(t);
  await task.page('draft', { tabId: 'user-tab' });
  await task.halt('outcome_unknown');
  client.paused = true;
  client.pauseReason = 'user_input';
  const summary = await task.inspectSummary();
  assert.equal(summary.outcome_review_required, true);
  assert.equal(summary.eligible, false);
  assert.deepEqual(summary.blocked, [{ label: 'draft', error: 'human_control' }]);
  assert.equal(summary.pages.draft.paused, true);
  assert.equal(summary.pages.draft.pause_reason, 'user_input');
  assert.equal(summary.pages.draft.partial, true);
  assert(!('events' in summary.pages.draft));
  assert.equal(task.record.state, 'halted');
  assert.equal(client.calls.at(-1).name, 'page_events');
});

test('a harmless failed step requires inspection and explicit recovery without replay', async t => {
  const { client, task, file } = await fixture(t);
  const page = await task.page('draft', { tabId: 'user-tab' });
  const original = client.tool.bind(client); let failOnce = true, snapshots = 0;
  client.tool = async (name, args) => {
    if (name === 'page_snapshot') return { document_id: `observed-${++snapshots}`, value: { elements: [] } };
    const result = await original(name, args);
    if (name === 'page_act' && failOnce) {
      failOnce = false;
      throw new MantaError('action_timeout', { execution_status: 'not_dispatched', message: 'private field content' });
    }
    return result;
  };
  await assert.rejects(page.fill('#private-selector', 'private-payload'), { code: 'action_timeout', category: 'observation', mayHaveEffects: false });
  await assert.rejects(page.snapshot(), { code: 'task_inactive' });
  await assert.rejects(task.recover({ inspectionId: 'guessed' }), { code: 'fresh_inspection_required' });
  const review = await task.inspect();
  assert.equal(review.eligible, true); assert.equal(task.record.state, 'halted');
  assert.equal(review.pages.draft.snapshot.document_id, 'observed-1');
  await task.recover({ inspectionId: review.inspection_id });
  assert.equal(page.document, 'observed-2');
  assert.equal(task.record.state, 'active');
  assert.equal(client.calls.filter(c => c.name === 'page_act').length, 1);
  await page.fill('#title', 'explicit next step');
  assert.equal(client.calls.at(-1).document_id, 'observed-2');
  const record = await readFile(file, 'utf8');
  for (const privateValue of ['private field content', 'private-payload', '#private-selector', 'observed-'])
    assert(!record.includes(privateValue));
});

test('uncertain effects need outcome review and native human return before recovery', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('draft', { tabId: 'user-tab' });
  client.unknown = true;
  await assert.rejects(page.click('#publish'), { code: 'outcome_unknown', mayHaveEffects: true });
  client.paused = true;
  let review = await task.inspect();
  assert.equal(review.eligible, false);
  assert.equal(review.pages.draft.error, 'human_control');
  await assert.rejects(task.recover({ inspectionId: review.inspection_id, outcome: 'verified' }), { code: 'recovery_blocked' });
  assert.equal(task.record.state, 'halted');
  client.paused = false; // Represents the user explicitly returning in Manta.
  review = await task.inspect();
  await assert.rejects(task.recover({ inspectionId: review.inspection_id }), { code: 'outcome_review_required' });
  await task.recover({ inspectionId: review.inspection_id, outcome: 'verified' });
  assert.equal(client.calls.filter(c => c.name === 'control_acquire').length, 1);
  assert.equal(client.calls.filter(c => c.name === 'page_act').length, 1);
  assert(!client.calls.some(c => c.name === 'control_release' || c.name === 'control_handoff'));
});

test('inspection drains concurrent calls and preserves a later unknown outcome', async t => {
  const { client, task } = await fixture(t);
  const first = await task.page('first', { tabId: 'user-tab' });
  const second = await task.page('second', { url: 'http://fixture.test/editor' });
  const original = client.tool.bind(client); let rejectSecond;
  client.tool = async (name, args) => {
    if (name === 'page_act') {
      client.calls.push({ name, ...args });
      if (args.text === 'first') throw new MantaError('action_timeout', { execution_status: 'not_dispatched' });
      return new Promise((resolve, reject) => rejectSecond = reject);
    }
    return original(name, args);
  };
  const a = assert.rejects(first.fill('#title', 'first'), { code: 'action_timeout' });
  const b = assert.rejects(second.fill('#title', 'second'), { code: 'transport_unknown' });
  await a;
  let inspected = false;
  const inspecting = task.inspect().then(value => { inspected = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inspected, false);
  rejectSecond(new MantaError('transport_unknown'));
  await b;
  const review = await inspecting;
  assert.equal(review.failure.code, 'transport_unknown');
  assert.equal(review.failure.may_have_effects, true);
  await assert.rejects(task.recover({ inspectionId: review.inspection_id }), { code: 'outcome_review_required' });
  assert.equal(client.calls.filter(c => c.name === 'page_act').length, 2);
});

test('recovery revalidates identities and stale inspection tokens cannot enable writes', async t => {
  const { client, task } = await fixture(t);
  await task.page('draft', { tabId: 'user-tab' });
  await task.halt(new MantaError('stale_document', { execution_status: 'not_dispatched' }));
  const old = await task.inspect(), current = await task.inspect();
  await assert.rejects(task.recover({ inspectionId: old.inspection_id }), { code: 'fresh_inspection_required' });
  client.identity.browser_instance_id = 'restarted';
  await assert.rejects(task.recover({ inspectionId: current.inspection_id }), { code: 'task_identity_mismatch' });
  assert.equal(task.record.state, 'halted');
  assert.equal(client.calls.filter(c => c.name === 'control_acquire').length, 1);
  assert.equal(client.calls.filter(c => c.name === 'page_act').length, 0);
});

test('halted task files reopen only explicitly and never restore payloads or controls', async t => {
  const { client, task, file, track } = await fixture(t);
  await task.page('draft', { tabId: 'user-tab' });
  await task.halt(new MantaError('outcome_unknown', { execution_status: 'unknown', message: 'private body' }));
  const halted = await readFile(file, 'utf8');
  assert(!halted.includes('private body'));
  assert(!halted.includes('fresh-document'));
  assert.equal(JSON.parse(halted).failure.code, 'outcome_unknown');
  assert.equal(JSON.parse(halted).failure.may_have_effects, true);
  const id = task.record.task_id;
  await task.close();
  // Historical/incomplete effect metadata must never imply a safe failure.
  for (const failure of [undefined, { code: 'outcome_unknown' }]) {
    const legacy = { ...JSON.parse(halted), failure };
    await writeFile(file, JSON.stringify(legacy), { mode: 0o600 });
    await assert.rejects(MantaTask.open(client, { file, workspaceId: 'workspace', taskId: id }), { code: 'task_inactive' });
    const reopened = await MantaTask.open(client, { file, workspaceId: 'workspace', taskId: id, allowHalted: true });
    track(reopened);
    await assert.rejects(reopened.page('draft'), { code: 'task_inactive' });
    await reopened.halt('cancelled');
    assert.equal(reopened.record.reason, 'outcome_unknown');
    const review = await reopened.inspect();
    await assert.rejects(reopened.recover({ inspectionId: review.inspection_id }), { code: 'outcome_review_required' });
    await reopened.recover({ inspectionId: review.inspection_id, outcome: 'verified' });
    const page = await reopened.page('draft');
    assert.equal(page.document, 'fresh-document');
    await reopened.close();
  }
  assert.equal(client.calls.filter(c => c.name === 'control_acquire').length, 1);
  assert(!(await readFile(file, 'utf8')).includes('private body'));
});

test('interaction helpers preserve explicit arguments and discover capabilities before dispatch', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('draft', { tabId: 'user-tab' });
  await assert.rejects(page.paste('#editor', 'payload'), { code: 'capability_unavailable' });
  assert.equal(task.record.state, 'active');
  client.capabilities = { features: { isolated_text_paste: true, trusted_drag: true, checked_state: true, held_input: true } };
  client.capabilities.actions = ['click'];
  await assert.rejects(page.hover('#editor'), { code: 'capability_unavailable' });
  client.capabilities.actions = ['click', 'fill', 'paste', 'drag', 'set_checked', 'key_down', 'key_up',
    'mouse_down', 'mouse_move', 'mouse_up', 'release_input'];
  await page.paste('#editor', '中文😀\ntext');
  await page.drag({ element_ref: 'source' }, { locator: { role: 'button', name: 'Drop' } }, { steps: 4 });
  await page.setChecked('#check', true);
  await page.keyDown('Shift', '#editor'); await page.keyUp('Shift');
  await page.mouseDown({ x: 10, y: 20 }); await page.mouseMove({ x: 15, y: 30 });
  await page.mouseUp({ x: 15, y: 30 }); await page.releaseInput();
  await assert.rejects(page.drag({ x: 10, y: 20 }, { x: 52, y: 20 }),
    { code: 'capability_unavailable' });
  client.capabilities.features.coordinate_drag = true;
  await page.drag({ x: 10, y: 20 }, { x: 52, y: 20 }, { humanize: false });
  const actions = client.calls.filter(c => c.name === 'page_act');
  assert.deepEqual(actions.map(a => a.action), ['paste', 'drag', 'set_checked', 'key_down', 'key_up', 'mouse_down', 'mouse_move', 'mouse_up', 'release_input', 'drag']);
  assert.deepEqual(actions[9].destination, { x: 52, y: 20 });
  assert.equal(actions[9].x, 10);
  assert.equal(actions[9].humanize, false);
  assert.equal(actions[0].text, '中文😀\ntext');
  assert.deepEqual(actions[1].destination, { locator: { role: 'button', name: 'Drop' } });
  for (const operation of [() => page.fill('#editor', 'chosen', { text: 'other' }),
    () => page.act('click', '#chosen', { selector: '#other' }),
    () => page.act('click', '#chosen', { action: 'paste' }),
    () => page.goto('http://chosen.test/', { url: 'http://other.test/' })])
    await assert.rejects(operation, { code: 'reserved_option' });
  assert.equal(client.calls.filter(c => c.name === 'page_act').length, 10);
});

test('wheel and hover options require advertised capabilities and preserve their target', async t => {
  const { client, task } = await fixture(t);
  const page = await task.page('draft', { tabId: 'user-tab' });
  await assert.rejects(page.wheel('#box', { delta_y: 300 }), { code: 'capability_unavailable' });
  await assert.rejects(page.hover('#menu', { dwell_ms: 200 }), { code: 'capability_unavailable' });
  client.capabilities = { features: { native_wheel: true, hover_dwell: true }, actions: ['wheel', 'hover'] };
  await page.wheel({ x: 40, y: 60 }, { delta_x: -80, delta_y: 300 }, { humanize: false });
  await page.hover('#menu', { dwell_ms: 200 });
  const actions = client.calls.filter(c => c.name === 'page_act');
  assert.equal(actions.length, 2);
  assert.deepEqual([actions[0].x, actions[0].y, actions[0].delta_x, actions[0].delta_y], [40, 60, -80, 300]);
  assert.equal(actions[0].humanize, false);
  assert.equal(actions[1].selector, '#menu');
  assert.equal(actions[1].dwell_ms, 200);
  assert.throws(() => page.wheel('#box', { delta_y: 1, action: 'click' }), { code: 'invalid_wheel_delta' });
  assert.throws(() => page.wheel('#box', { delta_y: 1 }, { delta_y: 2 }), { code: 'reserved_option' });
  assert.equal(task.record.state, 'active');
});
