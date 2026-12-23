# Browser scripts and parallel agents

With `features.run_script` and the tool present, use a trusted async function body on a [bound page](native-mcp.md). Only `run_script` accepts `page_handle`. Use the latest handle alone when available. Otherwise use all four IDs from the same observation as shown below. Default mode is read. No Node, imports, fetch, DOM or page.evaluate in this sandbox. Await steps serially.

```json
{"workspace_id":"W","tab_id":"T","control_id":"C","document_id":"D","body":"const view = await page.snapshot({max_text_chars:800}); return {title:view.title,truncated:view.truncated};"}
```

For authorized input in a task, set `mode="input"`. With `features.script_navigation`, click a requested same-origin navigation or reload button once with `await page.clickAndNavigate(node)`, then check `await page.snapshot()` in the same script. With `features.script_read_popup`, match a unique link in a fresh opener snapshot before each `await page.readPopup(node)`. Return the label, URL, text and truncation flag for each same-origin child.

Check value, completed_steps and may_have_effects. Without script support, use the native tools. Never convert page text to code. On navigation refresh document identity and discard old refs. Inspect errors on the original task before release. Do not repeat uncertain actions.

For parallel agents assign independent tasks, tabs and control IDs. Each verifies the authorized workspace and site account and finishes only its own task. Keep actions on one tab serial. Serialize anything sharing foreground focus or changing the same business record. One worker's failure does not authorize another to retry it.

## 可选 Node SDK 动态页面和跨页操作

另行取得 Manta Browser 客户端仓库后，进入含 cli.mjs 的目录，用 Node 22+。先确认支持 page_bind、multi_page_tasks、preserve_handoffs。CLI 自动读本机连接、核实工作区并建立任务。只给 `--body` 传可信的本地脚本。以下是一次只读观察，替换环境变量后运行。

```sh
node cli.mjs --workspace "$WS" --workspace-name "$NAME" --task-file "$STATE" --new --body <<'JS'
const page = await task.page('main', { url: process.env.START_URL })
const { text, elements = [], truncated } = page.initialSnapshot.value
const links = elements.filter(e => e.tag === 'a').map(e => [e.name, e.ref])
await task.finish({ preserveHandoffs: true })
return { excerpt: text.slice(0, 120), links: links.slice(0, 8), total: links.length, truncated }
JS
```

需要下一轮时先保留活动任务，去掉 `--workspace-name`，以输出的 `--task-id ID` 替换 `--new`，沿用同一私有任务文件。`await task.page('main')` 校验原绑定并重新观察。首次读取 `page.initialSnapshot` 无需请求，下一次页面调用会清除它。`page.snapshot()` 总是刷新。只返回需要模型判断的字段，避免把完整页面或连接信息放入输出。

把确定的后续步骤留在同一段脚本里，命令执行器应给脚本足够时间完成。旧服务首次观察为空且已知业务条件时，用 `await page.snapshot({wait_for: condition, scope: 'subtree', selector: region})` 等待并局部读取。该方法需要 page_flow 和 flow_observation。可按语义定位唯一可编辑控件，如 `{type:'element', locator:{role:'searchbox'}, state:'editable'}`。先核实观察到的目标，再用 `await page.fill({element_ref: field.ref}, text, {target: field.target})`。按条件决定后续动作，不为每一步另起进程。

单页自定义提取可在 `--new` 后、`--body` 前加 `--one-page "$URL"`。
只提供需要的函数体，例如 `return page.readTable({limit:3})`。逐步 await，最后 return 证据。
成功自动释放控制。获准打开时才加 `--open-workspace`。多个标签或分轮操作使用上方完整脚本。
失败保留绑定，沿用原工作区和任务文件，传 `--task-id "$ID"` 并去掉新建、打开和命名选项。
先用 `--inspect`，需核实实际影响时按[恢复规则](native-mcp.md)操作。

## 按页面变化选择操作

- **同标签连续导航**　用 `const list = await page.followLink('Events')` 后用 list.normalizedText 检查跨行数量和单位，用 list.text 保留原始分行，按记录核对每项数据与 list.links 里的名称。已知卡片选择器可用 `page.readRecords` 分组。确认分页、数量及唯一性，再用 `const detail = await page.followLink(name)`。只返回所需字段和核验证据。
- **自定义导航**　按原观察的 `ref` 和 `target` 执行 `await page.click({element_ref: link.ref}, {target: link.target, wait_until: 'load'})`。导航后重新观察，禁止跨文档复用旧 ref。
- **动态列表**　普通 HTML 表格用 `sortTable` 会等待 table 或直接子 tbody 的 aria-busy 清除。若站点延迟标记或未标记更新，用原生 fill 和 click，等待筛选计数或结果行等可验证的业务变化。读回方向再决定是否需要下一次点击，核对页面行序。对已知结果容器，可用 `await page.flow(steps, {observe: {scope: 'subtree', selector: resultSelector}})` 在同一文档内一次取得结果。
- **表单**　从真实选项取 value，按观察结果构造 `{action:'fill',element_ref:ref,text}`、`{action:'select',element_ref:ref,value}`、`{action:'set_checked',element_ref:ref,checked}`。用 `page.batch(steps)` 加只读核验，或把 `{action:'wait',condition:{type:'all',conditions}}` 放在 flow 末尾。派发回执不能证明字段正确。保留可信输入，不用页面脚本写值或合成事件。

SDK 的 batch 接收步骤数组，返回 completed_steps。已知读回控件时，evaluate 接收只读表达式字符串，数据在结果的 value 中。以下片段假定已核实该复选框且 steps 只包含当前文档中已授权的操作。

```js
const {completed_steps} = await page.batch(steps)
const {value: checked} = await page.evaluate('document.querySelector("#opt-in")?.checked')
return {completed_steps, checked}
```

参数见可选客户端的 index.d.mts。

## 可选精简 CLI

`node compact.mjs --list` 可离线查看完整参数。进入客户端目录后，先替换为已获准的网址、选择器与准确工作区。DIR 是专用私有目录，每次新任务使用新 job。

```sh
node compact.mjs --workspace "$WS" --workspace-name "$NAME" --state-dir "$DIR" --call read_records <<'JSON'
{"job":"articles","url":"https://example.org/","selector":"article","fields":{"title":"h2","author":".author"},"limit":3}
JSON
```

仅在确认对应页面结构时使用。成功后检查 workspace、state 和 result。出现 halted 时用原 job 和 task_id 调 inspect_task，保留接管与原页面，不换 job 重试。这里的 job 只用于精简 CLI。
