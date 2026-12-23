# Manta 原生 MCP

## Read a title · 首次只读任务

Only after the user approves this URL and a new tab, verify the exact running workspace with `workspaces_list`. Check `capabilities_get.features` and the available tool schemas. Never choose the first grant by default.

Check support for page binding, task cleanup and preserving handoffs first. Use `page_bind` with the arguments below when `page_bind_new_task` is true. Otherwise call `task_open` with workspace_id and replace new_task with the returned task_id.

```json
{"workspace_id":"W","new_task":true,"label":"main","url":"https://example.com/"}
```

Verify the task, workspace, new tab and `value.url` in structuredContent. Read `value.title` from the first observation. If missing, use `page_snapshot` with the returned workspace_id, tab_id and control_id. Do not infer the title from partial body text. Finish using `task_finish` with the actual workspace_id and task_id, `close_created:false, preserve_handoffs:true`. Check finished and page status. If the required tools are missing, report that and stop.

If binding fails, check the returned task and tab before trying anything else. On a separate **content** request with workflow_url and extract_content available, call `extract_content` with workspace_id, authorized url and max_chars. Check value.url, value.text, value.truncated, finished and cleanup.finished. Success releases control and retains the tab. No second finish.

## 绑定、表单与恢复

支持 `features.builtin_skill` 时优先使用随浏览器升级的 Skill。按需读取 `guide.uri` 或调用
`manta_guide`，主题可选 overview、forms、tables、records、search、content、recovery。按同名能力使用
`fill_form`、`read_table`、`sort_table`、`read_records`、`search_page`、`extract_content`。
读取已展示的章节时传 `heading`。支持 `read_records_auto` 时可只传 `limit` 识别列表。
用引用同页点击或填写时，按需传 `observe:"text"` 或 `observe:"snapshot"`。支持 `features.workflow_url` 时，
从已授权网址开始的单页任务直接传 workspace_id、url 和工作流参数。检查 value 和 finished，成功时已释放控制。
支持 `features.workflow_compact_result` 时，网址工作流优先加 `compact:true`。核对 `cleanup` 后，
诊断字段可从 `result._meta["manta/receipt"]` 读取。仅需前几行时传 `limit`，核对总数和截断标记。
已有绑定只传四项绑定身份和工作流参数。两个原生路径都不传 job。见当前服务的工具定义。
复用 `page_bind` 已提供的证据。按授权任务选择 `guide.tools` 中的工作流，核对 `value.workflow_inputs` 中的页面数据，只传需要的字段。仍缺的证据通过 `page_snapshot` 补看。
支持 `features.workflow_bound_compact` 时，绑定工作流成功后默认精简文本。完整回执在 `structuredContent`，需要完整文本时传 `compact:false`。

- 每次连接读一次 `capabilities_get`，用 `workspaces_list` 确认 ID。重连或能力拒绝时刷新。按准确工具名取所需定义，避免逐步重复加载完整目录。
- 支持 `features.tool_name_filter` 时，已绑定的整页表单可只向 tools/list 传 `{"_meta":{"manta/names":["page_fill_fields","task_finish"]}}`。旧服务只做客户端全名筛选。
- 支持 `features.page_fill_fields` 时，携带四项身份和 `fields`。每项照抄 element_ref 与 target，另填 text、checked 或原生下拉选项 value 三者之一。一次 1–16 项。核对 completed_steps 等于项数加二、语义观察无截断、逐项读回一致。出错不切换到 flow 重试。
- 支持 `features.adaptive_fill` 时，文本默认自动选择键入或可信粘贴。依赖按键处理可指定 `fill_mode:"type"`，已备好的非空文本可指定 `fill_mode:"paste"`。遇到 `fill_value_mismatch` 核对原页面，不重放。
- 支持 `features.page_bind_new_task` 时，用 `page_bind({workspace_id, new_task:true, label, url})` 一次建任务和绑定，保存返回的 task_id。已有任务改传 task_id，省略 new_task。旧版在一轮内串行 `task_open` → `page_bind`。绑定失败若已创建标签，按返回的 task_id 和 tab_id 核验收尾，不能盲目再建。
- 按别名保留 workspace_id、tab_id、control_id、document_id，原生动作按工具定义传入绑定字段。支持 `page_bind_readiness` 时新 URL 默认等 DOM 解析完成，动态内容可加 wait_for。旧版首屏未就绪时用条件等待，再局部观察。
- 支持 `features.run_script` 且目录提供该工具时，在一次 [`run_script`](dynamic-pages.md) 内串行完成相互依赖的操作、重复读取和核验。传 `body` 和最新 `page_handle`，无句柄时改用同一观察的四项绑定身份。勿混传，其他工具不传句柄。默认只读，获准输入时显式指定 `mode:"input"`，遇错核对 `completed_steps` 和 `may_have_effects`，不要自动重放。
- 先用首份 `value.elements` 或 `value.nodes` 选择唯一目标。保留 ref 和原 target，连同关联文本、选项、截断信号一起筛选。走原生路径时，已知控件用 `page_batch`，动态目标或需要末步观察用 `page_flow`。已知动作结果用 wait_for。可把核验和 `task_finish` 放在同一轮，默认保留标签和人工接管。

若宿主返回 `structuredContent` 和文本两份数据，取前者，避免重复输出。对工具目录用全名相等比较。按 label 保留首次绑定的三项固定身份。支持 `features.snapshot_binding_identity` 时，核对快照或末步观察带回的身份。旧服务可能省略这些字段。换页时仅更新文档和观察。以下示例保留歧义和截断信号，模型只需看到匹配项。

```js
function read(reply) {
  const data = reply.structuredContent
  if (reply.isError || data?.error || !data?.document_id) throw Error(data?.error || 'check binding')
  return data
}
function bindPage(reply) {
  const view = read(reply)
  const {workspace_id, tab_id, control_id} = view
  if (!workspace_id || !tab_id || !control_id) throw Error('incomplete binding')
  return {ids: {workspace_id, tab_id, control_id}, task_id: view.task_id, label: view.label, view}
}
function updateView(page, reply) {
  const view = read(reply)
  const expected = {...page.ids, task_id: page.task_id, label: page.label}
  for (const [key, value] of Object.entries(expected)) {
    if (view[key] !== undefined && view[key] !== value) throw Error('binding mismatch')
  }
  page.view = view
}
function preview(page, wanted) {
  const {value: {elements = [], truncated}, snapshot} = page.view
  const matches = elements.filter(e => e.name === wanted)
  return {truncated, partial: snapshot?.frame_tree?.partial,
          matches: matches.map(({ref, target}) => ({ref, target}))}
}
```

将 `bindPage(bindReply)` 存为页面别名。观察新文档用 `updateView(page, await page_snapshot(page.ids))`。动作参数用 `{...page.ids, document_id: page.view.document_id, ...}`。上例只筛选当前帧，涉及子帧时还须逐帧核对。每次先核实上一步成功，再发依赖它的调用。收尾用原任务的 workspace_id 和 task_id。

原生支持 `features.snapshot_name_filter` 时，给 page_bind、page_snapshot 或 flow 末步 observe 传 `name_contains`，只返回名称包含指定文字的 DOM 控件。SDK 可直接用 `snapshot: {name_contains: 'Open'}` 或 `page.snapshot({name_contains: 'Open'})`，旧版在本地筛选。核对每帧 `snapshot.name_filter` 的 captured 和 matched，以及截断和候选数量。名称匹配区分大小写，正文另用 max_text_chars 限制。筛选不会等待控件出现。

完成时用原工作区和任务执行 `task_finish`，传 `close_created:false, preserve_handoffs:true`。遇到人工接管先等待用户在 Manta 交还控制。
