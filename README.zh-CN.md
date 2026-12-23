<p align="center">
  <a href="https://manta.0dwx.com/"><img src="assets/manta.png" alt="Manta" width="104" height="104"></a>
</p>
<h1 align="center">让 AI 使用 Manta 浏览器</h1>

<div align="center">

[English](README.md) · [Agent Skill](skills/manta-browser/SKILL.md) · [连接排障](skills/manta-browser/references/setup.md) · [开发示例](docs/automation.md)

</div>

在你指定的 Manta 工作区里，让 AI 读取网页、比较表格或准备草稿。桌面应用自带本机 MCP 服务、原生 stdio 桥接和内置操作指南。首次使用无需 Node、命令行、Git 或浏览器源码。

## 把这段话发给 AI

> 请按 https://github.com/zpowertech/manta-browser 的 skills/manta-browser/SKILL.md 帮我接入 Manta。从安装开始，引导我自己登录并选择工作区。保留现有 MCP 配置，在当前客户端验证连接和可用能力。先不要打开网页。

Agent 请先读 [SKILL.md](skills/manta-browser/SKILL.md)。支持 Skill 的客户端可以直接导入仓库中的 `skills/manta-browser`。也可以从 GitHub 下载 ZIP，把整个目录连同 `references/` 放到客户端支持的技能目录，例如 `~/.agents/skills/manta-browser/`，再刷新技能。已有同名目录先核对，避免覆盖。无法安装时直接阅读文件及其引用即可。安装 Skill 不会授予工作区权限。

## 从安装到第一次任务

1. 从[官网](https://manta.0dwx.com/)下载 macOS Apple Silicon 或 Windows x64 版。安装后在管理窗口自行微信扫码，完成在线验证。新建或选中工作区并打开，保持 Manta 运行。
2. 进入 **MCP → 本机自动化**，点“选择工作区并复制提示词”，仅授权目标工作区。已启用时可用“修改授权”和“复制 AI 配置提示词”。把提示词交给本机信任的 AI 客户端，合并配置后重新连接。无需手动复制 Key。
3. 用提示词里的 `--mcp-doctor` 检查本机是否就绪。再让**实际客户端**先调 `workspaces_list` 核对工作区 ID 和准确名称，再调 `capabilities_get` 确认可用功能。支持内置指南时调 `manta_guide` 的 `overview`。这一步无需开网页。
4. 把下面的“演示”换成已授权、已打开的工作区名称。核对返回的网址和标题，确认 AI 已释放控制。

> 请在工作区“演示”中新建后台标签打开 https://example.com/，只告诉我文档标题和网址，不点链接、不提交，完成后保留标签。

升级或重启后遇到 **Transport closed**，先等 Manta 恢复正确账号，再重连 MCP 或重启 AI 客户端，刷新工具列表并重做两项只读验证。中断时先检查原任务，避免重复写入。详见[配置示例和排障](skills/manta-browser/references/setup.md)。

## 进阶使用

- [原生 MCP 工作流](skills/manta-browser/references/native-mcp.md)与[浏览器里的 run_script](skills/manta-browser/references/dynamic-pages.md)。
- 可选的 [Node 22+ SDK、CLI 与版本兼容](docs/automation.md)、[并行 Agent](examples/parallel.mjs)、[三平台离线草稿](examples/drafts.mjs)。
- [贡献和测试](CONTRIBUTING.md) · [BSD-3-Clause 许可](LICENSE) · [归属与适用范围](NOTICE.md)。

这里提供客户端和示例。桌面浏览器和服务单独分发。仅在用户授权的站点及账号操作，切勿把凭据、私人路径、任务文件或浏览数据提交到仓库或工单。
