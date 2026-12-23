import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MantaClient, MantaTask } from '../index.mjs';
import { readTitle } from './run-script.mjs';

const jobs = [
  ['research', 'https://example.com/'],
  ['review', 'https://example.org/'],
];

export async function parallel({ workspaceId, name, directory }, client = new MantaClient()) {
  if (!workspaceId || !name?.trim() || !directory)
    throw Error('Supply authorized ID, exact name and a fresh private state directory');
  await client.connect();
  for (const feature of ['page_bind', 'multi_page_tasks', 'preserve_handoffs'])
    if (client.capabilities.features[feature] !== true) throw Error('Missing ' + feature);
  await client.listTools(['page_bind', 'task_open', 'task_finish']);
  // One authenticated session. Each worker owns a task, a private file and a new tab.
  return Promise.allSettled(jobs.map(async ([agent, url]) => {
    const task = await MantaTask.open(client, {
      file: join(directory, agent + '.task.json'), workspaceId, create: true, prepare: { name },
    });
    try {
      const page = await task.page(agent, { url });
      const evidence = await readTitle(client, page, workspaceId, url);
      await task.finish({ preserveHandoffs: true });
      return { agent, ...evidence };
    } catch (error) {
      await task.halt(error);
      throw error;
    } finally {
      await task.close();
    }
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [workspaceId, name, directory] = process.argv.slice(2);
  const results = await parallel({ workspaceId, name, directory });
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') console.log(JSON.stringify(result.value));
    else {
      console.error(jobs[index][0], 'stopped. Inspect its task file before proceeding.');
      process.exitCode = 1;
    }
  }
}
