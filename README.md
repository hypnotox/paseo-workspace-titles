# paseo-workspace-titles

A [Paseo](https://paseo.sh) server plugin (`hypnotox-workspace-titles`, display name **Workspace titles**) that keeps every active interactive agent in a workspace mirrored to `<prefix> - <workspace>` (defaulting to `#1`, `#2`, …) and gives agents a single auto-approved `set_titles` tool to update the workspace topic when responsibilities shift.

Part of [paseo-plugins](https://github.com/hypnotox/paseo-plugins), a catalog of published Paseo plugins.

## Requirements

- Paseo Git installation and updates need **npm** on the daemon host and access to GitHub. Paseo installs the pinned [paseo-plugin-core](https://github.com/hypnotox/paseo-plugin-core) library automatically. For a local path install, run `npm ci` in the checkout first.
- **Paseo 0.21.6+** with `pluginsEnabled` and `daemon.tools.enabled`.
- **`paseo` CLI on the daemon host's `PATH`** (or `PASEO_CLI` set in the daemon environment). `@getpaseo/client` does not expose an agent-rename method on `PaseoAgentHandle`, so agent renames run `paseo agent update` locally.

## Installation

```bash
paseo daemon config set pluginsEnabled true
paseo daemon config set daemon.tools.enabled true
paseo plugin install git:hypnotox/paseo-workspace-titles
```

Run `paseo plugin ls` to confirm `hypnotox-workspace-titles` is `running`.

This is a daemon-only plugin with no app UI, so apps do not ask for per-device plugin approval. Running sessions pick up `set_titles` and its guidance when they next open; automatic mirroring activates on the first session open, turn, or agent/workspace create or archive after install or daemon restart.

- **Update:** `paseo plugin update hypnotox-workspace-titles`
- **Remove:** `paseo plugin remove hypnotox-workspace-titles` (existing titles stay as they are)

## Behavior and limitations

No UI controls and no per-harness hooks are required.

- **Automatic mirroring:** When Paseo auto-generates a workspace title, when you rename a workspace in the UI, or when an agent calls `set_titles`, every active interactive agent in that workspace updates to `<prefix> - <workspace>`. When mirroring first activates after install or daemon restart (on the first session open, turn, or agent/workspace create or archive), existing active interactive agents in titled workspaces are mirrored to that format. Untitled workspaces are left alone until they receive a title.
- **Default prefix (`#1`, `#2`, …):** Assigned across active interactive agents in the workspace and stored in agent metadata (`workspace-titles.ordinal`). Archived and background agents are neither counted nor renamed, so archived sessions keep their historical title and freed ordinals can be reused by later active agents.
- **Manual agent renames:** Renaming an agent directly in the Paseo UI holds until the workspace topic or that agent's `agentPrefix` changes, `set_titles` updates it, or the plugin reloads or daemon restarts.
- **Tool `set_titles({ workspace?, agentPrefix? })`:**
  - `workspace`: sets the concise workspace topic (without any project prefix) and mirrors all active agents in it.
  - `agentPrefix`: sets a custom role prefix (`workspace-titles.prefix`) for the calling agent; `null` or `""` resets back to `#N`.
  - `{}` (no arguments): returns the current workspace topic (and saved prefixed title when a project prefix is active), agent title, and agent prefix.
  - Standalone (workspace-less) agents: a non-empty `agentPrefix` sets the agent title directly; `workspace` or an empty `agentPrefix` returns an error.
  - Workspace topic changes go through the shared [Paseo plugin runtime](https://github.com/hypnotox/paseo-plugin-core). If planning fails, another plugin vetoes the topic, or the workspace changes during planning, `set_titles` returns an error before writing the topic or requested agent prefix. Inspection and prefix-only updates work independently.
  - Auto-approved for structured Paseo MCP requests, native `omp` tool questions, and legacy Claude Code, Antigravity, and Codex permission prompts.
- **Project key prefixes:** When [paseo-better-projects](https://github.com/hypnotox/paseo-better-projects) records a workspace prefix in `paseo-better-projects.workspacePrefix` metadata, agent titles mirror `<prefix> - <topic>` without the project key, session guidance and `set_titles({})` present the clean topic, and `set_titles({ workspace })` preserves the active prefix in one `setTitle` write (stripping any redundant leading prefix).
- **Session guidance:** Appended only on interactive, non-background sessions whose provider delivers plugin tools. Tells agents to update `workspace` only on meaningful topical or goal shifts and never for phase changes or progress prefixes.
- **Continuity handoffs:** When [paseo-continuity](https://github.com/hypnotox/paseo-continuity) is installed, handoff successors inherit `workspace-titles.prefix` (and active `workspace-titles.ordinal`) on creation, avoiding `#1` -> `#2` flicker while the predecessor retires. If a predecessor is reopened by new human input, the successor keeps its slot and the reopened predecessor receives its own ordinal.
- **CLI targeting:** Agent renames invoke `PASEO_CLI` (defaulting to `paseo`), forward `PASEO_HOME` via `--home` when set, and strip `PASEO_HOST` and `PASEO_PASSWORD` from the child environment so renames stay on the local daemon.

## How it works

- **Entry point ([index.server.ts](index.server.ts)):** Hooks `agent.create.before` (Continuity handoff inheritance), `agent.open.before` (`set_titles` tool and guidance when `capabilities.tools` is enabled), `agent.permission.before` (auto-approval), and lifecycle hooks (`agent.create.after`, `agent.turn.before`, `agent.archive.after`, `workspace.create.after`, `workspace.archive.after`) to start feeds and drop archived entities promptly.
- **Pure planning ([server/titles.ts](server/titles.ts)):** `TitleRegistry` tracks active non-background workspaces and interactive agents, parses metadata keys, resolves Continuity predecessor/successor slots, assigns stable active ordinals, and computes minimal idempotent sync plans.
- **Topic planning ([server/topic.ts](server/topic.ts))** runs in the shared worker. The `workspace.title.set` operation receives the proposed topic and active project prefix. The worker uses the Better Projects contract’s `readTopicInput` to strip at most one matching prefix, then composes the title to save. The coordinator calls `invokeOperation` with the shared `SET_WORKSPACE_TITLE` descriptor to validate the result before writing.
- **Feeds & coordination ([server/feeds.ts](server/feeds.ts), [server/coordinator.ts](server/coordinator.ts)):** Uses `WorkspaceFeed` from `paseo-plugin-core/workspaces` alongside a paged live agent feed (with mid-paging archive invalidation), waits for both snapshots before initial reconciliation, batches dual `workspace` + `agentPrefix` writes into a single rename, coalesces transitional key-change updates, serializes per-workspace sync passes, and tracks settled titles to avoid truncated-echo loops and preserve manual UI renames.
- **Approvals ([server/permissions.ts](server/permissions.ts)):** Re-exports `compatibleToolApproval` from `paseo-plugin-core/permissions`, which `index.server.ts` applies to `set_titles` (giving explicit MCP identity precedence over legacy provider prompt shapes).
- **Agent rename adapter ([server/agent-rename.ts](server/agent-rename.ts)):** Invokes `paseo agent update <id> --name=<title>` via Paseo's `execCommand`.

## Development

```bash
npm ci
npm run check
```

Requires Node.js 22.18 or newer. See [AGENTS.md](AGENTS.md) for repository layout and contributor rules.

After changing the worker feature or its dependencies, run `npm run bundle` and commit the generated `server/core.mjs`. The check above verifies that the bundle is current and runs the worker in a temporary home using loopback.

## Releases

Workspace Titles has its own version, independent of the bundled core. While the plugin is below 1.0, bump the minor version for features and the patch version for fixes. Use `npm version minor --no-git-tag-version --ignore-scripts` or the corresponding `patch` command, run `npm run check`, and commit just the package and lockfile version changes.

Create an annotated `vX.Y.Z` tag on that commit with the release notes in its message. Pushing the tag publishes a [GitHub release](https://github.com/hypnotox/paseo-workspace-titles/releases) after CI passes and the tag matches both files.

## License

AGPL-3.0-only, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
