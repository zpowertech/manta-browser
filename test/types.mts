// Compile with TypeScript --strict --noEmit --module NodeNext.
import { MantaClient, MantaTask, MantaPage, MantaError, classifyError } from '../index.mjs';
declare const page: MantaPage;
void page.goto('https://a.test/', { init_script: 'window.test = true' }).then(r => r.init_script_status);
void page.goto('https://a.test/', { wait_until: 'none' });
// @ts-expect-error Document start requires waiting for a new document.
void page.goto('https://a.test/', { init_script: 'true', wait_until: 'none' });
declare const task: MantaTask;
declare const workspaceClient: MantaClient;
void workspaceClient.listTools(['fill_form', 'page_flow']).then(tools => tools[0].inputSchema);
void page.readText({ scope: 'viewport' }).then(result => result.value.text);
void page.click({ element_ref: 'r' }, { observe: 'text', target: { name: 'Preview' } })
  .then(result => result.value.text);
// @ts-expect-error Observing an action requires the observed target.
void page.click({ element_ref: 'r' }, { observe: 'text' });
void workspaceClient.prepareWorkspace('w', { name: 'Team', open: true })
  .then(status => status.missing_features.includes('page_flow'));
void MantaTask.open(workspaceClient, { file: 'draft', create: true, workspaceId: 'w',
  prepare: { name: 'Team', open: true } }).then(task => task.preparedWorkspace?.opened);
// @ts-expect-error Only boolean values can request opening a workspace.
void MantaTask.open(workspaceClient, { file: 'draft', create: true, workspaceId: 'w', prepare: { open: 'true' } });
// @ts-expect-error An explicit ID is required.
void workspaceClient.prepareWorkspace({ name: 'Team' });
// @ts-expect-error Cannot request opening with a string.
void workspaceClient.prepareWorkspace('w', { open: 'false' });
void task.inspectSummary().then(summary => {
  const review: boolean = summary.outcome_review_required;
  void review;
  // @ts-expect-error Summary does not grant recovery.
  void summary.inspection_id;
  // @ts-expect-error Page payloads stay out of diagnostics.
  void summary.pages.main.snapshot;
});
void page.fillForm({ Title: 'Draft', Featured: true, Region: 'East' }, { selector: 'form', timeout_ms: 7000 })
  .then(({ fields, buttons }) => { fields.Title.trim(); const checked: boolean = fields.Featured; void checked;
    buttons?.[0].target.name.trim(); });
void task.page('preview', { url: 'https://example.org/', compact: true });
void page.snapshot({ data_only: true }).then(view => view.snapshot?.omitted_entries?.toFixed());
void page.sortTable('Score', 'ascending').then(view => view.sort?.topNVerified && view.sort.rowsChecked);
// @ts-expect-error data_only applies to observations after binding.
void task.page('preview', { url: 'https://example.org/', snapshot: { data_only: true } });
void page.sortTable('Score', 'descending', { search: 'East', columns: ['Name', 'Score'], limit: 3 })
  .then(result => result.rows.map(row => row[1].trim()));
void page.readTable({ selector: '#members', timeout_ms: 1000 }).then(result => result.sort?.column.trim());
void page.readRecords('article', { title: 'h2', amount: '.fee' }, { limit: 3 }).then(result => {
  result.rows[0].amount.trim();
  // @ts-expect-error Only the projected fields are returned.
  void result.rows[0].html;
});
// @ts-expect-error Record fields are CSS strings, never executable code.
void page.readRecords('article', { name: () => 'text' });
void page.followLink('Dispatches', { timeout_ms: 8000 }).then(view => {
  const names: string[] = view.links;
  const complete: false = view.truncated;
  void [names, complete, view.text.trim(), view.normalizedText.includes('items')];
  // @ts-expect-error Link views do not expose reusable element references.
  void view.links[0].ref;
});
// @ts-expect-error A link must be identified by its observed name.
void page.followLink({ element_ref: 'old' });
// @ts-expect-error Navigation cannot override binding identity or trust options.
void page.followLink('Dispatches', { tab_id: 'other' });
// @ts-expect-error A number is neither text nor an explicit checked state.
void page.fillForm({ Age: 10 });
// @ts-expect-error Cannot override the original document when applying a form.
void page.fillForm({ Title: 'draft' }, { document_id: 'other' });
// @ts-expect-error Only explicit ARIA directions can be verified.
void page.sortTable('Score', 'toggle');
// @ts-expect-error Only the current main frame is supported by table helpers.
void page.readTable({ frame_id: 'other' });
// @ts-expect-error Reading the table cannot change its search text.
void page.readTable({ search: 'East' });
void task.page('catalog', { url: 'https://fixture.test/', snapshot: { name_contains: 'Open' } })
  .then(p => p.initialSnapshot?.snapshot?.name_filter?.matched.toFixed());
void page.snapshot({ name_contains: 'Open' }).then(s => s.label?.trim());
void page.flow([{ action: 'observe', name_contains: 'Open' }]);
void task.page('editor', { url: 'https://fixture.test/', wait_until: 'domcontentloaded',
  wait_for: { type: 'all', conditions: [{ type: 'element', selector: 'input', state: 'editable' }] },
  snapshot: { scope: 'subtree', selector: 'form' } }).then(p => p.initialSnapshot?.value.text.trim());
void page.flow([{ action: 'fill', element_ref: 'field', text: 'value' }],
  { observe: { scope: 'subtree', selector: 'form' } });
// @ts-expect-error No binding references exist before the first snapshot.
void task.page('editor', { tabId: 'tab', wait_for: { type: 'not', condition: { type: 'element', element_ref: 'x', state: 'visible' } } });
// @ts-expect-error Observations cannot override the frame selected for the flow.
void page.flow([], { observe: { frame_id: 'other' } });
void page.subscribe({ frame_loads: true, semantic: [{ id: 'ready', condition: { type: 'url', value: '/ready' } }],
  semantic_lifetime: 'same_origin' });
void page.observe({ type: 'url', value: '/ready' }, { replaceSubscriptions: true, lifetime: 'same_origin' }).then(result => {
  if ('event' in result) result.event.metadata.document_id.toLowerCase();
  else if (result.observation_status === 'retired') result.reason?.toLowerCase();
  else { const timeout: true = result.timed_out; void timeout; }
});
// @ts-expect-error Replacing all page subscriptions requires explicit acknowledgement.
void page.observe({ type: 'url', value: '/ready' });
// @ts-expect-error Observation lifetime is restricted to supported modes.
void page.observe({ type: 'url', value: '/ready' }, { replaceSubscriptions: true, lifetime: 'forever' });
void page.snapshot({ mode: 'semantic' }).then(result => {
  result.value.nodes?.flatMap(node => node.options ?? []).map(option => option.value.toLowerCase());
  const node = result.value.nodes?.find(node => node.interaction?.click === 'supported');
  node?.interaction?.nearby_text?.toLowerCase();
  node?.interaction?.evidence.map(String);
});
const frame = { frame_id: 'frame', frame_document_id: 'epoch' };
void page.snapshot({ ...frame, wait_for: { type: 'element', selector: 'input', state: 'editable' },
  timeout_ms: 4000, scope: 'subtree', selector: 'form' }).then(result => result.value.text.trim());
// @ts-expect-error Only a conditional snapshot has a wait budget.
void page.snapshot({ timeout_ms: 1000 });
void page.flow([{ action: 'bind', bindings: { confirmation: {
  type: 'element', selector: 'input[type=checkbox]', state: 'actionable',
  frame_scope: 'descendants', shadow: 'all' } } },
  { action: 'click', binding: 'confirmation' }]);
void page.flow([{ action: 'bind', bindings: { duration: {
  type: 'element', locator: { role: 'spinbutton' }, state: 'editable' } } },
  { action: 'fill', binding: 'duration', text: '120',
    wait_for: { type: 'all', conditions: [{ type: 'value', binding: 'duration', value: '120' }] } },
  { action: 'wait', condition: { type: 'element', binding: 'duration', state: 'focused' } }]);
void page.flow([{ action: 'bind', bindings: { login: {
  type: 'element', locator: { role: 'button', name: 'Log in' }, state: 'actionable' } } },
  { action: 'click', binding: 'login', wait_until: 'load' }],
  { navigation_policy: 'same_origin_before_input', timeout_ms: 10000 }).then(result => {
  result.read_only_document_resumes.toFixed();
  result.binding_timings.login.bound_unix_ms.toFixed();
  result.binding_timings.login.action_started_unix_ms?.toFixed();
  result.binding_timings.login.bound_to_action_ms?.toFixed();
});
void page.flow([{ action: 'click', element_ref: 'submit', wait_until: 'commit' }],
  { navigation_policy: 'stop' });
// @ts-expect-error Only click supports a flow navigation wait.
void page.flow([{ action: 'fill', binding: 'login', text: 'name', wait_until: 'load' }]);
// @ts-expect-error Flow navigation waits require commit or load.
void page.flow([{ action: 'click', binding: 'login', wait_until: 'none' }]);
// @ts-expect-error Navigation policies are restricted to supported modes.
void page.flow([{ action: 'observe' }], { navigation_policy: 'same_origin' });
// @ts-expect-error An alias represents one original node, not a count query.
void page.flow([{ action: 'wait', condition: { type: 'count', binding: 'duration', value: 1 } }]);
// @ts-expect-error Flow aliases are unavailable to standalone page.wait.
void page.wait({ type: 'value', binding: 'duration', value: '120' });
void page.flow([{ action: 'click', element_ref: 'opener',
  wait_for: { type: 'element', locator: { role: 'textbox', name: 'Title' }, state: 'editable' } },
  { action: 'observe', scope: 'viewport' }]).then(result => result.value?.elements);
// @ts-expect-error Flow observation cannot execute a script.
void page.flow([{ action: 'observe', expression: 'document.body' }]);
void page.fill({ locator: { role: 'textbox', name: 'Body' }, ...frame }, 'text');
void page.fill('#title', 'draft', { fill_mode: 'paste' }).then(result => result.fill_mode === 'paste');
void page.fillForm({ Title: 'draft' }, { fill_mode: 'type' });
void page.fill('#title', '你好', { fill_mode: 'composition' });
void page.flow([{ action: 'fill', binding: 'body', text: 'one', fill_mode: 'auto' }]);
void page.batch([{ action: 'fill', element_ref: 'body', text: 'one', fill_mode: 'type' }]);
// @ts-expect-error Explicit replacement modes require humanized input.
void page.fill('#title', 'draft', { fill_mode: 'auto', humanize: false });
// @ts-expect-error A type action cannot request paste.
void page.batch([{ action: 'type', element_ref: 'body', text: 'one', fill_mode: 'paste' }]);
void page.paste('#body', '中文😀\ntext', { wait_for: { type: 'text', selector: '#body', value: 'text' } });
void page.drag({ element_ref: 'source', ...frame }, { locator: { text: 'Drop' } }, { steps: 4 });
void page.setChecked('#consent', true);
void page.press('Meta+z', '#body');
void page.keyDown('Shift', '#body', frame);
void page.keyUp('Shift', frame);
void page.mouseDown({ x: 10, y: 20 }); void page.releaseInput();
void page.act('paste', '#body', { text: 'payload' });
void page.act('key_up', null, { key: 'Shift', ...frame });
void page.readDownload('download', { offset: '0', max_bytes: 65536, timeout_ms: 1000 });
void page.upload({ element_ref: 'file-input', ...frame }, ['/absolute/file']);
void page.upload('input[type=file]', ['/absolute/file'], { pierce_shadow: true });
void page.frames().then(result => {
  const child = result.frames.find(frame => !frame.is_root && frame.ready);
  if (child) void page.paste('#body', 'text', {
    frame_id: child.frame_id, frame_document_id: child.frame_document_id,
  });
});
void page.waitEvent('dialog').then(event => page.dialog(event.metadata.dialog_id, true));
void page.events().then(state => state.resources?.downloads?.filter(item => item.state === 'completed'));
void page.subscribe({ network: true, network_account_routes: true });
void page.subscribe({ network: true, network_account_routes: true, network_account_route_origin: 'https://api.example.test' })
  .then(result => result.subscriptions.network_account_route_origin?.toLowerCase());
// @ts-expect-error Selecting a discovery origin requires account route discovery.
void page.subscribe({ network: true, network_account_route_origin: 'https://api.example.test' });
void page.events().then(state => state.events.map(event => event.metadata.account_route?.path_template));
void page.events().then(state => state.events.map(event => event.metadata.account_route?.query_ref?.toLowerCase()));
void page.subscribe({ network: true, network_bodies: true,
  network_body_filter: { url: 'https://api.example.test/me', method: 'GET', frame: 'main', query_ref: '01234567-89ab-4def-8abc-0123456789ab' } })
  .then(result => result.subscriptions.network_body_filter?.has_query);
void page.networkBody('observed').then(result => result.has_query);
// @ts-expect-error Route discovery and raw response collection are mutually exclusive.
void page.subscribe({ network: true, network_account_routes: true, network_bodies: true });
void task.inspect().then(review => task.recover({ inspectionId: review.inspection_id, outcome: 'verified' }));
void MantaTask.open(new MantaClient({ key: 'example-only' }), {
  file: '/absolute/task.json', workspaceId: 'workspace', taskId: 'task', allowHalted: true,
});
const failure: MantaError = new MantaError('outcome_unknown');
const automaticRetry: false = failure.automaticRetry;
void automaticRetry; void classifyError('action_timeout').recovery;
// @ts-expect-error Two locator kinds cannot target one action.
void page.click({ selector: '#x', element_ref: 'ref' });
// @ts-expect-error Coordinates cannot be combined with an element locator.
void page.click({ selector: '#x', x: 1, y: 2 });
// @ts-expect-error A child mutation needs its observed frame epoch.
void page.fill({ selector: '#x', frame_id: 'child' }, 'text');
// @ts-expect-error Paste does not accept navigation waits.
void page.paste('#x', 'text', { wait_until: 'load' });
// @ts-expect-error Paste requires a strict unique target.
void page.paste('#x', 'text', { strict: false });
// @ts-expect-error Destination cannot silently select a different frame.
void page.drag('#x', { selector: '#y', ...frame });
// @ts-expect-error Boolean target state is required.
void page.setChecked('#x', 'true');
// @ts-expect-error Generic paste requires text too.
void page.act('paste', '#x', {});
// @ts-expect-error Positional payload cannot be overridden in options.
void page.fill('#x', 'text', { text: 'other' });
// @ts-expect-error File upload does not support semantic locators.
void page.upload({ locator: { role: 'button' } }, ['/file']);
// @ts-expect-error Recovery requires the latest inspection identity.
void task.recover({ outcome: 'verified' });
// @ts-expect-error Page bindings are fixed targets.
page.binding.tab_id = 'another-tab';

void page.batch([{ action: 'fill', element_ref: 'title', text: 'Draft' }], { timeout_ms: 1000 });
void page.batch([{ action: 'press', element_ref: 'tags', key: 'Enter', target: { name: 'Tags' },
  wait_for: { type: 'count', selector: '.tag', value: 2, visible: true, pierce_shadow: true } }]);
void page.wait({ type: 'value', element_ref: 'title', value: 'Draft' });
const ordinaryFinish: Promise<void> = task.finish({ preserveHandoffs: true });
void task.finish({ closeCreated: true, beforeUnload: [{ label: 'draft', documentId: 'doc', reason: 'saved' }] })
  .then(report => report.approved_pages_closed ?? report.pages.draft.close_state);
void page.snapshot({ mode: 'media' }).then(result => result.value.media?.files[0]?.ambiguous);
void page.snapshot({ mode: 'media' }).then(result => {
  const hit = result.value.media?.previews[0]?.hit_point;
  if (hit) void page.drag(hit, { x: hit.x + 30, y: hit.y });
});
// @ts-expect-error The caller must identify the approved document.
void task.finish({ closeCreated: true, beforeUnload: [{ label: 'draft', reason: 'discard' }] });
void page.screenshot({ clip: { left: 0, top: 10, width: 640, height: 360 }, max_width: 320,
  if_changed_since: 'prior' }).then(r => r.capture.unchanged ? r.capture.capture_id : r.images[0].data);
// @ts-expect-error A count waits for a selector set, not one reference.
void page.wait({ type: 'count', element_ref: 'tag', value: 1 });
void page.batch([{ action: 'click', element_ref: 'email' },
  { action: 'type', element_ref: 'email', text: 'test@example.com' },
  { action: 'click', element_ref: 'submit' }]);
// @ts-expect-error A click step does not accept an input payload.
void page.batch([{ action: 'click', element_ref: 'email', text: 'wrong' }]);
void page.batch([{ action: 'type', element_ref: 'email', text: 'test@example.com' },
  { action: 'type', element_ref: 'password', text: 'Example1!' }], { timeout_ms: 10000, humanize: false });
void page.type('#email', 'test@example.com', { humanize: false });
void page.hover('#menu', { dwell_ms: 200 });
void page.wheel({ x: 10, y: 20, ...frame }, { delta_y: 300 }, { humanize: false });
void page.wheel('#box', { delta_x: -50, delta_y: 200 }, { wait_for: { type: 'text', selector: '#done', value: 'ready' } });
// @ts-expect-error wheel requires at least one delta
void page.wheel('#box', {});
// @ts-expect-error wheel does not accept modifiers that can zoom the page
void page.wheel('#box', { delta_y: 300 }, { modifiers: ['Control'] });
void page.click({ x: 40, y: 50 }, { humanize: true });
void page.mouseMove({ x: 40, y: 50 }, { humanize: false });
void page.drag({ x: 40, y: 50, ...frame }, { x: 82, y: 50 }, { steps: 4 });
// @ts-expect-error Coordinate gestures cannot switch to an element endpoint.
void page.drag({ x: 40, y: 50 }, { selector: '#drop' });
// @ts-expect-error Coordinate endpoints cannot silently select another frame.
void page.drag({ x: 40, y: 50, ...frame }, { x: 82, y: 50, ...frame });
// @ts-expect-error Human input simulation is an explicit boolean.
void page.type('#email', 'text', { humanize: 'false' });
// @ts-expect-error Native batch typing requires text.
void page.batch([{ action: 'type', element_ref: 'email' }]);
void page.click('#confirm', { wait_for_event: 'dialog', return_on_event: true });
void page.waitDownload('download').then(item => item.state);
void page.actionResult('trigger');
// @ts-expect-error Only observed element references are supported inside a batch.
void page.batch([{ action: 'fill', selector: '#title', text: 'Draft' }]);
// @ts-expect-error Only dialogs and file choosers can yield a pending click.
void page.click('#next', { wait_for_event: 'popup', return_on_event: true });

void page.flow([
  { action: 'bind', bindings: { body: { type: 'element', locator: { role: 'textbox', name: 'Body' }, state: 'editable' } } },
  { action: 'fill', binding: 'body', text: 'Draft' },
  { action: 'wait', condition: { type: 'all', conditions: [
    { type: 'value', locator: { role: 'textbox', name: 'Body' }, value: 'Draft', match: 'equals' },
    { type: 'element', selector: '#consent', state: 'checked' },
  ] } },
]);
// @ts-expect-error A flow action must choose a reference or a binding, never both.
void page.flow([{ action: 'click', element_ref: 'old', binding: 'new' }]);
// @ts-expect-error Negative observations cannot create a flow binding.
void page.flow([{ action: 'bind', bindings: { gone: { type: 'element', selector: '#gone', state: 'hidden' } } }]);
