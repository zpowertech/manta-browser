# Developer quick start · 开发接入

The [native setup](../skills/manta-browser/references/setup.md) is enough for normal use. **Node 22+ is optional**. Obtain this repository's ZIP for the examples and run commands from its root. No npm install, published package or Python launcher is needed.

| Layer | Compatibility and scope |
| --- | --- |
| Desktop MCP | Protocol `2025-11-25` and Manta API 8 are separate versions. Check the installed service with `capabilities_get` and exact tool schemas on each connection. |
| Built-in skill | Use `manta_guide` when `features.builtin_skill` is true. The downloadable skill also covers setup before a connection exists. |
| Browser `run_script` | Requires the tool and `features.run_script`. Bound main document, serial async page calls, read mode by default. No DOM, import, fetch, files, Node or page.evaluate. [Body and binding example](../skills/manta-browser/references/dynamic-pages.md). |
| Node SDK 0.4.0 | ES modules, Node 22+, local MCP over loopback. Expects API ≥6 and `task_runtime`. Optional features vary independently. See [types](../index.d.mts). Recheck on upgrades. Unknown breaking versions require review. |
| CLI | `--script` imports a local ES module. `--body` executes trusted input as **local Node code with your OS permissions**. Never pipe a site response to it. |

## Verify locally

```sh
node cli.mjs --version
node cli.mjs --help
node compact.mjs --list
```

For live calls, keep the relevant workspace open. Set `WS` and `NAME` locally from a verified grant and `STATE` to a fresh file inside a private directory outside the repository. The standard user data location is discovered automatically. For a custom profile set `MANTA_USER_DATA_DIR` to the same directory the app uses. Clear stale manual key and connection file overrides. Keep all outputs private.

```sh
node cli.mjs --workspace "$WS" --workspace-name "$NAME" --prepare
```

This checks the exact grant without opening it. A minimal ESM program can do the same via the SDK.

```js
import { MantaClient } from './index.mjs';
const client = await new MantaClient().connect();
const { WS, NAME } = process.env;
if (!NAME) throw Error('Exact granted name required');
const { running, api_version } = await client.prepareWorkspace(WS, { name: NAME });
console.log({ running, api_version });
```

## Explicitly authorized examples

1. [One page](../examples/run-script.mjs) opens https://example.com/ in a new tab. It verifies the URL, uses a read-only sandbox script if supported, otherwise uses the initial observation, and releases control on success. The script is demonstrated here for learning. A single title normally needs just the initial observation.
2. [Two parallel agents](../examples/parallel.mjs) read https://example.com/ and https://example.org/ with independent task files, tabs and controls. Approve both URLs first. Set `PRIVATE_DIR` to a new private directory. Each worker finishes independently. Success retains tabs.
3. [Offline drafts](../examples/drafts.mjs) prepares fictional Xiaohongshu, WeChat Official Account and Douyin drafts in a new local directory and verifies each file. No connections or platform saves. 本地文件仅用于预演，不代表平台已保存。实际授权任务另见[草稿核验](drafts.md)。

```sh
node cli.mjs --workspace "$WS" --workspace-name "$NAME" --task-file "$STATE" --new --script examples/run-script.mjs
node examples/parallel.mjs "$WS" "$NAME" "$PRIVATE_DIR"
node examples/drafts.mjs drafts
```

Run only the example you intend. Use a fresh state path per job. Never commit state or use a shared temporary file. Keep the original file and task_id for recovery. Check exit status, task state, observed URL, evidence and truncation. After an interrupted or uncertain operation inspect the original page before deciding what remains. No automatic retry. For a halted or pending cleanup task use `node cli.mjs --workspace "$WS" --task-file "$STATE" --task-id "$ID" --inspect`. Wait for human handoff to end. See `--help` for cleanup and recovery.
