// Node orchestrates a trusted, read-only browser script on the bound document.
export const body = [
  'const view = await page.snapshot({max_text_chars:800});',
  'return {title:view.title, url:view.url, truncated:view.truncated};',
].join('\n');

export async function readTitle(client, page, workspaceId, url) {
  const view = page.initialSnapshot;
  if (view?.value?.url !== url || view.workspace_id !== workspaceId ||
      !view.document_id || !view.control_id || !view.tab_id) throw Error('Unexpected binding');
  let result = view.value;
  if (client.capabilities.features.run_script === true) {
    await client.listTools(['run_script']);
    const { tab_id, control_id, document_id } = view;
    const reply = await client.tool('run_script', {
      workspace_id: workspaceId, tab_id, control_id, document_id, mode: 'read', body,
    });
    if (reply.completed_steps !== 1 || reply.may_have_effects !== false)
      throw Error('Inspect script outcome');
    result = reply.value;
  }
  if (result?.url !== url || typeof result.title !== 'string' || !result.title.trim())
    throw Error('Title unverified');
  return { url, title: result.title, truncated: result.truncated };
}

// CLI --script entry. Use a fresh task with --workspace-name and --new.
export default async function first({ client, task }) {
  if (!task.preparedWorkspace?.running || task.preparedWorkspace.opened ||
      Object.keys(task.record.pages).length) throw Error('Expected a fresh task in an open workspace');
  const features = client.capabilities.features;
  if (!['page_bind', 'multi_page_tasks', 'preserve_handoffs'].every(key => features[key] === true))
    throw Error('Missing binding or safe cleanup');
  const url = 'https://example.com/';
  const page = await task.page('main', { url });
  const result = await readTitle(client, page, task.record.workspace_id, url);
  await task.finish({ preserveHandoffs: true });
  return result;
}
