#!/usr/bin/env node
// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MantaClient, MantaTask, MantaError, SDK_VERSION } from './index.mjs';
import { failureStatus, reviewTask } from './recovery.mjs';

const usage = `manta-automation ${SDK_VERSION}  Node 22+ with local automation or MANTA_MCP_KEY
--workspace ID --prepare [--workspace-name NAME] [--open-workspace]
  Check grant and exact name before optional opening. Returns running and missing_features.
--workspace ID --task-file PATH (--new | --task-id ID) (--body | --script FILE|-)
  --new accepts [--workspace-name NAME] [--open-workspace] in the same call.
  --new --one-page URL --body binds one new tab and finishes on success.
    Use public HTTP(S) URLs. Same-tab navigation: const view = await page.followLink('Events')
    Use view.text for lines, view.normalizedText across lines, view.links for link names.
    Return just the evidence, or return page.readTable({limit:3}).
  Use --new once. Reuse the file and task_id from stdout {task_id,state,result}.
  --script exports default async function({task,client}). Use - for stdin.
  --body reads a trusted function body from stdin. Choose the relevant action:
    const page = await task.page('main',{url})  // or {tabId}
    await page.fillForm({Title:'Draft',Featured:true})  // verifies without submitting
    await page.sortTable('Score','descending',{search:'East',columns:['Name','Score'],limit:3})
    await page.readTable({selector:'#results'})
    await page.readRecords('article',{title:'h2',author:'.author'},{limit:3})
    await task.finish({preserveHandoffs:true})  // when done
--workspace ID --task-file PATH --task-id ID (--inspect | --finish-only)
  --inspect returns a halted or pending cleanup summary with next steps.
  --finish-only releases pending cleanup or a freshly checked no-effect halt.
  Keep tabs and human control. For full evidence use --allow-halted with a script,
  task.inspect() and explicit task.recover(). Never replay uncertain writes.
  --reacquire-expired permits one attempt on the original active task control.
  Human control requires user return. --version works offline. Exit 0 ok, 1 error, 130 interrupt.
`;
let task, client, temporary, inspecting = false, interrupted = false;
const redact = text => [process.env.MANTA_MCP_KEY, client?.key].filter(Boolean)
  .reduce((value, key) => value.replaceAll(key, '[redacted]'), String(text));
function workspaceHint(error) {
  if (error.code !== 'workspace_identity_mismatch') return {};
  // Only report fixed reason codes, never any names from the grants.
  const reason = error.detail?.reason;
  if (reason === 'duplicate_id' || reason === 'duplicate_name')
    return { reason, hint: 'Ambiguous workspace grant. Stop and resolve the duplicate. Do not switch IDs.' };
  return { ...(reason === 'name_mismatch' ? { reason } : {}),
    hint: 'Use the exact display name without adding a prefix. Check with --workspace ID --prepare alone. Keep the authorized ID.' };
}
const report = error => process.stderr.write(JSON.stringify({ error: error.code || 'script_error',
  ...failureStatus(error, task?.record),
  ...workspaceHint(error),
  name: error.name, message: redact(error.message), category: error.category || 'outcome_unknown',
  recovery: error.recovery || 'inspect_outcome' }) + '\n');
const interrupt = async () => {
  if (interrupted) return;
  interrupted = true;
  try { if (task && !inspecting) await task.cancel(); else if (client) await client.cancelPending(); }
  catch (error) { report(error); }
  finally { await task?.close().catch(report); if (temporary) await rm(temporary, { recursive: true, force: true }); process.exit(130); }
};
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

function parseOptions(values) {
  const options = Object.create(null);
  const invalid = (message = 'Check manta-automation --help') => { throw new MantaError('invalid_arguments', { message }); };
  for (let i = 0; i < values.length; ++i) {
    const name = values[i];
    if (options[name]) throw new MantaError('duplicate_argument');
    if (['--new', '--body', '--allow-halted', '--reacquire-expired',
      '--prepare', '--open-workspace', '--inspect', '--finish-only'].includes(name)) options[name] = true;
    else if (['--workspace', '--workspace-name', '--task-file', '--task-id', '--script', '--one-page'].includes(name) &&
             values[i + 1] && !values[i + 1].startsWith('--')) options[name] = values[++i];
    else invalid();
  }
  if (!options['--workspace']) invalid();
  if (options['--task-id'] && ['--new', '--one-page', '--workspace-name', '--open-workspace'].some(k => options[k]))
    invalid('With --task-id keep the original --workspace and --task-file. Omit --new, --one-page, --workspace-name and --open-workspace.');
  if (options['--one-page']) {
    if (!options['--new'] || !options['--body'] || !URL.canParse(options['--one-page'])) invalid();
    const url = new URL(options['--one-page']);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) invalid();
  }
  if (options['--prepare']) {
    if (Object.keys(options).some(k => !['--workspace', '--workspace-name', '--prepare', '--open-workspace'].includes(k)))
      invalid();
  } else if (options['--inspect'] || options['--finish-only']) {
    if (!options['--task-file'] || !options['--task-id'] || Object.keys(options).length !== 4) invalid();
  } else if (!options['--task-file'] ||
      Boolean(options['--script']) === Boolean(options['--body']) ||
      Boolean(options['--new']) === Boolean(options['--task-id']) ||
      (options['--new'] && (options['--allow-halted'] || options['--reacquire-expired']))) invalid();
  return options;
}

async function run(options) {
  const workspaceId = options['--workspace'];
  const prepare = { name: options['--workspace-name'], open: Boolean(options['--open-workspace']) };
  const url = options['--one-page'];
  inspecting = Boolean(options['--inspect'] || options['--finish-only']);
  let script = options['--body'] ? '-' : options['--script'];
  if (script === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    const source = Buffer.concat(chunks);
    if (options['--body'] && !source.toString().trim()) throw new MantaError('invalid_arguments');
    temporary = await mkdtemp(join(tmpdir(), 'manta-script-'));
    script = join(temporary, 'script.mjs');
    await writeFile(script, options['--body']
      ? `export default async function ({ ${url ? 'page' : 'task, client'} }) {\n${source}\n}\n`
      : source, { mode: 0o600 });
  }
  client = await new MantaClient().connect();
  if (options['--prepare']) return client.prepareWorkspace(workspaceId, prepare);
  if (url) {
    // Require native binding and handoff-safe cleanup before opening anything.
    for (const feature of ['page_bind', 'multi_page_tasks', 'preserve_handoffs'])
      if (client.capabilities.features[feature] !== true)
        throw new MantaError('capability_unavailable', { feature });
  }
  task = await MantaTask.open(client, { file: options['--task-file'], workspaceId,
    prepare: url || prepare.open || prepare.name !== undefined ? prepare : undefined,
    taskId: options['--task-id'], create: Boolean(options['--new']),
    allowHalted: inspecting || Boolean(options['--allow-halted']), reacquireExpired: Boolean(options['--reacquire-expired']) });
  if (inspecting) return reviewTask(task, Boolean(options['--finish-only']), () => {
    if (interrupted) throw new MantaError('cancelled');
  });
  const module = await import(pathToFileURL(resolve(script)).href);
  if (typeof module.default !== 'function') throw new MantaError('default_function_required');
  if (url) {
    const page = await task.page('main', { url });
    const result = await module.default({ page });
    if (result === undefined || task.pageCalls.size)
      throw new MantaError('result_unverified', { message: 'Await page operations and return evidence. Inspect before recovery.' });
    await task.finish({ preserveHandoffs: true });
    return result;
  }
  return module.default({ task, client });
}

try {
  const values = process.argv.slice(2);
  if (values.length === 1 && values[0] === '--help') { process.stdout.write(usage); }
  else if (values.length === 1 && values[0] === '--version') { process.stdout.write(SDK_VERSION + '\n'); }
  else {
    const result = await run(parseOptions(values));
    const output = task ? { task_id: task.record.task_id, state: task.record.state,
      workspace: task.preparedWorkspace, result: result ?? null } : result;
    if (!interrupted) process.stdout.write(JSON.stringify(output) + '\n');
  }
} catch (error) {
  if (!interrupted) {
    const failure = error instanceof MantaError ? error :
      new MantaError('script_error', { message: error.message });
    if (!inspecting && task) {
      await task.halt(failure).catch(report);
      // Hold the file lock until an unawaited page operation settles.
      await Promise.allSettled([...task.pageCalls]);
    }
    report(failure); process.exitCode = 1;
  }
} finally {
  if (!interrupted) { await task?.close(); if (temporary) await rm(temporary, { recursive: true, force: true }); }
}
