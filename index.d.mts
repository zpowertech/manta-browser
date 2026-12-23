// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
export const SDK_VERSION: '0.4.0';
export type ExecutionStatus = 'not_dispatched' | 'dispatched' | 'unknown' | 'completed' | 'unspecified';
export type ErrorCategory = 'request' | 'observation' | 'identity' | 'human_control' |
  'authorization' | 'result_unverified' | 'outcome_unknown' | 'connection';
export interface ErrorClassification {
  readonly category: ErrorCategory;
  readonly recovery: 'fix_request' | 'observe' | 'observe_original_target' | 'wait_for_user' |
    'restore_authorization' | 'inspect_outcome' | 'reconnect_and_observe';
  readonly executionStatus: ExecutionStatus;
  readonly mayHaveEffects: boolean;
  readonly automaticRetry: false;
}
export class MantaError extends Error implements ErrorClassification {
  constructor(code: string, detail?: Record<string, unknown>, context?: { tool?: string; args?: Record<string, unknown> });
  readonly code: string;
  readonly detail: Record<string, unknown> & {
    drag_press_sent?: boolean; settle_retries?: number; scroll_replans?: number;
    drag_geometry?: { endpoint: 'source' | 'destination'; before: DragGeometry; observed: DragGeometry };
  };
  readonly category: ErrorCategory;
  readonly recovery: ErrorClassification['recovery'];
  readonly executionStatus: ExecutionStatus;
  readonly mayHaveEffects: boolean;
  readonly automaticRetry: false;
}
export function classifyError(code: string, detail?: Record<string, unknown>,
  context?: { tool?: string; args?: Record<string, unknown> }): ErrorClassification;
export interface Capabilities {
  api_version: number;
  mcp_protocol_version?: string;
  actions?: Action[];
  features: Record<string, boolean>;
  limits?: Record<string, number | string>;
  rollout?: {
    /** @deprecated API 8 compatibility metadata; current builds return false. */
    development_build: boolean;
    default_enabled: boolean;
    advanced_enabled: boolean;
  };
}
export interface TransportOptions { taskId?: string; timeoutMs?: number }
export interface ClientOptions {
  key?: string; endpoint?: string; connectionFile?: string; userDataDir?: string;
  fetch?: (url: string, options: RequestInit) => Promise<Response>;
  log?: (entry: { step: string; tool: string; workspace_id?: string; tab_id?: string;
    status: 'started' | 'completed' | 'failed'; error?: string; category?: ErrorCategory;
    recovery?: ErrorClassification['recovery']; timing?: Record<string, number | string> }) => void;
}
export interface WorkspacePreparation { name?: string; open?: boolean }
export interface WorkspaceStatus {
  workspace_id: string; name: string; running: boolean; opened: boolean; api_version: number; missing_features: string[];
}
export class MantaClient {
  constructor(options?: ClientOptions);
  readonly endpoint: string;
  readonly capabilities?: Capabilities;
  readonly session: string | null;
  connect(): Promise<this>;
  /** Workflow catalog by default. Fetches only missing exact names per connection. */
  listTools(names?: readonly string[]): Promise<{
    name: string; description: string; inputSchema: Record<string, unknown>;
  }[]>;
  /** Checks one granted ID. A name is an extra assertion. Only open:true can start a stopped workspace. */
  prepareWorkspace(workspaceId: string, options?: WorkspacePreparation): Promise<WorkspaceStatus>;
  /** Raw MCP access; writes are never automatically retried. */
  tool<T = Record<string, unknown>>(name: string, args?: Record<string, unknown>, options?: TransportOptions): Promise<T>;
  cancelPending(options?: { taskId?: string }): Promise<void>;
}
export type FrameScope = { frame_id?: never; frame_document_id?: never } |
  { frame_id: string; frame_document_id: string };
export type SemanticLocator = { role: string; name?: string; exact?: boolean; text?: never } |
  { text: string; exact?: boolean; role?: never; name?: never };
export type ElementLocator = FrameScope & { x?: never; y?: never } & (
  { selector: string; element_ref?: never; locator?: never } |
  { element_ref: string; selector?: never; locator?: never } |
  { locator: SemanticLocator; selector?: never; element_ref?: never });
export type Locator = string | ElementLocator;
export type CssOrRef = string | (FrameScope & (
  { selector: string; element_ref?: never } | { element_ref: string; selector?: never }));
export type Point = { x: number; y: number; selector?: never; element_ref?: never; locator?: never } & FrameScope;
export type Modifier = 'Alt' | 'Control' | 'Meta' | 'Shift';
export type ConditionTarget =
  { selector: string; pierce_shadow?: boolean; element_ref?: never; locator?: never } |
  { element_ref: string; selector?: never; pierce_shadow?: never; locator?: never } |
  { locator: SemanticLocator; selector?: never; element_ref?: never; pierce_shadow?: never };
export type ConditionScope = { frame_scope?: 'selected' | 'descendants'; shadow?: 'none' | 'open' | 'all' };
export type ElementConditionState = 'attached' | 'detached' | 'visible' | 'hidden' | 'enabled' |
  'disabled' | 'editable' | 'actionable' | 'checked' | 'selected' | 'expanded' | 'focused';
export type Condition = { type: 'url'; value: string; match?: 'equals' | 'contains' } |
  { type: 'all' | 'any'; conditions: Condition[] } | { type: 'not'; condition: Condition } |
  (ConditionTarget & ConditionScope & (
    { type: 'text'; value: string; match?: 'equals' | 'contains'; visible?: boolean } |
    { type: 'value'; value: string; match?: 'equals' | 'contains' } |
    { type: 'element'; state: ElementConditionState; expected?: boolean })) |
  (Exclude<ConditionTarget, { element_ref: string }> & ConditionScope &
    { type: 'count'; value: number; match?: 'equals' | 'at_least'; visible?: boolean });
export interface TargetDescriptor { name: string; role?: string; context?: string }
export type EventType = 'dialog' | 'file_chooser' | 'download' | 'popup';
export type Budget = { timeout_ms?: number };
export type InputSimulation = { humanize?: boolean };
export type FillMode = 'auto' | 'type' | 'paste' | 'composition';
export type EditorSteps = Partial<Record<'move' | 'click' | 'focus' | 'select_all' | 'edit' | 'verify',
  'skipped' | 'dispatched' | 'confirmed' | 'failed'>>;
export type FillOptions = ActionOptions & ({ fill_mode?: never } | { fill_mode: FillMode; humanize?: true });
export type ActionOptions = FrameScope & Budget & InputSimulation & { strict?: boolean; modifiers?: Modifier[]; target?: TargetDescriptor;
  wait_until?: 'none' | 'commit' | 'load'; wait_for?: Condition; wait_for_event?: EventType };
export type GuardedOptions = FrameScope & Budget & InputSimulation & { strict?: true; wait_until?: 'none'; wait_for?: Condition; target?: TargetDescriptor };
export type DragGeometry = Partial<Record<'x' | 'y' | 'left' | 'top' | 'width' | 'height', number>>;
export type DragOptions = GuardedOptions & { modifiers?: Modifier[]; steps?: number; duration_ms?: number };
export type HoverOptions = ActionOptions & { dwell_ms?: number };
export type WheelDeltas = { delta_x: number; delta_y?: number } | { delta_x?: number; delta_y: number };
export type WheelOptions = FrameScope & Budget & InputSimulation & { strict?: true; target?: TargetDescriptor; wait_for?: Condition };
export type HeldOptions = FrameScope & Budget & InputSimulation & { wait_for?: Condition; button?: 'left' | 'middle' | 'right' };
export type Action = 'click' | 'doubleclick' | 'hover' | 'fill' | 'type' | 'paste' | 'select' |
  'press' | 'scroll' | 'wheel' | 'set_checked' | 'drag' | 'key_down' | 'key_up' |
  'mouse_down' | 'mouse_move' | 'mouse_up' | 'release_input';
export type Destination = Exclude<ElementLocator, { frame_id: string }> & { frame_id?: never; frame_document_id?: never };
export type CoordinateDestination = { x: number; y: number; selector?: never;
  element_ref?: never; locator?: never; frame_id?: never; frame_document_id?: never };
export interface ActionArguments {
  click: ActionOptions & ({ return_on_event?: false } |
    { return_on_event: true; wait_for_event: 'dialog' | 'file_chooser' }); doubleclick: ActionOptions; hover: HoverOptions;
  fill: FillOptions & { text: string }; type: ActionOptions & { text: string };
  paste: GuardedOptions & { text: string };
  select: ActionOptions & { value: string }; press: ActionOptions & { key: string };
  scroll: FrameScope & Budget & { x?: number; y?: number };
  wheel: WheelOptions & WheelDeltas;
  set_checked: GuardedOptions & { checked: boolean };
  drag: DragOptions & { destination: Destination | CoordinateDestination };
  key_down: FrameScope & Budget & { key: string }; key_up: FrameScope & Budget & { key: string };
  mouse_down: HeldOptions; mouse_move: FrameScope & Budget & InputSimulation; mouse_up: HeldOptions;
  release_input: FrameScope & Budget;
}
export interface PageResult {
  elapsed_ms?: number;
  queue_ms?: number; execution_ms?: number;
  accepted_unix_ms?: number; execution_started_unix_ms?: number; completed_unix_ms?: number;
  document_id: string; frame_id?: string; frame_document_id?: string;
  operation_id?: number; execution_status?: ExecutionStatus; condition_satisfied?: boolean;
}
export type BatchStep = { element_ref: string; target?: TargetDescriptor; wait_for?: Condition } & (
  { action: 'click' } |
  { action: 'fill'; text: string; fill_mode?: FillMode } | { action: 'type'; text: string } |
  { action: 'select'; value: string } |
  { action: 'set_checked'; checked: boolean } | { action: 'press'; key: string; modifiers?: Modifier[] });
export interface InputTiming {
  wait_ms: number; move_ms: number; hold_ms: number; response_ms: number;
}
export interface ActionResult extends PageResult {
  input_timing?: InputTiming;
  input_timings?: { step: number; timing: InputTiming }[];
  fill_mode?: Exclude<FillMode, 'auto'>;
  value_verified?: boolean; picker_opened?: boolean;
  editor?: EditorSteps; editor_steps?: { step: number; editor: EditorSteps }[];
  humanized?: boolean; native_selection?: boolean; synthetic_events?: boolean; keyboard_characters?: number; text_commit_chunks?: number;
  dwell_ms?: number; duration_ms?: number;
  scroll_replans?: number;
  wheel_dispatched?: boolean; wheel_events?: number; delta_x?: number; delta_y?: number;
  window_scroll_x?: number; window_scroll_y?: number; target_scroll_left?: number; target_scroll_top?: number;
  pending?: boolean; action_id?: string; event?: { dialog_id?: string; chooser_id?: string; download_id?: string; popup_id?: string };
  dialog?: { dialog_id: string; message: string; type: string };
  paste_dispatched?: boolean; beforeinput_dispatched?: boolean; default_edit_dispatched?: boolean;
  paste_status?: 'default_edit_dispatched' | 'paste_prevented' | 'beforeinput_prevented' | 'edit_context';
  checked?: boolean; changed?: boolean; drag_dispatched?: boolean; steps?: number; settle_retries?: number;
  release_requested?: boolean; inputs?: number;
}
export interface SnapshotNode {
  target?: TargetDescriptor;
  /** Observed evidence, not a guarantee of application behavior. A ref alone is not clickability. */
  interaction?: {
    click: 'supported' | 'candidate' | 'delegated' | 'no_evidence' | 'unknown' | 'blocked';
    evidence: string[]; hover: boolean; keyboard_listener?: boolean;
    blocked_by?: string[];
    /** Adjacent caption only; never copy into target.name. */
    nearby_text?: string;
  };
  ref?: string; role?: string; name?: string; selector?: string; tag?: string; text?: string;
  options?: { label: string; value: string; selected: boolean; disabled: boolean }[];
  options_complete?: boolean; option_count?: number;
  [metadata: string]: unknown;
}
export interface SnapshotResult extends PageResult {
  workspace_id?: string; tab_id?: string; control_id?: string; task_id?: string; label?: string;
  snapshot?: { name_filter?: { name_contains: string; captured: number; matched: number };
    data_only?: boolean; omitted_entries?: number; compact?: boolean;
    [metadata: string]: unknown };
  value: { text: string; elements?: SnapshotNode[]; nodes?: SnapshotNode[]; truncated: boolean;
    clip_bounds?: { width: number; height: number };
    media?: { files: { selector?: string; pierce_shadow?: boolean; accept?: string; label?: string;
      context?: string; container_visible?: boolean; ambiguous?: boolean; visible: boolean;
      disabled: boolean; multiple: boolean; shadow: boolean; selected_count?: number }[];
      previews: (SnapshotNode & { hit_point?: { x: number; y: number };
        clip?: { left: number; top: number; width: number; height: number } })[];
      editors: SnapshotNode[]; status: SnapshotNode[] } };
  [metadata: string]: unknown;
}
export interface SnapshotOptions {
  mode?: 'dom' | 'semantic' | 'media'; scope?: 'document' | 'viewport' | 'subtree'; selector?: string;
  /** DOM only. Case-sensitive substring applied after full capture within the supplied budgets. */
  name_contains?: string;
  /** Keep text and summary targets. Incompatible with name_contains. */
  data_only?: boolean;
  /** Restrict semantic observations to controls. */
  controls_only?: boolean;
  include_frames?: 'auto' | 'none';
  frame_id?: string; frame_document_id?: string; max_nodes?: number; max_text_chars?: number;
}
export type LocalSnapshotOptions = Omit<SnapshotOptions, 'frame_id' | 'frame_document_id'>;
export type ObservedActionOptions = Budget & InputSimulation & {
  target: TargetDescriptor; observe: 'text' | 'snapshot'; wait_for?: Condition;
};
export interface TableOptions {
  /** CSS selector of one ordinary HTML table. Omit for native column matching. */
  selector?: string;
  /** Exact headings in output order. */
  columns?: readonly string[];
  /** Visible rows to return, 1–100. Defaults to 20. */
  limit?: number;
}
export type SortDirection = 'ascending' | 'descending';
export interface TableResult {
  headers: string[]; columns: string[]; rows: string[][];
  /** Visible rows on the current page, before applying limit. */
  rowCount: number;
  sort: { column: string; direction: SortDirection; source?: 'rows';
    before?: SortDirection | 'unknown'; clicks?: number; rowsChecked?: number; topNVerified?: boolean } | null;
  /** Present after checking the requested filter against its aria-controls table ID. */
  search?: { id: string; value: string };
  description?: string;
  truncated: boolean;
}
export interface LinkView {
  /** Read-back text and nonempty main-document anchor names, in display order. */
  text: string;
  /** Whitespace collapsed for matching across lines. Not included in JSON. */
  readonly normalizedText: string;
  links: string[];
  truncated: false;
}
export type BindCondition =
  Exclude<Condition, { element_ref: string } | { type: 'all' | 'any' | 'not' }> |
  { type: 'all' | 'any'; conditions: BindCondition[] } |
  { type: 'not'; condition: BindCondition };
export type PageOptions = { snapshot?: Omit<LocalSnapshotOptions, 'data_only' | 'controls_only'> } & (
  (({ tabId: string; url?: never } | { url: string; tabId?: never }) &
    Budget & { compact?: boolean; wait_until?: 'commit' | 'domcontentloaded'; wait_for?: BindCondition }) |
  { tabId?: never; url?: never; compact?: never; wait_until?: never; wait_for?: never; timeout_ms?: never });
export interface RuntimeIdentity { installation_id: string; account_scope_id: string; browser_instance_id: string; browser_version?: string }
export interface FrameInfo {
  frame_id: string; parent_frame_id: string; frame_document_id: string; session_id: string;
  target_id: string; url: string; ready: boolean; is_root: boolean; is_oopif: boolean;
}
export interface PageEvent<M extends Record<string, unknown> = Record<string, unknown>> {
  sequence: number; method: string; session_id: string; target_id: string; metadata: M;
}
export interface NetworkBodyFilter {
  /** Exact HTTPS URL. Supply either a literal query or a query_ref with a queryless URL. */
  url: string; method: 'GET' | 'POST'; frame: 'main'; query_ref?: string;
}
export type NetworkSubscription = {
  network_account_routes?: false; network_account_route_origin?: never; network?: boolean; network_bodies?: boolean;
  network_body_filter?: NetworkBodyFilter;
} | {
  network_account_routes: true; network_account_route_origin?: string; network: true; network_bodies?: false; network_body_filter?: never;
};
export interface AccountRoute { path_template: string; has_query: boolean; query_ref?: string }
export interface ResourceEventMetadata {
  dialog: { dialog_id: string }; file_chooser: { chooser_id: string };
  download: { download_id: string }; popup: { popup_id: string };
}
export interface DownloadInfo {
  download_id: string; state: 'in_progress' | 'completed' | 'cancelled' | 'failed';
  retired?: boolean; [metadata: string]: unknown;
}
export interface PageBinding { readonly tab_id: string; readonly control_id: string | null; readonly created: boolean }
export interface TaskRecord {
  version: 1; sdk_version: string; task_id: string; native_task_id?: string; endpoint: string; identity: RuntimeIdentity;
  workspace_id: string; state: 'active' | 'halted' | 'finishing' | 'finished' | 'cleanup_failed';
  pages: Record<string, PageBinding>; reason?: string;
  failure?: { code: string; category: ErrorCategory; recovery: ErrorClassification['recovery'];
    execution_status: ExecutionStatus; may_have_effects: boolean };
}
export interface RecoveryState {
  eligible: boolean;
  pages: Record<string, { tab_id: string; control_id: string | null; paused?: boolean;
    pause_reason?: string; snapshot?: SnapshotResult; events?: Record<string, unknown>; error?: string }>;
  blocked: { label: string; error: string }[];
}
export interface Inspection extends RecoveryState {
  inspection_id: string; outcome_review_required?: boolean; failure: Partial<NonNullable<TaskRecord['failure']>>;
}
export interface InspectionSummary {
  eligible: boolean; blocked: RecoveryState['blocked']; outcome_review_required: boolean;
  failure: Inspection['failure'];
  pages: Record<string, { tab_id: string; document_id?: string; paused?: boolean;
    pause_reason?: string; error?: string; captured?: number; partial: boolean }>;
}
export interface TaskOptions {
  file: string; workspaceId: string; taskId?: string; create?: boolean;
  /** New tasks only. Check the grant once before creating the task, optionally opening the workspace. */
  prepare?: WorkspacePreparation;
  allowHalted?: boolean; reacquireExpired?: boolean;
}
export interface TaskFinishOptions {
  closeCreated?: boolean; preserveHandoffs?: boolean;
  beforeUnload?: readonly { label: string; documentId: string; reason: 'saved' | 'discard' }[];
}
export interface TaskCloseReport {
  finished: true;
  /** Available with task_close_observation. Cleanup may finish with an approved page still open. */
  approved_pages_closed?: boolean;
  pages: Record<string, { status: string; beforeunload_armed?: boolean; beforeunload_sent?: boolean;
    beforeunload_status?: string; beforeunload_frame?: 'main' | 'subframe' | 'unknown';
    close_state?: 'closed' | 'still_open' }>;
}
export class MantaTask {
  static open(client: MantaClient, options: TaskOptions): Promise<MantaTask>;
  /** Present only for the creation call that requested preparation. Never persisted. */
  readonly preparedWorkspace?: Readonly<WorkspaceStatus>;
  readonly client: MantaClient; readonly file: string; readonly record: Readonly<TaskRecord>; readonly closed: boolean;
  page(label: string, options?: PageOptions): Promise<MantaPage>;
  /** Read-only inspection of every original binding; does not enable writes. */
  inspect(): Promise<Inspection>;
  /** Diagnostics without page content or a recovery token. Call inspect() afresh to review the actual outcome. */
  inspectSummary(): Promise<InspectionSummary>;
  /** Requires the latest inspection and explicit review of uncertain effects. No control acquisition or replay. */
  recover(options: { inspectionId: string; outcome?: 'verified' }): Promise<RecoveryState>;
  halt(error?: string | Error): Promise<void>;
  cancel(): Promise<void>;
  finish(options: TaskFinishOptions & { beforeUnload: NonNullable<TaskFinishOptions['beforeUnload']> }): Promise<TaskCloseReport>;
  finish(options?: TaskFinishOptions & { beforeUnload?: undefined }): Promise<void>;
  finish(options: TaskFinishOptions): Promise<TaskCloseReport | void>;
  close(): Promise<void>;
}
export interface DownloadChunk extends PageResult {
  download_id: string; encoding: 'base64'; bytes_read: number; content_base64: string;
  offset: string; next_offset: string; total_bytes: string; sha256: string; eof: boolean;
}
export interface NetworkResponse {
  response_id: string; document_id: string; frame_id: string; frame_document_id: string;
  operation_id: string; url: string; has_query?: boolean; mime_type: string; status: number;
  state: 'loading' | 'complete' | 'failed';
}
export interface NetworkBody extends NetworkResponse {
  /** UTF-8 text, or base64 when base64_encoded is true. */
  body: string; base64_encoded: boolean; bytes: number;
}
/** Native, bounded workflow. Aliases bind once to unique observed nodes. */
export type FlowCondition = Condition | { type: 'all' | 'any'; conditions: FlowCondition[] } |
  { type: 'not'; condition: FlowCondition } |
  ({ binding: string; element_ref?: never; selector?: never; locator?: never;
     frame_scope?: never; shadow?: never; pierce_shadow?: never } & (
    { type: 'element'; state: ElementConditionState; expected?: boolean } |
    { type: 'value'; value: string; match?: 'equals' | 'contains' } |
    { type: 'text'; value: string; match?: 'equals' | 'contains'; visible?: boolean }));
type FlowAction<T = BatchStep> = T extends BatchStep ? Omit<T, 'element_ref' | 'wait_for'> &
  { wait_for?: FlowCondition } &
  (T extends { action: 'click' } ? { wait_until?: 'commit' | 'load' } : { wait_until?: never }) &
  ({ element_ref: string; binding?: never } | { binding: string; element_ref?: never }) : never;
export type FlowBindingCondition = ConditionTarget &
  { frame_scope?: 'selected' | 'descendants'; shadow?: 'none' | 'open' | 'all' } &
  ({ type: 'element'; state: 'visible' | 'actionable' | 'editable' } |
   { type: 'value'; value: string; match?: 'equals' | 'contains' });
export type FlowStep = { action: 'bind'; bindings: Record<string, FlowBindingCondition> } |
  { action: 'wait'; condition: FlowCondition } |
  ({ action: 'observe' } & LocalSnapshotOptions) | FlowAction;
export interface FlowBindingTiming {
  bound_unix_ms: number; action_started_unix_ms?: number; bound_to_action_ms?: number;
}
export type FlowResult = ActionResult & Partial<SnapshotResult> & {
  completed_steps: number;
  /** Empty after expected navigation retires the original document references. */
  bindings: Record<string, Record<string, unknown>>;
  binding_timings: Record<string, FlowBindingTiming>;
  read_only_document_resumes: number;
};
export type FlowOptions = FrameScope & Budget & InputSimulation & {
  /** Append a same-document observation to this flow, without a second request. */
  observe?: LocalSnapshotOptions;
  /** Same-origin resumes require an initial bind, no element_ref, and no explicit frame identity. */
  navigation_policy?: 'stop' | 'same_origin_before_input';
};
export class MantaPage {
  readonly task: MantaTask; readonly label: string; readonly binding: PageBinding; readonly document: string | null;
  /** In-memory bind/resume observation. Invalidated on the next page call or task halt. */
  readonly initialSnapshot: SnapshotResult | null;
  /** Exact field names. Strings fill text or select by option label. Booleans set checkboxes/radios.
   * Returns the read-back values. No submission or replay. */
  fillForm<T extends Record<string, string | boolean>>(fields: T, options?: Budget & { selector?: string; fill_mode?: FillMode }):
    Promise<{ fields: { [K in keyof T]: T[K] extends string ? string : T[K] extends boolean ? boolean : string | boolean };
      completed_steps: number; buttons?: { element_ref: string; target: TargetDescriptor }[] }>;
  /** Click one exact, observed link in this tab and read the newly loaded document. */
  followLink(name: string, options?: Budget): Promise<LinkView>;
  /** One text value per named CSS selector, relative to each visible container. */
  readRecords<Key extends string>(selector: string, fields: Record<Key, string>,
    options?: Budget & { limit?: number }): Promise<{ rows: Record<Key, string>[]; rowCount: number; truncated: boolean }>;
  /** Waits for aria-busy on the table and its body to clear before returning visible rows. */
  readTable(options?: TableOptions & Budget): Promise<TableResult>;
  /** Native sorting verifies header or visible row order. Legacy sorting requires aria-sort. */
  sortTable(column: string, direction: SortDirection, options?: TableOptions & Budget & { search?: string }): Promise<TableResult>;
  snapshot(options?: SnapshotOptions & ({ wait_for?: never; timeout_ms?: never } |
    ({ wait_for: Condition } & Budget))): Promise<SnapshotResult>;
  /** Fresh main-frame read. Reconstructs negotiated text deltas in memory. */
  readText(options?: Pick<SnapshotOptions, 'scope' | 'selector' | 'max_text_chars' | 'max_nodes'>): Promise<SnapshotResult>;
  frames(): Promise<PageResult & { frames: FrameInfo[] }>;
  goto(url: string, options?: Budget & { wait_for?: Condition } & (
    { init_script?: never; wait_until?: 'none' | 'commit' | 'load' } |
    { init_script: string; wait_until?: 'commit' | 'load' }
  )): Promise<PageResult & { init_script_status?: 'executed' }>;
  batch(steps: BatchStep[], options?: FrameScope & Budget & InputSimulation & { wait_for?: Condition }): Promise<ActionResult & { completed_steps: number }>;
  /** Only the final click may declare wait_until; sequence constraints are checked at runtime. */
  flow(steps: FlowStep[], options?: FlowOptions): Promise<FlowResult>;
  click(locator: { element_ref: string }, options: ObservedActionOptions): Promise<FlowResult & SnapshotResult>;
  click(locator: Locator | Point, options?: ActionArguments['click']): Promise<ActionResult>;
  doubleClick(locator: Locator | Point, options?: ActionOptions): Promise<ActionResult>;
  hover(locator: Locator | Point, options?: HoverOptions): Promise<ActionResult>;
  wheel(locator: Locator | Point, deltas: WheelDeltas, options?: WheelOptions): Promise<ActionResult>;
  fill(locator: { element_ref: string }, text: string, options: ObservedActionOptions &
    ({ fill_mode?: never } | { fill_mode: FillMode; humanize?: true })): Promise<FlowResult & SnapshotResult>;
  fill(locator: Locator, text: string, options?: FillOptions): Promise<ActionResult>;
  type(locator: Locator | null, text: string, options?: ActionOptions): Promise<ActionResult>;
  paste(locator: Locator, text: string, options?: GuardedOptions): Promise<ActionResult>;
  drag(source: Locator, destination: string | Destination, options?: DragOptions): Promise<ActionResult>;
  drag(source: Point, destination: CoordinateDestination, options?: DragOptions): Promise<ActionResult>;
  setChecked(locator: Locator, checked: boolean, options?: GuardedOptions): Promise<ActionResult>;
  press(key: string, locator?: Locator | null, options?: ActionOptions): Promise<ActionResult>;
  select(locator: Locator, value: string, options?: ActionOptions): Promise<ActionResult>;
  keyDown(key: string, locator?: Locator | null, options?: FrameScope & Budget): Promise<ActionResult>;
  keyUp(key: string, options?: FrameScope & Budget): Promise<ActionResult>;
  mouseDown(locator: Locator | Point, options?: HeldOptions): Promise<ActionResult>;
  mouseMove(locator: Locator | Point, options?: FrameScope & Budget & InputSimulation): Promise<ActionResult>;
  mouseUp(locator: Locator | Point, options?: HeldOptions): Promise<ActionResult>;
  releaseInput(): Promise<ActionResult>;
  act<A extends Action>(action: A, locator?: A extends 'key_up' | 'release_input' ? null : Locator | Point | null,
    ...options: {} extends ActionArguments[A] ? [options?: ActionArguments[A]] : [options: ActionArguments[A]]): Promise<ActionResult>;
  wait(condition: Condition, options?: FrameScope & Budget): Promise<PageResult & { value: true }>;
  evaluate<T = unknown>(expression: string, options?: FrameScope): Promise<PageResult & { value?: T }>;
  upload(locator: CssOrRef, paths: string[], options?: FrameScope & { pierce_shadow?: boolean }): Promise<PageResult & { file_input_set: boolean; files_set: number }>;
  events(options?: TransportOptions): Promise<PageResult & { cursor?: number; events: PageEvent<Record<string, unknown> & { account_route?: AccountRoute }>[];
    resources?: { downloads?: DownloadInfo[];
      diagnostics?: { responses?: NetworkResponse[]; tracked_requests: number; truncated: boolean };
      [metadata: string]: unknown } }>;
  subscribe(options?: NetworkSubscription & { dialogs?: boolean; file_chooser?: boolean; downloads?: boolean;
    popups?: boolean; console?: boolean; frame_loads?: boolean; semantic?: { id: string; condition: Condition }[];
    semantic_lifetime?: 'document' | 'same_origin' }): Promise<PageResult & { subscription_id?: string; subscription_cursor?: number; subscriptions: Record<string, unknown> &
      { network: boolean; network_account_routes?: boolean; network_account_route_origin?: string;
        network_body_filter?: NetworkBodyFilter & { has_query?: boolean } } }>;
  /** Replaces all page subscriptions; concurrent observations of this tab are rejected. */
  observe(condition: Condition, options: { replaceSubscriptions: true; id?: string; timeoutMs?: number; lifetime?: 'document' | 'same_origin' }): Promise<
    (PageResult & { cursor: number; event: PageEvent<{ watch_id: string; document_id: string; satisfied: boolean; [key: string]: unknown }> }) |
    (PageResult & { observation_status: 'retired'; reason?: string; previous_document_id?: string; needs_observation?: boolean }) |
    { observation_status: 'idle'; timed_out: true; deadlineReached: true }>;
  networkBody(responseId: string, options?: Budget & { max_bytes?: number }): Promise<NetworkBody>;
  dialog(id: string, accept: boolean, promptText?: string): Promise<PageResult>;
  chooseFiles(id: string, paths: string[] | null): Promise<PageResult>;
  cancelDownload(id: string): Promise<PageResult>;
  readDownload(id: string, options?: Budget & { offset?: string; max_bytes?: number }): Promise<DownloadChunk>;
  saveDownload(id: string, destination: string, options?: Budget): Promise<PageResult & {
    download_id: string; saved: true; path: string; total_bytes: string; sha256: string }>;
  screenshot(options?: { full_page?: boolean; selector?: string; element_ref?: string; frame_id?: string;
    frame_document_id?: string; clip?: { left: number; top: number; width: number; height: number };
    max_width?: number; if_changed_since?: string }): Promise<PageResult & {
      capture: Record<string, unknown> & { capture_id?: string; unchanged?: boolean };
      images: { type: 'image'; data: string; mimeType: string }[] }>;
  actionResult(id: string): Promise<ActionResult>;
  waitDownload(id: string, options?: Budget): Promise<DownloadInfo>;
  waitEvent<T extends EventType>(type: T, options?: { after?: number; timeoutMs?: number }): Promise<PageEvent<ResourceEventMetadata[T]>>;
  handoff(): Promise<Record<string, unknown>>;
}
