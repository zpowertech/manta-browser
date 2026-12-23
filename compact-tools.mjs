// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { MantaError } from './errors.mjs';

// A deliberately small, closed vocabulary. Both stdio and single-call clients
// use these definitions. No tool accepts a program, task path or control ID.
const string = { type: 'string', minLength: 1 };
const job = { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,48}$' };
const url = { ...string, format: 'uri', pattern: '^https?://' };
const limit = { type: 'integer', minimum: 1, maximum: 100 };
const names = maxItems => ({ type: 'array', items: string, uniqueItems: true, minItems: 1, maxItems });
const table = { columns: names(64), selector: string, limit };
const fields = type => ({ type: 'object', minProperties: 1, maxProperties: 16, additionalProperties: { type } });
const task = { job, task_id: string };
const tool = (name, description, properties, required) => ({ name, description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false } });
const page = (name, description, options, required = []) =>
  tool(name, description, { job, url, ...options }, ['job', 'url', ...required]);

export const tools = [
  page('sort_table', 'Filter via associated search if requested, sort and read visible rows. Legacy services require aria-sort.',
    { column: string, direction: { type: 'string', enum: ['ascending', 'descending'] }, search: string, ...table },
    ['column', 'direction']),
  page('fill_form', 'Fill exact native labels with text, dropdown labels or booleans (radio true). Read back all fields. No submit.',
    { fields: fields(['string', 'boolean']), selector: string,
      fill_mode: { type: 'string', enum: ['auto', 'type', 'paste', 'composition'] } }, ['fields']),
  page('read_table', 'Read one HTML table in displayed order. Check rowCount and truncated.', table),
  page('read_records', 'Read visible containers by CSS selector. Each field maps a name to a unique visible CSS match per container.',
    { selector: string, fields: fields('string'), limit }, ['selector', 'fields']),
  tool('inspect_task', 'Inspect original halted job without page content. Never proof of effects.', task, Object.keys(task)),
  tool('release_task', 'Explicit cleanup only after failed finish or verified no-effect halt. Keep tabs and handoffs. Never repeat input.',
    task, Object.keys(task)),
];

function accepts(schema, value) {
  const type = Array.isArray(value) ? 'array' : typeof value;
  if (schema.type === 'integer') return Number.isInteger(value) && value >= schema.minimum && value <= schema.maximum;
  if (Array.isArray(schema.type)) return schema.type.includes(type);
  if (type !== schema.type || value === null) return false;
  if (schema.enum) return schema.enum.includes(value);
  if (type === 'array') return value.length >= schema.minItems && value.length <= schema.maxItems &&
    new Set(value).size === value.length && value.every(item => accepts(schema.items, item));
  if (type === 'object') {
    const keys = Object.keys(value);
    if (!schema.properties) return keys.length >= schema.minProperties && keys.length <= schema.maxProperties &&
      keys.every(k => k.trim() && accepts(schema.additionalProperties, value[k]));
    return schema.required.every(k => Object.hasOwn(value, k)) &&
      keys.every(k => Object.hasOwn(schema.properties, k) && accepts(schema.properties[k], value[k]));
  }
  return !!value.trim() && (!schema.pattern || new RegExp(schema.pattern).test(value));
}

export function validate(name, args) {
  const def = tools.find(t => t.name === name);
  if (!def || !accepts(def.inputSchema, args)) throw new MantaError('invalid_arguments');
  if (Object.hasOwn(args, 'url')) {
    const parsed = URL.canParse(args.url) && new URL(args.url);
    if (!parsed || parsed.username || parsed.password || /[\u0000-\u0020\\]/.test(args.url))
      throw new MantaError('invalid_url');
    if (args.selector?.length > 4096 || (args.search && (args.search.length > 500 || /[\r\n\t]/.test(args.search))) ||
        (name === 'read_records' && Object.entries(args.fields).some(([k, v]) => k.length > 120 || v.length > 4096)))
      throw new MantaError('invalid_arguments');
  }
}

export function runPage(name, page, { url, job, ...options }) {
  switch (name) {
    case 'sort_table': {
      const { column, direction, ...rest } = options;
      return page.sortTable(column, direction, rest);
    }
    case 'fill_form': {
      const { fields, ...rest } = options;
      return page.fillForm(fields, rest);
    }
    case 'read_records': {
      const { selector, fields, ...rest } = options;
      return page.readRecords(selector, fields, rest);
    }
    case 'read_table': return page.readTable(options);
    default: throw new MantaError('invalid_arguments');
  }
}
