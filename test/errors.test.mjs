// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyError } from '../index.mjs';

test('error categories reflect dispatch, read-only context and native ownership', () => {
  const cases = [
    ['transport_unknown', {}, 'page_snapshot', 'observation', false],
    ['transport_unknown', {}, 'page_act', 'outcome_unknown', true],
    ['script_exception', { execution_status: 'not_dispatched' }, 'page_evaluate', 'outcome_unknown', true],
    ['action_timeout', { execution_status: 'not_dispatched' }, 'page_act', 'observation', false],
    ['target_mismatch', { execution_status: 'not_dispatched' }, 'page_act', 'observation', false],
    ['invalid_target', { execution_status: 'not_dispatched' }, 'page_act', 'request', false],
    ['stale_element', { execution_status: 'dispatched' }, 'page_act', 'outcome_unknown', true],
    ['result_timeout', { execution_status: 'dispatched' }, 'page_act', 'result_unverified', true],
    ['fill_value_mismatch', { execution_status: 'dispatched' }, 'page_act', 'result_unverified', true],
    ['composition_interrupted', { execution_status: 'dispatched' }, 'page_act', 'result_unverified', true],
    ['invalid_composition_arguments', {}, 'page_act', 'request', false],
    ['invalid_fill_mode', {}, 'page_act', 'request', false],
    ['human_control', { execution_status: 'not_dispatched' }, 'page_act', 'human_control', false],
    ['human_control', { execution_status: 'dispatched' }, 'page_act', 'human_control', true],
    ['control_interrupted', { execution_status: 'not_dispatched' }, 'page_act', 'observation', false],
    ['input_hold_expired', { execution_status: 'dispatched' }, 'page_act', 'outcome_unknown', true],
    ['input_hold_expired', {}, 'page_events', 'observation', false],
    ['confirmation_timeout', { execution_status: 'dispatched' }, 'page_wait_event', 'observation', false],
    ['authorization_revoked', { execution_status: 'dispatched' }, 'page_act', 'authorization', true],
    ['http_401', {}, 'page_snapshot', 'authorization', false],
    ['invalid_control', {}, 'control_status', 'identity', false],
    ['invalid_tool_response', {}, 'page_act', 'outcome_unknown', true],
    ['invalid_tool_response', {}, 'page_events', 'connection', false],
    ['invalid_arguments', {}, undefined, 'request', false],
    ['invalid_tool_arguments', {}, 'page_act', 'request', false],
    ['invalid_network_query_ref', {}, 'page_subscribe', 'request', false],
    ['client_error', {}, 'page_act', 'outcome_unknown', true],
  ];
  for (const [code, detail, tool, category, effects] of cases) {
    const result = classifyError(code, detail, { tool });
    assert.equal(result.category, category, `${code}/${tool}`);
    assert.equal(result.mayHaveEffects, effects, `${code}/${tool}`);
    assert.equal(result.automaticRetry, false);
  }
  for (const tool of ['read_table', 'read_records', 'extract_content']) {
    assert.equal(classifyError('transport_unknown', {}, { tool, args: { control_id: 'bound' } }).mayHaveEffects, false);
    assert.equal(classifyError('transport_unknown', {}, { tool, args: { url: 'https://example.org/' } }).mayHaveEffects, true);
  }
});
