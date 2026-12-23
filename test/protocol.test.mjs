// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MantaClient } from '../index.mjs';

function preparationFixture(workspaces) {
  const calls = [];
  const client = new MantaClient({ key: 'fixture' });
  client.capabilities = { api_version: 8, features: { page_flow: true } };
  client.tool = async (name, args) => {
    calls.push({ name, args });
    if (name === 'workspaces_list') return { workspaces: structuredClone(workspaces) };
    if (name !== 'workspace_open') throw Error('unexpected request');
    const workspace = workspaces.find(w => w.id === args.workspace_id);
    workspace.running = true;
    return {};
  };
  return { client, calls };
}

test('workspace preparation opens only a stopped explicit grant once and rechecks running state', async () => {
  const { client, calls } = preparationFixture([{ id: 'w', name: 'Team', running: false, extra: 'secret' },
    { id: 'other', name: 'Private', running: true }]);
  const status = await client.prepareWorkspace('w');
  assert.equal(status.running, false);
  assert.equal(status.opened, false);
  assert.equal(status.api_version, 8);
  assert(!status.missing_features.includes('page_flow'));
  assert(status.missing_features.includes('flow_binding_conditions'));
  assert.doesNotMatch(JSON.stringify(status), /secret|Private|other/);
  const ready = await client.prepareWorkspace('w', { name: 'Team', open: true });
  assert.deepEqual(ready, { ...status, workspace_id: 'w', name: 'Team', running: true, opened: true });
  assert.deepEqual(await client.prepareWorkspace('w', { open: true }), { ...ready, opened: false });
  assert.deepEqual(calls.map(c => c.name),
    ['workspaces_list', 'workspaces_list', 'workspace_open', 'workspaces_list', 'workspaces_list']);
  assert.deepEqual(calls[2].args, { workspace_id: 'w' });
});

test('workspace preparation rejects wrong, ambiguous or incomplete grants without opening', async () => {
  const grants = [{ id: 'w', name: 'Team', running: false }];
  const { client, calls } = preparationFixture(grants);
  const options = { name: 'Team', open: true };
  const inherited = await client.prepareWorkspace('w', Object.create({ open: true }));
  assert.equal(inherited.opened, false);
  await assert.rejects(client.prepareWorkspace('w', { open: 'false' }), { code: 'invalid_workspace_options' });
  await assert.rejects(client.prepareWorkspace('other', options), { code: 'workspace_not_authorized' });
  await assert.rejects(client.prepareWorkspace('w', { ...options, name: 'team' }),
    { code: 'workspace_identity_mismatch', category: 'identity', detail: { reason: 'name_mismatch' } });
  grants.push({ ...grants[0], id: 'second' });
  await assert.rejects(client.prepareWorkspace('w', options),
    { code: 'workspace_identity_mismatch', detail: { reason: 'duplicate_name' } });
  grants[1] = { ...grants[0], name: 'Other' };
  await assert.rejects(client.prepareWorkspace('w', options),
    { code: 'workspace_identity_mismatch', detail: { reason: 'duplicate_id' } });
  grants.pop();
  delete grants[0].running;
  await assert.rejects(client.prepareWorkspace('w', options), { code: 'invalid_tool_response' });
  assert.deepEqual(calls.map(c => c.name), Array(6).fill('workspaces_list'));
});

test('workspace preparation keeps an unverified opening uncertain without replay', async () => {
  const grants = [{ id: 'w', name: 'Team', running: false }];
  const { client, calls } = preparationFixture(grants);
  const tool = client.tool;
  client.tool = async (...args) => {
    const response = await tool(...args);
    if (args[0] === 'workspace_open') grants.length = 0;
    return response;
  };
  await assert.rejects(client.prepareWorkspace('w', { open: true }), {
    code: 'result_unverified', mayHaveEffects: true, automaticRetry: false, detail: { reason: 'workspace_not_authorized' },
  });
  assert.deepEqual(calls.map(c => c.name), ['workspaces_list', 'workspace_open', 'workspaces_list']);
});

test('workflow discovery fetches missing definitions once per connection and isolates callers', async () => {
  const names = ['capabilities_get', 'workspaces_list', 'manta_guide', 'read_table', 'sort_table',
    'read_records', 'fill_form', 'control_status', 'task_inspect', 'task_finish'];
  const extended = [...names, 'search_page', 'extract_content'];
  const catalog = [...extended, 'page_flow', 'page_act'].map(name =>
    ({ name, inputSchema: { type: 'object' }, description: name }));
  const requests = [];
  let modern = true;
  const client = new MantaClient({ key: 'fixture', fetch: async (url, options) => {
    const { id, method, params } = JSON.parse(options.body);
    let result = {};
    if (method === 'initialize') result = { protocolVersion: '2025-11-25' };
    if (method === 'tools/call') result = { structuredContent: { api_version: 8, features: {
      task_runtime: true, workflow_tool_profile: modern, tool_name_filter: modern,
      ...(modern ? { search_page: true, extract_content: true } : {}) } } };
    if (method === 'tools/list') {
      requests.push(params);
      const selected = params._meta?.['manta/profile'] === 'workflows' ? extended : params._meta?.['manta/names'];
      result = { tools: catalog.filter(t => !selected || selected.includes(t.name)) };
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }),
      { headers: { 'MCP-Session-Id': 'session' } });
  } });
  await client.connect();
  const initial = await client.listTools();
  assert.deepEqual(initial.map(t => t.name), extended);
  initial.find(t => t.name === 'fill_form').inputSchema.type = 'changed';
  const next = await client.listTools(['page_flow', 'fill_form']);
  assert.deepEqual(next.map(t => t.name), ['page_flow', 'fill_form']);
  assert.equal(next[1].inputSchema.type, 'object');
  await client.listTools(['page_flow']);
  await assert.rejects(client.listTools(['page_act', 'page_act']), { code: 'invalid_tool_names' });
  assert.deepEqual(requests, [{ _meta: { 'manta/profile': 'workflows' } },
    { _meta: { 'manta/names': ['page_flow'] } }]);
  modern = false;
  await client.connect();
  assert.deepEqual((await client.listTools()).map(t => t.name), names);
  assert.equal((await client.listTools(['page_flow'])).length, 1);
  assert.equal((await client.listTools(['page_act']))[0].name, 'page_act');
  assert.deepEqual(requests.slice(2), [{}]);
});

test('structured-only follows negotiated capabilities and preserves images across reconnects', async () => {
  const requests = [];
  let supported = true;
  const client = new MantaClient({ key: 'fixture', fetch: async (url, options) => {
    const { id, method, params } = JSON.parse(options.body);
    if (method === 'tools/call') requests.push(params);
    const result = method === 'initialize' ? { protocolVersion: '2025-11-25' } :
      params.name === 'capabilities_get' ? { structuredContent: { api_version: 8,
        features: { task_runtime: true, ...(supported ? { structured_only: true } : {}) } } } :
      { structuredContent: { width: 10 }, content: [
        ...(params._meta ? [] : [{ type: 'text', text: '{"width":10}' }]),
        { type: 'image', mimeType: 'image/png', data: 'fixture' }] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }),
      { headers: { 'MCP-Session-Id': 'session' } });
  } });
  for (supported of [true, false]) {
    await client.connect();
    const result = await client.tool('page_screenshot', { tab_id: 'tab' });
    assert.equal(result.width, 10);
    assert.equal(result.images[0].data, 'fixture');
    assert.equal(requests.at(-2)._meta, undefined);
    assert.deepEqual(requests.at(-1), { name: 'page_screenshot', arguments: { tab_id: 'tab' },
      ...(supported ? { _meta: { 'manta/structured_only': true } } : {}) });
  }
});

test('connections create isolated sessions, requests are explicit and logs omit keys and form values', async () => {
  const requests = [], logs = []; let sequence = 0;
  const client = new MantaClient({ key: 'synthetic-key-value', log: entry => logs.push(entry), fetch: async (url, options) => {
    const body = JSON.parse(options.body); requests.push({ url, options, body });
    const session = body.method === 'initialize' ? `session-${++sequence}` : options.headers['MCP-Session-Id'];
    const result = body.method === 'initialize' ? { protocolVersion: '2025-11-25' } :
      body.params.name === 'capabilities_get' ? { structuredContent: { api_version: 6, features: { task_runtime: true } } } :
      body.params.name === 'page_subscribe' ? { isError: true, structuredContent: { error: 'invalid_tool_arguments' } } :
      { structuredContent: { document_id: 'document' } };
    result._meta = { 'manta/timing': { request_id: '01234567-89ab-4def-8abc-0123456789ab',
      server_elapsed_ms: 2, http_elapsed_ms: 3, unexpected: 'private-form-value',
      bridge_elapsed_ms: 'private-form-value' } };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { headers: { 'MCP-Session-Id': session } });
  } });
  await client.connect(); const first = client.session;
  await client.tool('page_act', { workspace_id: 'workspace', tab_id: 'tab', control_id: 'control', document_id: 'document', action: 'fill', selector: '#title', text: 'private-form-value' });
  const filter = { url: 'https://account.test/me?fixture=private-query-marker', method: 'GET', frame: 'main' };
  const options = { network: true, network_bodies: true, network_body_filter: filter };
  await assert.rejects(client.tool('page_subscribe', options), { code: 'capability_unavailable' });
  client.capabilities.features.network_body_filter_query = true;
  await assert.rejects(client.tool('page_subscribe', options), error =>
    error.code === 'invalid_tool_arguments' && !JSON.stringify(error).includes('private-query-marker'));
  assert.equal(requests.filter(r => r.body.params.name === 'page_subscribe').length, 1);
  await client.connect();
  assert.notEqual(client.session, first);
  assert.equal(requests.filter(r => r.body.method === 'initialize').length, 2);
  assert.equal(requests.filter(r => r.body.params.name === 'page_act').length, 1);
  assert(requests.every(r => r.options.redirect === 'error'));
  const logged = JSON.stringify(logs);
  const completed = logs.find(entry => entry.tool === 'page_act' && entry.status === 'completed');
  assert.equal(completed.timing.server_elapsed_ms, 2);
  assert.equal(completed.timing.http_elapsed_ms, 3);
  assert.equal(completed.timing.bridge_elapsed_ms, undefined);
  assert(completed.timing.client_elapsed_ms >= 0);
  assert(logs.some(entry => entry.status === 'failed' && entry.timing.server_elapsed_ms === 2));
  assert(!logged.includes('synthetic-key-value')); assert(!logged.includes('private-form-value')); assert(!logged.includes('#title'));
  assert(!logged.includes('private-query-marker'));
});

test('logger exceptions cannot prevent a request or discard an acknowledged mutation', async () => {
  let mutations = 0, logs = 0;
  const client = new MantaClient({ key: 'key', log: () => {
    if (++logs % 2) throw new Error('diagnostics failed');
    return Promise.reject(new Error('async diagnostics failed'));
  },
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      if (body.params.name === 'page_act') ++mutations;
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id,
        result: body.method === 'initialize' ? { protocolVersion: '2025-11-25' } :
          { structuredContent: body.params.name === 'capabilities_get' ?
            { api_version: 8, features: { task_runtime: true } } : { document_id: 'document' } } }),
        { headers: { 'MCP-Session-Id': 'session' } });
    } });
  await client.connect();
  assert.deepEqual(await client.tool('page_act', { action: 'click' }), { document_id: 'document' });
  assert.equal(mutations, 1);
});

test('lost mutation responses have unknown outcomes with no network retry', async () => {
  let mutations = 0;
  const client = new MantaClient({ key: 'key', fetch: async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.params.name === 'page_act') { ++mutations; throw new Error('socket lost'); }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: body.method === 'initialize' ?
      { protocolVersion: '2025-11-25' } : { structuredContent: { api_version: 6, features: { task_runtime: true } } } }), { headers: { 'MCP-Session-Id': 'session' } });
  } });
  await client.connect();
  await assert.rejects(client.tool('page_act', { action: 'click' }), { code: 'transport_unknown' });
  assert.equal(mutations, 1);
});

test('remote endpoints cannot receive the local bearer key', () => {
  for (const endpoint of ['https://example.test/mcp', 'http://127.0.0.1:19463/mcp?redirect=1', 'http://user@localhost:19463/mcp'])
    assert.throws(() => new MantaClient({ key: 'key', endpoint }), { code: 'invalid_endpoint' });
});

test('task-scoped cancellation keeps another task request alive on the same client', async () => {
  const pending = new Map(), cancelled = [];
  const client = new MantaClient({ key: 'key', fetch: async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.method === 'notifications/cancelled') { cancelled.push(body.params.requestId); return new Response(null, { status: 202 }); }
    if (body.params.name === 'page_wait') return new Promise((resolve, reject) => {
      pending.set(body.id, () => resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { done: true } } }))));
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: body.method === 'initialize' ?
      { protocolVersion: '2025-11-25' } : { structuredContent: { api_version: 7, features: { task_runtime: true } } } }), { headers: { 'MCP-Session-Id': 'session' } });
  } });
  await client.connect();
  const a = client.tool('page_wait', {}, { taskId: 'A' });
  const rejected = assert.rejects(a, { code: 'transport_unknown' });
  const b = client.tool('page_wait', {}, { taskId: 'B' });
  await client.cancelPending({ taskId: 'A' }); await rejected;
  assert.deepEqual(cancelled, [3]);
  assert.equal(client.pending.size, 1);
  pending.get(4)(); assert.deepEqual(await b, { done: true });
});

test('read request transport timeouts bound stalled polling without retry', async () => {
  let reads = 0;
  const client = new MantaClient({ key: 'key', fetch: async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.params.name === 'page_events') {
      ++reads;
      return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('stalled')), { once: true }));
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: body.method === 'initialize' ?
      { protocolVersion: '2025-11-25' } : { structuredContent: { api_version: 7, features: { task_runtime: true } } } }), { headers: { 'MCP-Session-Id': 'session' } });
  } });
  await client.connect();
  const started = performance.now();
  await assert.rejects(client.tool('page_events', {}, { taskId: 'A', timeoutMs: 10 }), { code: 'transport_unknown' });
  assert(performance.now() - started < 1000);
  assert.equal(reads, 1); assert.equal(client.pending.size, 0);
});
