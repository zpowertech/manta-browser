// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.

// Runs in the page. Only the fixed reader is executable. All CSS arrives as
// JSON data and field names never leave the SDK.
function inspectRecords({ selector, fields, limit }) {
  const visible = e => e.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
  const overflow = { error: 'condition_limit' };
  const ambiguous = { error: 'strict_locator' };
  const rows = [];
  let size = 0;
  try {
    const nodes = document.querySelectorAll(selector);
    if (nodes.length > 10000) return overflow;
    const containers = new Set(Array.from(nodes).filter(visible));
    if (!containers.size) return ambiguous;
    for (const node of containers) {
      for (let parent = node.parentElement; parent; parent = parent.parentElement)
        if (containers.has(parent)) return ambiguous;
      if (rows.length === limit) continue;
      const row = [];
      for (const css of fields) {
        const matches = node.querySelectorAll(css);
        if (matches.length > 10000) return overflow;
        const values = Array.from(matches).filter(visible);
        if (values.length !== 1) return ambiguous;
        const text = values[0].innerText?.replace(/\s+/gu, ' ').trim();
        if (!text) return { error: 'target_not_ready' };
        size += text.length;
        if (text.length > 500 || size > 24000) return overflow;
        row.push(text);
      }
      rows.push(row);
    }
    return { rowCount: containers.size, rows };
  } catch (error) {
    if (error.name === 'SyntaxError') return { error: 'invalid_selector' };
    throw error;
  }
}

const reader = '(' + inspectRecords.toString().replace(/^[ \t]+/gm, '') + ')';
export function recordExpression(selector, fields, limit) {
  return reader + '(' + JSON.stringify({ selector, fields, limit }) + ')';
}
