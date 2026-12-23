// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLocalConnection } from '../connection.mjs';
import { MantaClient } from '../index.mjs';

const credential = (extra = {}) => ({ version: 1, endpoint: 'http://127.0.0.1:19463/mcp',
  key: 'manta_' + 'x'.repeat(43), account_id: 'account', browser_instance_id: 'browser', ...extra });
const response = (request, value = {}) => request.id === undefined ? new Response(null, { status: 202 }) :
  new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: value }),
    { headers: request.method === 'initialize' ? { 'MCP-Session-Id': 'session-' + request.id } : {} });

test('discovery reads private credentials and rejects missing, public, linked and remote files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manta local 连接-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'connection.json');
  await assert.rejects(readLocalConnection({ file }), { code: 'local_connection_unavailable' });
  await writeFile(file, JSON.stringify(credential()), { mode: 0o600 });
  assert.equal((await readLocalConnection({ file })).key, credential().key);
  if (process.platform !== 'win32') {
    await chmod(file, 0o644);
    await assert.rejects(readLocalConnection({ file }), { code: 'local_connection_unavailable' });
    await chmod(file, 0o600);
    const link = join(dir, 'link.json');
    await symlink(file, link);
    await assert.rejects(readLocalConnection({ file: link }), { code: 'local_connection_unavailable' });
  }
  await writeFile(file, JSON.stringify(credential({ endpoint: 'https://example.test/mcp' })));
  await assert.rejects(readLocalConnection({ file }), error => {
    assert.equal(error.code, 'local_connection_unavailable');
    assert(!error.message.includes(credential().key));
    return true;
  });
});

test('SDK discovers credentials without a key, respects explicit keys and rejects account retargeting', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manta-sdk-local-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'connection.json'), headers = [];
  await writeFile(file, JSON.stringify(credential()), { mode: 0o600 });
  const fetch = async (_url, options) => {
    headers.push(options.headers.Authorization);
    const request = JSON.parse(options.body);
    return response(request, request.method === 'initialize' ? { protocolVersion: '2025-11-25' } :
      { structuredContent: { api_version: 8, features: { task_runtime: true } } });
  };
  const client = new MantaClient({ connectionFile: file, fetch });
  await client.connect();
  assert(headers.every(header => header === `Bearer ${credential().key}`));
  await writeFile(file, JSON.stringify(credential({ account_id: 'other' })));
  await assert.rejects(client.connect(), { code: 'local_account_changed', category: 'authorization' });
  const explicit = new MantaClient({ key: 'explicit', connectionFile: join(dir, 'absent'), fetch });
  await explicit.connect();
  assert.equal(headers.at(-1), 'Bearer explicit');
});
