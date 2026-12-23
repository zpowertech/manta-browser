// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { MantaError } from './errors.mjs';
import { recordExpression } from './extraction.mjs';

function requireInput(ok, code = 'invalid_page_options', detail) {
  if (!ok) throw new MantaError(code, detail);
}
const named = value => typeof value === 'string' && !!value.trim();
const record = value => value && typeof value === 'object' && !Array.isArray(value) &&
  [null, Object.prototype].includes(Object.getPrototypeOf(value));

// Keep all reads and input on the originally observed document. No subsequent
// step may follow an unexpected navigation by implicitly refreshing the page.
function begin(page, options, allowed) {
  page.task.assertActive();
  requireInput(page.document, 'observe_required');
  requireInput(record(options) && Object.keys(options).every(k => allowed.includes(k)));
  const { selector, timeout_ms = 30000 } = options;
  requireInput(selector === undefined || (named(selector) && selector.length <= 4096));
  requireInput(Number.isInteger(timeout_ms) && timeout_ms > 0 && timeout_ms <= 30000);
  const document = page.document, deadline = performance.now() + timeout_ms;
  return (result, expected = document) => {
    requireInput(page.document === expected && (!result || result.document_id === expected), 'stale_document');
    const remaining = Math.ceil(deadline - performance.now());
    requireInput(remaining > 0, 'operation_timeout');
    return remaining;
  };
}

async function unverified(page, reason) {
  const failure = new MantaError('result_unverified', { reason, may_have_effects: true });
  await page.task.halt(failure);
  throw failure;
}

// Select one implementation before any call. An uncertain native result must
// never cause a second attempt through the legacy sequence.
const fits = (s, limit) => s === undefined || (!s.includes('\0') && Buffer.byteLength(s) <= limit);
const nativeFields = entries => entries.every(([key]) => fits(key, 240) &&
  !['__proto__', 'constructor', 'prototype'].includes(key));
const supports = (page, name, selector) =>
  page.task.client.capabilities?.features?.[name] === true && fits(selector, 4096);

async function nativeWorkflow(page, tool, args, remaining, validate) {
  const result = await page.call(tool, { ...args, timeout_ms: remaining() });
  if (!record(result.value) || !validate(result.value, result.completed_steps)) {
    if (tool === 'sort_table' || tool === 'fill_form') return unverified(page, tool + '_mismatch');
    const failure = new MantaError('invalid_tool_response', {}, { tool, args: page.task.args(page.binding) });
    await page.task.halt(failure);
    throw failure;
  }
  return result;
}

const validRows = (value, limit) => Number.isInteger(value.rowCount) && value.rowCount >= 0 &&
  value.rowCount <= 10000 && Array.isArray(value.rows) &&
  value.rows.length === Math.min(value.rowCount, limit) && typeof value.truncated === 'boolean' &&
  (value.truncated || value.rowCount === value.rows.length);

function completeDOM(view) {
  return Array.isArray(view?.value?.elements) && view.value.truncated === false &&
    !view.snapshot?.frame_tree?.partial && !view.snapshot?.name_filter;
}

function documentLinks(view) {
  if (!completeDOM(view) || (view.snapshot?.scope ?? 'document') !== 'document' ||
      (view.snapshot?.mode ?? 'dom') !== 'dom') return null;
  return view.value.elements.filter(node => node?.tag === 'a' && named(node.name));
}

// Strict, main-document links only. Carry the original ref and target through
// the click, then pin the next observation to the document returned by it.
export async function followLink(page, name, options = {}, snapshots) {
  const remaining = begin(page, options, ['timeout_ms']);
  requireInput(named(name) && Buffer.byteLength(name) <= 240);
  page.requireFeature('target_assertions');
  const source = page.document;
  const cached = snapshots.get(page);
  const initial = page.initialSnapshot;
  let links = cached?.document_id === source ? cached.links :
    initial?.document_id === source ? documentLinks(initial) : null;
  const scope = { scope: 'document', include_frames: 'none' };
  if (!links?.some(link => link.name === name)) {
    const observed = await page.snapshot({ ...scope, timeout_ms: remaining(),
      wait_for: { type: 'element', locator: { role: 'link', name, exact: true }, state: 'visible' } });
    remaining(observed);
    links = documentLinks(observed);
    requireInput(links && observed.completed_steps === 2, 'condition_limit');
  }
  const candidates = links.filter(link => link.name === name);
  requireInput(candidates.length === 1, 'strict_locator', { matches: candidates.length });
  const [link] = candidates;
  requireInput(named(link.ref) && link.target?.role === 'link' && link.target.name === name &&
    link.disabled === false && link.interaction?.click === 'supported', 'interaction_not_supported');
  const click = await page.click({ element_ref: link.ref }, {
    target: link.target, wait_until: 'load', timeout_ms: remaining(),
  });
  const dest = click.document_id;
  if (!named(dest) || dest === source || click.pending ||
      (click.execution_status !== undefined && click.execution_status !== 'completed') ||
      (click.wait_until !== undefined && click.wait_until !== 'load'))
    return unverified(page, 'link_navigation_missing');
  try {
    const pending = page.call('page_snapshot', scope, true, { timeoutMs: remaining(click, dest) });
    // Any intervening page call or halt invalidates the pending observation.
    snapshots.set(page, pending);
    const view = await pending;
    remaining(view, dest);
    const next = documentLinks(view);
    if (snapshots.get(page) !== pending || !next || typeof view.value.text !== 'string')
      return unverified(page, 'link_observation_incomplete');
    snapshots.set(page, { document_id: dest, links: next });
    // Keep the original lines for associating records. A count and its unit
    // may span nodes, so offer a flat view without serializing the page twice.
    const result = { text: view.value.text, links: next.map(node => node.name), truncated: false };
    Object.defineProperty(result, 'normalizedText', {
      get() { return this.text.replace(/\s+/gu, ' ').trim(); },
    });
    return result;
  } catch (error) {
    return afterInputFailure(page, error, 'link_read_failed');
  }
}

// Even if a later read or action was rejected, earlier input was dispatched.
async function afterInputFailure(page, error, reason) {
  if (error.category === 'human_control' || error.category === 'authorization') {
    const interrupted = new MantaError(error.code, { ...error.detail, execution_status: 'dispatched' });
    await page.task.halt(interrupted);
    throw interrupted;
  }
  if (error.code === 'result_unverified') {
    await page.task.halt(error);
    throw error;
  }
  return unverified(page, reason);
}

export async function readRecords(page, selector, fields, options = {}) {
  const remaining = begin(page, options, ['limit', 'timeout_ms']);
  const { limit = 20 } = options;
  const css = s => named(s) && s.length <= 4096;
  requireInput(css(selector) && record(fields) && Number.isInteger(limit) && limit > 0 && limit <= 100);
  const entries = Object.entries(fields);
  requireInput(entries.length > 0 && entries.length <= 16 &&
    entries.every(([key, value]) => named(key) && key.length <= 120 && css(value)));
  if (supports(page, 'read_records', selector) && nativeFields(entries) &&
      entries.every(([, value]) => fits(value, 4096))) {
    const result = await nativeWorkflow(page, 'read_records',
      { selector, fields: Object.fromEntries(entries), limit }, remaining, value =>
        validRows(value, limit) && value.rowCount > 0 && value.truncated === (value.rowCount > limit) &&
        value.rows.every(row => record(row) && Object.keys(row).length === entries.length &&
          entries.every(([key]) => Object.hasOwn(row, key) && named(row[key]) && row[key].length <= 500)));
    return result.value;
  }
  const expression = recordExpression(selector, entries.map(([, value]) => value), limit);
  const result = await page.call('page_evaluate', { expression }, true, { timeoutMs: remaining() });
  try { remaining(result); }
  catch (error) {
    if (error.code === 'stale_document') await page.task.halt(error);
    throw error;
  }
  const { error, rows, rowCount } = result.value ?? {};
  const known = ['invalid_selector', 'strict_locator', 'target_not_ready', 'condition_limit'];
  requireInput(!error && Number.isInteger(rowCount) && rowCount > 0 && rowCount <= 10000 &&
    Array.isArray(rows) && rows.length === Math.min(rowCount, limit) &&
    rows.every(row => Array.isArray(row) && row.length === entries.length &&
      row.every(v => named(v) && v.length <= 500)),
    known.includes(error) ? error : 'invalid_tool_response');
  return { rowCount, truncated: rows.length !== rowCount,
    rows: rows.map(row => Object.fromEntries(entries.map(([key], i) => [key, row[i]]))) };
}

function formName(node) {
  // A wrapping <label> can include the entire select's option text. Only
  // remove a complete, exact list of labels, never use a prefix match.
  if (node.tag === 'select' && node.options_complete && node.options?.length) {
    const suffix = ' ' + node.options.map(o => o.label).join(' ').replace(/\s+/gu, ' ').trim();
    if (node.name?.endsWith(suffix)) return node.name.slice(0, -suffix.length);
  }
  return node.name;
}

function checkFillText(tag, value) {
  // Match native trusted fill before dispatching earlier fields in the flow.
  requireInput(typeof value === 'string' && !value.includes('\t') &&
    (tag === 'textarea' || !/[\r\n]/.test(value)), 'invalid_fill_text');
}

function planField(nodes, name, value) {
  const choices = nodes.filter(n => ['input', 'textarea', 'select'].includes(n.tag) &&
    (n.name === name || formName(n) === name));
  requireInput(choices.length === 1, 'strict_locator', { matches: choices.length });
  const n = choices[0], type = n.type?.toLowerCase() || 'text';
  requireInput(named(n.ref) && n.target?.name === n.name && n.disabled === false &&
    n.interaction?.click !== 'blocked', 'target_not_ready');
  const target = { element_ref: n.ref, target: n.target };
  let step, expected = value;
  if (n.tag === 'select') {
    requireInput(n.target.role === 'combobox' && n.options_complete === true &&
      Array.isArray(n.options) && n.options.length === n.option_count, 'selection_options_changed');
    const options = n.options.filter(o => o.label === value);
    requireInput(options.length === 1 && options[0].disabled === false &&
      typeof options[0].value === 'string' &&
      n.options.filter(o => o.value === options[0].value).length === 1, 'selection_options_changed');
    expected = options[0].value;
    step = { action: 'select', ...target, value: expected };
  } else if (n.tag === 'input' && ['checkbox', 'radio'].includes(type)) {
    requireInput(typeof value === 'boolean' && (type !== 'radio' || value));
    step = { action: 'set_checked', ...target, checked: value };
  } else {
    requireInput(n.tag === 'textarea' || ['text', 'search', 'tel', 'url', 'email', 'number'].includes(type),
      'invalid_fill_text');
    checkFillText(n.tag, value);
    // McpSemanticNode bounds the AX value in UTF-8 bytes, not JS code units.
    requireInput(Buffer.byteLength(value) <= 500, 'condition_limit');
    step = { action: 'fill', ...target, text: value };
  }
  const condition = typeof expected === 'boolean'
    ? { type: 'element', element_ref: n.ref, state: 'checked', expected }
    : { type: 'value', element_ref: n.ref, match: 'equals', value: expected };
  return { name, value, tag: n.tag, step, condition };
}

function readField(nodes, { tag, step }) {
  const found = nodes.filter(node => node?.tag === tag && node.target &&
    ['name', 'role', 'context'].every(k => node.target[k] === step.target[k]));
  if (found.length !== 1 || found[0].truncated_fields?.length) return undefined;
  const node = found[0];
  if (step.action === 'set_checked') return node.checked;
  if (step.action === 'fill') return node.value;
  if (!Array.isArray(node.options)) return undefined;
  const selected = node.options.filter(o => o?.selected);
  if (node.options_complete && selected?.length === 1 && selected[0].value === step.value)
    return selected[0].label;
}

export async function fillForm(page, fields, options = {}) {
  const remaining = begin(page, options, ['selector', 'timeout_ms', 'fill_mode']);
  page.checkFillMode('fill', options.fill_mode);
  requireInput(record(fields));
  const entries = Object.entries(fields);
  requireInput(entries.length > 0 && entries.length <= 16 && entries.every(([key, value]) =>
    named(key) && (typeof value === 'string' || typeof value === 'boolean')));
  if (supports(page, 'fill_form', options.selector) && nativeFields(entries) &&
      entries.every(([, value]) => typeof value === 'boolean' || (fits(value, 500) && !value.includes('\t')))) {
    const result = await nativeWorkflow(page, 'fill_form',
      { ...options, fields: Object.fromEntries(entries) }, remaining, (value, steps) =>
        steps === entries.length + 2 && record(value.fields) && Object.keys(value.fields).length === entries.length &&
        entries.every(([key, expected]) => Object.hasOwn(value.fields, key) && value.fields[key] === expected) &&
        (value.buttons === undefined || (Array.isArray(value.buttons) && value.buttons.length <= 4 &&
          value.buttons.every(button => named(button?.element_ref) && named(button.target?.name)))));
    return { fields: result.value.fields, completed_steps: result.completed_steps,
      ...(result.value.buttons && { buttons: result.value.buttons }) };
  }
  for (const feature of ['page_flow', 'flow_observation', 'semantic_snapshot', 'target_assertions',
    'reference_conditions', 'composite_conditions']) page.requireFeature(feature);
  const scope = options.selector ? { scope: 'subtree', selector: options.selector } : { scope: 'document' };
  let view = page.initialSnapshot;
  if (!view || view.snapshot?.compact || view.snapshot?.scope !== scope.scope || view.snapshot?.selector !== scope.selector ||
      !view.value?.elements?.length || view.snapshot?.name_filter) {
    const selector = (options.selector ? ':is(' + options.selector + ') ' : '') + ':is(input,textarea,select)';
    page.requireFeature('count_conditions');
    view = await page.snapshot({ ...scope, include_frames: 'none', timeout_ms: remaining(),
      wait_for: { type: 'count', selector, value: entries.length, match: 'at_least' } });
  }
  remaining(view);
  requireInput(completeDOM(view), 'condition_limit');
  const plan = entries.map(([name, value]) => planField(view.value.elements, name, value));
  requireInput(new Set(plan.map(p => p.step.element_ref)).size === plan.length, 'strict_locator');
  for (const { step, condition } of plan) {
    if (step.action === 'fill' && options.fill_mode !== undefined) {
      requireInput(!['paste', 'composition'].includes(options.fill_mode) || step.text.length > 0, 'invalid_fill_text');
      step.fill_mode = options.fill_mode;
    }
    if (step.action === 'set_checked') page.requireFeature('checked_state');
    page.checkCondition(condition);
  }
  // Verify the original references together before the final observation
  // retires them. Return actual AX values and selected labels, not the request.
  // Choose once before dispatch. The compact tool observes the whole root
  // document. Subtree requests and older services keep their scoped flow.
  const compact = !options.selector && page.task.client.capabilities.features.page_fill_fields === true;
  const result = compact
    ? await page.call('page_fill_fields', {
        fields: plan.map(({ step: { action, ...field } }) => field), timeout_ms: remaining(),
      })
    : await page.flow([...plan.map(p => p.step),
        { action: 'wait', condition: { type: 'all', conditions: plan.map(p => p.condition) } }], {
        timeout_ms: remaining(), observe: { ...scope, mode: 'semantic', include_frames: 'none' },
      });
  if (result.document_id !== view.document_id || result.completed_steps !== plan.length + 2 ||
      result.value?.truncated !== false || result.snapshot?.frame_tree?.partial || !Array.isArray(result.value.nodes))
    return unverified(page, 'incomplete_form_observation');
  const actual = plan.map(p => [p.name, readField(result.value.nodes, p)]);
  if (actual.some(([, value], i) => value !== plan[i].value)) return unverified(page, 'form_value_mismatch');
  return { fields: Object.fromEntries(actual), completed_steps: result.completed_steps };
}

// Apply the same readiness rule to the action, the observation and the final
// read. Some grids update aria-sort before replacing the rows in a busy body.
const idleTable = ':not([aria-busy="true" i]):not(:has(> tbody[aria-busy="true" i]))';
const readyTable = selector => ':is(' + selector + ')' + idleTable;

// This entire function travels with each read. Keep comments outside it.
// Only a unique search control linked to this exact table is eligible.
// Check the layout before every input, but extract text in displayed order
// only once the filter and direction match.
function inspectTable({ selector, columns, limit, idle, goal }) {
  const unique = css => {
    const nodes = document.querySelectorAll(css);
    return nodes.length === 1 && nodes[0];
  };
  const missing = { error: 'strict_locator' };
  const invalid = { error: 'unsupported_table' };
  const table = unique(selector);
  if (!table) return missing;
  if (!table.matches(idle)) return { error: 'table_busy' };
  if (table.localName !== 'table' || table.tHead?.rows.length !== 1 ||
      !table.checkVisibility() || !table.tBodies.length) return invalid;
  const ordinary = c => c.colSpan === 1 && c.rowSpan === 1 && c.checkVisibility();
  const text = c => c.innerText.replace(/\s+/gu, ' ').trim();
  const head = Array.from(table.tHead.rows[0].cells);
  if (!head.length || head.length > 64 || !head.every(h => h.localName === 'th' && ordinary(h))) return invalid;
  const headers = head.map(text);
  if (headers.some(n => !n || n.length > 240) || new Set(headers).size !== headers.length) return invalid;
  columns ??= headers;
  const positions = columns.map(n => headers.indexOf(n));
  if (positions.includes(-1)) return { error: 'table_column_not_found' };
  const view = { headers, sort: null };
  if (goal?.search !== undefined) {
    const id = table.id;
    if (!/^[a-zA-Z0-9_.:-]{1,240}$/.test(id) || unique('[id="' + id + '"]') !== table) return missing;
    const input = unique('input[type="search"][aria-controls="' + id + '"]');
    if (!input) return missing;
    view.search = { id, value: input.value };
  }
  for (const h of head) {
    if (!h.hasAttribute('aria-sort')) continue;
    const direction = h.getAttribute('aria-sort');
    if (direction === 'none') continue;
    if (view.sort || !['ascending', 'descending'].includes(direction)) return { error: 'unsupported_table_sort' };
    view.sort = { column: text(h), direction };
  }
  const intermediate = goal && (view.sort?.column !== goal.column || view.sort?.direction !== goal.direction ||
    view.search?.value !== goal.search);
  const rows = [];
  let rowCount = 0, visited = 0, truncated = false;
  const clip = s => {
    if (s.length > 500) truncated = true;
    return s.slice(0, 500);
  };
  for (const body of table.tBodies) {
    for (const row of body.rows) {
      if (++visited > 10000) return { error: 'condition_limit' };
      if (!row.checkVisibility()) continue;
      if (++rowCount > limit) { truncated = true; continue; }
      const { cells } = row;
      if (cells.length !== head.length || !Array.from(cells).every(ordinary)) return invalid;
      if (!intermediate) rows.push(positions.map(i => clip(text(cells[i]))));
    }
  }
  if (intermediate) return { ...view, intermediate: true };
  const status = (table.getAttribute('aria-describedby') || '').split(/\s+/).slice(0, 4)
    .map(id => id && document.getElementById(id)).filter(el => el && el.checkVisibility()).map(text).join(' ');
  if (status) view.description = clip(status);
  return { ...view, columns, rowCount, rows, truncated };
}

// Strip indentation in our fixed source once. Preserve line breaks and keep
// caller-supplied strings out of the transform.
const tableReader = '(' + inspectTable.toString().replace(/^[ \t]+/gm, '') + ')';

function tableOptions(options) {
  const { selector = 'table', columns, limit = 20 } = options;
  requireInput(Number.isInteger(limit) && limit >= 1 && limit <= 100);
  requireInput(columns === undefined || (Array.isArray(columns) && columns.length > 0 &&
    columns.length <= 64 && Array.from(columns).every(named) && new Set(columns).size === columns.length));
  return { selector, columns: columns?.slice(), limit, idle: idleTable };
}

async function tableView(page, params, remaining) {
  const expression = tableReader + '(' + JSON.stringify(params) + ')';
  const read = async () => {
    const result = await page.call('page_evaluate', { expression }, true, { timeoutMs: remaining() });
    remaining(result);
    return result.value;
  };
  let view = await read();
  if (view?.error === 'table_busy' && !params.goal) {
    // The standalone read has no preceding action to carry its wait. Re-read
    // once after native readiness, never reissue an input.
    const wait = await page.wait({ type: 'element', selector: readyTable(params.selector), state: 'visible' },
      { timeout_ms: remaining() });
    remaining(wait);
    requireInput(wait.value === true, 'invalid_tool_response');
    view = await read();
  }
  requireInput(view?.error !== 'table_busy', 'target_not_ready');
  const { goal } = params;
  const intermediate = goal && (view?.sort?.column !== goal.column || view?.sort?.direction !== goal.direction ||
    view?.search?.value !== goal.search);
  requireInput(view && Array.isArray(view.headers) &&
    (intermediate ? view.intermediate === true : Array.isArray(view.columns) && Array.isArray(view.rows)) &&
    (view.sort === null || (view.headers.includes(view.sort?.column) &&
      ['ascending', 'descending'].includes(view.sort?.direction))),
    ['strict_locator', 'unsupported_table', 'unsupported_table_sort', 'table_column_not_found',
      'condition_limit'].includes(view?.error) ? view.error : 'invalid_tool_response');
  return view;
}

function sortTarget(snapshot, column) {
  const candidates = snapshot.value.elements.filter(n => n.tag === 'th' && n.name === column);
  requireInput(candidates.length === 1, 'strict_locator', { matches: candidates.length });
  const [node] = candidates;
  requireInput(named(node.ref) && node.target?.name === column && node.interaction?.click === 'supported',
    'interaction_not_supported');
  return node;
}

function useNativeTable(page, name, options) {
  return supports(page, name, options.selector) && fits(options.search, 500) &&
    (!options.columns || options.columns.every(c => fits(c, 240)));
}

async function nativeTable(page, tool, options, remaining) {
  const { column, direction, columns, search, limit = 20 } = options;
  const result = await nativeWorkflow(page, tool, options, remaining, value => {
    const ordered = columns ?? value.headers;
    const sort = value.sort;
    return validRows(value, limit) && Array.isArray(value.headers) && value.headers.length > 0 &&
      value.headers.every(named) && new Set(value.headers).size === value.headers.length &&
      Array.isArray(value.columns) && value.columns.length === ordered.length &&
      ordered.every((name, i) => value.headers.includes(name) && value.columns[i] === name) &&
      value.rows.every(row => Array.isArray(row) && row.length === ordered.length &&
        row.every(cell => typeof cell === 'string' && cell.length <= 500)) &&
      (sort === null || (value.headers.includes(sort?.column) &&
        ['ascending', 'descending'].includes(sort.direction))) &&
      (tool !== 'sort_table' || (sort?.column === column && sort.direction === direction &&
        (search === undefined || (named(value.search?.id) && value.search.value === search)) &&
        (sort.topNVerified !== true || (value.rows.length === limit && sort.rowsChecked === value.rowCount))));
  });
  return result.value;
}

export async function readTable(page, options = {}) {
  const remaining = begin(page, options, ['selector', 'columns', 'limit', 'timeout_ms']);
  const params = tableOptions(options);
  if (useNativeTable(page, 'read_table', options))
    return nativeTable(page, 'read_table', options, remaining);
  return tableView(page, params, remaining);
}

export async function sortTable(page, column, direction, options = {}) {
  const remaining = begin(page, options, ['selector', 'columns', 'limit', 'timeout_ms', 'search']);
  requireInput(named(column) && ['ascending', 'descending'].includes(direction));
  const params = tableOptions(options);
  const query = options.search;
  if (query !== undefined) {
    requireInput(named(query) && query.length <= 500);
    checkFillText('input', query);
  }
  if (fits(column, 240) && useNativeTable(page, 'sort_table', options))
    return nativeTable(page, 'sort_table', { ...options, column, direction }, remaining);
  for (const feature of ['target_assertions', 'composite_conditions'])
    page.requireFeature(feature);
  const header = readyTable(params.selector) + ' > thead';
  const observe = { scope: 'subtree', selector: header, include_frames: 'none' };
  const ready = { type: 'element', selector: header, state: 'visible' };
  if (query !== undefined) {
    for (const feature of ['flow_binding_conditions', 'value_conditions', 'count_conditions'])
      page.requireFeature(feature);
  }
  params.goal = { column, direction, search: query };
  // On older servers page_bind can return before the table initializes.
  // Wait on the original document even if that first snapshot was empty.
  const wait_for = query !== undefined ? { type: 'all', conditions: [ready,
    { type: 'count', selector: 'input[type="search"][aria-controls]', match: 'at_least', value: 1 },
  ] } : ready;
  const snapshot = await page.snapshot({ ...observe, wait_for, timeout_ms: remaining() });
  remaining(snapshot);
  requireInput(completeDOM(snapshot), 'condition_limit');
  let first = await tableView(page, params, remaining);
  const index = first.headers.indexOf(column);
  requireInput(index >= 0, 'table_column_not_found');
  const current = view => view.sort?.column === column ? view.sort.direction : null;
  let node = current(first) === direction ? null : sortTarget(snapshot, column);
  const tableId = first.search?.id;
  let entered = false;
  if (query !== undefined) {
    requireInput(typeof tableId === 'string' && /^[a-zA-Z0-9_.:-]{1,240}$/.test(tableId), 'strict_locator');
    if (first.search.value !== query) {
      const selector = 'input[type="search"][aria-controls="' + tableId + '"]';
      const result = await page.flow([
        { action: 'bind', bindings: { search: { type: 'element', selector, state: 'editable' } } },
        { action: 'fill', binding: 'search', text: query, wait_for: { type: 'all', conditions: [
          { type: 'value', binding: 'search', value: query, match: 'equals' }, ready,
        ] } },
      ], { observe, timeout_ms: remaining() });
      entered = true;
      if (result.document_id !== snapshot.document_id || result.completed_steps !== 3 || !completeDOM(result))
        return unverified(page, 'filter_observation_incomplete');
      const filtered = await readAfterInput(page, params, remaining);
      if (filtered.search?.id !== tableId || filtered.search.value !== query ||
          filtered.headers.length !== first.headers.length || filtered.headers.some((n, i) => n !== first.headers[i]))
        return unverified(page, 'filter_mismatch');
      first = filtered;
      if (current(first) !== direction) {
        try { node = sortTarget(result, column); }
        catch { return unverified(page, 'sort_header_changed'); }
      }
    }
  }
  if (current(first) === direction) return first;
  const cell = header + ' > tr > th:nth-child(' + (index + 1) + ')';
  // The first click may establish the opposite direction. Only an observed
  // transition from unsorted to that direction authorizes one inversion.
  const change = async expected => {
    const directions = expected ? [expected] : ['ascending', 'descending'];
    const clicked = await page.click({ element_ref: node.ref }, { target: node.target,
      timeout_ms: remaining(), wait_for: { type: 'any', conditions: directions.map(order => ({
        type: 'element', selector: cell + '[aria-sort="' + order + '"]', state: 'visible',
      })) } });
    entered = true;
    // A replacement header with the same name and direction is insufficient.
    // Native condition evidence must still resolve to the clicked reference.
    const evidence = clicked.condition?.conditions;
    const matches = directions.filter((_, i) => evidence?.[i]?.satisfied === true &&
      evidence[i].complete === true && evidence[i].count === 1 && evidence[i].targets?.[0]?.ref === node.ref);
    if (clicked.condition_satisfied !== true || clicked.document_id !== snapshot.document_id ||
        matches.length !== 1)
      return unverified(page, 'sort_transition_missing');
    const next = await readAfterInput(page, params, remaining);
    if (current(next) !== matches[0] || next.headers.length !== first.headers.length ||
        (query !== undefined && (next.search?.id !== tableId || next.search.value !== query)) ||
        next.headers.some((name, i) => name !== first.headers[i]))
      return unverified(page, 'sort_direction_mismatch');
    return next;
  };
  try {
    const sorted = await change(current(first) ? direction : null);
    return current(sorted) === direction ? sorted : await change(direction);
  } catch (error) {
    if (!entered || error.mayHaveEffects) throw error;
    return afterInputFailure(page, error, 'sort_interrupted');
  }
}

async function readAfterInput(page, params, remaining) {
  try {
    return await tableView(page, params, remaining);
  } catch (error) {
    if (error.mayHaveEffects && page.task.record.state === 'halted') throw error;
    return afterInputFailure(page, error, 'table_read_failed');
  }
}
