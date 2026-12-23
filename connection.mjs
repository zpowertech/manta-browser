// Copyright 2026 The Chromium Authors. BSD-style license; see LICENSE.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { MantaError } from './errors.mjs';

export const MCP_ENDPOINT = 'http://127.0.0.1:19463/mcp';
export function localEndpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw new MantaError('invalid_endpoint'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      url.port !== '19463' || url.pathname !== '/mcp' || url.username || url.password || url.search || url.hash)
    throw new MantaError('invalid_endpoint');
  return url.href;
}

export function connectionPath({ file = process.env.MANTA_MCP_CONNECTION_FILE,
                                 userDataDir = process.env.MANTA_USER_DATA_DIR } = {}) {
  if (file) return resolve(file);
  const root = userDataDir || (process.platform === 'darwin' ?
    join(homedir(), 'Library/Application Support/Manta') : process.platform === 'win32' ?
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, '0dwx/Manta/User Data') : null);
  if (!root) throw new MantaError('local_connection_unavailable');
  return join(resolve(root), 'Workspace Manager/MCP/connection-v1.json');
}

// Never follow a credential file symlink, return its contents in diagnostics,
// or accept a destination supplied by another process outside loopback.
export async function readLocalConnection(options = {}) {
  let handle;
  try {
    handle = await open(connectionPath(options), constants.O_RDONLY |
      (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 16384 ||
        (process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
      throw new Error('private_file_required');
    const data = JSON.parse(await handle.readFile({ encoding: 'utf8' }));
    if (data.version !== 1 || !/^manta_[A-Za-z0-9_-]{43}$/.test(data.key) ||
        typeof data.account_id !== 'string' || !data.account_id ||
        typeof data.browser_instance_id !== 'string' || !data.browser_instance_id)
      throw new Error('invalid_connection');
    return { ...data, endpoint: localEndpoint(data.endpoint) };
  } catch {
    throw new MantaError('local_connection_unavailable', {
      message: 'Enable local automation in Manta and select its workspaces. For a custom profile, set MANTA_USER_DATA_DIR.',
    });
  } finally { await handle?.close(); }
}
