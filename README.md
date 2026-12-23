<p align="center">
  <a href="https://manta.0dwx.com/"><img src="assets/manta.png" alt="Manta" width="104" height="104"></a>
</p>
<h1 align="center">Manta Browser for agents</h1>

<div align="center">

[中文](README.zh-CN.md) · [Agent Skill](skills/manta-browser/SKILL.md) · [Connection help](skills/manta-browser/references/setup.md) · [Developer examples](docs/automation.md)

</div>

Let your AI client work in a workspace you choose in the **Manta desktop browser**. Read a page, compare tables or prepare a draft while keeping other sessions separate. The desktop app includes the local MCP server, stdio bridge and built-in guidance. Getting started requires no Node, terminal, Git or browser source.

## Give your agent this link

> Help me set up https://github.com/zpowertech/manta-browser using skills/manta-browser/SKILL.md. Guide me through installation and authorization. Preserve my existing MCP settings. Check the connection from this client and report available features. Stop before opening a web page.

**Agents** should read [SKILL.md](skills/manta-browser/SKILL.md) first. To install it, use your host's skill importer on `skills/manta-browser` or copy that entire folder, including `references/`, into a supported skills directory under the name `manta-browser`. For example, download the repository ZIP from GitHub, extract just that folder to `~/.agents/skills/manta-browser/` for a compatible client and reload skills. Check for an existing installation first. If the host cannot install skills, read the file and its links directly. Installing a skill alone grants no access.

## What you'll do

1. [Download Manta](https://manta.0dwx.com/) for Apple Silicon Mac or Windows x64. [Install and sign in](https://manta.0dwx.com/en/guides/install/) with WeChat yourself. Create or select a workspace, open it and leave Manta running.
2. In the manager choose **MCP → 本机自动化** (local automation). Select only the intended workspace. Copy the AI configuration prompt (**复制 AI 配置提示词**) to your trusted local MCP client. Let it merge the generated command and arguments, then reconnect.
3. Check that the app's `--mcp-doctor` succeeds. In the **target client**, run `workspaces_list` to verify access and `capabilities_get` to discover features. If available, read `manta_guide` with topic `overview`. No page opens during verification.
4. Now give the agent a specific task. Replace the name below. Confirm the observed URL and title. The agent should release control and leave your tab open.

> In workspace “Demo”, open https://example.com/ in a new background tab and tell me the document title and URL. Don't follow links or submit anything.

If you see **Transport closed** after an update or restart, reconnect the server or restart the AI client. [Repair the connection and verify again](skills/manta-browser/references/setup.md) before continuing. Do not replay an interrupted action.

## What's included

- [Native tool recipes](skills/manta-browser/references/native-mcp.md) and [sandbox scripts](skills/manta-browser/references/dynamic-pages.md).
- Optional [Node 22+ SDK and CLI](docs/automation.md), [parallel agents](examples/parallel.mjs) and [three offline drafts](examples/drafts.mjs).
- [Compatibility and tests](CONTRIBUTING.md) and [BSD-3-Clause](LICENSE) with [third-party notices](NOTICE.md).

The browser and its services ship separately. Work only in approved accounts. Never paste credentials, private paths, task files or browser data into issues.
