#!/usr/bin/env node
// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { parseArgs } from 'node:util';
import { SDK_VERSION } from './index.mjs';
import { tools } from './compact-tools.mjs';
import { CompactSession } from './compact-session.mjs';

const instructions = 'Only authorized sites/accounts. Use a fresh job per new tab. Verify results. Keep human handoffs. Never replay input. Recover with original job and task_id.';
const usage = 'node compact.mjs (--stdio | --call NAME) --workspace ID --workspace-name NAME --state-dir PRIVATE_DIR [--open-workspace]\n' +
  'Send arguments as JSON on stdin for --call. Use --list offline to discover tools.\n';
const line = obj => JSON.stringify(obj) + '\n';
const print = obj => process.stdout.write(line(obj));
const rpcError = (id, code, message) => print({ jsonrpc: '2.0', id, error: { code, message } });
const max = 128 * 1024;

// Bound untrusted input before decoding. Discard an entire oversized frame.
async function* frames(stream, single) {
  let parts = [], size = 0;
  const frame = () => size > max ? null : Buffer.concat(parts).toString('utf8');
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const end = single ? -1 : chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      size += part.length;
      if (size <= max) parts.push(part);
      if (end < 0) break;
      yield frame();
      parts = []; size = 0; start = end + 1;
    }
  }
  if (size || single) yield frame();
}

// Keep the reader live during a call so cancellation reaches the original
// request. Reject concurrent calls instead of queueing a possible duplicate.
async function serve(session, shutdown) {
  let initialized = false, ready = false, active;
  shutdown.addEventListener('abort', () => active?.controller.abort());
  for await (const raw of frames(process.stdin, false)) {
    if (shutdown.aborted) break;
    if (raw === null) { rpcError(null, -32600, 'Request too large'); continue; }
    let request;
    try { request = JSON.parse(raw); }
    catch { rpcError(null, -32700, 'Parse error'); continue; }
    const { id, method, params = {} } = request ?? {};
    if (request?.jsonrpc !== '2.0' || typeof method !== 'string' ||
        (id !== undefined && typeof id !== 'string' && !Number.isSafeInteger(id))) {
      rpcError(null, -32600, 'Invalid request'); continue;
    }
    if (id === undefined) {
      if (method === 'notifications/initialized' && initialized) ready = true;
      if (method === 'notifications/cancelled' && active && params?.requestId === active.id)
        active.controller.abort();
      continue;
    }
    const send = result => print({ jsonrpc: '2.0', id, result });
    if (method === 'initialize' && !initialized) {
      initialized = true;
      send({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, instructions,
        serverInfo: { name: 'manta-compact', version: SDK_VERSION } });
    } else if (method === 'ping') send({});
    else if (!ready) rpcError(id, -32002, 'Initialize first');
    else if (method === 'tools/list') send({ tools });
    else if (method !== 'tools/call') rpcError(id, -32601, 'Method not found');
    else if (!tools.some(t => t.name === params?.name)) rpcError(id, -32602, 'Unknown tool');
    else if (active) rpcError(id, -32000, 'Busy. Check the original task before continuing.');
    else {
      const controller = new AbortController();
      const pending = session.run(params.name, params.arguments, controller.signal)
        .then(data => {
          if (!controller.signal.aborted)
            send({ content: [{ type: 'text', text: JSON.stringify(data) }], isError: !!data.error });
        }, () => rpcError(id, -32603, 'Task state uncertain. Inspect before continuing.'))
        .finally(() => { active = undefined; });
      active = { id, controller, pending };
    }
  }
  await active?.pending;
}

function options() {
  const string = { type: 'string' }, flag = { type: 'boolean' };
  const { values: v, tokens } = parseArgs({ tokens: true, options: {
    workspace: string, 'workspace-name': string, 'open-workspace': flag, 'state-dir': string, call: string, stdio: flag,
  } });
  if (tokens.length !== Object.keys(v).length || !v.workspace?.trim() || !v['workspace-name']?.trim() ||
      !v['state-dir']?.trim() || !!v.call === !!v.stdio) throw Error();
  return { workspaceId: v.workspace, name: v['workspace-name'], open: !!v['open-workspace'],
    directory: v['state-dir'], call: v.call };
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--list') return print({ instructions, tools });
  if (process.argv.length === 3 && process.argv[2] === '--help') return process.stdout.write(usage);
  let config;
  try { config = options(); }
  catch { process.stderr.write(usage); process.exitCode = 1; return; }
  const session = new CompactSession(config);
  const stop = new AbortController();
  const interrupt = () => { stop.abort(); process.stdin.destroy(); process.exitCode = 130; };
  process.once('SIGTERM', interrupt);
  process.once('SIGINT', interrupt);
  if (!config.call) return serve(session, stop.signal);
  for await (const raw of frames(process.stdin, true)) {
    let args;
    try { args = JSON.parse(raw); } catch { args = null; }
    const result = await session.run(config.call, args, stop.signal);
    if (result.error) process.exitCode ||= 1;
    print(result);
  }
}

main().catch(() => {
  process.stderr.write(line({ error: 'client_error', may_have_effects: true, automatic_retry: false }));
  process.exitCode ||= 1;
});
