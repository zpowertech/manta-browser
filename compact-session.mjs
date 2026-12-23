// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { mkdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { MantaClient, MantaTask, MantaError } from './index.mjs';
import { runPage, validate } from './compact-tools.mjs';
import { failureStatus, reviewTask } from './recovery.mjs';

async function stateFile(directory, job) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || (process.platform !== 'win32' &&
      (info.uid !== process.getuid() || (info.mode & 0o077)))) throw new MantaError('private_directory_required');
  return join(directory, 'job-' + job + '.json');
}

export class CompactSession {
  constructor({ workspaceId, name, open, directory }) {
    this.scope = { workspaceId, name, open, directory };
    this.connected = false;
    this.client = new MantaClient();
  }
  async run(name, args, signal) {
    const { workspaceId, name: expected, open, directory } = this.scope;
    let task, job, create, cancel;
    const stop = () => {
      cancel = ((create && task) ? task.cancel() : this.client.cancelPending()).catch(() => {});
    };
    const check = () => { if (signal.aborted) throw new MantaError('cancelled', { execution_status: 'unknown' }); };
    try {
      validate(name, args);
      job = args.job;
      create = Object.hasOwn(args, 'url');
      const file = await stateFile(directory, job);
      signal.addEventListener('abort', stop, { once: true });
      check();
      if (!this.connected) {
        await this.client.connect();
        this.connected = true;
      }
      check();
      for (const feature of ['page_bind', 'multi_page_tasks', 'preserve_handoffs'])
        if (this.client.capabilities.features[feature] !== true) throw new MantaError('capability_unavailable');
      if (!create) await this.client.prepareWorkspace(workspaceId, { name: expected });
      check();
      task = await MantaTask.open(this.client, { workspaceId, file, create,
        ...(create ? { prepare: { name: expected, open } } : { allowHalted: true, taskId: args.task_id }) });
      check();
      let result;
      if (create) {
        const features = this.client.capabilities.features;
        const compact = features.page_bind_compact === true && features[name] === true;
        const page = await task.page('main', { url: args.url, ...(compact && { compact: true }) });
        check();
        result = await runPage(name, page, args);
        check();
        if (result === undefined || task.pageCalls.size) throw new MantaError('result_unverified');
        await task.finish({ preserveHandoffs: true });
        // Released pages no longer accept element references.
        if (name === 'fill_form') delete result.buttons;
      } else {
        result = await reviewTask(task, name === 'release_task', check);
      }
      return { job, task_id: task.record.task_id, state: task.record.state, workspace: task.preparedWorkspace, result };
    } catch (e) {
      const error = signal.aborted ? new MantaError('cancelled', { execution_status: 'unknown' })
        : e instanceof MantaError ? e : new MantaError('client_error', { execution_status: 'unknown' });
      if (['authorization', 'connection'].includes(error.category) ||
          ['feature_disabled', 'capability_unavailable', 'transport_unknown'].includes(error.code))
        this.connected = false;
      if (create && task) await task.halt(error);
      return { error: error.code, category: error.category, recovery: error.recovery,
        job, ...failureStatus(error, task?.record) };
    } finally {
      signal.removeEventListener('abort', stop);
      await cancel;
      await task?.close();
    }
  }
}
