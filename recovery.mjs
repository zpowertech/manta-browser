// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { MantaError } from './errors.mjs';

const pending = state => state === 'finishing' || state === 'cleanup_failed';
const blocked = review => !review.eligible || review.blocked.length || Object.values(review.pages).some(p => p.error);
const paused = review => review.blocked.some(b => b.error === 'human_control') ||
  Object.values(review.pages).some(p => p.paused);

export function failureStatus(error, record) {
  // A local failure while inspecting or finishing must never erase uncertainty
  // about an earlier, possibly dispatched input.
  const state = record?.state;
  const status = { may_have_effects: pending(state) || (error.mayHaveEffects ?? true) ||
    error.code === 'outcome_review_required' || (state === 'halted' && record.failure?.may_have_effects !== false),
    automatic_retry: false };
  if (state !== 'halted' && !pending(state)) return status;
  const next = pending(state) ? 'finish_only'
    : error.category === 'human_control' ? 'wait_for_user'
    : error.category === 'authorization' ? 'restore_authorization'
    : error.code === 'outcome_review_required' ? 'verify_outcome' : 'inspect_task';
  return { ...status, task_id: record.task_id, state, next };
}

// A summary is never a recovery token. A separate explicit release always
// repeats inspection against the original bindings and has no verified override.
export async function reviewTask(task, release, check = () => {}) {
  const state = task.record.state;
  if (state !== 'halted' && !pending(state)) throw new MantaError('task_not_halted');
  const canFinish = task.record.native_task_id && task.client.capabilities.features.preserve_handoffs === true;
  if (!release) {
    if (pending(state)) return { cleanup_pending: true, next: canFinish ? 'finish_only' : 'review_bindings' };
    const summary = await task.inspectSummary();
    const next = paused(summary) ? 'wait_for_user' : blocked(summary) ? 'review_bindings'
      : summary.outcome_review_required ? 'verify_outcome' : canFinish ? 'finish_only' : 'review_bindings';
    return { ...summary, next };
  }
  if (!canFinish) throw new MantaError('capability_unavailable');
  if (state === 'halted') {
    const review = await task.inspect();
    check();
    if (paused(review)) throw new MantaError('human_control');
    if (blocked(review)) throw new MantaError('recovery_blocked');
    await task.recover({ inspectionId: review.inspection_id });
  }
  await task.finish({ preserveHandoffs: true });
  return { finished: true };
}
