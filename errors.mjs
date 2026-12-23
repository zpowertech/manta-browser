// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
const authorization = new Set(['key_required', 'unauthorized', 'authorization_revoked',
  'account_not_authenticated', 'workspace_not_authorized', 'http_401', 'http_403',
  'local_connection_unavailable', 'local_account_changed']);
const human = new Set(['human_control']);
const identity = new Set(['workspace_identity_mismatch', 'invalid_control', 'target_not_found', 'target_closed',
  'target_not_found_or_in_use', 'stale_document', 'stale_frame', 'stale_element',
  'selection_options_changed', 'flow_binding_identity', 'document_changed', 'frame_unavailable', 'frame_not_ready', 'task_identity_mismatch', 'stale_response']);
const observation = new Set(['action_timeout', 'operation_timeout', 'wait_timeout',
  'control_interrupted', 'input_hold_expired', 'confirmation_timeout',
  'target_mismatch', 'condition_limit', 'interaction_not_supported', 'flow_binding_incomplete', 'humanized_selection_unavailable', 'selection_not_reached',
  'strict_locator', 'invalid_selector', 'invalid_locator', 'queue_full', 'target_not_ready',
  'response_not_ready', 'response_body_unavailable', 'response_body_too_large']);
const rejectedRequest = new Set(['invalid_tool_arguments', 'feature_disabled', 'capability_unavailable',
  'invalid_fill_mode', 'invalid_composition_arguments', 'invalid_paste_arguments', 'unsupported_fill_paste',
  'invalid_fill_text', 'invalid_target', 'invalid_batch_step', 'invalid_flow_steps', 'invalid_flow_step',
  'invalid_flow_binding', 'unknown_flow_binding', 'invalid_flow_condition', 'invalid_flow_observation', 'flow_observe_must_be_last',
  'invalid_request_timeout', 'unsupported_action', 'unsupported_key', 'invalid_condition', 'invalid_network_query_ref']);
const readTools = new Set(['capabilities_get', 'runtime_identity_get', 'workspaces_list',
  'tabs_list', 'control_status', 'page_snapshot', 'page_frames', 'page_events',
  'page_screenshot', 'page_download_read', 'page_network_body', 'page_wait_event', 'task_inspect', 'task_recover']);

export function classifyError(code, detail = {}, { tool, args } = {}) {
  const status = detail.execution_status;
  const readOnly = readTools.has(tool) || (tool === 'page_wait' && args?.condition && !args.expression) ||
    (['read_table', 'read_records', 'extract_content'].includes(tool) && !!args?.control_id && !args.url);
  let category, recovery, mayHaveEffects = false;
  if (authorization.has(code)) {
    category = 'authorization'; recovery = 'restore_authorization';
    mayHaveEffects = status === 'dispatched' || status === 'unknown';
  } else if (human.has(code)) {
    category = 'human_control'; recovery = 'wait_for_user';
    mayHaveEffects = status === 'dispatched' || status === 'unknown';
  } else if (code === 'fill_value_mismatch' || code === 'composition_interrupted') {
    category = 'result_unverified'; recovery = 'inspect_outcome'; mayHaveEffects = true;
  } else if (code === 'outcome_unknown' || code === 'renderer_crashed' ||
             status === 'unknown' || (!readOnly && (code === 'transport_unknown' ||
             code === 'script_exception' || code === 'script_error' || status === 'dispatched'))) {
    category = code === 'result_timeout' ? 'result_unverified' : 'outcome_unknown';
    recovery = 'inspect_outcome'; mayHaveEffects = true;
  } else if (code === 'transport_unknown' && readOnly) {
    category = 'observation'; recovery = 'observe';
  } else if (identity.has(code)) {
    category = 'identity'; recovery = 'observe_original_target';
  } else if (code === 'result_timeout' || code === 'result_unverified') {
    category = 'result_unverified'; recovery = 'inspect_outcome'; mayHaveEffects = true;
  } else if (observation.has(code)) {
    category = 'observation'; recovery = 'observe';
  } else if (code === 'not_connected') {
    category = 'connection'; recovery = 'reconnect_and_observe';
  } else if (code.startsWith('http_') || ['protocol_mismatch',
    'protocol_error', 'invalid_response', 'invalid_tool_response'].includes(code)) {
    category = readOnly ? 'connection' : 'outcome_unknown';
    recovery = 'reconnect_and_observe'; mayHaveEffects = !readOnly;
  } else {
    mayHaveEffects = !!tool && !readOnly && status !== 'not_dispatched' && !rejectedRequest.has(code);
    category = mayHaveEffects ? 'outcome_unknown' : 'request';
    recovery = mayHaveEffects ? 'inspect_outcome' : 'fix_request';
  }
  // The first snapshot can fail before dispatch even though page_bind has
  // already created the tab. Report effects for the whole composite call.
  if (tool === 'page_bind' && detail.created === true) mayHaveEffects = true;
  if ((tool === 'page_batch' && detail.completed_steps > 0) ||
      (['page_batch', 'page_flow', 'page_fill_fields', 'sort_table', 'fill_form'].includes(tool) &&
        detail.may_have_effects === true)) mayHaveEffects = true;
  return Object.freeze({ category, recovery, mayHaveEffects,
    executionStatus: status || 'unspecified', automaticRetry: false });
}

export class MantaError extends Error {
  constructor(code, detail = {}, context = {}) {
    super(detail.message || code);
    this.name = 'MantaError'; this.code = code; this.detail = detail;
    Object.assign(this, classifyError(code, detail, context));
  }
}

export function contextualError(error, context) {
  return error instanceof MantaError
    ? new MantaError(error.code, error.detail, context)
    : new MantaError('client_error', { message: error?.message || 'Client operation failed' }, context);
}
