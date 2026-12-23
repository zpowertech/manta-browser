// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, rename, open, unlink, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { MantaError, contextualError } from './errors.mjs';
import { localEndpoint, readLocalConnection } from './connection.mjs';
import { fillForm, followLink, readRecords, readTable, sortTable } from './workflows.mjs';
export { MantaError, classifyError } from './errors.mjs';
export const SDK_VERSION = '0.4.0';
const fail = (code, detail) => { throw new MantaError(code, detail); };
const execNativeFile = promisify(execFile);
let windowsTaskSid;

async function protectTaskFile(path) {
  if (process.platform !== 'win32') return;
  const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  windowsTaskSid ??= execNativeFile(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'],
    { encoding: 'utf8', windowsHide: true, timeout: 10_000 }).then(({ stdout }) => {
      const sid = stdout.match(/\bS-1-\d+(?:-\d+)+\b/)?.[0];
      if (!sid) throw new Error('Unable to resolve the Windows task owner');
      return sid;
    });
  await execNativeFile(join(system, 'icacls.exe'),
    [path, '/inheritance:r', '/grant:r', `*${await windowsTaskSid}:F`, '/Q'],
    { windowsHide: true, timeout: 10_000 });
}

function timingMetadata(value) {
  const result = {};
  for (const key of ['bridge_received_unix_ms', 'bridge_response_ready_unix_ms',
    'bridge_input_ms', 'bridge_credentials_ms', 'bridge_io_queue_ms',
    'bridge_dispatch_after_ms', 'bridge_http_ms', 'bridge_elapsed_ms',
    'bridge_in_flight_at_receive', 'http_received_unix_ms', 'http_elapsed_ms',
    'http_in_flight_at_receive', 'server_received_unix_ms', 'server_elapsed_ms'])
    if (Number.isFinite(value?.[key]) && value[key] >= 0) result[key] = value[key];
  if (typeof value?.request_id === 'string' && /^[0-9a-f-]{36}$/.test(value.request_id))
    result.request_id = value.request_id;
  return result;
}

function checkBodyFilterQuery(filter, capabilities) {
  const hasUrlQuery = typeof filter?.url === 'string' && filter.url.includes('?');
  const hasRef = filter != null && Object.hasOwn(filter, 'query_ref');
  if (!hasUrlQuery && !hasRef) return;
  if (capabilities?.features?.network_body_filter_query !== true)
    fail('capability_unavailable', { feature: 'network_body_filter_query' });
  if (hasRef && (hasUrlQuery || typeof filter.query_ref !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(filter.query_ref)))
    fail('invalid_tool_arguments');
}

function validAccountRouteOrigin(input) {
  if (typeof input !== 'string') return false;
  try {
    const url = new URL(input);
    return url.protocol === 'https:' && !url.port && !url.hostname.includes('*') &&
      (input === url.origin || input === url.origin + '/');
  } catch {
    return false;
  }
}

const coreWorkflows = ['read_table', 'sort_table', 'read_records', 'fill_form'];
const optionalWorkflows = ['search_page', 'extract_content'];
const workflowTools = ['capabilities_get', 'workspaces_list', 'manta_guide',
  ...coreWorkflows, 'control_status', 'task_inspect', 'task_finish'];

export class MantaClient {
  #tools = new Map();
  constructor({ key = process.env.MANTA_MCP_KEY, endpoint = 'http://127.0.0.1:19463/mcp',
                connectionFile, userDataDir,
                fetch: request = globalThis.fetch, log = () => {} } = {}) {
    if (key !== undefined && (!key || /[\r\n]/.test(key))) fail('key_required');
    this.key = key; this.explicitKey = key !== undefined;
    this.connectionOptions = { file: connectionFile, userDataDir };
    this.endpoint = localEndpoint(endpoint); this.fetch = request;
    this.log = log; this.session = null; this.sequence = 0; this.pending = new Map();
  }
  async connect() {
    // Explicit connection/reconnection always creates a new request namespace.
    if (this.pending.size) fail('requests_pending');
    if (!this.explicitKey) {
      const connection = await readLocalConnection(this.connectionOptions);
      if (this.localAccount && this.localAccount !== connection.account_id)
        fail('local_account_changed');
      this.localAccount = connection.account_id;
      this.key = connection.key;
      this.endpoint = connection.endpoint;
    }
    this.session = null; this.sequence = 0;
    this.#tools.clear();
    this.capabilities = undefined;
    const envelope = await this.#request('initialize', {
      protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'manta-automation', version: SDK_VERSION },
    });
    if (envelope.result?.protocolVersion !== '2025-11-25' || !this.session) fail('protocol_mismatch');
    await this.#request('notifications/initialized', {}, true);
    const capabilities = await this.tool('capabilities_get');
    if (capabilities.api_version < 6 || !capabilities.features?.task_runtime) fail('runtime_unavailable');
    this.capabilities = capabilities;
    return this;
  }
  // Cache only public tool definitions. Binding IDs and observations must
  // always come from the caller's current page.
  async listTools(names = workflowTools) {
    if (!this.session || !this.capabilities) fail('not_connected');
    if (!Array.isArray(names) || !names.length || names.some(name =>
      typeof name !== 'string' || !name.trim()) || new Set(names).size !== names.length)
      fail('invalid_tool_names');
    const requested = [...names];
    if (names === workflowTools)
      requested.push(...optionalWorkflows.filter(name => this.capabilities.features[name] === true));
    const missing = requested.filter(name => !this.#tools.has(name));
    if (missing.length) {
      const features = this.capabilities.features;
      const profile = names === workflowTools && missing.length === requested.length &&
        features.workflow_tool_profile === true;
      const params = profile ? { _meta: { 'manta/profile': 'workflows' } } :
        features.tool_name_filter === true ? { _meta: { 'manta/names': missing } } : {};
      const { result } = await this.#request('tools/list', params);
      if (!Array.isArray(result?.tools)) fail('invalid_tool_response');
      const definitions = new Map();
      for (const def of result.tools) {
        if (!def || typeof def.name !== 'string' || !def.inputSchema ||
            typeof def.description !== 'string' || typeof def.inputSchema !== 'object' ||
            definitions.has(def.name)) fail('invalid_tool_response');
        definitions.set(def.name, def);
      }
      if (missing.some(name => !definitions.has(name))) fail('tool_unavailable');
      for (const [name, def] of definitions) this.#tools.set(name, def);
    }
    return requested.map(name => structuredClone(this.#tools.get(name)));
  }
  async prepareWorkspace(workspaceId, options = {}) {
    if (typeof workspaceId !== 'string' || !workspaceId.trim() || !options ||
        typeof options !== 'object' || Array.isArray(options) ||
        Object.keys(options).some(key => !['name', 'open'].includes(key))) fail('invalid_workspace_options');
    const name = Object.hasOwn(options, 'name') ? options.name : undefined;
    const open = Object.hasOwn(options, 'open') ? options.open : false;
    if (typeof open !== 'boolean' || (name !== undefined && (typeof name !== 'string' || !name.trim())))
      fail('invalid_workspace_options');
    const lookup = async () => {
      const { workspaces } = await this.tool('workspaces_list');
      if (!Array.isArray(workspaces)) fail('invalid_tool_response');
      const matches = workspaces.filter(w => w?.id === workspaceId);
      if (!matches.length) fail('workspace_not_authorized');
      if (matches.length !== 1) fail('workspace_identity_mismatch', { reason: 'duplicate_id' });
      const workspace = matches[0];
      if (typeof workspace.running !== 'boolean' || typeof workspace.name !== 'string')
        fail('invalid_tool_response');
      if (name !== undefined) {
        if (workspace.name !== name) fail('workspace_identity_mismatch', { reason: 'name_mismatch' });
        if (workspaces.filter(w => w?.name === name).length !== 1)
          fail('workspace_identity_mismatch', { reason: 'duplicate_name' });
      }
      return workspace;
    };
    let workspace = await lookup();
    const opened = open && !workspace.running;
    if (opened) {
      await this.tool('workspace_open', { workspace_id: workspaceId });
      // Opening may have succeeded even when its verification fails. Never
      // repeat the request or fall back to a different grant.
      try {
        const after = await lookup();
        if (after.name !== workspace.name) fail('workspace_identity_mismatch');
        if (!after.running) fail('workspace_not_running');
        workspace = after;
      } catch (error) {
        fail('result_unverified', { reason: error.code || 'workspace_open_unverified' });
      }
    }
    const common = ['page_flow', 'flow_observation', 'flow_binding_conditions', 'composite_conditions',
      'count_conditions', 'target_assertions', 'value_conditions', 'reference_conditions',
      'semantic_snapshot', 'checked_state', 'multi_page_tasks', 'preserve_handoffs'];
    return { workspace_id: workspaceId, name: workspace.name, running: workspace.running, opened,
      api_version: this.capabilities.api_version,
      missing_features: common.filter(key => this.capabilities.features[key] !== true) };
  }
  async #request(method, params, notification = false, session = this.session, taskId, timeoutMs = 35_000) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 35_000) fail('invalid_request_timeout');
    const id = notification ? undefined : ++this.sequence;
    const controller = new AbortController();
    if (id !== undefined) this.pending.set(id, { session, controller, taskId });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { Authorization: `Bearer ${this.key}`, Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' };
      if (session) headers['MCP-Session-Id'] = session;
      const response = await this.fetch(this.endpoint, { method: 'POST', redirect: 'error', headers,
        body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }), signal: controller.signal });
      if (!response.ok) fail(`http_${response.status}`);
      if (notification) return {};
      const value = await response.json();
      if (value.jsonrpc !== '2.0' || value.id !== id) fail('invalid_response');
      if (value.error) fail('protocol_error', { rpc_code: value.error.code });
      if (method === 'initialize') this.session = response.headers.get('MCP-Session-Id');
      return value;
    } catch (error) {
      if (error instanceof MantaError) throw error;
      // A lost response never authorizes replay, even if fetch reports AbortError.
      fail('transport_unknown');
    } finally {
      clearTimeout(timer); if (id !== undefined) this.pending.delete(id);
    }
  }
  async tool(name, args = {}, { taskId, timeoutMs, [autoText]: since } = {}) {
    if (!this.session) fail('not_connected');
    if (name === 'page_subscribe') checkBodyFilterQuery(args.network_body_filter, this.capabilities);
    const step = randomUUID();
    const startedAt = performance.now(), startedUnixMs = Date.now();
    let timing = {};
    const target = { workspace_id: args.workspace_id, tab_id: args.tab_id };
    this.emitLog({ step, tool: name, ...target, status: 'started' });
    try {
      const params = { name, arguments: args };
      if (name !== 'capabilities_get' && this.capabilities?.features?.structured_only === true) {
        params._meta = { 'manta/structured_only': true };
      }
      if (since) (params._meta ??= {})['manta/text_since'] = since;
      const envelope = await this.#request('tools/call', params, false, this.session, taskId, timeoutMs);
      timing = timingMetadata(envelope.result?._meta?.['manta/timing']);
      timing.client_started_unix_ms = startedUnixMs;
      timing.client_elapsed_ms = performance.now() - startedAt;
      const output = envelope.result?.structuredContent;
      if (!output || typeof output !== 'object') fail('invalid_tool_response');
      if (envelope.result.isError || output.error) fail(output.error || 'tool_error', output);
      this.emitLog({ step, tool: name, ...target, status: 'completed', timing });
      const images = envelope.result.content?.filter(item => item.type === 'image');
      return images?.length ? { ...output, images } : output;
    } catch (error) {
      const failure = contextualError(error, { tool: name, args });
      this.emitLog({ step, tool: name, ...target, status: 'failed', error: failure.code,
        category: failure.category, recovery: failure.recovery,
        timing: { ...timing, client_started_unix_ms: startedUnixMs,
          client_elapsed_ms: performance.now() - startedAt } });
      throw failure;
    }
  }
  emitLog(entry) {
    // Logging must not prevent dispatch or turn an acknowledged write into a
    // failed step. Log callbacks receive metadata only and cannot authorize replay.
    try { Promise.resolve(this.log(entry)).catch(() => {}); }
    catch { /* Caller-owned diagnostics. */ }
  }
  async cancelPending({ taskId } = {}) {
    await Promise.allSettled([...this.pending].filter(([, request]) => taskId === undefined || request.taskId === taskId).map(async ([id, request]) => {
      try { await this.#request('notifications/cancelled', { requestId: id }, true, request.session); }
      finally { request.controller.abort(); }
    }));
  }
}

// Task files contain explicit server identities and tab/control bindings, never
// keys, DOM refs, snapshots or arguments. An exclusive lock prevents two scripts
// from silently replacing each other's ownership records.
// A bind observation belongs to this in-memory handle only. Never store page
// content, document IDs or element references in the resumable task record.
const initialSnapshots = new WeakMap();
// A followed link yields new references, never a second "initial" snapshot.
// Only an immediately following link operation can consume this observation.
const linkSnapshots = new WeakMap();
// Strings only. A text baseline never supplies element references, a task
// binding or evidence of the outcome of a write.
const textBaselines = new WeakMap();
function currentTextBaseline(page) {
  const baseline = textBaselines.get(page);
  if (baseline && baseline.document === page.document && baseline.session === page.task.client.session)
    return baseline;
}
// Only bound pages can reconstruct a delta. Raw tool() consumers still get
// complete observations unless they explicitly request the wire format.
const autoText = Symbol('autoText');
function canRestoreText(client, options) {
  return client.capabilities?.features?.snapshot_auto_delta === true &&
    (options.mode ?? 'dom') === 'dom' && !options.compact &&
    !['text_since', 'frame_id', 'frame_document_id', 'text_query', 'name_contains']
      .some(key => Object.hasOwn(options, key));
}
function restoreText(page, result, previous) {
  const id = result.snapshot?.snapshot_id;
  const value = result.value;
  if (!id || typeof id !== 'string' || !result.document_id || !value)
    fail('invalid_tool_response');
  if (Object.hasOwn(value, 'text_patch')) {
    const patch = value.text_patch;
    if (!previous || !patch || Object.hasOwn(value, 'text') ||
        previous.id !== patch.base_id || previous.document !== result.document_id ||
        !Number.isSafeInteger(patch.start) || patch.start < 0 ||
        !Number.isSafeInteger(patch.delete_count) || patch.delete_count < 0 ||
        patch.start + patch.delete_count > previous.text.length ||
        typeof patch.insert !== 'string') fail('invalid_tool_response');
    const text = previous.text.slice(0, patch.start) + patch.insert +
      previous.text.slice(patch.start + patch.delete_count);
    if (!text.isWellFormed()) fail('invalid_tool_response');
    value.text = text;
    delete value.text_patch;
  }
  if (typeof value.text !== 'string') fail('invalid_tool_response');
  if (!page.task.closed && page.task.record.state === 'active')
    textBaselines.set(page, { id, document: result.document_id, text: value.text,
      session: page.task.client.session });
}
function validateNameFilter(options) {
  if (options?.data_only !== undefined && (typeof options.data_only !== 'boolean' ||
      (options.data_only && options.name_contains !== undefined))) fail('invalid_page_options');
  const name = options?.name_contains;
  if (name !== undefined && (typeof name !== 'string' || !name || name.length > 480 ||
      Array.from(name).length > 240 || (options.mode ?? 'dom') !== 'dom'))
    fail('invalid_page_options');
}
function snapshotFields(options, flow = false) {
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !(flow && ['data_only', 'controls_only'].includes(key)) &&
        !['mode', 'scope', 'selector', 'include_frames', 'name_contains',
        'max_nodes', 'max_text_chars'].includes(key))) fail('invalid_page_options');
  validateNameFilter(options);
  return { ...options };
}

// Older servers have no projection option. Filter the already captured DOM
// locally, keeping matching refs, ambiguity, child-frame and truncation data.
function filterCapturedNodes(frame, name) {
  const value = frame?.value;
  if (name === undefined || !Array.isArray(value?.elements) || frame.error) return frame;
  const elements = value.elements.filter(node => typeof node.name === 'string' && node.name.includes(name));
  const projected = { ...value, elements };
  if (Array.isArray(value.child_frames))
    projected.child_frames = value.child_frames.map(child => filterCapturedNodes(child, name));
  const refs = frame.snapshot?.refs;
  const index = refs ? { refs: Object.fromEntries(elements
    .filter(({ ref }) => ref && Object.hasOwn(refs, ref)).map(({ ref }) => [ref, refs[ref]])) } : {};
  return { ...frame, value: projected, snapshot: { ...frame.snapshot, ...index,
    name_filter: { name_contains: name, captured: value.elements.length, matched: elements.length } } };
}

function legacyNameFilter(client, options) {
  validateNameFilter(options);
  return client.capabilities?.features?.snapshot_name_filter === true ? undefined : options?.name_contains;
}

export class MantaTask {
  static async open(client, options = {}) {
    const { file, workspaceId, taskId, create = false, allowHalted = false, reacquireExpired = false } = options;
    const prepare = Object.hasOwn(options, 'prepare') ? options.prepare : undefined;
    if (!file || !workspaceId || (create && taskId) || (prepare !== undefined && create !== true) ||
        typeof allowHalted !== 'boolean' || typeof reacquireExpired !== 'boolean' ||
        (create && (allowHalted || reacquireExpired))) fail('invalid_task_options');
    const path = resolve(file);
    await mkdir(dirname(path), { recursive: true });
    let lock;
    try { lock = await open(`${path}.lock`, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') fail('task_locked'); throw error; }
    const task = new MantaTask(client, path, lock);
    try {
      await protectTaskFile(`${path}.lock`);
      const identity = await client.tool('runtime_identity_get');
      if (create) {
        // Do not start a workspace for a duplicate task, even if the caller
        // explicitly allowed opening it for a new one.
        try { await readFile(path); fail('task_exists'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (prepare !== undefined) {
        // This lookup already checks the grant. Keep the status only in memory.
        task.preparedWorkspace = await client.prepareWorkspace(workspaceId, prepare);
        if (!task.preparedWorkspace.running) fail('workspace_not_running');
      } else {
        const workspaces = await client.tool('workspaces_list');
        if (!workspaces.workspaces?.some(w => w.id === workspaceId)) fail('workspace_not_authorized');
      }
      if (create) {
        task.record = { version: 1, sdk_version: SDK_VERSION, task_id: randomUUID(), endpoint: client.endpoint,
          identity, workspace_id: workspaceId, state: 'active', pages: {} };
        if (client.capabilities?.features?.multi_page_tasks === true) {
          const native = await client.tool('task_open', { workspace_id: workspaceId });
          if (typeof native.task_id !== 'string' || !native.task_id) fail('invalid_tool_response');
          task.record.native_task_id = native.task_id;
        }
        await task.save();
      } else {
        task.record = JSON.parse(await readFile(path, 'utf8'));
        const r = task.record;
        if (r.version !== 1 || !taskId || r.task_id !== taskId || r.workspace_id !== workspaceId ||
            r.endpoint !== client.endpoint || JSON.stringify(r.identity) !== JSON.stringify(identity)) fail('task_identity_mismatch');
        const pendingCleanup = r.native_task_id && ['finishing', 'cleanup_failed'].includes(r.state);
        if (r.state !== 'active' && !pendingCleanup && !(allowHalted && r.state === 'halted')) fail('task_inactive');
        if (r.native_task_id && client.capabilities?.features?.multi_page_tasks !== true) fail('capability_unavailable');
        if (!r.pages || typeof r.pages !== 'object' || Array.isArray(r.pages) ||
            Object.values(r.pages).some(p => !p || typeof p.tab_id !== 'string' ||
              (p.control_id !== null && typeof p.control_id !== 'string') || typeof p.created !== 'boolean'))
          fail('invalid_task_record');
        // Validate every saved binding before returning any writable Page.
        if (r.state === 'active')
          for (const [label, page] of Object.entries(r.pages)) await task.restore(page, reacquireExpired, label);
      }
      return task;
    } catch (error) { await task.close(); throw error; }
  }
  constructor(client, file, lock) {
    this.client = client; this.file = file; this.lock = lock; this.handles = new Map(); this.closed = false; this.pagePending = new Map();
    this.writes = Promise.resolve();
    this.pageCalls = new Set(); this.inFlight = new Set(); this.observations = new Set(); this.subscriptions = new Set();
    this.failureEpoch = 0; this.inspection = null; this.recovering = false;
  }
  async save() {
    const data = JSON.stringify(this.record, null, 2) + '\n';
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    this.writes = this.writes.then(async () => {
      try {
        const pending = await open(temporary, 'wx', 0o600);
        try {
          await protectTaskFile(temporary);
          await pending.writeFile(data, 'utf8');
        } finally { await pending.close(); }
        await rename(temporary, this.file);
      }
      finally { await unlink(temporary).catch(() => {}); }
    });
    await this.writes;
  }
  assertActive() { if (this.closed || this.record.state !== 'active' || this.recovering) fail('task_inactive'); }
  tool(name, args = {}, options = {}) {
    if (this.closed) fail('task_inactive');
    if (this.record.state === 'halted' && !['runtime_identity_get', 'workspaces_list',
      'tabs_list', 'control_status', 'page_snapshot', 'page_events', 'page_frames',
      'page_screenshot', 'page_download_read', 'control_handoff', 'control_release', 'task_inspect', 'task_recover'].includes(name))
      fail('task_inactive');
    const pending = this.client.tool(name, args, { ...options, taskId: this.record.task_id });
    this.inFlight.add(pending);
    const done = () => this.inFlight.delete(pending);
    pending.then(done, done);
    return pending;
  }
  args(binding) { return { workspace_id: this.record.workspace_id, tab_id: binding.tab_id, control_id: binding.control_id }; }
  async readyTab(tabId) {
    const deadline = performance.now() + 30_000;
    while (true) {
      if (this.closed || !['active', 'finishing'].includes(this.record.state)) fail('task_inactive');
      const result = await this.tool('tabs_list', { workspace_id: this.record.workspace_id });
      const tab = result.tabs?.find(tab => tab.id === tabId);
      if (!tab) fail('target_not_found');
      if (tab.ready === true) return tab;
      if (performance.now() >= deadline) fail('target_not_ready');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  nativeArgs() { return { workspace_id: this.record.workspace_id, task_id: this.record.native_task_id }; }
  async acquire(binding, label) {
    if (this.record.native_task_id) {
      const result = await this.tool('page_bind', { ...this.nativeArgs(), label, tab_id: binding.tab_id });
      if (result.tab_id !== binding.tab_id || !result.control_id) fail('invalid_tool_response');
      binding.control_id = result.control_id;
      await this.save(); return;
    }
    const tab = await this.readyTab(binding.tab_id);
    if (tab.controlled) fail('target_not_found_or_in_use');
    // Exactly one acquisition follows read-only readiness checks. A lost reply
    // is not retried, and native human ownership remains authoritative.
    const acquired = await this.tool('control_acquire', { workspace_id: this.record.workspace_id, tab_id: binding.tab_id });
    binding.control_id = acquired.control_id; await this.save();
  }
  async restore(binding, reacquireExpired = false, label) {
    this.assertActive();
    if (!binding.control_id) {
      if (!reacquireExpired) fail('invalid_control');
      await this.acquire(binding, label); return;
    }
    try {
      const status = await this.tool('control_status', this.args(binding));
      if (status.paused) {
        fail('human_control', status.pause_reason ? { pause_reason: status.pause_reason } : {});
      }
    } catch (error) {
      if (error.code !== 'invalid_control' || !reacquireExpired) throw error;
      await this.acquire(binding, label);
    }
  }
  async page(label, options = {}) {
    this.assertActive();
    if (!label || typeof label !== 'string' || ['__proto__', 'prototype', 'constructor'].includes(label) ||
        !options || typeof options !== 'object' || Array.isArray(options) ||
        Object.keys(options).some(key => !['tabId', 'url', 'snapshot', 'compact', 'wait_until', 'wait_for', 'timeout_ms'].includes(key)) ||
        (options.tabId && options.url)) fail('invalid_page_options');
    const hasOptions = Object.keys(options).length > 0;
    if (this.handles.has(label)) {
      if (hasOptions) fail('page_already_bound');
      return this.handles.get(label);
    }
    if (this.pagePending.has(label)) {
      if (hasOptions) fail('page_binding_pending');
      return this.pagePending.get(label);
    }
    const { tabId, url, snapshot = {}, ...readiness } = options;
    const fields = snapshotFields(snapshot);
    if (readiness.compact !== undefined) {
      if (typeof readiness.compact !== 'boolean') fail('invalid_page_options');
      if (this.client.capabilities?.features?.page_bind_compact !== true)
        fail('capability_unavailable', { feature: 'page_bind_compact' });
    }
    if (readiness.wait_until !== undefined || readiness.wait_for !== undefined) {
      if (this.client.capabilities?.features?.page_bind_readiness !== true)
        fail('capability_unavailable', { feature: 'page_bind_readiness' });
    }
    if (Object.keys(readiness).length && this.client.capabilities?.features?.page_bind !== true)
      fail('capability_unavailable', { feature: 'page_bind' });
    if (!tabId && !url && Object.keys(readiness).length) fail('invalid_page_options');
    const pending = this.bindPage(label, { tabId, url }, fields, readiness);
    this.pagePending.set(label, pending);
    try { return await pending; }
    catch (error) { await this.halt(error); throw error; }
    finally { this.pagePending.delete(label); }
  }
  async bindPage(label, { tabId, url }, snapshot, readiness) {
    let binding = Object.hasOwn(this.record.pages, label) ? this.record.pages[label] : null;
    if (binding && (tabId || url)) fail('page_already_bound');
    if (!binding && !tabId && !url) fail('explicit_tab_or_url_required');
    if (!binding && this.client.capabilities?.features?.page_bind === true)
      return this.bindNativePage(label, tabId, url, { ...snapshot, ...readiness });
    if (!binding) {
      if (url) {
        const tab = await this.tool('tab_create', { workspace_id: this.record.workspace_id, url });
        tabId = tab.tab_id;
      }
      binding = { tab_id: tabId, control_id: null, created: !!url };
      this.record.pages[label] = binding; await this.save();
      await this.acquire(binding, label);
    }
    const page = new MantaPage(this, label, binding);
    // No stale document, frame or element reference is restored from disk.
    const observed = await page.snapshot(snapshot);
    initialSnapshots.set(page, observed);
    this.handles.set(label, page);
    return page;
  }
  async bindNativePage(label, tabId, url, observation) {
    const workspaceId = this.record.workspace_id;
    const automatic = canRestoreText(this.client, observation);
    const localFilter = legacyNameFilter(this.client, observation);
    if (localFilter !== undefined) delete observation.name_contains;
    const binding = { tab_id: tabId, control_id: null, created: !!url };
    if (tabId) {
      // Retain the known target even if this process exits during acquisition.
      this.record.pages[label] = binding;
      await this.save();
      this.assertActive();
    }
    let result;
    try {
      result = await this.tool('page_bind', { ...observation, workspace_id: workspaceId,
        ...(this.record.native_task_id ? { task_id: this.record.native_task_id, label } : {}), ...(url ? { url } : { tab_id: tabId }) },
        automatic ? { [autoText]: 'start' } : {});
    } catch (error) {
      // A failed first observation can leave a created tab with no control.
      const partial = error.detail;
      if (url && partial?.workspace_id === workspaceId && partial.created === true &&
          typeof partial.tab_id === 'string' && partial.tab_id) {
        binding.tab_id = partial.tab_id;
        this.record.pages[label] = binding;
        await this.save();
      }
      if (error.code === 'target_in_use') fail('target_not_found_or_in_use', partial);
      throw error;
    }
    if (result.workspace_id !== workspaceId || result.created !== binding.created ||
        (result.task_id !== undefined && result.task_id !== this.record.native_task_id) ||
        (result.label !== undefined && result.label !== label) ||
        typeof result.tab_id !== 'string' || !result.tab_id || (tabId && tabId !== result.tab_id) ||
        typeof result.control_id !== 'string' || !result.control_id ||
        typeof result.document_id !== 'string' || !result.document_id)
      throw contextualError(new MantaError('invalid_tool_response'), { tool: 'page_bind' });
    binding.tab_id = result.tab_id;
    binding.control_id = result.control_id;
    this.record.pages[label] = binding;
    await this.save();
    this.assertActive();
    const page = new MantaPage(this, label, binding);
    page.document = result.document_id;
    if (automatic && result.snapshot?.snapshot_id && !result.snapshot.compact &&
        typeof result.value?.text === 'string') restoreText(page, result);
    if (result.value) initialSnapshots.set(page, filterCapturedNodes(result, localFilter));
    this.handles.set(label, page);
    return page;
  }
  async halt(error = 'cancelled') {
    if (this.closed || !['active', 'halted'].includes(this.record.state)) return;
    const failure = error instanceof MantaError ? error :
      typeof error === 'string' ? new MantaError(error) : contextualError(error, {});
    // An already-issued concurrent write can fail after a harmless failure.
    // Never lose its outcome uncertainty while draining the task.
    const prior = this.record.failure || (this.record.state === 'halted'
      ? { category: 'outcome_unknown', may_have_effects: true } : null);
    const severity = f => (f.may_have_effects !== false ? 100 : 0) +
      ({ authorization: 6, human_control: 5, outcome_unknown: 4, identity: 3,
         result_unverified: 2, observation: 1 }[f.category] || 0);
    const next = { code: failure.code, category: failure.category, recovery: failure.recovery,
      execution_status: failure.executionStatus, may_have_effects: failure.mayHaveEffects };
    this.failureEpoch++; this.inspection = null;
    for (const page of this.handles.values()) {
      initialSnapshots.delete(page);
      linkSnapshots.delete(page);
      textBaselines.delete(page);
      page.document = null;
    }
    if (this.record.state === 'halted' && prior && severity(prior) > severity(next)) return;
    this.record.state = 'halted'; this.record.reason = failure.code; this.record.failure = next;
    await this.save();
  }
  async inspect() {
    if (this.closed || this.record.state !== 'halted') fail('task_not_halted');
    if (this.recovering) fail('recovery_in_progress');
    await Promise.allSettled([...this.pagePending.values(), ...this.pageCalls, ...this.inFlight]);
    await this.writes;
    const epoch = this.failureEpoch;
    const result = this.record.native_task_id
      ? await this.tool('task_inspect', this.nativeArgs()) : await this.readRecoveryState();
    if (this.record.native_task_id) this.verifyTaskPages(result);
    if (this.closed || this.record.state !== 'halted' || epoch !== this.failureEpoch)
      fail('recovery_state_changed');
    const id = this.record.native_task_id ? result.inspection_id : randomUUID();
    if (typeof id !== 'string' || !id) fail('invalid_tool_response');
    this.inspection = { id, epoch, blocked: result.blocked, requiresReview: result.outcome_review_required === true };
    return { inspection_id: id, failure: { ...this.record.failure, code: this.record.reason }, ...result };
  }
  async inspectSummary() {
    const review = await this.inspect();
    // The summary has no page evidence for making a recovery decision.
    // Require a fresh full inspection even in the same process.
    if (this.inspection?.id === review.inspection_id) this.inspection = null;
    const { code, category, recovery, execution_status, may_have_effects } = review.failure;
    const pages = Object.entries(review.pages).map(([label, page]) => {
      const { tab_id, paused, pause_reason, error, snapshot } = page;
      const value = snapshot?.value;
      const nodes = value?.elements ?? value?.nodes;
      return [label, { tab_id, paused, pause_reason, error, document_id: snapshot?.document_id,
        captured: Array.isArray(nodes) ? nodes.length : undefined,
        partial: !Array.isArray(nodes) || value?.truncated !== false || !!snapshot?.snapshot?.frame_tree?.partial ||
          !!snapshot?.snapshot?.name_filter }];
    });
    return { eligible: review.eligible, blocked: review.blocked.map(({ label, error }) => ({ label, error })),
      outcome_review_required: review.outcome_review_required === true || may_have_effects !== false,
      failure: { code, category, recovery, execution_status, may_have_effects }, pages: Object.fromEntries(pages) };
  }
  verifyTaskPages(result) {
    const bindings = Object.entries(this.record.pages);
    if (!result.pages || Object.keys(result.pages).length !== bindings.length ||
        !Array.isArray(result.blocked) || typeof result.eligible !== 'boolean') fail('task_binding_mismatch');
    for (const [label, binding] of bindings) {
      const page = result.pages[label];
      if (page?.tab_id !== binding.tab_id || (page.control_id || null) !== binding.control_id)
        fail('task_binding_mismatch');
    }
  }
  async readRecoveryState() {
    if (this.closed || this.record.state !== 'halted') fail('task_not_halted');
    const identity = await this.tool('runtime_identity_get');
    if (JSON.stringify(identity) !== JSON.stringify(this.record.identity)) fail('task_identity_mismatch');
    const grants = await this.tool('workspaces_list');
    if (!grants.workspaces?.some(w => w.id === this.record.workspace_id)) fail('workspace_not_authorized');
    const { tabs = [] } = await this.tool('tabs_list', { workspace_id: this.record.workspace_id });
    const pages = {}, blocked = [];
    for (const [label, binding] of Object.entries(this.record.pages)) {
      const page = { tab_id: binding.tab_id, control_id: binding.control_id };
      Object.defineProperty(pages, label, { value: page, enumerable: true });
      try {
        const tab = tabs.find(t => t.id === binding.tab_id);
        if (!tab) fail('target_not_found');
        if (tab.ready !== true) fail('target_not_ready');
        if (!binding.control_id) fail('invalid_control');
        const status = await this.tool('control_status', this.args(binding));
        page.paused = status.paused;
        if (status.paused) {
          if (status.pause_reason) page.pause_reason = status.pause_reason;
          page.events = await this.tool('page_events', this.args(binding));
          fail('human_control');
        }
        page.snapshot = await this.tool('page_snapshot', this.args(binding));
        if (typeof page.snapshot.document_id !== 'string') fail('invalid_tool_response');
      } catch (error) {
        page.error = error.code || 'client_error';
        blocked.push({ label, error: page.error });
      }
    }
    return { eligible: blocked.length === 0, pages, blocked };
  }
  async recover({ inspectionId, outcome } = {}) {
    if (this.closed || this.record.state !== 'halted') fail('task_not_halted');
    if (this.recovering) fail('recovery_in_progress');
    if (!this.inspection || inspectionId !== this.inspection.id ||
        this.inspection.epoch !== this.failureEpoch) fail('fresh_inspection_required');
    if (outcome !== undefined && outcome !== 'verified') fail('invalid_recovery_decision');
    // Old halted records lack effect metadata, so require explicit outcome
    // review instead of presuming the old failure was harmless.
    if ((this.record.failure?.may_have_effects !== false || this.inspection.requiresReview) && outcome !== 'verified')
      fail('outcome_review_required');
    this.recovering = true;
    const epoch = this.failureEpoch;
    const priorReason = this.record.reason, priorFailure = this.record.failure;
    try {
      // Revalidate identities/grants/human ownership and freshly observe every
      // original binding. This path never acquires/resumes/releases a control.
      if (this.record.native_task_id && this.inspection.blocked.length)
        fail('recovery_blocked', { blocked: this.inspection.blocked });
      const result = this.record.native_task_id
        ? await this.tool('task_recover', { ...this.nativeArgs(), inspection_id: inspectionId,
          outcome: outcome || 'no_effects' }) : await this.readRecoveryState();
      if (this.record.native_task_id) this.verifyTaskPages(result);
      if (!result.eligible) fail('recovery_blocked', { blocked: result.blocked });
      if (this.closed || this.failureEpoch !== epoch || this.record.state !== 'halted')
        fail('recovery_state_changed');
      for (const [label, page] of this.handles)
        page.document = result.pages[label]?.snapshot.document_id || null;
      this.inspection = null;
      delete this.record.reason; delete this.record.failure;
      this.record.state = 'active'; this.record.sdk_version = SDK_VERSION;
      await this.save();
      return result;
    } catch (error) {
      if (!this.closed && this.record.state === 'active') {
        this.record.state = 'halted';
        this.record.reason = priorReason; this.record.failure = priorFailure;
        for (const page of this.handles.values()) page.document = null;
      }
      throw error;
    } finally { this.recovering = false; }
  }
  async cancel() {
    await this.halt('cancelled'); await this.client.cancelPending({ taskId: this.record.task_id });
    await Promise.allSettled([...this.pagePending.values()]);
    await Promise.allSettled(Object.values(this.record.pages).map(p => this.tool('control_handoff', this.args(p))));
  }
  async finish({ closeCreated = false, preserveHandoffs = false, beforeUnload } = {}) {
    let approvals;
    if (beforeUnload !== undefined) {
      if (!this.record.native_task_id || this.client.capabilities?.features?.task_beforeunload !== true)
        fail('capability_unavailable', { feature: 'task_beforeunload' });
      if (closeCreated !== true || !Array.isArray(beforeUnload) || !beforeUnload.length || beforeUnload.length > 16)
        fail('invalid_beforeunload');
      const seen = new Set();
      approvals = Array.from(beforeUnload, entry => {
        const { label, documentId, reason } = entry ?? {};
        if (typeof label !== 'string' || seen.has(label) || !this.record.pages[label]?.created ||
            typeof documentId !== 'string' || !documentId || !['saved', 'discard'].includes(reason))
          fail('invalid_beforeunload');
        seen.add(label);
        return { label, document_id: documentId, reason };
      });
    }
    if (preserveHandoffs && (!this.record.native_task_id ||
        this.client.capabilities?.features?.preserve_handoffs !== true))
      fail('capability_unavailable', { feature: 'preserve_handoffs' });
    const retry = this.record.native_task_id && ['finishing', 'cleanup_failed'].includes(this.record.state);
    if (!retry) this.assertActive();
    if (this.closed || this.cleanupPending) fail('task_inactive');
    this.cleanupPending = true;
    try {
      return await this.finishPages(closeCreated, preserveHandoffs, approvals);
    } catch (error) {
      // Only these explicit preflight rejections prove cleanup never started.
      if (approvals && !retry && ['invalid_beforeunload', 'beforeunload_unavailable'].includes(error.code)) {
        this.record.state = 'active';
        await this.save();
      }
      throw error;
    } finally { this.cleanupPending = false; }
  }
  async finishPages(closeCreated, preserveHandoffs, approvals) {
    // Invalidate handles before issuing releases; concurrent callers cannot add
    // another mutation to a page being cleaned up.
    this.record.state = 'finishing'; await this.save();
    await Promise.allSettled([...this.pagePending.values()]);
    await Promise.allSettled([...this.pageCalls]);
    if (this.record.native_task_id) {
      const report = await this.tool('task_finish', { ...this.nativeArgs(), close_created: closeCreated,
        ...(approvals ? { beforeunload: approvals } : {}),
        ...(preserveHandoffs ? { preserve_handoffs: true } : {}) });
      if (typeof report.finished !== 'boolean' || !report.pages) fail('invalid_tool_response');
      this.record.state = report.finished ? 'finished' : 'cleanup_failed';
      await this.save();
      if (!report.finished) fail('cleanup_failed', report);
      return approvals ? report : undefined;
    }
    const results = await Promise.allSettled(Object.values(this.record.pages).map(binding => {
      if (!binding.control_id) {
        if (closeCreated && binding.created) return Promise.reject(new MantaError('cleanup_control_missing'));
        return Promise.resolve(); // No control was acquired; preserve the page.
      }
      return this.tool(closeCreated && binding.created ? 'tab_close' : 'control_release', this.args(binding));
    }));
    this.record.state = results.some(r => r.status === 'rejected') ? 'cleanup_failed' : 'finished';
    await this.save();
    if (this.record.state !== 'finished') fail('cleanup_failed');
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const page of this.handles.values()) textBaselines.delete(page);
    try { await this.writes; } finally {
      await this.lock.close(); await unlink(`${this.file}.lock`);
    }
  }
}

export class MantaPage {
  constructor(task, label, binding) { this.task = task; this.label = label; this.binding = binding; this.document = null; }
  get initialSnapshot() {
    if (this.task.closed || this.task.record.state !== 'active') return null;
    return initialSnapshots.get(this) ?? null;
  }
  call(tool, args = {}, mutate = true, transport = {}) {
    initialSnapshots.delete(this);
    linkSnapshots.delete(this);
    return this.trackCall(this.performCall(tool, args, mutate, transport));
  }
  trackCall(pending) {
    this.task.pageCalls.add(pending);
    const done = () => this.task.pageCalls.delete(pending);
    pending.then(done, done);
    return pending;
  }
  fillForm(fields, options) { return this.trackCall(fillForm(this, fields, options)); }
  followLink(name, options) { return this.trackCall(followLink(this, name, options, linkSnapshots)); }
  readRecords(selector, fields, options) { return this.trackCall(readRecords(this, selector, fields, options)); }
  readTable(options) { return this.trackCall(readTable(this, options)); }
  sortTable(column, direction, options) { return this.trackCall(sortTable(this, column, direction, options)); }
  async performCall(tool, args = {}, mutate = true, transport = {}) {
    this.task.assertActive();
    if (['workspace_id', 'tab_id', 'control_id', 'document_id'].some(key => Object.hasOwn(args, key))) fail('bound_target_override');
    if (mutate && !this.document) fail('observe_required');
    try {
      const document = this.document;
      const binding = this.task.args(this.binding);
      const automatic = tool === 'page_snapshot' && canRestoreText(this.task.client, args);
      const baseline = tool === 'page_snapshot' ? currentTextBaseline(this) : undefined;
      const since = automatic ? baseline?.id ?? 'start' : args.text_since;
      const result = await this.task.tool(tool, { ...binding,
        ...(mutate ? { document_id: document } : {}), ...args },
        automatic ? { ...transport, [autoText]: since } : transport);
      const workflow = coreWorkflows.includes(tool) || optionalWorkflows.includes(tool);
      if (workflow) {
        // A workflow must echo the original binding. Only a search may explicitly
        // replace its document. Check the live binding below as well.
        const navigated = tool === 'search_page' && result.document_changed === true;
        const taskId = this.task.record.native_task_id;
        if (result.workflow !== tool || this.document !== document ||
            typeof result.document_id !== 'string' || !result.document_id ||
            (result.document_id !== document) !== navigated ||
            (taskId && (result.task_id !== taskId || result.label !== this.label)) ||
            Object.entries(binding).some(([key, value]) => result[key] !== value))
          fail('invalid_tool_response');
      }
      if (tool === 'page_navigate' && Object.hasOwn(args, 'init_script') &&
          (result.init_script_status !== 'executed' || typeof result.document_id !== 'string' ||
           !result.document_id || result.document_id === document || this.document !== document))
        fail('invalid_tool_response');
      if (tool === 'page_act' && args.observe &&
          (result.document_id !== document || result.completed_steps !== 2 ||
           !result.snapshot || typeof result.value?.text !== 'string')) fail('invalid_tool_response');
      if (workflow || tool === 'page_snapshot' || tool === 'page_flow' || tool === 'page_fill_fields' || tool === 'page_evaluate' ||
          (tool === 'page_act' && (args.wait_until === 'load' || args.observe))) {
        const expected = { ...this.task.args(this.binding), task_id: this.task.record.native_task_id, label: this.label };
        if (Object.entries(expected).some(([key, value]) => result[key] !== undefined && result[key] !== value))
          fail('invalid_tool_response');
      }
      if (result.document_id && result.document_id !== document) textBaselines.delete(this);
      if (tool === 'page_snapshot' && since)
        restoreText(this, result, since === baseline?.id ? baseline : undefined);
      if (result.document_id) this.document = result.document_id;
      return result;
    } catch (error) {
      const failure = contextualError(error, { tool, args: { ...this.task.args(this.binding), ...args } });
      await this.task.halt(failure); throw failure;
    }
  }
  async readText(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options) ||
        Object.keys(options).some(k => !['scope', 'selector', 'max_text_chars', 'max_nodes'].includes(k)))
      fail('invalid_page_options');
    const features = this.task.client.capabilities?.features;
    const capture = { ...options, include_frames: 'none' };
    if (features?.snapshot_data_only) capture.data_only = true;
    if (capture.data_only && features.snapshot_text_delta && !features.snapshot_auto_delta)
      capture.text_since = currentTextBaseline(this)?.id ?? 'start';
    return this.snapshot(capture);
  }
  async snapshot(options = {}) {
    if (options?.wait_for === undefined) {
      const localFilter = legacyNameFilter(this.task.client, options);
      if (options.data_only) this.requireFeature('snapshot_data_only');
      if (localFilter === undefined) return this.call('page_snapshot', options, false);
      const { name_contains, ...capture } = options;
      return filterCapturedNodes(await this.call('page_snapshot', capture, false), name_contains);
    }
    // A condition targets the currently bound document. A plain snapshot is
    // still the way to discover a new document after an unobserved navigation.
    const { wait_for, timeout_ms, frame_id, frame_document_id, ...observe } = options;
    return this.flow([{ action: 'wait', condition: wait_for }],
      { timeout_ms, frame_id, frame_document_id, observe });
  }
  frames() { return this.call('page_frames', {}, false); }
  checkOptions(options, fields) {
    if (!options || typeof options !== 'object' || Array.isArray(options) ||
        fields.some(field => Object.hasOwn(options, field))) fail('reserved_option');
  }
  requireFeature(feature) {
    if (this.task.client.capabilities?.features?.[feature] !== true)
      fail('capability_unavailable', { feature });
  }
  checkFillMode(action, mode, humanize) {
    if (mode === undefined) return;
    if (action !== 'fill' || humanize === false || !['auto', 'type', 'paste', 'composition'].includes(mode))
      fail('invalid_fill_mode');
    this.requireFeature('adaptive_fill');
    if (mode === 'composition') this.requireFeature('composition_fill');
  }
  async goto(url, options = {}) {
    this.checkOptions(options, ['url']);
    if (Object.hasOwn(options, 'init_script')) this.requireFeature('page_navigate_init_script');
    this.checkCondition(options.wait_for);
    return this.call('page_navigate', { ...options, url });
  }
  async batch(steps, options = {}) {
    this.requireFeature('page_batch');
    this.checkOptions(options, ['steps']);
    if (Array.isArray(steps) && steps.some(step => step?.action === 'click'))
      this.requireFeature('batch_click');
    if (Array.isArray(steps) && steps.some(step => step?.action === 'press'))
      this.requireFeature('batch_press');
    if (options.wait_for || (Array.isArray(steps) && steps.some(step => step?.wait_for)))
      this.requireFeature('batch_waits');
    if (Array.isArray(steps)) for (const step of steps) {
      this.checkFillMode(step?.action, step?.fill_mode, options.humanize);
      if (step?.target) this.requireFeature('target_assertions');
      this.checkCondition(step?.wait_for);
    }
    this.checkCondition(options.wait_for);
    return this.call('page_batch', { ...options, steps });
  }
  async flow(steps, options = {}) {
    this.requireFeature('page_flow');
    this.checkOptions(options, ['steps', 'wait_for']);
    const { observe, ...flowOptions } = options;
    if (observe !== undefined) {
      if (!Array.isArray(steps) || steps.some(step => step?.action === 'observe' ||
          (step?.wait_until && step.wait_until !== 'none'))) fail('invalid_page_options');
      steps = [...steps, { action: 'observe', ...snapshotFields(observe, true) }];
    }
    let localFilter;
    if (Array.isArray(steps) && steps.some(step => step?.action === 'observe')) {
      this.requireFeature('flow_observation');
      const last = steps.at(-1);
      if (last?.action === 'observe') {
        localFilter = legacyNameFilter(this.task.client, last);
        if (last.data_only) this.requireFeature('flow_data_only');
        if (localFilter !== undefined) {
          const capture = { ...last };
          delete capture.name_contains;
          steps = [...steps.slice(0, -1), capture];
        }
      }
    }
    const checkFlowCondition = (condition, depth = 0) => {
      this.checkCondition(condition);
      if (condition?.binding) this.requireFeature('flow_binding_conditions');
      if (depth >= 4) return;
      if (Array.isArray(condition?.conditions))
        for (const child of condition.conditions.slice(0, 16)) checkFlowCondition(child, depth + 1);
      if (condition?.condition) checkFlowCondition(condition.condition, depth + 1);
    };
    if (Array.isArray(steps)) for (const step of steps) {
      this.checkFillMode(step?.action, step?.fill_mode, options.humanize);
      checkFlowCondition(step?.wait_for);
      if (step?.action === 'wait') checkFlowCondition(step.condition);
      if (step?.bindings && typeof step.bindings === 'object')
        for (const condition of Object.values(step.bindings)) this.checkCondition(condition);
    }
    return filterCapturedNodes(await this.call('page_flow', { ...flowOptions, steps }), localFilter);
  }
  click(locator, options = {}) { return this.act('click', locator, options); }
  async fill(locator, text, options = {}) {
    this.checkOptions(options, ['text']);
    return this.act('fill', locator, { ...options, text });
  }
  async type(locator, text, options = {}) {
    this.checkOptions(options, ['text']);
    return this.act('type', locator, { ...options, text });
  }
  async paste(locator, text, options = {}) {
    this.checkOptions(options, ['text']);
    return this.act('paste', locator, { ...options, text });
  }
  async drag(source, destination, options = {}) {
    this.checkOptions(options, ['destination']);
    const target = typeof destination === 'string' ? { selector: destination } : destination;
    return this.act('drag', source, { ...options, destination: target });
  }
  async setChecked(locator, checked, options = {}) {
    this.checkOptions(options, ['checked']);
    return this.act('set_checked', locator, { ...options, checked });
  }
  async press(key, locator = null, options = {}) {
    this.checkOptions(options, ['key']);
    return this.act('press', locator, { ...options, key });
  }
  doubleClick(locator, options = {}) { return this.act('doubleclick', locator, options); }
  hover(locator, options = {}) { return this.act('hover', locator, options); }
  wheel(locator, deltas, options = {}) {
    this.checkOptions(options, ['delta_x', 'delta_y']);
    if (!deltas || typeof deltas !== 'object' || Array.isArray(deltas) ||
        Object.keys(deltas).some(key => key !== 'delta_x' && key !== 'delta_y'))
      fail('invalid_wheel_delta');
    return this.act('wheel', locator, { ...options, ...deltas });
  }
  async select(locator, value, options = {}) {
    this.checkOptions(options, ['value']);
    return this.act('select', locator, { ...options, value });
  }
  async keyDown(key, locator = null, options = {}) {
    this.checkOptions(options, ['key']);
    return this.act('key_down', locator, { ...options, key });
  }
  async keyUp(key, options = {}) {
    this.checkOptions(options, ['key']);
    return this.act('key_up', null, { ...options, key });
  }
  mouseDown(locator, options = {}) { return this.act('mouse_down', locator, options); }
  mouseMove(locator, options = {}) { return this.act('mouse_move', locator, options); }
  mouseUp(locator, options = {}) { return this.act('mouse_up', locator, options); }
  releaseInput() { return this.act('release_input'); }
  async act(action, locator, options = {}) {
    this.task.assertActive();
    const target = typeof locator === 'string' ? { selector: locator } : locator || {};
    this.checkOptions(options, ['action', ...Object.keys(target)]);
    const actions = this.task.client.capabilities?.actions;
    if (Array.isArray(actions) && !actions.includes(action))
      fail('capability_unavailable', { action });
    const feature = ({ wheel: 'native_wheel', paste: 'isolated_text_paste', drag: 'trusted_drag', set_checked: 'checked_state',
      key_down: 'held_input', key_up: 'held_input', mouse_down: 'held_input',
      mouse_move: 'held_input', mouse_up: 'held_input', release_input: 'held_input' })[action];
    if (feature) this.requireFeature(feature);
    if (options.dwell_ms !== undefined) this.requireFeature('hover_dwell');
    if (action === 'drag' && (Object.hasOwn(target, 'x') || Object.hasOwn(target, 'y')))
      this.requireFeature('coordinate_drag');
    if (options.return_on_event) this.requireFeature('deferred_resource_actions');
    if (options.target) this.requireFeature('target_assertions');
    this.checkCondition(options.wait_for);
    const args = { ...target, ...options, action };
    if (args.observe !== undefined) {
      this.requireFeature('action_observe');
      if (!['click', 'fill'].includes(action) || !args.element_ref || !args.target ||
          !['text', 'snapshot'].includes(args.observe) || Object.keys(args).some(key =>
            !['action', 'element_ref', 'target', 'observe', 'humanize', 'timeout_ms',
              'wait_for', ...(action === 'fill' ? ['text', 'fill_mode'] : [])].includes(key)))
        fail('invalid_page_options');
    }
    this.checkFillMode(action, args.fill_mode, args.humanize);
    return this.call('page_act', args);
  }
  checkCondition(condition) {
    if (!condition) return;
    if (condition.element_ref) this.requireFeature('reference_conditions');
    if (condition.pierce_shadow !== undefined) this.requireFeature('shadow_conditions');
    if (condition.type === 'value') this.requireFeature('value_conditions');
    if (condition.type === 'count') this.requireFeature('count_conditions');
    if (condition.visible !== undefined) this.requireFeature('visible_conditions');
  }
  async wait(condition, options = {}) {
    this.checkCondition(condition);
    return this.call('page_wait', { condition, ...options });
  }
  evaluate(expression, options = {}) { return this.call('page_evaluate', { expression, ...options }); }
  async upload(locator, paths, options = {}) {
    const target = typeof locator === 'string' ? { selector: locator } : locator;
    this.checkOptions(options, ['paths', ...Object.keys(target || {})]);
    if (options.pierce_shadow !== undefined) this.requireFeature('shadow_uploads');
    return this.call('page_upload', { ...target, ...options, paths });
  }
  events(transport = {}) { return this.call('page_events', {}, false, transport); }
  subscribe(options = {}) {
    if (this.task.observations.has(this.binding.tab_id)) fail('observation_in_progress');
    if (this.task.subscriptions.has(this.binding.tab_id)) fail('subscription_in_progress');
    if (options.network_account_route_origin !== undefined) {
      this.requireFeature('network_account_route_origin');
      if (options.network_account_routes !== true ||
          !validAccountRouteOrigin(options.network_account_route_origin)) fail('invalid_tool_arguments');
    }
    if (options.network_account_routes) {
      this.requireFeature('network_account_routes');
      if (options.network_account_routes !== true || options.network !== true ||
          (options.network_bodies !== undefined && options.network_bodies !== false) ||
          options.network_body_filter !== undefined) fail('invalid_tool_arguments');
    }
    if (options.network_body_filter !== undefined) {
      this.requireFeature('network_body_filter');
      checkBodyFilterQuery(options.network_body_filter, this.task.client.capabilities);
    }
    if (options.network_bodies) this.requireFeature('network_response_bodies');
    const tab = this.binding.tab_id;
    this.task.subscriptions.add(tab);
    const pending = this.call('page_subscribe', options);
    const done = () => this.task.subscriptions.delete(tab);
    pending.then(done, done);
    return pending;
  }
  observe(condition, { id = randomUUID(), timeoutMs = 30_000, lifetime = 'document', replaceSubscriptions = false } = {}) {
    this.requireFeature('semantic_subscriptions');
    if (lifetime === 'same_origin') this.requireFeature('same_origin_semantic_observation');
    this.checkCondition(condition);
    if (!condition || typeof condition !== 'object' || Array.isArray(condition) ||
        typeof id !== 'string' || !id || Buffer.byteLength(id) > 64 ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
        !['document', 'same_origin'].includes(lifetime) || replaceSubscriptions !== true) fail('invalid_observation_options');
    if (this.task.observations.has(this.binding.tab_id)) fail('observation_in_progress');
    if (this.task.subscriptions.has(this.binding.tab_id)) fail('subscription_in_progress');
    this.task.observations.add(this.binding.tab_id);
    const pending = this.observeSemantic(condition, id, timeoutMs, lifetime);
    this.task.pageCalls.add(pending);
    const done = () => { this.task.pageCalls.delete(pending); this.task.observations.delete(this.binding.tab_id); };
    pending.then(done, done);
    return pending;
  }
  async observeSemantic(condition, id, timeoutMs, lifetime) {
    const deadline = performance.now() + timeoutMs;
    await this.call('page_subscribe', { semantic: [{ id, condition }], semantic_lifetime: lifetime });
    if (this.task.closed || this.task.record.state !== 'active') this.document = null;
    let after = 0;
    while (true) {
      this.task.assertActive();
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) {
        await this.call('page_subscribe', {});
        return { observation_status: 'idle', timed_out: true, deadlineReached: true };
      }
      const result = await this.call('page_wait_event', { event: 'semantic', after,
        timeout_ms: Math.min(30_000, remaining) });
      if (this.task.closed || this.task.record.state !== 'active') this.document = null;
      this.task.assertActive();
      if (result.observation_status === 'retired') {
        this.document = null;
        return result;
      }
      if (result.observation_status === 'idle') continue;
      if (result.event?.method !== 'Manta.semantic_changed' ||
          !Number.isSafeInteger(result.cursor) || result.cursor <= after ||
          result.event.sequence !== result.cursor)
        fail('invalid_tool_response');
      after = result.cursor;
      const metadata = result.event.metadata;
      if (metadata?.watch_id !== id) continue;
      if (typeof metadata.document_id !== 'string' || !metadata.document_id ||
          typeof result.document_id !== 'string' || !result.document_id)
        fail('invalid_tool_response');
      // A same-origin stream can still contain an event from the previous
      // document. Consume it without reviving its refs or document identity.
      if (metadata.document_id !== result.document_id) continue;
      if (metadata?.watch_id === id && metadata.satisfied === true) return result;
    }
  }
  networkBody(responseId, options = {}) {
    this.requireFeature('network_response_bodies');
    this.checkOptions(options, ['response_id']);
    return this.call('page_network_body', { ...options, response_id: responseId });
  }
  dialog(dialogId, accept, promptText) { return this.call('page_dialog', { dialog_id: dialogId, accept, ...(promptText === undefined ? {} : { prompt_text: promptText }) }); }
  chooseFiles(chooserId, paths) { return this.call('page_file_chooser', { chooser_id: chooserId, ...(paths === null ? { cancel: true } : { paths }) }); }
  cancelDownload(downloadId) { return this.call('page_download_cancel', { download_id: downloadId }); }
  readDownload(downloadId, options = {}) { return this.call('page_download_read', { ...options, download_id: downloadId }); }
  saveDownload(downloadId, destination, options = {}) { return this.call('page_download_save', { ...options, download_id: downloadId, destination }); }
  async screenshot(options = {}) {
    const result = await this.call('page_screenshot', options);
    return result.capture?.unchanged ? { ...result, images: [] } : result;
  }
  actionResult(actionId) {
    this.requireFeature('deferred_resource_actions');
    return this.call('page_action_result', { action_id: actionId });
  }
  async waitDownload(downloadId, options = {}) {
    this.requireFeature('resource_event_waits');
    this.checkOptions(options, ['event', 'download_id']);
    const result = await this.call('page_wait_event', { ...options, event: 'download_terminal', download_id: downloadId });
    return result.download;
  }
  async waitEvent(type, { after = 0, timeoutMs = 10_000 } = {}) {
    if (!['dialog', 'file_chooser', 'download', 'popup'].includes(type) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000 || !Number.isSafeInteger(after) || after < 0) fail('invalid_event_wait');
    if (this.task.client.capabilities?.features?.resource_event_waits) {
      try {
        const result = await this.call('page_wait_event', { event: type, after, timeout_ms: timeoutMs });
        return result.event;
      } catch (error) {
        await this.task.cancel();
        if (error.code === 'operation_timeout') fail('event_timeout');
        throw error;
      }
    }
    const deadline = performance.now() + timeoutMs;
    while (true) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) { await this.task.cancel(); fail('event_timeout'); }
      let state;
      try { state = await this.events({ timeoutMs: remaining }); }
      catch (error) {
        await this.task.cancel();
        if (performance.now() >= deadline) fail('event_timeout');
        throw error;
      }
      const found = state.events?.find(event => Number(event.sequence) > after &&
        ({ dialog: 'Manta.dialog_opened', file_chooser: 'Manta.file_chooser_opened', download: 'Manta.download_created', popup: 'Manta.popup_opened' })[type] === event.method);
      if (found) return found;
      if (performance.now() >= deadline) { await this.task.cancel(); fail('event_timeout'); }
      await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(0, deadline - performance.now()))));
    }
  }
  async handoff() {
    const result = await this.call('control_handoff', {}, false);
    await this.task.halt('human_control'); return result;
  }
}
