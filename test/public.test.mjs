import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { MantaClient, SDK_VERSION } from '../index.mjs';
import { saveDrafts } from '../examples/drafts.mjs';
import { parallel } from '../examples/parallel.mjs';
import first, { body, readTitle } from '../examples/run-script.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const text = file => readFile(file, 'utf8');
async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manta public-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('both entry points link to a portable skill with a valid stdio example', async t => {
  const installed = join(await scratch(t), 'manta-browser');
  await cp(join(root, 'skills/manta-browser'), installed, { recursive: true });
  for (const entry of ['README.md', 'README.zh-CN.md', 'AGENTS.md'])
    assert.match(await text(join(root, entry)), /\(skills\/manta-browser\/SKILL.md\)/);
  const skill = await text(join(installed, 'SKILL.md'));
  assert.match(skill, /^---\r?\nname: manta-browser\r?\ndescription: .+\r?\n---/);
  for (const key of ['--mcp-doctor', 'workspaces_list', 'capabilities_get', 'manta_guide'])
    assert.ok(skill.includes(key));
  for (const base of [root, installed]) {
    for (const name of await readdir(base, { recursive: true })) {
      if (!name.endsWith('.md') || /(^|[\\/])(?:\.git|node_modules)[\\/]/.test(name)) continue;
      const file = join(base, name);
      for (const [, link] of (await text(file)).matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
        if (link.startsWith('https://')) continue;
        const target = resolve(dirname(file), link);
        assert.ok(!relative(base, target).startsWith('..'), link);
        assert.ok((await stat(target)).isFile(), link);
      }
    }
  }
  const setup = await text(join(installed, 'references/setup.md'));
  assert.match(setup, /Transport closed/);
  const { manta } = JSON.parse(setup.match(/```json([\s\S]+?)```/)[1]).mcpServers;
  assert.deepEqual(manta.args, ['--mcp-stdio', '--mcp-auto', '--user-data-dir=<absolute Manta data directory>']);
  assert.deepEqual(Object.keys(manta), ['command', 'args']);
});

test('offline CLI discovery matches the SDK and package without browser access', async () => {
  const manifest = JSON.parse(await text(join(root, 'package.json')));
  assert.equal(manifest.version, SDK_VERSION);
  assert.equal(manifest.private, true);
  assert.equal(manifest.dependencies, undefined);
  const run = (file, arg) => {
    const child = spawnSync(process.execPath, [join(root, file), arg], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout;
  };
  assert.equal(run('cli.mjs', '--version').trim(), SDK_VERSION);
  assert.match(run('cli.mjs', '--help'), /--prepare/);
  assert.match(run('compact.mjs', '--help'), /node compact\.mjs/);
  assert.ok(JSON.parse(run('compact.mjs', '--list')).tools.some(tool => tool.name === 'fill_form'));
});

test('three local drafts round trip and refuse replacement', async t => {
  const dir = join(await scratch(t), 'drafts');
  const platforms = await saveDrafts(dir);
  assert.deepEqual(platforms, ['xiaohongshu', 'wechat', 'douyin']);
  for (const platform of platforms) {
    const draft = JSON.parse(await text(join(dir, platform + '.json')));
    assert.equal(draft.state, 'draft');
    assert.equal(draft.platform, platform);
  }
  await assert.rejects(saveDrafts(dir), { code: 'EEXIST' });
});

const url = 'https://example.com/';
const value = { url, title: 'Synthetic', truncated: true };
const page = { initialSnapshot: { workspace_id: 'w', tab_id: 't', control_id: 'c', document_id: 'd', value } };

test('CLI script uses binding evidence on older services and preserves handoffs', async () => {
  const client = { capabilities: { features: { page_bind: true, multi_page_tasks: true, preserve_handoffs: true } } };
  let finished;
  const task = { preparedWorkspace: { running: true }, record: { pages: {}, workspace_id: 'w' },
    page: async () => page, finish: async options => { finished = options; } };
  assert.deepEqual(await first({ client, task }), value);
  assert.deepEqual(finished, { preserveHandoffs: true });
  await assert.rejects(readTitle(client, page, 'other', url), /binding/);
});

test('parallel workers have separate tasks, run the read body, and isolate an uncertain outcome', async t => {
  const directory = await scratch(t);
  const client = new MantaClient({ key: 'fixture' });
  client.capabilities = { api_version: 8, features: {
    page_bind: true, multi_page_tasks: true, preserve_handoffs: true, run_script: true,
  } };
  client.connect = async () => client;
  client.listTools = async () => [];
  let count = 0;
  const views = new Map(), finished = [], scripts = [];
  client.tool = async (name, args) => {
    switch (name) {
      case 'runtime_identity_get': return { installation_id: 'local' };
      case 'workspaces_list': return { workspaces: [{ id: 'w', name: 'Demo', running: true }] };
      case 'task_open': return { task_id: String(++count) };
      case 'page_bind': {
        const view = { ...args, created: true, tab_id: 'tab' + args.task_id, control_id: 'c' + args.task_id,
          document_id: 'd' + args.task_id, value: { ...value, url: args.url } };
        views.set(view.tab_id, view);
        return view;
      }
      case 'run_script': {
        const view = views.get(args.tab_id);
        assert.equal(args.control_id, view.control_id);
        assert.equal(args.document_id, view.document_id);
        assert.equal(args.mode, 'read');
        assert.equal(args.body, body);
        const result = await runInNewContext('(async () => {' + body + '})()', {
          page: { snapshot: async () => view.value },
        });
        scripts.push(view.label);
        return { value: result, completed_steps: 1, may_have_effects: view.label === 'review' };
      }
      case 'task_finish':
        assert.equal(args.preserve_handoffs, true);
        assert.equal(args.close_created, false);
        finished.push(args.task_id);
        return { finished: true, pages: {} };
      default: throw Error(name);
    }
  };
  const [a, b] = await parallel({ workspaceId: 'w', name: 'Demo', directory }, client);
  assert.equal(a.status, 'fulfilled');
  assert.equal(a.value.title, value.title);
  assert.equal(b.status, 'rejected');
  assert.match(b.reason.message, /Inspect/);
  assert.deepEqual(scripts.sort(), ['research', 'review']);
  assert.equal(views.size, 2);
  assert.deepEqual(finished, [[...views.values()].find(v => v.label === 'research').task_id]);
  assert.equal(JSON.parse(await text(join(directory, 'review.task.json'))).state, 'halted');
});
