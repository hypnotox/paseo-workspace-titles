import {
  normalizeWorkspaceText,
  readWorkspaceTopic,
  WORKSPACE_PREFIX_KEY,
} from "paseo-plugin-core/contracts/better-projects";
import { predecessorOf } from "paseo-plugin-core/contracts/continuity";
import type { JsonValue, PaseoAgent, PaseoWorkspace } from "./paseo-types.js";

export const PREFIX_METADATA_KEY = "workspace-titles.prefix";
export const ORDINAL_METADATA_KEY = "workspace-titles.ordinal";

const EMPTY_SET: ReadonlySet<string> = new Set();

export interface AgentTitleMeta {
  readonly prefix: string | null;
  readonly ordinal: number | null;
}

export interface TrackedWorkspace {
  readonly id: string;
  readonly rawTitle: string | null;
  readonly title: string | null;
  readonly storedPrefix: string | null;
  readonly projectPrefix: string | null;
  readonly background: boolean;
  readonly archiving: boolean;
}

interface TrackedAgent {
  readonly id: string;
  readonly workspaceId: string | null;
  readonly title: string | null;
  readonly archived: boolean;
  readonly background: boolean;
  readonly createdAt: string;
  readonly lastUserMessageAt: string | null;
  readonly predecessorId: string | null;
  readonly prefix: string | null;
  readonly ordinal: number | null;
}

interface AgentSyncAction {
  readonly agentId: string;
  readonly ordinal: number;
  readonly writeOrdinal: boolean;
  readonly desiredTitle: string;
  readonly writeTitle: boolean;
}

interface ConvergedAgentTitle {
  readonly agentId: string;
  readonly title: string;
}

export interface WorkspaceSyncPlan {
  readonly actions: AgentSyncAction[];
  readonly converged: ConvergedAgentTitle[];
}

/** Trims and collapses internal whitespace; returns `null` when empty. */
export function normalizeTitle(raw: string | null | undefined): string | null {
  return normalizeWorkspaceText(raw);
}

/** Parses this plugin's metadata keys from an agent metadata object. */
export function readAgentTitleMeta(
  metadata: Readonly<Record<string, JsonValue>> | null | undefined,
): AgentTitleMeta {
  if (!metadata) return { prefix: null, ordinal: null };
  const rawPrefix = metadata[PREFIX_METADATA_KEY];
  const prefix = typeof rawPrefix === "string" ? normalizeTitle(rawPrefix) : null;
  const rawOrdinal = metadata[ORDINAL_METADATA_KEY];
  const ordinal =
    typeof rawOrdinal === "number" && Number.isSafeInteger(rawOrdinal) && rawOrdinal >= 1
      ? rawOrdinal
      : null;
  return { prefix, ordinal };
}

/** Formats an active workspace agent's mirrored display title. */
export function formatAgentTitle(
  workspaceTitle: string,
  prefix: string | null,
  ordinal: number,
): string {
  return `${prefix ?? `#${ordinal}`} - ${workspaceTitle}`;
}

function toTrackedWorkspace(ws: PaseoWorkspace): TrackedWorkspace {
  const view = readWorkspaceTopic(ws);
  return {
    id: ws.id,
    rawTitle: view.rawTitle,
    title: view.topic,
    storedPrefix: view.storedPrefix,
    projectPrefix: view.activePrefix,
    background: ws.background === true || ws.internal === true,
    archiving: ws.archivingAt !== null && ws.archivingAt !== undefined,
  };
}

function toTrackedAgent(agent: PaseoAgent): TrackedAgent {
  const { prefix, ordinal } = readAgentTitleMeta(agent.metadata);
  return {
    id: agent.id,
    workspaceId: agent.workspaceId ?? null,
    title: normalizeTitle(agent.title),
    archived: agent.archivedAt !== null && agent.archivedAt !== undefined,
    background: agent.background === true,
    createdAt: agent.createdAt ?? "",
    lastUserMessageAt:
      typeof agent.lastUserMessageAt === "string" && agent.lastUserMessageAt.length > 0
        ? agent.lastUserMessageAt
        : null,
    predecessorId: predecessorOf(agent),
    prefix,
    ordinal,
  };
}

function sameWorkspace(a: TrackedWorkspace | undefined, b: TrackedWorkspace): boolean {
  return (
    a !== undefined &&
    a.rawTitle === b.rawTitle &&
    a.title === b.title &&
    a.storedPrefix === b.storedPrefix &&
    a.projectPrefix === b.projectPrefix &&
    a.background === b.background &&
    a.archiving === b.archiving
  );
}

function sameAgent(a: TrackedAgent | undefined, b: TrackedAgent): boolean {
  return (
    a !== undefined &&
    a.workspaceId === b.workspaceId &&
    a.title === b.title &&
    a.archived === b.archived &&
    a.background === b.background &&
    a.createdAt === b.createdAt &&
    a.lastUserMessageAt === b.lastUserMessageAt &&
    a.predecessorId === b.predecessorId &&
    a.prefix === b.prefix &&
    a.ordinal === b.ordinal
  );
}

function compareAgents(a: TrackedAgent, b: TrackedAgent): number {
  const byTime = a.createdAt.localeCompare(b.createdAt);
  return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
}

function hasPredecessorCycle(
  start: TrackedAgent,
  byId: ReadonlyMap<string, TrackedAgent>,
): boolean {
  const visited = new Set<string>([start.id]);
  let current = start.predecessorId;
  while (current !== null) {
    if (visited.has(current)) return true;
    visited.add(current);
    current = byId.get(current)?.predecessorId ?? null;
  }
  return false;
}

/**
 * In-memory view of active workspaces and active interactive agents, plus the
 * pure reconciliation planner that decides which agents need an ordinal or title write.
 */
export class TitleRegistry {
  readonly #workspaces = new Map<string, TrackedWorkspace>();
  readonly #agents = new Map<string, TrackedAgent>();

  /** Updates or drops a workspace; returns its ID only if tracked state changed. */
  upsertWorkspace(workspace: PaseoWorkspace): string | null {
    const tracked = toTrackedWorkspace(workspace);
    if (tracked.background || tracked.archiving) {
      this.#workspaces.delete(tracked.id);
      return null;
    }
    const previous = this.#workspaces.get(tracked.id);
    if (sameWorkspace(previous, tracked)) return null;
    this.#workspaces.set(tracked.id, tracked);
    return tracked.id;
  }

  removeWorkspace(workspaceId: string): void {
    this.#workspaces.delete(workspaceId);
  }

  clearWorkspaces(): void {
    this.#workspaces.clear();
  }

  /** Updates or drops an agent; returns the affected workspace ID only if tracked state changed. */
  upsertAgent(agent: PaseoAgent): string | null {
    const previous = this.#agents.get(agent.id);
    const tracked = toTrackedAgent(agent);
    if (tracked.archived || tracked.background) {
      if (!previous) return null;
      this.#agents.delete(tracked.id);
      return previous.workspaceId;
    }
    if (sameAgent(previous, tracked)) return null;
    this.#agents.set(tracked.id, tracked);
    return tracked.workspaceId ?? previous?.workspaceId ?? null;
  }

  /** Removes an agent (archived or deleted); returns its prior workspace ID if known. */
  removeAgent(agentId: string): string | null {
    const previous = this.#agents.get(agentId);
    if (!previous) return null;
    this.#agents.delete(agentId);
    return previous.workspaceId;
  }

  getWorkspace(workspaceId: string): TrackedWorkspace | undefined {
    return this.#workspaces.get(workspaceId);
  }

  getAgent(agentId: string): TrackedAgent | undefined {
    return this.#agents.get(agentId);
  }

  /** Check both snapshots without reviving an entity removed by an intervening archive hook. */
  matchesTitleTarget(
    workspace: PaseoWorkspace,
    agent: PaseoAgent,
    expectedAgentPrefix: string | null | undefined,
  ): boolean {
    if (!sameWorkspace(this.getWorkspace(workspace.id), toTrackedWorkspace(workspace)))
      return false;
    const live = this.getAgent(agent.id);
    const fresh = toTrackedAgent(agent);
    if (
      fresh.archived ||
      fresh.background ||
      fresh.workspaceId !== workspace.id ||
      live?.workspaceId !== workspace.id
    )
      return false;
    return (
      expectedAgentPrefix === undefined ||
      (live.prefix === expectedAgentPrefix && fresh.prefix === expectedAgentPrefix)
    );
  }

  workspaceIds(): string[] {
    return [...this.#workspaces.keys()];
  }

  activeAgentsInWorkspace(workspaceId: string): TrackedAgent[] {
    const list: TrackedAgent[] = [];
    for (const agent of this.#agents.values()) {
      if (agent.workspaceId === workspaceId && !agent.archived && !agent.background) {
        list.push(agent);
      }
    }
    return list.sort(compareAgents);
  }

  /** Optimistically reflects a completed local write before Paseo echoes an update. */
  recordAgentWrite(
    agentId: string,
    patch: { title?: string | null; prefix?: string | null; ordinal?: number | null },
  ): void {
    const current = this.#agents.get(agentId);
    if (!current) return;
    this.#agents.set(agentId, {
      ...current,
      title: patch.title !== undefined ? patch.title : current.title,
      prefix: patch.prefix !== undefined ? patch.prefix : current.prefix,
      ordinal: patch.ordinal !== undefined ? patch.ordinal : current.ordinal,
    });
  }

  /** Optimistically reflects a completed workspace title write for an already-tracked workspace. */
  recordWorkspaceTitle(
    workspaceId: string,
    savedTitle: string | null,
    storedPrefix?: string | null,
  ): void {
    const current = this.#workspaces.get(workspaceId);
    if (!current) return;
    const effectiveStored = storedPrefix !== undefined ? storedPrefix : current.storedPrefix;
    const view = readWorkspaceTopic({
      title: savedTitle,
      metadata: effectiveStored !== null ? { [WORKSPACE_PREFIX_KEY]: effectiveStored } : {},
    });
    this.#workspaces.set(workspaceId, {
      ...current,
      rawTitle: view.rawTitle,
      title: view.topic,
      storedPrefix: view.storedPrefix,
      projectPrefix: view.activePrefix,
    });
  }

  /**
   * Computes the minimal set of ordinal and title writes needed so every active
   * interactive agent in `workspaceId` matches `<prefix|#N> - <workspace>`,
   * along with already-converged titles for settled-state tracking.
   */
  planWorkspaceSync(
    workspaceId: string,
    reopenedIds: ReadonlySet<string> = EMPTY_SET,
  ): WorkspaceSyncPlan {
    const workspace = this.#workspaces.get(workspaceId);
    if (!workspace || workspace.background || workspace.archiving || workspace.title === null) {
      return { actions: [], converged: [] };
    }

    const active = this.activeAgentsInWorkspace(workspaceId);
    if (active.length === 0) return { actions: [], converged: [] };

    const activeById = new Map(active.map((agent) => [agent.id, agent]));
    const activePredecessors = new Set<string>();
    const quietlySuperseded = new Set<string>();

    for (const agent of active) {
      if (agent.predecessorId === null) continue;
      const predecessor = activeById.get(agent.predecessorId);
      if (!predecessor || hasPredecessorCycle(agent, activeById)) continue;
      activePredecessors.add(predecessor.id);
      const reopened =
        reopenedIds.has(predecessor.id) ||
        (predecessor.lastUserMessageAt !== null && predecessor.lastUserMessageAt > agent.createdAt);
      if (!reopened) {
        quietlySuperseded.add(predecessor.id);
      }
    }

    const participating = active.filter((agent) => !quietlySuperseded.has(agent.id));
    if (participating.length === 0) return { actions: [], converged: [] };

    // First pass: keep existing unique ordinals, letting non-predecessor agents
    // (such as a Continuity handoff successor) retain their ordinal before any
    // reopened predecessor.
    const usedOrdinals = new Set<number>();
    const assigned = new Map<string, number>();
    const retainOrder = [
      ...participating.filter((agent) => !activePredecessors.has(agent.id)),
      ...participating.filter((agent) => activePredecessors.has(agent.id)),
    ];
    for (const agent of retainOrder) {
      if (agent.ordinal !== null && !usedOrdinals.has(agent.ordinal)) {
        usedOrdinals.add(agent.ordinal);
        assigned.set(agent.id, agent.ordinal);
      }
    }

    // Second pass: assign the smallest unused positive integer to remaining active agents.
    let nextOrdinal = 1;
    for (const agent of participating) {
      if (assigned.has(agent.id)) continue;
      while (usedOrdinals.has(nextOrdinal)) nextOrdinal++;
      usedOrdinals.add(nextOrdinal);
      assigned.set(agent.id, nextOrdinal);
      nextOrdinal++;
    }

    const actions: AgentSyncAction[] = [];
    const converged: ConvergedAgentTitle[] = [];
    for (const agent of participating) {
      const ordinal = assigned.get(agent.id);
      if (ordinal === undefined) continue;
      const desiredTitle = formatAgentTitle(workspace.title, agent.prefix, ordinal);
      const writeOrdinal = agent.ordinal !== ordinal;
      const writeTitle = agent.title !== desiredTitle;
      if (!writeTitle) {
        converged.push({ agentId: agent.id, title: desiredTitle });
      }
      if (writeOrdinal || writeTitle) {
        actions.push({
          agentId: agent.id,
          ordinal,
          writeOrdinal,
          desiredTitle,
          writeTitle,
        });
      }
    }
    return { actions, converged };
  }
}
