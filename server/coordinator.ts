import { type AgentToolResult, defineAgentTool } from "@getpaseo/plugin/server";
import { errorMessage } from "paseo-plugin-core";
import {
  readWorkspaceTopic,
  WORKSPACE_PREFIX_SEPARATOR,
} from "paseo-plugin-core/contracts/better-projects";
import { predecessorOf } from "paseo-plugin-core/contracts/continuity";
import { SET_WORKSPACE_TITLE } from "paseo-plugin-core/contracts/workspace-titles";
import { type Adapter, invokeOperation } from "paseo-plugin-core/runtime";
import { z } from "zod";
import type { AgentRenamer } from "./agent-rename.js";
import { createAgentFeed, createWorkspaceFeed, type Feed } from "./feeds.js";
import { SET_TITLES_TOOL_DESCRIPTION, SET_TITLES_TOOL_NAME } from "./guidance.js";
import type { JsonValue, PaseoApi } from "./paseo-types.js";
import {
  normalizeTitle,
  ORDINAL_METADATA_KEY,
  PREFIX_METADATA_KEY,
  readAgentTitleMeta,
  TitleRegistry,
} from "./titles.js";

interface SetTitlesInput {
  readonly workspace?: string | undefined;
  readonly agentPrefix?: string | null | undefined;
}

interface SetTitlesCaller {
  readonly id: string;
  readonly workspaceId: string | null;
}

interface HandoffCreateRequest {
  readonly metadata?: Record<string, JsonValue> | undefined;
  readonly workspaceId: string | null;
}

interface CallerState {
  readonly agentTitle: string | null;
  readonly prefix: string | null;
  readonly ordinal: number | null;
  readonly workspaceId: string | null;
  readonly workspaceTitle: string | null;
  readonly rawWorkspaceTitle: string | null;
  readonly storedWorkspacePrefix: string | null;
  readonly projectPrefix: string | null;
}

export interface WorkspaceGuidanceState {
  readonly workspaceTitle: string | null;
  readonly projectPrefix: string | null;
}

export interface TitleCoordinatorOptions {
  /** Coalesce window for transitional prefix mismatches during non-atomic key changes (default 150ms). */
  readonly prefixCoalesceMs?: number;
}

const DEFAULT_PREFIX_COALESCE_MS = 150;

interface WorkspaceSyncReport {
  readonly renamedAgentIds: string[];
  readonly errors: Array<{ agentId: string; message: string }>;
}

/**
 * Coordinates workspace/agent subscriptions, serialized per-workspace title
 * mirroring, Continuity handoff metadata inheritance, and the `set_titles` tool.
 */
export class TitleCoordinator {
  readonly #registry = new TitleRegistry();
  readonly #renameAgent: AgentRenamer;
  readonly #adapter: Pick<Adapter, "invoke">;
  readonly #report: (error: unknown) => void;
  readonly #agentFeed: Feed;
  readonly #workspaceFeed: Feed;
  readonly #inFlight = new Map<string, Promise<WorkspaceSyncReport>>();
  readonly #dirty = new Set<string>();
  readonly #suppressed = new Map<string, number>();
  readonly #deferredSync = new Set<string>();
  /**
   * Last converged or written `desiredTitle` per agent; prevents rename loops
   * on truncated echoes and preserves manual UI agent renames until topic/prefix
   * changes or an explicit `set_titles` write commits.
   */
  readonly #settledTitle = new Map<string, string>();
  /**
   * Predecessors that explicitly invoked `set_titles` while a handoff successor
   * was still active, so they participate independently in workspace sync.
   */
  readonly #reopenedPredecessors = new Set<string>();
  readonly #coalesceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #prefixCoalesceMs: number;
  #paseo: PaseoApi | undefined;
  #starting: Promise<void> | undefined;
  #workspaceFeedReady = false;
  #agentFeedReady = false;
  #stopped = false;

  get #ready(): boolean {
    return this.#workspaceFeedReady && this.#agentFeedReady;
  }

  constructor(
    renameAgent: AgentRenamer,
    report: (error: unknown) => void,
    adapter: Pick<Adapter, "invoke">,
    options?: TitleCoordinatorOptions,
  ) {
    this.#renameAgent = renameAgent;
    this.#adapter = adapter;
    this.#report = report;
    this.#prefixCoalesceMs = options?.prefixCoalesceMs ?? DEFAULT_PREFIX_COALESCE_MS;
    this.#workspaceFeed = createWorkspaceFeed(
      (update) => {
        if (update.kind === "remove") {
          this.#clearCoalesce(update.id);
          this.#registry.removeWorkspace(update.id);
          return;
        }
        const previousRawTitle = this.#registry.getWorkspace(update.workspace.id)?.rawTitle ?? null;
        const affected = this.#registry.upsertWorkspace(update.workspace);
        if (!this.#registry.getWorkspace(update.workspace.id)) {
          this.#clearCoalesce(update.workspace.id);
        }
        if (this.#ready && affected !== null) {
          this.#onWorkspaceChanged(affected, previousRawTitle);
        }
      },
      {
        reset: () => {
          this.#workspaceFeedReady = false;
          for (const timer of this.#coalesceTimers.values()) clearTimeout(timer);
          this.#coalesceTimers.clear();
          this.#registry.clearWorkspaces();
        },
        publish: () => {
          this.#workspaceFeedReady = true;
          if (this.#ready && !this.#stopped) {
            for (const workspaceId of this.#registry.workspaceIds()) {
              this.#queueOrSync(workspaceId);
            }
          }
        },
        disconnect: (error) => {
          this.#workspaceFeedReady = false;
          this.#report(error);
        },
        report,
      },
    );
    this.#agentFeed = createAgentFeed((update) => {
      if (update.kind === "remove") {
        this.#dropAgent(update.agentId, false);
        return;
      }
      if (update.agent.archivedAt !== null && update.agent.archivedAt !== undefined) {
        this.#settledTitle.delete(update.agent.id);
        this.#reopenedPredecessors.delete(update.agent.id);
      }
      const affected = this.#registry.upsertAgent(update.agent);
      if (this.#ready && affected !== null) {
        this.#queueOrSync(affected);
      }
    });
  }

  /**
   * Starts both daemon feeds once and reconciles active workspaces once both
   * initial snapshots have completed. Concurrent callers share one start promise.
   */
  start(paseo: PaseoApi): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    this.#paseo = paseo;
    if (this.#ready) return Promise.resolve();
    if (this.#starting !== undefined) return this.#starting;
    const tasks: Array<Promise<void>> = [];
    if (!this.#workspaceFeedReady) {
      tasks.push(this.#workspaceFeed.start(paseo));
    }
    if (!this.#agentFeedReady) {
      tasks.push(
        this.#agentFeed.start(paseo).then(() => {
          if (!this.#stopped) this.#agentFeedReady = true;
        }),
      );
    }
    const starting = Promise.all(tasks)
      .then(() => {
        if (this.#stopped || !this.#ready) return;
        for (const workspaceId of this.#registry.workspaceIds()) {
          this.#queueOrSync(workspaceId);
        }
      })
      .finally(() => {
        if (this.#starting === starting) this.#starting = undefined;
      });
    this.#starting = starting;
    return starting;
  }

  stop(): void {
    this.#stopped = true;
    this.#workspaceFeedReady = false;
    this.#agentFeedReady = false;
    this.#paseo = undefined;
    this.#dirty.clear();
    this.#suppressed.clear();
    this.#deferredSync.clear();
    this.#settledTitle.clear();
    this.#reopenedPredecessors.clear();
    for (const timer of this.#coalesceTimers.values()) clearTimeout(timer);
    this.#coalesceTimers.clear();
    this.#agentFeed.stop();
    this.#workspaceFeed.stop();
  }

  onAgentArchived(agentId: string): void {
    this.#dropAgent(agentId, true);
  }

  onWorkspaceArchived(workspaceId: string): void {
    this.#clearCoalesce(workspaceId);
    this.#workspaceFeed.invalidate(workspaceId);
    this.#registry.removeWorkspace(workspaceId);
  }

  /**
   * Copies `workspace-titles.prefix` (and active `workspace-titles.ordinal`)
   * from a Continuity handoff predecessor onto the successor's initial metadata.
   */
  async inheritHandoffMetadata(
    request: HandoffCreateRequest,
    paseo: PaseoApi,
  ): Promise<Record<string, JsonValue> | undefined> {
    const metadata = request.metadata ?? {};
    const predecessorId = predecessorOf({ metadata });
    if (predecessorId === null) return undefined;

    const wantPrefix = !Object.hasOwn(metadata, PREFIX_METADATA_KEY);
    const wantOrdinal =
      request.workspaceId !== null && !Object.hasOwn(metadata, ORDINAL_METADATA_KEY);

    const predecessor = await this.#resolvePredecessor(predecessorId, paseo);
    if (!predecessor || predecessor.background || predecessor.workspaceId !== request.workspaceId) {
      return undefined;
    }

    this.#reopenedPredecessors.delete(predecessorId);
    if (!wantPrefix && !wantOrdinal) return undefined;

    const patch: Record<string, JsonValue> = {};
    if (wantPrefix && predecessor.prefix !== null) {
      patch[PREFIX_METADATA_KEY] = predecessor.prefix;
    }
    if (wantOrdinal && !predecessor.archived && predecessor.ordinal !== null) {
      patch[ORDINAL_METADATA_KEY] = predecessor.ordinal;
    }
    if (Object.keys(patch).length === 0) return undefined;
    return { ...metadata, ...patch };
  }

  /** Resolves the current workspace topic and active project prefix for session-open guidance. */
  async currentWorkspaceState(
    workspaceId: string,
    paseo: PaseoApi,
  ): Promise<WorkspaceGuidanceState> {
    const cached = this.#registry.getWorkspace(workspaceId);
    if (cached !== undefined) {
      return { workspaceTitle: cached.title, projectPrefix: cached.projectPrefix };
    }
    try {
      const ws = await paseo.workspaces.ref(workspaceId).refresh();
      if (!ws) return { workspaceTitle: null, projectPrefix: null };
      this.#registry.upsertWorkspace(ws);
      const view = readWorkspaceTopic(ws);
      return { workspaceTitle: view.topic, projectPrefix: view.activePrefix };
    } catch (error) {
      this.#report(error);
      return { workspaceTitle: null, projectPrefix: null };
    }
  }

  /** Waits for all in-flight workspace sync passes to settle (primarily for tests). */
  async flush(): Promise<void> {
    while (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight.values()]);
    }
  }

  #dropAgent(agentId: string, invalidateFeed: boolean): void {
    this.#settledTitle.delete(agentId);
    this.#reopenedPredecessors.delete(agentId);
    if (invalidateFeed) this.#agentFeed.invalidate(agentId);
    const affected = this.#registry.removeAgent(agentId);
    if (this.#ready && affected !== null) {
      this.#queueOrSync(affected);
    }
  }

  #clearCoalesce(workspaceId: string): void {
    const timer = this.#coalesceTimers.get(workspaceId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#coalesceTimers.delete(workspaceId);
    }
  }

  #onWorkspaceChanged(workspaceId: string, previousRawTitle: string | null): void {
    if ((this.#suppressed.get(workspaceId) ?? 0) > 0) {
      this.#deferredSync.add(workspaceId);
      return;
    }
    const ws = this.#registry.getWorkspace(workspaceId);
    // When Better Projects applies or changes a project key, setTitle arrives slightly before setMetadata.
    // Coalesce both transitions (OLD -> NEW where storedPrefix doesn't match rawTitle, and null -> KEY
    // where rawTitle grew a leading "<KEY> - " ahead of previousRawTitle) so agents never bounce.
    const isKeyChangeGap =
      ws !== undefined &&
      ws.rawTitle !== null &&
      ws.storedPrefix !== null &&
      ws.projectPrefix === null;
    const isFirstKeyGap =
      ws !== undefined &&
      ws.rawTitle !== null &&
      ws.storedPrefix === null &&
      previousRawTitle !== null &&
      ws.rawTitle.length > previousRawTitle.length + WORKSPACE_PREFIX_SEPARATOR.length &&
      ws.rawTitle.endsWith(`${WORKSPACE_PREFIX_SEPARATOR}${previousRawTitle}`);
    if ((isKeyChangeGap || isFirstKeyGap) && this.#prefixCoalesceMs > 0) {
      this.#clearCoalesce(workspaceId);
      const timer = setTimeout(() => {
        this.#coalesceTimers.delete(workspaceId);
        if (this.#ready && !this.#stopped) {
          this.#queueOrSync(workspaceId);
        }
      }, this.#prefixCoalesceMs);
      this.#coalesceTimers.set(workspaceId, timer);
      return;
    }
    this.#clearCoalesce(workspaceId);
    this.#queueOrSync(workspaceId);
  }

  #queueOrSync(workspaceId: string): void {
    if (this.#coalesceTimers.has(workspaceId)) return;
    if ((this.#suppressed.get(workspaceId) ?? 0) > 0) {
      this.#deferredSync.add(workspaceId);
      return;
    }
    this.#scheduleSync(workspaceId);
  }

  #beginSuppress(workspaceId: string): void {
    this.#suppressed.set(workspaceId, (this.#suppressed.get(workspaceId) ?? 0) + 1);
  }

  #endSuppress(workspaceId: string, flushDeferred: boolean): void {
    const remaining = (this.#suppressed.get(workspaceId) ?? 1) - 1;
    if (remaining > 0) {
      this.#suppressed.set(workspaceId, remaining);
      return;
    }
    this.#suppressed.delete(workspaceId);
    const hadDeferred = this.#deferredSync.delete(workspaceId);
    if (flushDeferred && hadDeferred && this.#ready && !this.#stopped) {
      this.#scheduleSync(workspaceId);
    }
  }

  async #resolvePredecessor(
    predecessorId: string,
    paseo: PaseoApi,
  ): Promise<{
    readonly workspaceId: string | null;
    readonly background: boolean;
    readonly archived: boolean;
    readonly prefix: string | null;
    readonly ordinal: number | null;
  } | null> {
    const cached = this.#registry.getAgent(predecessorId);
    if (cached !== undefined) {
      return {
        workspaceId: cached.workspaceId,
        background: cached.background,
        archived: cached.archived,
        prefix: cached.prefix,
        ordinal: cached.ordinal,
      };
    }
    try {
      const snap = await paseo.agents.ref(predecessorId).refresh();
      const agent = snap?.agent;
      if (!agent) return null;
      const meta = readAgentTitleMeta(agent.metadata);
      return {
        workspaceId: agent.workspaceId ?? null,
        background: agent.background === true,
        archived: agent.archivedAt !== null && agent.archivedAt !== undefined,
        prefix: meta.prefix,
        ordinal: meta.ordinal,
      };
    } catch (error) {
      this.#report(error);
      return null;
    }
  }

  #scheduleSync(workspaceId: string): void {
    void this.#syncWorkspace(workspaceId).catch(this.#report);
  }

  #syncWorkspace(workspaceId: string): Promise<WorkspaceSyncReport> {
    const existing = this.#inFlight.get(workspaceId);
    if (existing !== undefined) {
      this.#dirty.add(workspaceId);
      return existing;
    }
    const run = this.#runSyncLoop(workspaceId);
    this.#inFlight.set(workspaceId, run);
    return run;
  }

  async #runSyncLoop(workspaceId: string): Promise<WorkspaceSyncReport> {
    const renamed = new Set<string>();
    const errorsByAgent = new Map<string, string>();
    const failedTargets = new Map<string, string>();

    // Yield one microtask so `#inFlight.set(workspaceId, run)` completes before any
    // SDK or rename call can synchronously re-enter `#scheduleSync`.
    await Promise.resolve();

    try {
      do {
        this.#dirty.delete(workspaceId);
        const paseo = this.#paseo;
        if (!paseo || this.#stopped || this.#coalesceTimers.has(workspaceId)) break;

        const { actions, converged } = this.#registry.planWorkspaceSync(
          workspaceId,
          this.#reopenedPredecessors,
        );
        for (const entry of converged) {
          this.#settledTitle.set(entry.agentId, entry.title);
        }
        if (actions.length === 0) break;

        for (const action of actions) {
          if (this.#stopped) break;
          const needsRename =
            action.writeTitle && this.#settledTitle.get(action.agentId) !== action.desiredTitle;
          if (!action.writeOrdinal && !needsRename) continue;

          const targetKey = `${action.ordinal}\0${action.desiredTitle}`;
          if (failedTargets.get(action.agentId) === targetKey) continue;

          const previousSettled = this.#settledTitle.get(action.agentId);
          try {
            if (action.writeOrdinal) {
              const patch: Record<string, JsonValue> = {
                [ORDINAL_METADATA_KEY]: action.ordinal,
              };
              await paseo.agents.ref(action.agentId).setMetadata(patch);
              this.#registry.recordAgentWrite(action.agentId, { ordinal: action.ordinal });
            }
            if (needsRename) {
              this.#settledTitle.set(action.agentId, action.desiredTitle);
              await this.#renameAgent(action.agentId, action.desiredTitle);
              this.#registry.recordAgentWrite(action.agentId, { title: action.desiredTitle });
              renamed.add(action.agentId);
            }
            failedTargets.delete(action.agentId);
            errorsByAgent.delete(action.agentId);
          } catch (error) {
            if (needsRename) {
              if (previousSettled === undefined) this.#settledTitle.delete(action.agentId);
              else this.#settledTitle.set(action.agentId, previousSettled);
            }
            this.#report(error);
            failedTargets.set(action.agentId, targetKey);
            errorsByAgent.set(action.agentId, errorMessage(error));
          }
        }
      } while (this.#dirty.has(workspaceId) && !this.#stopped);
    } finally {
      this.#inFlight.delete(workspaceId);
    }

    return {
      renamedAgentIds: [...renamed],
      errors: [...errorsByAgent.entries()].map(([agentId, message]) => ({ agentId, message })),
    };
  }

  async #refreshCaller(caller: SetTitlesCaller, paseo: PaseoApi): Promise<CallerState> {
    let workspaceId = caller.workspaceId;
    const agentSnap = await paseo.agents.ref(caller.id).refresh();
    if (agentSnap?.agent) {
      this.#registry.upsertAgent(agentSnap.agent);
      workspaceId = agentSnap.agent.workspaceId ?? workspaceId;
    }
    let workspaceTitle: string | null = null;
    let rawWorkspaceTitle: string | null = null;
    let storedWorkspacePrefix: string | null = null;
    let projectPrefix: string | null = null;
    if (workspaceId !== null) {
      const wsSnap = await paseo.workspaces.ref(workspaceId).refresh();
      if (wsSnap) {
        this.#registry.upsertWorkspace(wsSnap);
        const view = readWorkspaceTopic(wsSnap);
        workspaceTitle = view.topic;
        rawWorkspaceTitle = view.rawTitle;
        storedWorkspacePrefix = view.storedPrefix;
        projectPrefix = view.activePrefix;
      } else {
        const cached = this.#registry.getWorkspace(workspaceId);
        workspaceTitle = cached?.title ?? null;
        rawWorkspaceTitle = cached?.rawTitle ?? null;
        storedWorkspacePrefix = cached?.storedPrefix ?? null;
        projectPrefix = cached?.projectPrefix ?? null;
      }
    }
    const trackedAgent = this.#registry.getAgent(caller.id);
    const meta = agentSnap?.agent ? readAgentTitleMeta(agentSnap.agent.metadata) : null;
    return {
      agentTitle: trackedAgent?.title ?? normalizeTitle(agentSnap?.agent.title),
      prefix: trackedAgent?.prefix ?? meta?.prefix ?? null,
      ordinal: trackedAgent?.ordinal ?? meta?.ordinal ?? null,
      workspaceId,
      workspaceTitle,
      rawWorkspaceTitle,
      storedWorkspacePrefix,
      projectPrefix,
    };
  }

  /** Implements the `set_titles` tool contract. */
  async handleSetTitles(
    input: SetTitlesInput,
    caller: SetTitlesCaller,
    paseo: PaseoApi,
    signal?: AbortSignal,
  ): Promise<AgentToolResult> {
    const wantsWorkspace = input.workspace !== undefined;
    const wantsPrefix = input.agentPrefix !== undefined;

    const nextWorkspace = wantsWorkspace ? normalizeTitle(input.workspace) : null;
    if (wantsWorkspace && nextWorkspace === null) {
      return { isError: true, text: "workspace title must not be empty." };
    }
    const nextPrefix = wantsPrefix ? normalizeTitle(input.agentPrefix) : null;

    let state: CallerState;
    try {
      signal?.throwIfAborted();
      await this.start(paseo);
      state = await this.#refreshCaller(caller, paseo);
      signal?.throwIfAborted();
    } catch (error) {
      return { isError: true, text: errorMessage(error) };
    }

    // Read-only inspection when called with no arguments.
    if (!wantsWorkspace && !wantsPrefix) {
      if (state.workspaceId === null) {
        return {
          text: `Standalone agent (no workspace).\nAgent: "${state.agentTitle ?? "(untitled)"}"`,
        };
      }
      const prefixDesc =
        state.prefix !== null
          ? `"${state.prefix}" (custom)`
          : state.ordinal !== null
            ? `#${state.ordinal} (default)`
            : "(default #N, unassigned)";
      const workspaceLine =
        state.workspaceTitle !== null
          ? state.projectPrefix !== null && state.rawWorkspaceTitle !== null
            ? `Workspace: "${state.workspaceTitle}" (displayed as "${state.rawWorkspaceTitle}")`
            : `Workspace: "${state.workspaceTitle}"`
          : state.projectPrefix !== null
            ? `Workspace: (untitled) (project prefix "${state.projectPrefix} - " applies once titled)`
            : "Workspace: (untitled)";
      return {
        text: [
          workspaceLine,
          `Agent: "${state.agentTitle ?? "(untitled)"}"`,
          `Agent prefix: ${prefixDesc}`,
        ].join("\n"),
      };
    }

    // Standalone agent (no workspace).
    if (state.workspaceId === null) {
      if (wantsWorkspace) {
        return { isError: true, text: "This agent has no workspace to rename." };
      }
      if (nextPrefix === null) {
        return {
          isError: true,
          text: "This agent has no workspace; pass a non-empty agentPrefix to set its title directly.",
        };
      }
      try {
        await paseo.agents.ref(caller.id).setMetadata({ [PREFIX_METADATA_KEY]: nextPrefix });
        await this.#renameAgent(caller.id, nextPrefix);
        this.#settledTitle.set(caller.id, nextPrefix);
        this.#registry.recordAgentWrite(caller.id, { prefix: nextPrefix, title: nextPrefix });
        return { text: `Updated standalone agent title to "${nextPrefix}".` };
      } catch (error) {
        return { isError: true, text: errorMessage(error) };
      }
    }

    const workspaceId = state.workspaceId;
    // A runtime error or a veto must leave the requested agent prefix untouched too.
    let savedTitle: string | undefined;
    if (nextWorkspace !== null) {
      try {
        const planned = await invokeOperation(
          this.#adapter,
          paseo,
          SET_WORKSPACE_TITLE,
          {
            topic: nextWorkspace,
            prefix: state.projectPrefix,
          },
          signal,
        );
        // A slow guard can outlive a project key change, a manual edit, or an archive.
        signal?.throwIfAborted();
        const [workspace, callerSnapshot] = await Promise.all([
          paseo.workspaces.ref(workspaceId).refresh(),
          paseo.agents.ref(caller.id).refresh(),
        ]);
        signal?.throwIfAborted();
        const live = this.#registry.getWorkspace(workspaceId);
        if (
          this.#stopped ||
          live?.rawTitle !== state.rawWorkspaceTitle ||
          live.storedPrefix !== state.storedWorkspacePrefix ||
          !workspace ||
          !callerSnapshot?.agent ||
          !this.#registry.matchesTitleTarget(
            workspace,
            callerSnapshot.agent,
            wantsPrefix ? state.prefix : undefined,
          )
        ) {
          throw new Error(
            "The workspace or calling agent changed while planning. Check the current titles and retry.",
          );
        }
        savedTitle = planned;
      } catch (error) {
        return { isError: true, text: errorMessage(error) };
      }
    }

    // Batch metadata + workspace title writes before running one workspace sync, so
    // passing both `workspace` and `agentPrefix` never triggers an intermediate rename.
    let wrotePrefix = false;
    let failed = false;
    if (wantsWorkspace) this.#clearCoalesce(workspaceId);
    this.#beginSuppress(workspaceId);
    try {
      if (wantsPrefix) {
        await paseo.agents.ref(caller.id).setMetadata({ [PREFIX_METADATA_KEY]: nextPrefix });
        wrotePrefix = true;
        this.#registry.recordAgentWrite(caller.id, { prefix: nextPrefix });
        this.#settledTitle.delete(caller.id);
      }
      if (savedTitle !== undefined) {
        const beforeWrite = this.#registry.getWorkspace(workspaceId);
        await paseo.workspaces.ref(workspaceId).setTitle(savedTitle);
        // Only record optimistically if no live daemon echo or archive already superseded this workspace.
        if (this.#registry.getWorkspace(workspaceId) === beforeWrite) {
          this.#registry.recordWorkspaceTitle(workspaceId, savedTitle, state.storedWorkspacePrefix);
        }
        for (const agent of this.#registry.activeAgentsInWorkspace(workspaceId)) {
          this.#settledTitle.delete(agent.id);
        }
      }
      this.#reopenedPredecessors.add(caller.id);
    } catch (error) {
      failed = true;
      if (wrotePrefix) {
        this.#reopenedPredecessors.add(caller.id);
        this.#deferredSync.add(workspaceId);
        const prefixEffect =
          nextPrefix !== null
            ? `Saved agentPrefix "${nextPrefix}"`
            : "Cleared agentPrefix back to default #N";
        return {
          isError: true,
          text: `${prefixEffect}, but updating workspace title failed: ${errorMessage(error)}`,
        };
      }
      return { isError: true, text: errorMessage(error) };
    } finally {
      this.#endSuppress(workspaceId, failed);
    }

    const trackedWorkspace = this.#registry.getWorkspace(workspaceId);
    const workspaceTitle = trackedWorkspace?.title ?? null;
    if (workspaceTitle === null) {
      const prefixMsg =
        nextPrefix !== null
          ? `Saved agentPrefix "${nextPrefix}"`
          : "Cleared agentPrefix back to default #N";
      return {
        text: `${prefixMsg}. Workspace has no title yet; this agent will rename automatically once a workspace title is set (or pass \`workspace\` now).`,
      };
    }

    const report = await this.#syncWorkspace(workspaceId);
    const updatedSelf = this.#registry.getAgent(caller.id);
    const selfError = report.errors.find((entry) => entry.agentId === caller.id);
    if (selfError) {
      const savedPrefixNote = wrotePrefix
        ? nextPrefix !== null
          ? ` Saved agentPrefix "${nextPrefix}",`
          : " Cleared agentPrefix back to default #N,"
        : "";
      return {
        isError: true,
        text: `Workspace is "${workspaceTitle}".${savedPrefixNote} Renaming this agent failed: ${selfError.message}`,
      };
    }

    const workspaceLine =
      trackedWorkspace !== undefined &&
      trackedWorkspace.projectPrefix !== null &&
      trackedWorkspace.rawTitle !== null
        ? `Workspace: "${workspaceTitle}" (saved as "${trackedWorkspace.rawTitle}")`
        : `Workspace: "${workspaceTitle}"`;
    const lines = [
      workspaceLine,
      `Agent: "${updatedSelf?.title ?? state.agentTitle ?? "(untitled)"}"`,
    ];
    const otherRenamed = report.renamedAgentIds.filter((id) => id !== caller.id).length;
    if (otherRenamed > 0) {
      lines.push(
        `Also mirrored ${otherRenamed} other active ${otherRenamed === 1 ? "agent" : "agents"} in this workspace.`,
      );
    }
    if (report.errors.length > 0) {
      lines.push(
        `Warning: failed to mirror ${report.errors.length} other ${report.errors.length === 1 ? "agent" : "agents"}: ${report.errors.map((e) => e.message).join("; ")}`,
      );
    }
    return { text: lines.join("\n") };
  }
}

const setTitlesSchema = z.object({
  workspace: z
    .string()
    .optional()
    .describe(
      "New concise workspace topic title (about 3–7 words, topic only without any project prefix). Omit to leave unchanged.",
    ),
  agentPrefix: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Short role prefix (1–2 words) in a workspace, null / empty string to reset to #N, or the full concise title for a standalone agent without a workspace. Omit to leave unchanged.",
    ),
});

export function createSetTitlesTool(coordinator: TitleCoordinator) {
  return defineAgentTool({
    name: SET_TITLES_TOOL_NAME,
    title: "Set session titles",
    description: SET_TITLES_TOOL_DESCRIPTION,
    input: setTitlesSchema,
    execute(input, context) {
      return coordinator.handleSetTitles(
        input,
        { id: context.agent.id, workspaceId: context.agent.workspaceId },
        context.paseo,
        context.signal,
      );
    },
  });
}
