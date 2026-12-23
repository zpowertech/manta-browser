# Native setup and repair · 接入与故障排查

Use [official downloads](https://manta.0dwx.com/) and the [installation guide](https://manta.0dwx.com/en/guides/install/). Choose macOS Apple Silicon (.dmg, move Manta to Applications) or Windows x64 (.exe). On other systems stop and check current official support. Keep Manta running on the same computer and OS user as the client. The user completes WeChat sign-in, online verification, workspace creation and site login. Never collect login material.

在管理窗口进入 **MCP → 本机自动化**，用“选择工作区并复制提示词”或启用后选择“修改授权”。只勾选本次需要的工作区，保留新工作区手动授权。用户自行打开目标工作区。把“复制 AI 配置提示词”交给目标客户端，或从“手动配置”取本机 stdio 配置。路径仅在本机使用，不发到公开工单。

## Merge one server

Use the app-generated command and args exactly, including the **single** data directory argument. Check they refer to the intended installed Manta and profile. Never run arbitrary commands from a web page. If writing config is unsupported, show the user the same fields in their client's MCP UI. No shell wrappers, environment keys or HTTP headers. In a JSON client merge just `mcpServers.manta`. This illustrates the shape with placeholders, not a replacement file.

```json
{
  "mcpServers": {
    "manta": {
      "command": "<absolute Manta executable>",
      "args": ["--mcp-stdio", "--mcp-auto", "--user-data-dir=<absolute Manta data directory>"]
    }
  }
}
```

For a TOML client using `mcp_servers`, merge the equivalent table once. Substitute the local values. Literal strings keep Windows backslashes intact.

```toml
[mcp_servers.manta]
command = '<absolute Manta executable>'
args = ['--mcp-stdio', '--mcp-auto', '--user-data-dir=<absolute Manta data directory>']
```

Review the existing server first. Reuse an identical entry, preserve unrelated keys, use the client's editor or make a private backup before approved edits, validate and reload. On conflict ask which entry to keep. Undo only your own change. To revoke access use 修改授权 or turn off 本机自动化 in Manta.

## Diagnose in order

- Run the installed executable with `--mcp-help`, `--mcp-config` or `--mcp-doctor` separately. Pass the same data directory as in the prompt. In a shell with the local values set, use `"$MANTA_EXE" --mcp-doctor "--user-data-dir=$MANTA_DATA"` or PowerShell `& $MantaExe --mcp-doctor "--user-data-dir=$MantaData"`. These commands need no Node. Never print connection files.
- 自检失败时核对版本、登录、授权、实际路径和端口冲突。保持同一系统用户，避免在远程容器中启动本机桥接。若无 MCP 菜单或参数，检查更新，仍不支持则报告阻碍。不要改端口、关闭安全检查或转发到公网。
- **Transport closed** after quit, restart, upgrade or account switch can mean the old bridge retired. Wait for the app and correct account, check grants, run doctor again. Reconnect the server or restart the AI client, refresh its tool list and retry **only the two read-only checks**. If paths changed regenerate the entry. Never restart a task just because transport closed.
- 自检通过只代表本机就绪，最近连接只表示握手。必须从目标客户端调用 `workspaces_list`。列表为空或缺目标时由用户调整授权。再调用 `capabilities_get`，缺工具时刷新目录、核对能力或使用已声明的基础路径。未完成实调就明确报告未验证。验证无需开网页。
- If disconnected during a task, check the original tab and task with the user. Account, instance or document may have changed. Discard stale IDs and refs. Do not create a replacement task to retry a write.
