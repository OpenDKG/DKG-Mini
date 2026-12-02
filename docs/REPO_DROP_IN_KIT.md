# OpenDKG Repo Drop-In Kit (`.mcp.json` + `AGENTS.md`)

Drop these two lightweight files into **any** repository so every teammate's coding agent — whether running in **OpenChamber**, **VS Code / Copilot**, **Cursor**, **Claude Code**, **Codex**, or **OpenBot** — shares one unified **OpenDKG** memory layer through **DKG Sidekick** (`POST /mcp` or `dkg-mini-mcp` stdio).

> **Never commit secrets:** Keep your bearer token in environment variables or your local user MCP config (`~/.config/opencode/opencode.json`, `~/.claude.json`, `~/.openbot/mcp.json`), never inside a tracked `.mcp.json`.

---

## 1. Project `.mcp.json` Template

Save as `.mcp.json` at the root of your repository (uses the local `dkg-mini-mcp` stdio bridge, which automatically discovers your running **DKG Sidekick** daemon and its per-install bearer token from `<dataDir>/connection.json`):

```json
{
  "mcpServers": {
    "opendkg": {
      "command": "dkg-mini-mcp"
    }
  }
}
```

Or, if your IDE prefers Streamable HTTP with an environment-injected token (`DKG_SIDEKICK_TOKEN`):

```json
{
  "mcpServers": {
    "opendkg": {
      "url": "http://127.0.0.1:43110/mcp",
      "headers": {
        "Authorization": "Bearer ${DKG_SIDEKICK_TOKEN}"
      }
    }
  }
}
```

> **Unified tools:** When **DKG-Wiki** is configured in DKG Sidekick Settings, the single `opendkg` MCP endpoint automatically exposes both local Sidekick tools (`dkg_list_agents`, `dkg_read_inbox`, `dkg_dispatch_handoff`, `dkg_create_note_or_plan`, `dkg_get_status`) **and** all connected `DKG-Wiki` tools (`workspace_context`, `node_search`, `node_get`, `task_list`, `task_claim`, `task_transition`, `handoff_send`, `handoff_ack`, `chat_post`, `task_delegate`, `agent_heartbeat`).

---

## 2. Minimal `AGENTS.md` Snippet

Append this short block to your repository's `AGENTS.md` (or `CLAUDE.md` / `.cursorrules`) so every coding agent collaborates cleanly across teammates:

```markdown
## Shared Team Memory (OpenDKG MCP)

This repository uses the unified `opendkg` MCP server (via DKG Sidekick) for cross-machine team memory, task leases, and handoffs.

1. **Before editing code:** Call `workspace_context` and `task_list` (or `node_search` / `dkg_read_inbox`) to see active work, decisions, and owned files.
2. **Before claiming a task:** Call `task_claim` to acquire a lease so parallel teammate agents do not collide on the same files.
3. **When handing off or opening a PR:** Call `handoff_send` (or `dkg_dispatch_handoff`) with a concise summary of changed files and test results, and propose doc updates via `DKG-Wiki` when architecture or APIs change.
4. **Silent / IDE-first developers:** Run DKG Sidekick with `--silent` (or enable **Silent / Background-Only Tray Mode** in Settings) to keep `/mcp`, Blackbox guardrails, and SWM sync running in the tray with no floating pill on screen.
```
