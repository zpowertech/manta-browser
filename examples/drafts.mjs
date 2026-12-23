// Offline rehearsal. The only destination is a fresh local directory.
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deepStrictEqual } from 'node:assert';

const idea = '雨后观察一片叶子，记录水滴停留的位置。';
const drafts = {
  xiaohongshu: { title: '阳台自然笔记', caption: idea, tags: ['虚构样稿', '自然观察'] },
  wechat: { headline: '一片叶子的雨天日记', summary: idea, paragraphs: ['取一张白纸。', '画下叶脉和水滴。'] },
  douyin: { caption: idea, shots: ['全景：虚构阳台', '近景：叶尖的水滴'] },
};

export async function saveDrafts(directory) {
  if (!directory) throw Error('Specify a new local draft directory');
  await mkdir(directory, { mode: 0o700 });
  for (const [platform, fields] of Object.entries(drafts)) {
    const file = join(directory, platform + '.json');
    const draft = { platform, state: 'draft', fields };
    await writeFile(file, JSON.stringify(draft, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    deepStrictEqual(JSON.parse(await readFile(file, 'utf8')), draft);
  }
  return Object.keys(drafts);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log('Local drafts verified', await saveDrafts(process.argv[2]));
