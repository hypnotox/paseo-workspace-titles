# Agent guide

`paseo-workspace-titles` is a server-only Paseo plugin that mirrors active interactive agent titles in each workspace to `<prefix> - <workspace>` and exposes `set_titles` for agents to update the workspace topic or role prefix. The repository root is the plugin, which Paseo compiles directly. User-facing behavior is in [README.md](README.md).

## Layout

- `paseo-plugin.json`: plugin manifest (`id: "hypnotox-workspace-titles"`, `requirements.paseo: ">=0.21.6"`, Git-install `build` step).
- `index.server.ts`: daemon entry wiring hooks (`agent.create.before`, `agent.open.before`, `agent.permission.before`, and agent/workspace lifecycle hooks).
- `server/titles.ts`: `TitleRegistry` pure state model and reconciliation planner (`workspace-titles.prefix`, `workspace-titles.ordinal`, Continuity handoff slot resolution, and clean topic extraction via `paseo-plugin-core`).
- `server/coordinator.ts` owns the `set_titles` tool, writes approved topics to Paseo, and coordinates feed lifecycle, per-workspace sync, transitional key changes, settled titles and Continuity handoffs.
- `server/topic.ts` owns the shared runtime operation `workspace.title.set`. Run `npm run bundle` after changing the feature or its dependencies and commit the generated `server/core.mjs`.
- `server/feeds.ts`: agent `PagedFeed` plus `WorkspaceFeed` from `paseo-plugin-core/workspaces` with mid-paging archive invalidation.
- `server/agent-rename.ts`: `paseo agent update` CLI adapter via `@getpaseo/plugin/server`'s `execCommand`, with `PASEO_CLI`/`PASEO_HOME` support and local-daemon env hygiene.
- `server/guidance.ts`: compact system-prompt guidance appended on interactive tool-capable session opens.
- `server/permissions.ts`: re-exports `compatibleToolApproval` from `paseo-plugin-core/permissions`.
- `server/paseo-types.ts`: server SDK types derived through `@getpaseo/plugin/server` and `paseo-plugin-core/sdk`.
- `tests/`: Vitest suites for planning, coordination, Continuity handoffs, entrypoint hooks (`tests/titles.test.ts`), and real subprocess CLI adapter behavior (`tests/agent-rename.test.ts`).

## Repository rules

- Keep the Paseo plugin ID `hypnotox-workspace-titles`, metadata keys (`workspace-titles.prefix`, `workspace-titles.ordinal`), and `set_titles` tool contract stable so running workspaces and sessions upgrade cleanly.
- Server code must run under Node's type stripping (`erasableSyntaxOnly`; no enums or parameter properties). Keep `.js` relative import specifiers in `index.server.ts` and `server/` so Paseo's bundler, `tsc`, and `vitest` all resolve them.
- Plugin code (`index.server.ts`, `server/`) must not import `@getpaseo/client` or `@getpaseo/protocol`, not even types; derive needed types from `@getpaseo/plugin/server` and `paseo-plugin-core/sdk`.
- Probe Paseo behavior only with a throwaway daemon home or throwaway agents; never install, reload, or reconfigure the user's live plugin or daemon without approval.
- Never commit machine-specific absolute paths, credentials, or local run logs. Docs describe how the plugin and Paseo behave in general.
- Use Conventional Commits with one concern per commit, through ordinary `git commit` with the existing Git identity and signing configuration; never add attribution trailers (`Co-Authored-By`, etc.).

## Paseo constraints behind the design

- `@getpaseo/client` does not expose `updateAgent` on `PaseoAgentHandle` (only `PaseoWorkspaceHandle.setTitle`), so `server/agent-rename.ts` calls `paseo agent update <id> --name=<title>` via `execCommand`, stripping `PASEO_HOST` and `PASEO_PASSWORD` so local daemon renames cannot drift to a remote host.
- Only hooks and tools receive `paseo`, so feeds start lazily on the first open/lifecycle hook (or `set_titles` call) and wait for both workspace and agent initial snapshots before initial reconciliation. `agent.create.before` and `agent.permission.before` do not start feeds.
- `paseo-continuity` creates handoff successors with `title: origin.title` and `paseo-continuity.predecessor` before retiring the predecessor, and intentionally reopens the predecessor if new human input arrives. Inheriting prefix/ordinal in `agent.create.before` keeps turn-1 guidance accurate and prevents flicker, while `TitleRegistry` stops suppressing a predecessor as soon as `lastUserMessageAt > successor.createdAt` or the predecessor calls `set_titles`.
- Recording settled titles on both converged observations and local renames keeps truncated title echoes from looping and preserves manual UI agent renames until the workspace topic or that agent's prefix changes, `set_titles` commits an update, or the plugin reloads or daemon restarts.

## Commands and gates

- Run `npm ci` with Node 22.18 or newer. Keep [paseo-plugin-core](https://github.com/hypnotox/paseo-plugin-core) and `.github/workflows/ci.yml` pinned to the same commit. Commit `package-lock.json` with dependency changes.
- `npm run check`: formatting, lint, types, dead code, and tests; CI runs the same. `npm run format` applies formatting and import order. Use `npx vitest run <file>` for targeted runs.
- When changing production dependencies or `paseo-plugin.json`, also verify `npm ci --omit=dev --ignore-scripts` in a disposable copy.

Before committing, review the full diff, then run `npm run check`.
