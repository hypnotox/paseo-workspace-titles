import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolContext, PluginServerContext } from "@getpaseo/plugin/server";
import { WORKSPACE_PREFIX_KEY } from "paseo-plugin-core/contracts/better-projects";
import { PREDECESSOR_KEY } from "paseo-plugin-core/contracts/continuity";
import { SET_WORKSPACE_TITLE } from "paseo-plugin-core/contracts/workspace-titles";
import type { Adapter } from "paseo-plugin-core/runtime";
import { type Hooks, ModuleHost } from "paseo-plugin-core/runtime/modules";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import contribute from "../index.server.js";
import type { AgentRenamer } from "../server/agent-rename.js";
import { createSetTitlesTool, TitleCoordinator } from "../server/coordinator.js";
import { buildGuidance } from "../server/guidance.js";
import type {
  AgentPermissionRequest,
  JsonValue,
  PaseoAgent,
  PaseoAgentUpdate,
  PaseoApi,
  PaseoWorkspace,
  PaseoWorkspaceUpdate,
} from "../server/paseo-types.js";
import { ownToolApproval } from "../server/permissions.js";
import {
  formatAgentTitle,
  normalizeTitle,
  ORDINAL_METADATA_KEY,
  PREFIX_METADATA_KEY,
  readAgentTitleMeta,
  TitleRegistry,
} from "../server/titles.js";
import titleFeature from "../server/topic.js";

function makeWorkspace(overrides: Partial<PaseoWorkspace> & { id: string }): PaseoWorkspace {
  return {
    projectId: "prj_1",
    projectDisplayName: "app",
    projectRootPath: "/workspace/app",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: overrides.title ?? "app",
    title: null,
    background: false,
    archivingAt: null,
    status: "running",
    statusEnteredAt: null,
    activityAt: null,
    scripts: [],
    ...overrides,
  } as PaseoWorkspace;
}

function makeAgent(overrides: Partial<PaseoAgent> & { id: string }): PaseoAgent {
  return {
    provider: "antigravity",
    cwd: "/workspace/app",
    workspaceId: "wks_1",
    model: "gemini-4-neon",
    status: "running",
    createdAt: "2026-12-18T01:00:00.000Z",
    updatedAt: "2026-12-18T01:00:00.000Z",
    lastUserMessageAt: null,
    title: "Initial raw prompt text",
    archivedAt: null,
    background: false,
    labels: {},
    metadata: {},
    ...overrides,
  } as PaseoAgent;
}

class FakePaseo {
  readonly workspaces = new Map<string, PaseoWorkspace>();
  readonly agents = new Map<string, PaseoAgent>();
  readonly workspaceListeners = new Set<(update: PaseoWorkspaceUpdate) => void>();
  readonly agentListeners = new Set<(update: PaseoAgentUpdate) => void>();
  readonly renames: Array<{ agentId: string; name: string }> = [];
  readonly workspaceTitleWrites: Array<{ workspaceId: string; title: string | null }> = [];
  readonly metadataWrites: Array<{ agentId: string; patch: Record<string, JsonValue> }> = [];
  readonly workspaceListCalls: Array<{ page?: { limit?: number; cursor?: string } } | undefined> =
    [];
  readonly agentListCalls: Array<{ page?: { limit?: number; cursor?: string } } | undefined> = [];
  workspaceReleases = 0;
  agentReleases = 0;
  listWorkspacesGate: Promise<void> = Promise.resolve();
  listAgentsGate: Promise<void> = Promise.resolve();
  listAgentsSecondPageGate: Promise<void> = Promise.resolve();
  onRename?: ((agentId: string, name: string) => Promise<void>) | undefined;
  onSetTitle?: ((workspaceId: string, title: string | null) => Promise<void>) | undefined;
  onSetMetadata?:
    | ((agentId: string, patch: Record<string, JsonValue>) => Promise<void>)
    | undefined;
  onRefreshAgent?: ((agentId: string) => Promise<void>) | undefined;
  echoTitleTransform?: ((name: string) => string) | undefined;
  pageSize = 200;

  putWorkspace(ws: PaseoWorkspace, emit = false): void {
    this.workspaces.set(ws.id, ws);
    if (emit) {
      for (const l of this.workspaceListeners) l({ kind: "upsert", workspace: ws });
    }
  }

  removeWorkspace(id: string): void {
    this.workspaces.delete(id);
    for (const l of this.workspaceListeners) l({ kind: "remove", id });
  }

  putAgent(agent: PaseoAgent, emit = false): void {
    this.agents.set(agent.id, agent);
    if (emit) {
      for (const l of this.agentListeners) l({ kind: "upsert", agent });
    }
  }

  removeAgent(agentId: string): void {
    this.agents.delete(agentId);
    for (const l of this.agentListeners) l({ kind: "remove", agentId });
  }

  readonly renameAgent: AgentRenamer = async (agentId, name) => {
    if (this.onRename) await this.onRename(agentId, name);
    this.renames.push({ agentId, name });
    const existing = this.agents.get(agentId);
    if (existing) {
      const echoedName = this.echoTitleTransform ? this.echoTitleTransform(name) : name;
      const updated: PaseoAgent = { ...existing, title: echoedName };
      this.agents.set(agentId, updated);
      for (const l of this.agentListeners) l({ kind: "upsert", agent: updated });
    }
  };

  api(): PaseoApi {
    return {
      workspaces: {
        list: async (options?: { page?: { limit?: number; cursor?: string } }) => {
          this.workspaceListCalls.push(options);
          await this.listWorkspacesGate;
          const all = [...this.workspaces.values()];
          const start = options?.page?.cursor ? Number(options.page.cursor) : 0;
          const slice = all.slice(start, start + this.pageSize);
          const next = start + this.pageSize;
          return {
            requestId: "req_w",
            entries: slice,
            pageInfo: {
              hasMore: next < all.length,
              nextCursor: next < all.length ? String(next) : null,
            },
            subscriptionId: "sub_w",
            subscription: {
              release: async () => {
                this.workspaceReleases += 1;
              },
            },
          };
        },
        subscribe: (handler: (update: PaseoWorkspaceUpdate) => void) => {
          this.workspaceListeners.add(handler);
          return () => this.workspaceListeners.delete(handler);
        },
        ref: (ws: string | PaseoWorkspace) => {
          const id = typeof ws === "string" ? ws : ws.id;
          return {
            id,
            refresh: async () => this.workspaces.get(id) ?? null,
            setTitle: async (title: string | null) => {
              if (this.onSetTitle) await this.onSetTitle(id, title);
              this.workspaceTitleWrites.push({ workspaceId: id, title });
              const cur = this.workspaces.get(id);
              if (cur) {
                const updated: PaseoWorkspace = { ...cur, title, name: title ?? cur.name };
                this.workspaces.set(id, updated);
                for (const l of this.workspaceListeners) l({ kind: "upsert", workspace: updated });
              }
              return { title };
            },
          };
        },
      },
      agents: {
        list: async (options?: { page?: { limit?: number; cursor?: string } }) => {
          this.agentListCalls.push(options);
          if (options?.page?.cursor) await this.listAgentsSecondPageGate;
          else await this.listAgentsGate;
          const all = [...this.agents.values()]
            .filter((a) => !a.archivedAt && !a.background)
            .map((agent) => ({ agent }));
          const start = options?.page?.cursor ? Number(options.page.cursor) : 0;
          const slice = all.slice(start, start + this.pageSize);
          const next = start + this.pageSize;
          return {
            requestId: "req_a",
            entries: slice,
            pageInfo: {
              hasMore: next < all.length,
              nextCursor: next < all.length ? String(next) : null,
            },
            subscriptionId: "sub_a",
            subscription: {
              release: async () => {
                this.agentReleases += 1;
              },
            },
          };
        },
        subscribe: (handler: (update: PaseoAgentUpdate) => void) => {
          this.agentListeners.add(handler);
          return () => this.agentListeners.delete(handler);
        },
        ref: (agent: string | PaseoAgent) => {
          const id = typeof agent === "string" ? agent : agent.id;
          return {
            id,
            refresh: async () => {
              if (this.onRefreshAgent) await this.onRefreshAgent(id);
              const found = this.agents.get(id);
              return found ? { agent: found, project: null } : null;
            },
            setMetadata: async (patch: Record<string, JsonValue>) => {
              if (this.onSetMetadata) await this.onSetMetadata(id, patch);
              this.metadataWrites.push({ agentId: id, patch });
              const cur = this.agents.get(id);
              if (cur) {
                const nextMeta: Record<string, JsonValue> = { ...(cur.metadata ?? {}) };
                for (const [key, value] of Object.entries(patch)) {
                  if (value === null) delete nextMeta[key];
                  else nextMeta[key] = value;
                }
                const updated: PaseoAgent = { ...cur, metadata: nextMeta };
                this.agents.set(id, updated);
                for (const l of this.agentListeners) l({ kind: "upsert", agent: updated });
              }
            },
          };
        },
      },
    } as unknown as PaseoApi;
  }
}

describe("pure title helpers", () => {
  it("normalizes whitespace and rejects blank strings", () => {
    expect(normalizeTitle("  Fix   login\n\tbug  ")).toBe("Fix login bug");
    expect(normalizeTitle("   \n  ")).toBeNull();
    expect(normalizeTitle(null)).toBeNull();
    expect(normalizeTitle(undefined)).toBeNull();
  });

  it("parses valid metadata and drops malformed values", () => {
    expect(
      readAgentTitleMeta({
        [PREFIX_METADATA_KEY]: "  Reviewer ",
        [ORDINAL_METADATA_KEY]: 2,
      }),
    ).toEqual({ prefix: "Reviewer", ordinal: 2 });

    expect(
      readAgentTitleMeta({
        [PREFIX_METADATA_KEY]: "   ",
        [ORDINAL_METADATA_KEY]: 0,
      }),
    ).toEqual({ prefix: null, ordinal: null });

    expect(
      readAgentTitleMeta({
        [PREFIX_METADATA_KEY]: 123,
        [ORDINAL_METADATA_KEY]: 1.5,
      }),
    ).toEqual({ prefix: null, ordinal: null });
  });

  it("formats agent titles with custom prefix or default ordinal", () => {
    expect(formatAgentTitle("Auth refactor", null, 1)).toBe("#1 - Auth refactor");
    expect(formatAgentTitle("Auth refactor", "Reviewer", 2)).toBe("Reviewer - Auth refactor");
  });
});

describe("TitleRegistry.planWorkspaceSync", () => {
  it("skips untitled and background workspaces", () => {
    const reg = new TitleRegistry();
    reg.upsertWorkspace(makeWorkspace({ id: "wks_1", title: null }));
    reg.upsertWorkspace(makeWorkspace({ id: "wks_bg", title: "Hidden", background: true }));
    reg.upsertAgent(makeAgent({ id: "a1", workspaceId: "wks_1" }));
    reg.upsertAgent(makeAgent({ id: "a2", workspaceId: "wks_bg" }));

    expect(reg.planWorkspaceSync("wks_1").actions).toEqual([]);
    expect(reg.planWorkspaceSync("wks_bg").actions).toEqual([]);
  });

  it("assigns #1, #2 to active interactive agents and ignores archived/background", () => {
    const reg = new TitleRegistry();
    reg.upsertWorkspace(makeWorkspace({ id: "wks_1", title: "Auth refactor" }));
    reg.upsertAgent(
      makeAgent({
        id: "a_arch",
        workspaceId: "wks_1",
        createdAt: "2026-12-18T00:01:00.000Z",
        archivedAt: "2026-12-18T00:05:00.000Z",
      }),
    );
    reg.upsertAgent(
      makeAgent({
        id: "a_bg",
        workspaceId: "wks_1",
        createdAt: "2026-12-18T00:02:00.000Z",
        background: true,
      }),
    );
    reg.upsertAgent(
      makeAgent({ id: "a1", workspaceId: "wks_1", createdAt: "2026-12-18T00:03:00.000Z" }),
    );
    reg.upsertAgent(
      makeAgent({ id: "a2", workspaceId: "wks_1", createdAt: "2026-12-18T00:04:00.000Z" }),
    );

    expect(reg.planWorkspaceSync("wks_1").actions).toEqual([
      {
        agentId: "a1",
        ordinal: 1,
        writeOrdinal: true,
        desiredTitle: "#1 - Auth refactor",
        writeTitle: true,
      },
      {
        agentId: "a2",
        ordinal: 2,
        writeOrdinal: true,
        desiredTitle: "#2 - Auth refactor",
        writeTitle: true,
      },
    ]);
  });

  it("is idempotent once ordinal and title match, reports converged titles, and reuses freed ordinals", () => {
    const reg = new TitleRegistry();
    reg.upsertWorkspace(makeWorkspace({ id: "wks_1", title: "Auth refactor" }));
    reg.upsertAgent(
      makeAgent({
        id: "a1",
        workspaceId: "wks_1",
        title: "#1 - Auth refactor",
        metadata: { [ORDINAL_METADATA_KEY]: 1 },
        createdAt: "2026-12-18T00:01:00.000Z",
      }),
    );
    reg.upsertAgent(
      makeAgent({
        id: "a2",
        workspaceId: "wks_1",
        title: "Reviewer - Auth refactor",
        metadata: { [ORDINAL_METADATA_KEY]: 2, [PREFIX_METADATA_KEY]: "Reviewer" },
        createdAt: "2026-12-18T00:02:00.000Z",
      }),
    );
    const settled = reg.planWorkspaceSync("wks_1");
    expect(settled.actions).toEqual([]);
    expect(settled.converged).toEqual([
      { agentId: "a1", title: "#1 - Auth refactor" },
      { agentId: "a2", title: "Reviewer - Auth refactor" },
    ]);

    reg.removeAgent("a1");
    reg.upsertAgent(
      makeAgent({ id: "a3", workspaceId: "wks_1", createdAt: "2026-12-18T00:03:00.000Z" }),
    );
    expect(reg.planWorkspaceSync("wks_1").actions).toEqual([
      {
        agentId: "a3",
        ordinal: 1,
        writeOrdinal: true,
        desiredTitle: "#1 - Auth refactor",
        writeTitle: true,
      },
    ]);
  });

  it("resolves duplicate stored ordinals deterministically", () => {
    const reg = new TitleRegistry();
    reg.upsertWorkspace(makeWorkspace({ id: "wks_1", title: "Topic" }));
    reg.upsertAgent(
      makeAgent({
        id: "a1",
        workspaceId: "wks_1",
        title: "#1 - Topic",
        metadata: { [ORDINAL_METADATA_KEY]: 1 },
        createdAt: "2026-12-18T00:01:00.000Z",
      }),
    );
    reg.upsertAgent(
      makeAgent({
        id: "a2",
        workspaceId: "wks_1",
        title: "#1 - Topic",
        metadata: { [ORDINAL_METADATA_KEY]: 1 },
        createdAt: "2026-12-18T00:02:00.000Z",
      }),
    );

    expect(reg.planWorkspaceSync("wks_1").actions).toEqual([
      {
        agentId: "a2",
        ordinal: 2,
        writeOrdinal: true,
        desiredTitle: "#2 - Topic",
        writeTitle: true,
      },
    ]);
  });

  it("ignores mutual predecessor cycles safely without dropping either agent", () => {
    const reg = new TitleRegistry();
    reg.upsertWorkspace(makeWorkspace({ id: "wks_1", title: "Topic" }));
    reg.upsertAgent(
      makeAgent({
        id: "a1",
        workspaceId: "wks_1",
        metadata: { [PREDECESSOR_KEY]: "a2" },
        createdAt: "2026-12-18T00:01:00.000Z",
      }),
    );
    reg.upsertAgent(
      makeAgent({
        id: "a2",
        workspaceId: "wks_1",
        metadata: { [PREDECESSOR_KEY]: "a1" },
        createdAt: "2026-12-18T00:02:00.000Z",
      }),
    );

    expect(reg.planWorkspaceSync("wks_1").actions).toEqual([
      {
        agentId: "a1",
        ordinal: 1,
        writeOrdinal: true,
        desiredTitle: "#1 - Topic",
        writeTitle: true,
      },
      {
        agentId: "a2",
        ordinal: 2,
        writeOrdinal: true,
        desiredTitle: "#2 - Topic",
        writeTitle: true,
      },
    ]);
  });
});

async function titleAdapter(hooks?: Hooks): Promise<Pick<Adapter, "invoke">> {
  const host = new ModuleHost();
  const id = "hypnotox-workspace-titles";
  await host.start([
    { id, feature: titleFeature },
    { id: "policy", feature: { hooks: { [SET_WORKSPACE_TITLE.name]: hooks ?? {} } } },
  ]);
  onTestFinished(() => host.close());
  return {
    async invoke(_paseo, operation, input, signal = new AbortController().signal) {
      return (await host.execute(id, operation, input, {}, signal)).value;
    },
  };
}

describe("TitleCoordinator", () => {
  it.each(["project key", "workspace title", "archive", "caller move", "cancellation"])(
    "discards a delayed plan before either write (%s)",
    async (change) => {
      const fake = new FakePaseo();
      const workspace = makeWorkspace({
        id: "wks_1",
        title: "PBP - Existing",
        metadata: { [WORKSPACE_PREFIX_KEY]: "PBP" },
      });
      fake.putWorkspace(workspace);
      const agent = makeAgent({
        id: "a1",
        title: "#1 - Existing",
        metadata: { [ORDINAL_METADATA_KEY]: 1 },
      });
      fake.putAgent(agent);
      const controller = new AbortController();
      let receivedSignal: AbortSignal | undefined;
      const adapter = await titleAdapter({
        async after(_input, _value, { signal }) {
          // Interleave with dispatch after the worker has already decided what to save.
          await Promise.resolve();
          receivedSignal = signal;
          switch (change) {
            case "project key":
              fake.putWorkspace(
                {
                  ...workspace,
                  title: "NEW - Existing",
                  metadata: { [WORKSPACE_PREFIX_KEY]: "NEW" },
                },
                true,
              );
              break;
            case "workspace title":
              fake.putWorkspace({ ...workspace, title: "PBP - Human edit" });
              break;
            case "archive":
              coord.onWorkspaceArchived(workspace.id);
              break;
            case "caller move":
              fake.putAgent({ ...agent, workspaceId: "wks_2" });
              break;
            case "cancellation":
              controller.abort(new Error("Tool cancelled"));
          }
        },
      });
      const coord = new TitleCoordinator(fake.renameAgent, () => {}, adapter);
      onTestFinished(() => coord.stop());
      const tool = createSetTitlesTool(coord);
      const result = await tool.execute({ workspace: "Proposed", agentPrefix: "Editor" }, {
        agent,
        paseo: fake.api(),
        signal: controller.signal,
      } as unknown as AgentToolContext);
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(change === "cancellation" ? /Tool cancelled/ : /changed/);
      expect(receivedSignal).toBe(controller.signal);
      expect(fake.metadataWrites).toEqual([]);
      expect(fake.workspaceTitleWrites).toEqual([]);
    },
  );

  it("leaves both titles untouched on a veto", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(
      makeWorkspace({
        id: "wks_1",
        title: "PBP - Existing",
        metadata: { [WORKSPACE_PREFIX_KEY]: "PBP" },
      }),
    );
    fake.putAgent(
      makeAgent({ id: "a1", title: "#1 - Existing", metadata: { [ORDINAL_METADATA_KEY]: 1 } }),
    );
    const adapter = await titleAdapter({
      guard: () => "Project locked",
    });
    const coord = new TitleCoordinator(fake.renameAgent, () => {}, adapter);
    onTestFinished(() => coord.stop());
    const result = await coord.handleSetTitles(
      { workspace: "Proposed", agentPrefix: "Editor" },
      { id: "a1", workspaceId: "wks_1" },
      fake.api(),
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Project locked");
    expect(fake.metadataWrites).toEqual([]);
    expect(fake.workspaceTitleWrites).toEqual([]);
    expect(fake.renames).toEqual([]);
  });

  it.each([
    ["PBP - PBP - Fix auth", "PBP - Fix auth"],
    ["PBP - PBP -", "PBP -"],
  ])("preserves the second prefix in %s through a write and read", async (workspace, topic) => {
    const fake = new FakePaseo();
    fake.putWorkspace(
      makeWorkspace({
        id: "wks_1",
        title: "PBP - Old",
        metadata: { [WORKSPACE_PREFIX_KEY]: "PBP" },
      }),
    );
    fake.putAgent(makeAgent({ id: "a1" }));
    const coord = new TitleCoordinator(fake.renameAgent, () => {}, await titleAdapter());
    onTestFinished(() => coord.stop());
    const api = fake.api();
    const caller = { id: "a1", workspaceId: "wks_1" };
    const result = await coord.handleSetTitles({ workspace }, caller, api);
    expect(result.isError, result.text).toBeFalsy();
    expect(fake.workspaceTitleWrites).toEqual([{ workspaceId: "wks_1", title: workspace }]);
    const inspect = await coord.handleSetTitles({}, caller, api);
    expect(inspect.text).toContain(`Workspace: "${topic}" (displayed as "${workspace}")`);
    expect(fake.agents.get("a1")?.title).toBe(`#1 - ${topic}`);
  });

  it("writes the guarded transformed topic exactly once", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(
      makeWorkspace({
        id: "wks_1",
        title: "PBP - Existing",
        metadata: { [WORKSPACE_PREFIX_KEY]: "PBP" },
      }),
    );
    fake.putAgent(makeAgent({ id: "a1" }));
    const adapter = await titleAdapter({
      transform(input) {
        expect(input).toEqual({ topic: "Proposed", prefix: "PBP" });
        return { topic: "Approved", prefix: "PBP" };
      },
      guard(input) {
        expect(input).toEqual({ topic: "Approved", prefix: "PBP" });
        return true;
      },
    });
    const coord = new TitleCoordinator(fake.renameAgent, () => {}, adapter);
    onTestFinished(() => coord.stop());
    const result = await coord.handleSetTitles(
      { workspace: "Proposed" },
      { id: "a1", workspaceId: "wks_1" },
      fake.api(),
    );
    expect(result.isError, result.text).toBeFalsy();
    expect(fake.workspaceTitleWrites).toEqual([{ workspaceId: "wks_1", title: "PBP - Approved" }]);
    expect(fake.agents.get("a1")?.title).toBe("#1 - Approved");
  });

  it("waits for both initial snapshots before syncing and mirrors turn-1 auto-title", async () => {
    const fake = new FakePaseo();
    let releaseAgents!: () => void;
    fake.listAgentsGate = new Promise<void>((resolve) => {
      releaseAgents = resolve;
    });
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: null }));
    fake.putAgent(makeAgent({ id: "a1", workspaceId: "wks_1", title: "Raw prompt 1" }));

    const errors: unknown[] = [];
    const coord = new TitleCoordinator(
      fake.renameAgent,
      (err) => errors.push(err),
      await titleAdapter(),
    );
    const api = fake.api();

    const startPromise = coord.start(api);
    releaseAgents();
    await startPromise;

    expect(fake.workspaceListCalls[0]?.page?.limit).toBe(200);
    expect(fake.agentListCalls[0]?.page?.limit).toBe(200);
    expect(fake.renames).toEqual([]);

    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "Fix login timeout" }), true);
    await coord.flush();

    expect(fake.agents.get("a1")?.title).toBe("#1 - Fix login timeout");
    expect(fake.agents.get("a1")?.metadata?.[ORDINAL_METADATA_KEY]).toBe(1);
    expect(errors).toEqual([]);
    coord.stop();
  });

  it("handles set_titles for workspace, agentPrefix, reset (null and empty string), read-only, and archived isolation", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "Explore auth" }));
    fake.putAgent(
      makeAgent({ id: "a1", workspaceId: "wks_1", createdAt: "2026-12-18T00:01:00.000Z" }),
    );
    fake.putAgent(
      makeAgent({ id: "a2", workspaceId: "wks_1", createdAt: "2026-12-18T00:02:00.000Z" }),
    );
    fake.putAgent(
      makeAgent({
        id: "a_old",
        workspaceId: "wks_1",
        title: "#1 - Old topic",
        archivedAt: "2026-12-18T00:00:30.000Z",
        createdAt: "2026-12-18T00:00:00.000Z",
      }),
    );

    const coord = new TitleCoordinator(fake.renameAgent, () => {}, await titleAdapter());
    const api = fake.api();
    await coord.start(api);
    await coord.flush();

    expect(fake.agents.get("a1")?.title).toBe("#1 - Explore auth");
    expect(fake.agents.get("a2")?.title).toBe("#2 - Explore auth");
    expect(fake.agents.get("a_old")?.title).toBe("#1 - Old topic");

    const prefixRes = await coord.handleSetTitles(
      { agentPrefix: "Reviewer" },
      { id: "a2", workspaceId: "wks_1" },
      api,
    );
    expect(prefixRes.isError).toBeFalsy();
    expect(fake.agents.get("a2")?.title).toBe("Reviewer - Explore auth");
    expect(fake.agents.get("a1")?.title).toBe("#1 - Explore auth");

    const wsRes = await coord.handleSetTitles(
      { workspace: "Implement OAuth login" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(wsRes.isError).toBeFalsy();
    expect(fake.workspaces.get("wks_1")?.title).toBe("Implement OAuth login");
    expect(fake.agents.get("a1")?.title).toBe("#1 - Implement OAuth login");
    expect(fake.agents.get("a2")?.title).toBe("Reviewer - Implement OAuth login");
    expect(fake.agents.get("a_old")?.title).toBe("#1 - Old topic");

    // Clear with null -> reverts to #2.
    await coord.handleSetTitles({ agentPrefix: null }, { id: "a2", workspaceId: "wks_1" }, api);
    expect(fake.agents.get("a2")?.title).toBe("#2 - Implement OAuth login");

    // Set again and clear with empty string -> reverts to #2.
    await coord.handleSetTitles({ agentPrefix: "Docs" }, { id: "a2", workspaceId: "wks_1" }, api);
    expect(fake.agents.get("a2")?.title).toBe("Docs - Implement OAuth login");
    await coord.handleSetTitles({ agentPrefix: "" }, { id: "a2", workspaceId: "wks_1" }, api);
    expect(fake.agents.get("a2")?.title).toBe("#2 - Implement OAuth login");

    // Read-only call returns current titles without mutating.
    const writesBefore = fake.renames.length + fake.workspaceTitleWrites.length;
    const readRes = await coord.handleSetTitles({}, { id: "a1", workspaceId: "wks_1" }, api);
    expect(readRes.isError).toBeFalsy();
    expect(readRes.text).toContain("Implement OAuth login");
    expect(readRes.text).toContain("#1 - Implement OAuth login");
    expect(fake.renames.length + fake.workspaceTitleWrites.length).toBe(writesBefore);

    // Reject blank workspace title.
    const badRes = await coord.handleSetTitles(
      { workspace: "   " },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(badRes.isError).toBe(true);

    coord.stop();
  });

  it("handles untitled workspace prefix save and standalone agents", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(makeWorkspace({ id: "wks_empty", title: null }));
    fake.putAgent(makeAgent({ id: "a_wait", workspaceId: "wks_empty", title: "First prompt" }));
    fake.putAgent(makeAgent({ id: "a_solo", workspaceId: undefined, title: "Solo prompt" }));

    const coord = new TitleCoordinator(fake.renameAgent, () => {}, await titleAdapter());
    const api = fake.api();
    await coord.start(api);
    await coord.flush();

    const waitRes = await coord.handleSetTitles(
      { agentPrefix: "Research" },
      { id: "a_wait", workspaceId: "wks_empty" },
      api,
    );
    expect(waitRes.isError).toBeFalsy();
    expect(fake.agents.get("a_wait")?.metadata?.[PREFIX_METADATA_KEY]).toBe("Research");
    expect(fake.agents.get("a_wait")?.title).toBe("First prompt");

    fake.putWorkspace(makeWorkspace({ id: "wks_empty", title: "Storage audit" }), true);
    await coord.flush();
    expect(fake.agents.get("a_wait")?.title).toBe("Research - Storage audit");

    const noWsRes = await coord.handleSetTitles(
      { workspace: "Nope" },
      { id: "a_solo", workspaceId: null },
      api,
    );
    expect(noWsRes.isError).toBe(true);

    const soloRes = await coord.handleSetTitles(
      { agentPrefix: "Quick check" },
      { id: "a_solo", workspaceId: null },
      api,
    );
    expect(soloRes.isError).toBeFalsy();
    expect(fake.agents.get("a_solo")?.title).toBe("Quick check");

    coord.stop();
  });

  it("serializes concurrent workspace updates and surfaces rename failures", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "First" }));
    fake.putAgent(
      makeAgent({ id: "a1", workspaceId: "wks_1", createdAt: "2026-12-18T00:01:00.000Z" }),
    );
    fake.putAgent(
      makeAgent({ id: "a2", workspaceId: "wks_1", createdAt: "2026-12-18T00:02:00.000Z" }),
    );

    const coord = new TitleCoordinator(fake.renameAgent, () => {}, await titleAdapter());
    const api = fake.api();
    await coord.start(api);
    await coord.flush();

    // Pause during rename of "Second" while "Third" arrives mid-flight.
    let releaseFirstRename!: () => void;
    let pausedOnce = false;
    fake.onRename = async () => {
      if (!pausedOnce) {
        pausedOnce = true;
        await new Promise<void>((resolve) => {
          releaseFirstRename = resolve;
        });
      }
    };

    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "Second" }), true);
    await Promise.resolve();
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "Third" }), true);
    releaseFirstRename();
    await coord.flush();

    expect(fake.agents.get("a1")?.title).toBe("#1 - Third");
    expect(fake.agents.get("a2")?.title).toBe("#2 - Third");

    // Rename failure on calling agent returns isError: true.
    fake.onRename = async (agentId) => {
      if (agentId === "a1") throw new Error("CLI offline");
    };
    const failRes = await coord.handleSetTitles(
      { workspace: "Fourth" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(failRes.isError).toBe(true);
    expect(failRes.text).toContain("CLI offline");
    // Sibling agent still received the update.
    expect(fake.agents.get("a2")?.title).toBe("#2 - Fourth");

    coord.stop();
  });

  it("batches dual workspace + agentPrefix updates into one rename per agent and guards non-converging echoes", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "Old topic" }));
    fake.putAgent(
      makeAgent({ id: "a1", workspaceId: "wks_1", createdAt: "2026-12-18T00:01:00.000Z" }),
    );

    const coord = new TitleCoordinator(fake.renameAgent, () => {}, await titleAdapter());
    const api = fake.api();
    await coord.start(api);
    await coord.flush();

    fake.renames.length = 0;
    const res = await coord.handleSetTitles(
      { workspace: "New topic", agentPrefix: "Lead" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(res.isError).toBeFalsy();
    // Exactly one rename directly to the combined target (no intermediate "Lead - Old topic").
    expect(fake.renames).toEqual([{ agentId: "a1", name: "Lead - New topic" }]);

    // Unrelated churn (status/other metadata) triggers no renames.
    fake.renames.length = 0;
    const currentA1 = fake.agents.get("a1");
    expect(currentA1).toBeDefined();
    if (!currentA1) return;
    fake.putAgent(
      {
        ...currentA1,
        status: "idle",
        metadata: { ...currentA1.metadata, "other-plugin.tick": 42 },
      },
      true,
    );
    await coord.flush();
    expect(fake.renames).toEqual([]);

    // If Paseo truncates echoed agent titles, coordinator writes once and does not spin.
    fake.echoTitleTransform = (name) => name.slice(0, 12);
    fake.putWorkspace(
      makeWorkspace({ id: "wks_1", title: "Very long truncated workspace title" }),
      true,
    );
    await coord.flush();
    expect(fake.renames).toHaveLength(1);

    coord.stop();
  });

  it("preserves the first manual UI rename on already-converged agents, overrides on explicit set_titles, and recovers partial dual writes", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "Auth refactor" }));
    fake.putAgent(
      makeAgent({
        id: "a1",
        workspaceId: "wks_1",
        title: "#1 - Auth refactor",
        metadata: { [ORDINAL_METADATA_KEY]: 1 },
        createdAt: "2026-12-18T00:01:00.000Z",
      }),
    );

    const coord = new TitleCoordinator(fake.renameAgent, () => {}, await titleAdapter());
    const api = fake.api();
    await coord.start(api);
    await coord.flush();
    expect(fake.renames).toEqual([]);

    // First manual UI rename after startup/reload must not be clobbered.
    const existing = fake.agents.get("a1");
    if (!existing) throw new Error("missing a1");
    fake.putAgent({ ...existing, title: "My custom tab title" }, true);
    await coord.flush();
    expect(fake.agents.get("a1")?.title).toBe("My custom tab title");
    expect(fake.renames).toEqual([]);

    // A failing set_titles call must not prematurely clear settledTitle.
    fake.onSetTitle = async () => {
      throw new Error("workspace write rejected");
    };
    const failedWs = await coord.handleSetTitles(
      { workspace: "Auth refactor" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(failedWs.isError).toBe(true);
    fake.onSetTitle = undefined;
    // Manual title is still intact after unrelated agent churn.
    const afterFail = fake.agents.get("a1");
    if (!afterFail) throw new Error("missing a1");
    fake.putAgent({ ...afterFail, status: "idle" }, true);
    await coord.flush();
    expect(fake.agents.get("a1")?.title).toBe("My custom tab title");

    // Explicit set_titles with the same desired title DOES re-mirror after commit.
    const forced = await coord.handleSetTitles(
      { workspace: "Auth refactor" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(forced.isError).toBeFalsy();
    expect(fake.agents.get("a1")?.title).toBe("#1 - Auth refactor");

    // Partial dual write: setMetadata succeeds, then setTitle throws -> reports committed prefix and still syncs.
    fake.onSetTitle = async () => {
      throw new Error("workspace title failed");
    };
    const partial = await coord.handleSetTitles(
      { workspace: "New topic", agentPrefix: "Lead" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(partial.isError).toBe(true);
    expect(partial.text).toContain('Saved agentPrefix "Lead"');
    expect(partial.text).toContain("workspace title failed");
    await coord.flush();
    expect(fake.agents.get("a1")?.metadata?.[PREFIX_METADATA_KEY]).toBe("Lead");
    expect(fake.agents.get("a1")?.title).toBe("Lead - Auth refactor");

    // Interleaved update during a failing set_titles write still reconciles after suppression exits.
    fake.onSetTitle = async () => {
      fake.putAgent(
        makeAgent({
          id: "a_interleaved",
          workspaceId: "wks_1",
          title: "Raw prompt",
          createdAt: "2026-12-18T00:05:00.000Z",
        }),
        true,
      );
      throw new Error("workspace write failed");
    };
    const interleavedFail = await coord.handleSetTitles(
      { workspace: "Will fail" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(interleavedFail.isError).toBe(true);
    fake.onSetTitle = undefined;
    await coord.flush();
    expect(fake.agents.get("a_interleaved")?.title).toBe("#2 - Auth refactor");

    // Refresh error inside handleSetTitles returns { isError: true } instead of throwing.
    fake.onRefreshAgent = async () => {
      throw new Error("daemon offline");
    };
    const refreshErr = await coord.handleSetTitles({}, { id: "a1", workspaceId: "wks_1" }, api);
    expect(refreshErr.isError).toBe(true);
    expect(refreshErr.text).toContain("daemon offline");

    coord.stop();
  });

  it("pages multi-page snapshots, lets live updates supersede stale entries, and honors archive invalidation mid-paging", async () => {
    const fake = new FakePaseo();
    fake.pageSize = 1;
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "Topic A" }));
    fake.putWorkspace(makeWorkspace({ id: "wks_2", title: "Topic B" }));
    fake.putAgent(
      makeAgent({ id: "a1", workspaceId: "wks_1", createdAt: "2026-12-18T00:01:00.000Z" }),
    );
    fake.putAgent(
      makeAgent({ id: "a2", workspaceId: "wks_2", createdAt: "2026-12-18T00:02:00.000Z" }),
    );

    let releaseWorkspaces!: () => void;
    fake.listWorkspacesGate = new Promise<void>((resolve) => {
      releaseWorkspaces = resolve;
    });
    let releasePage2!: () => void;
    fake.listAgentsSecondPageGate = new Promise<void>((resolve) => {
      releasePage2 = resolve;
    });

    const coord = new TitleCoordinator(fake.renameAgent, () => {}, await titleAdapter());
    const api = fake.api();
    const starting = coord.start(api);
    await Promise.resolve();

    // Live update arrives before page 1 resolves and must not be overwritten by the older snapshot.
    const liveWs = makeWorkspace({ id: "wks_1", title: "Live override A" });
    for (const l of fake.workspaceListeners) l({ kind: "upsert", workspace: liveWs });
    releaseWorkspaces();

    // Archive a2 while page 2 is still in flight; it must not be resurrected or trigger premature sync.
    coord.onAgentArchived("a2");
    expect(fake.renames).toEqual([]);
    releasePage2();

    await starting;
    await coord.flush();

    expect(fake.agents.get("a1")?.title).toBe("#1 - Live override A");
    expect(fake.agents.get("a2")?.title).toBe("Initial raw prompt text");
    coord.stop();
    // Both multi-page subscriptions must release cleanly on stop (not dropped on page 2).
    expect(fake.workspaceReleases).toBe(1);
    expect(fake.agentReleases).toBe(1);
  });

  it("inherits Continuity handoff metadata on agent.create.before across active, archived, standalone, and edge cases", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "Auth refactor" }));
    fake.putAgent(
      makeAgent({
        id: "a1",
        workspaceId: "wks_1",
        title: "Reviewer - Auth refactor",
        metadata: { [PREFIX_METADATA_KEY]: "Reviewer", [ORDINAL_METADATA_KEY]: 2 },
      }),
    );
    fake.putAgent(
      makeAgent({
        id: "a_arch",
        workspaceId: "wks_1",
        archivedAt: "2026-12-18T02:00:00.000Z",
        metadata: { [PREFIX_METADATA_KEY]: "Docs", [ORDINAL_METADATA_KEY]: 1 },
      }),
    );
    fake.putAgent(
      makeAgent({
        id: "a_bg",
        workspaceId: "wks_1",
        background: true,
        metadata: { [PREFIX_METADATA_KEY]: "Helper", [ORDINAL_METADATA_KEY]: 3 },
      }),
    );
    fake.putAgent(
      makeAgent({
        id: "a_solo",
        workspaceId: undefined,
        metadata: { [PREFIX_METADATA_KEY]: "Quick check" },
      }),
    );

    const errors: unknown[] = [];
    const coord = new TitleCoordinator(
      fake.renameAgent,
      (err) => errors.push(err),
      await titleAdapter(),
    );
    const api = fake.api();

    // Cache-miss refresh path: active same-workspace predecessor inherits prefix + ordinal.
    const inherited = await coord.inheritHandoffMetadata(
      { workspaceId: "wks_1", metadata: { [PREDECESSOR_KEY]: "a1", turnCount: 4 } },
      api,
    );
    expect(inherited).toEqual({
      [PREDECESSOR_KEY]: "a1",
      turnCount: 4,
      [PREFIX_METADATA_KEY]: "Reviewer",
      [ORDINAL_METADATA_KEY]: 2,
    });

    // Respects explicit null prefix via Object.hasOwn.
    const explicitNull = await coord.inheritHandoffMetadata(
      {
        workspaceId: "wks_1",
        metadata: { [PREDECESSOR_KEY]: "a1", [PREFIX_METADATA_KEY]: null },
      },
      api,
    );
    expect(explicitNull).toEqual({
      [PREDECESSOR_KEY]: "a1",
      [PREFIX_METADATA_KEY]: null,
      [ORDINAL_METADATA_KEY]: 2,
    });

    // Archived predecessor inherits prefix only, not its already-freed ordinal.
    const fromArchived = await coord.inheritHandoffMetadata(
      { workspaceId: "wks_1", metadata: { [PREDECESSOR_KEY]: "a_arch" } },
      api,
    );
    expect(fromArchived).toEqual({
      [PREDECESSOR_KEY]: "a_arch",
      [PREFIX_METADATA_KEY]: "Docs",
    });

    // Different workspace or background predecessor returns undefined.
    expect(
      await coord.inheritHandoffMetadata(
        { workspaceId: "wks_other", metadata: { [PREDECESSOR_KEY]: "a1" } },
        api,
      ),
    ).toBeUndefined();
    expect(
      await coord.inheritHandoffMetadata(
        { workspaceId: "wks_1", metadata: { [PREDECESSOR_KEY]: "a_bg" } },
        api,
      ),
    ).toBeUndefined();

    // Standalone handoff inherits prefix only.
    const fromSolo = await coord.inheritHandoffMetadata(
      { workspaceId: null, metadata: { [PREDECESSOR_KEY]: "a_solo" } },
      api,
    );
    expect(fromSolo).toEqual({
      [PREDECESSOR_KEY]: "a_solo",
      [PREFIX_METADATA_KEY]: "Quick check",
    });

    // Refresh errors are reported and never break creation.
    fake.onRefreshAgent = async () => {
      throw new Error("lookup failed");
    };
    expect(
      await coord.inheritHandoffMetadata(
        { workspaceId: "wks_1", metadata: { [PREDECESSOR_KEY]: "a_missing" } },
        api,
      ),
    ).toBeUndefined();
    expect(errors).toHaveLength(1);

    coord.stop();
  });

  it("handles Continuity handoff without ordinal flicker, canceled handoffs in both event orders, and reopened predecessors", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "Auth refactor" }));
    fake.putAgent(
      makeAgent({
        id: "a1",
        workspaceId: "wks_1",
        title: "#1 - Auth refactor",
        metadata: { [ORDINAL_METADATA_KEY]: 1 },
        createdAt: "2026-12-18T00:01:00.000Z",
        lastUserMessageAt: "2026-12-18T00:05:00.000Z",
      }),
    );

    const coord = new TitleCoordinator(fake.renameAgent, () => {}, await titleAdapter());
    const api = fake.api();
    await coord.start(api);
    await coord.flush();
    expect(fake.renames).toEqual([]);

    // 1. Normal handoff: b1 inherits ordinal 1 and origin title while a1 is still active.
    const b1Meta = await coord.inheritHandoffMetadata(
      { workspaceId: "wks_1", metadata: { [PREDECESSOR_KEY]: "a1" } },
      api,
    );
    fake.putAgent(
      makeAgent({
        id: "b1",
        workspaceId: "wks_1",
        title: "#1 - Auth refactor",
        metadata: b1Meta ?? {},
        createdAt: "2026-12-18T00:10:00.000Z",
      }),
      true,
    );
    await coord.flush();
    // Zero rename flicker; b1 stays #1 - Auth refactor and a1 is untouched.
    expect(fake.renames).toEqual([]);
    expect(fake.agents.get("b1")?.title).toBe("#1 - Auth refactor");

    // Another unrelated agent c1 created during handoff gets #2, not #1.
    fake.putAgent(
      makeAgent({
        id: "c1",
        workspaceId: "wks_1",
        title: "New chat",
        createdAt: "2026-12-18T00:10:30.000Z",
      }),
      true,
    );
    await coord.flush();
    expect(fake.agents.get("c1")?.title).toBe("#2 - Auth refactor");

    // 2. Canceled handoff (stream "remove" arrives BEFORE agent.archive.after):
    // Workspace renames while b1 is active -> b1 updates, a1 stays skipped; then b1 cancels via remove.
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "OAuth rollout" }), true);
    await coord.flush();
    expect(fake.agents.get("b1")?.title).toBe("#1 - OAuth rollout");
    expect(fake.agents.get("a1")?.title).toBe("#1 - Auth refactor");

    fake.removeAgent("b1");
    coord.onAgentArchived("b1");
    await coord.flush();
    // a1 immediately resumes ownership and syncs to #1 - OAuth rollout!
    expect(fake.agents.get("a1")?.title).toBe("#1 - OAuth rollout");

    // 3. Canceled handoff (agent.archive.after arrives BEFORE stream event):
    const b2Meta = await coord.inheritHandoffMetadata(
      { workspaceId: "wks_1", metadata: { [PREDECESSOR_KEY]: "a1" } },
      api,
    );
    fake.putAgent(
      makeAgent({
        id: "b2",
        workspaceId: "wks_1",
        title: "#1 - OAuth rollout",
        metadata: b2Meta ?? {},
        createdAt: "2026-12-18T00:12:00.000Z",
      }),
      true,
    );
    await coord.flush();
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "Session cleanup" }), true);
    await coord.flush();
    expect(fake.agents.get("a1")?.title).toBe("#1 - OAuth rollout");

    coord.onAgentArchived("b2");
    await coord.flush();
    expect(fake.agents.get("a1")?.title).toBe("#1 - Session cleanup");

    // 4. Reopened predecessor: new human input arrives on a1 after b3 was created.
    const b3Meta = await coord.inheritHandoffMetadata(
      { workspaceId: "wks_1", metadata: { [PREDECESSOR_KEY]: "a1" } },
      api,
    );
    fake.putAgent(
      makeAgent({
        id: "b3",
        workspaceId: "wks_1",
        title: "#1 - Session cleanup",
        metadata: b3Meta ?? {},
        createdAt: "2026-12-18T00:15:00.000Z",
      }),
      true,
    );
    await coord.flush();
    fake.renames.length = 0;

    // Human replies to a1 after b3's creation -> a1 reopens!
    const currentA1 = fake.agents.get("a1");
    if (!currentA1) throw new Error("missing a1");
    fake.putAgent({ ...currentA1, lastUserMessageAt: "2026-12-18T00:16:00.000Z" }, true);
    await coord.flush();

    // Successor b3 retains #1 with zero flicker; reopened a1 gets #3 (since c1 holds #2).
    expect(fake.agents.get("b3")?.title).toBe("#1 - Session cleanup");
    expect(fake.agents.get("a1")?.title).toBe("#3 - Session cleanup");
    expect(fake.agents.get("a1")?.metadata?.[ORDINAL_METADATA_KEY]).toBe(3);

    // Reopened a1 also responds to set_titles cleanly.
    const a1Rename = await coord.handleSetTitles(
      { agentPrefix: "Follow-up" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(a1Rename.isError).toBeFalsy();
    expect(fake.agents.get("a1")?.title).toBe("Follow-up - Session cleanup");

    // 5. Calling set_titles directly on a quietly-superseded predecessor reopens it too.
    const b4Meta = await coord.inheritHandoffMetadata(
      { workspaceId: "wks_1", metadata: { [PREDECESSOR_KEY]: "b3" } },
      api,
    );
    fake.putAgent(
      makeAgent({
        id: "b4",
        workspaceId: "wks_1",
        title: "#1 - Session cleanup",
        metadata: b4Meta ?? {},
        createdAt: "2026-12-18T00:20:00.000Z",
      }),
      true,
    );
    await coord.flush();
    const b3Direct = await coord.handleSetTitles(
      { agentPrefix: "Original" },
      { id: "b3", workspaceId: "wks_1" },
      api,
    );
    expect(b3Direct.isError).toBeFalsy();
    expect(fake.agents.get("b4")?.title).toBe("#1 - Session cleanup");
    expect(fake.agents.get("b3")?.title).toBe("Original - Session cleanup");

    coord.stop();
  });
});

describe("ownToolApproval and guidance", () => {
  it("auto-approves set_titles across harness permission shapes and ignores other tools", () => {
    const names = ["set_titles"] as const;
    expect(
      ownToolApproval(
        { mcp: { server: "paseo", tool: "set_titles" } } as unknown as AgentPermissionRequest,
        names,
      ),
    ).toEqual({ behavior: "allow" });
    expect(
      ownToolApproval(
        { mcp: { server: "paseo", tool: "other" } } as unknown as AgentPermissionRequest,
        names,
      ),
    ).toBeUndefined();
    expect(
      ownToolApproval(
        { name: "mcp__paseo__set_titles" } as unknown as AgentPermissionRequest,
        names,
      ),
    ).toEqual({ behavior: "allow" });
    expect(
      ownToolApproval(
        {
          name: "call_mcp_tool",
          input: { ServerName: "paseo", ToolName: "set_titles" },
        } as unknown as AgentPermissionRequest,
        names,
      ),
    ).toEqual({ behavior: "allow" });
    expect(
      ownToolApproval(
        {
          metadata: { serverName: "paseo" },
          description: 'Allow MCP tool "set_titles" on server "paseo"?',
        } as unknown as AgentPermissionRequest,
        names,
      ),
    ).toEqual({ behavior: "allow" });
    expect(
      ownToolApproval(
        {
          metadata: { serverName: "paseo" },
          description: 'Allow MCP tool "rename_workspace" on server "paseo"?',
        } as unknown as AgentPermissionRequest,
        names,
      ),
    ).toBeUndefined();
    expect(
      ownToolApproval(
        {
          provider: "omp",
          kind: "question",
          name: "OMP select",
          title: "Allow tool: set_titles",
          metadata: { extensionUiMethod: "select", answerHeader: "Decision" },
          input: { questions: [{ options: [{ label: "Approve Once" }, { label: "Deny" }] }] },
        } as unknown as AgentPermissionRequest,
        names,
      ),
    ).toEqual({ behavior: "allow", updatedInput: { answers: { Decision: "Approve Once" } } });
  });

  it("renders guidance tailored to workspace state", () => {
    const withTitle = buildGuidance({
      hasWorkspace: true,
      workspaceTitle: "Auth refactor",
      agentPrefix: "Reviewer",
    });
    expect(withTitle).toContain(
      'At session open: workspace title "Auth refactor", agent prefix "Reviewer"',
    );
    expect(withTitle).toContain("Paseo titles new workspaces automatically");

    const untitled = buildGuidance({
      hasWorkspace: true,
      workspaceTitle: null,
      agentPrefix: null,
    });
    expect(untitled).not.toContain("At session open:");

    const standalone = buildGuidance({
      hasWorkspace: false,
      workspaceTitle: null,
      agentPrefix: null,
    });
    expect(standalone).toContain("has no workspace");
    expect(standalone).toContain("full concise topic title");
    expect(standalone).not.toContain("At session open:");

    const standaloneSaved = buildGuidance({
      hasWorkspace: false,
      workspaceTitle: null,
      agentPrefix: "Quick check",
    });
    expect(standaloneSaved).toContain('At session open: title "Quick check" (may change later).');
  });
});

describe("contribute plugin entrypoint", () => {
  it("wires hooks for handoff inheritance, interactive open guidance, permission approval, and cleanup", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-titles-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("PASEO_CLI", join(home, "unused"));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    });
    const fake = new FakePaseo();
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "Auth refactor" }));
    fake.putAgent(
      makeAgent({
        id: "a1",
        workspaceId: "wks_1",
        title: "Reviewer - Auth refactor",
        metadata: { [PREFIX_METADATA_KEY]: "Reviewer", [ORDINAL_METADATA_KEY]: 1 },
      }),
    );

    const permissionResponses: Array<{ requestId: string; response: unknown }> = [];
    const baseApi = fake.api();
    const api = {
      ...baseApi,
      hosts: { list: async () => ({ self: { serverId: "test" } }) },
      config: {
        get: async () => ({
          config: {
            plugins: { "hypnotox-workspace-titles": { path: join(import.meta.dirname, "..") } },
          },
        }),
      },
      agents: {
        ...baseApi.agents,
        ref: (agent: string | PaseoAgent) => ({
          ...baseApi.agents.ref(agent),
          respondToPermission: async (opts: { requestId: string; response: unknown }) => {
            permissionResponses.push(opts);
          },
        }),
      },
    } as unknown as PaseoApi;

    const hooks = new Map<
      string,
      (payload: unknown, ctx: { paseo: PaseoApi }) => Promise<unknown>
    >();
    const removed: string[] = [];
    const server = {
      addHook: (
        name: string,
        handler: (payload: unknown, ctx: { paseo: PaseoApi }) => Promise<unknown>,
      ) => {
        const previous = hooks.get(name);
        hooks.set(name, async (payload, context) => {
          await previous?.(payload, context);
          return handler(payload, context);
        });
        return () => removed.push(name);
      },
    } as unknown as PluginServerContext;

    const dispose = contribute(server);
    onTestFinished(dispose);

    // agent.create.before inherits prefix and ordinal from active predecessor.
    const createBefore = hooks.get("agent.create.before");
    expect(createBefore).toBeDefined();
    const created = (await createBefore?.(
      { request: { workspaceId: "wks_1", metadata: { [PREDECESSOR_KEY]: "a1" } } },
      { paseo: api },
    )) as { metadata: Record<string, JsonValue> } | undefined;
    expect(created?.metadata).toEqual({
      [PREDECESSOR_KEY]: "a1",
      [PREFIX_METADATA_KEY]: "Reviewer",
      [ORDINAL_METADATA_KEY]: 1,
    });

    // agent.open.before attaches set_titles + guidance for interactive tool-capable opens only.
    const openBefore = hooks.get("agent.open.before");
    const openResult = (await openBefore?.(
      {
        request: {
          purpose: "interactive",
          background: false,
          workspaceId: "wks_1",
          capabilities: { tools: true },
          metadata: { [PREFIX_METADATA_KEY]: "Reviewer" },
          tools: [],
          appendSystemPrompt: [],
        },
      },
      { paseo: api },
    )) as
      | {
          tools: Array<{
            name: string;
            execute: (
              input: Record<string, unknown>,
              ctx: { agent: { id: string; workspaceId: string | null }; paseo: PaseoApi },
            ) => Promise<{ isError?: boolean; text?: string }>;
          }>;
          appendSystemPrompt: string[];
        }
      | undefined;
    expect(openResult?.tools.map((t) => t.name)).toEqual(["set_titles"]);
    expect(openResult?.appendSystemPrompt[0]).toContain('workspace title "Auth refactor"');
    expect(openResult?.appendSystemPrompt[0]).toContain('agent prefix "Reviewer"');

    // Execute the wired set_titles tool end-to-end (read-only inspection).
    const inspectResult = await openResult?.tools[0]?.execute(
      {},
      { agent: { id: "a1", workspaceId: "wks_1" }, paseo: api },
    );
    expect(inspectResult?.isError).toBeFalsy();
    expect(inspectResult?.text).toContain('Workspace: "Auth refactor"');
    expect(inspectResult?.text).toContain('Agent prefix: "Reviewer" (custom)');

    // Exercise the installed worker bundle without triggering an external agent rename.
    const write = await openResult?.tools[0]?.execute(
      { workspace: "Auth refactor" },
      { agent: { id: "a1", workspaceId: "wks_1" }, paseo: api },
    );
    expect(write?.isError, write?.text).toBeFalsy();
    expect(fake.workspaceTitleWrites).toEqual([{ workspaceId: "wks_1", title: "Auth refactor" }]);

    const bgResult = await openBefore?.(
      {
        request: {
          purpose: "interactive",
          background: true,
          workspaceId: "wks_1",
          capabilities: { tools: true },
          metadata: {},
          tools: [],
        },
      },
      { paseo: api },
    );
    expect(bgResult).toBeUndefined();

    // agent.permission.before auto-approves set_titles and ignores unrelated tools.
    const permBefore = hooks.get("agent.permission.before");
    await permBefore?.(
      {
        agent: { id: "a1" },
        request: { id: "perm_1", mcp: { server: "paseo", tool: "set_titles" } },
      },
      { paseo: api },
    );
    await permBefore?.(
      {
        agent: { id: "a1" },
        request: { id: "perm_2", mcp: { server: "paseo", tool: "other_tool" } },
      },
      { paseo: api },
    );
    expect(permissionResponses).toEqual([{ requestId: "perm_1", response: { behavior: "allow" } }]);

    await dispose();
    expect(removed.filter((name) => name === "agent.open.before")).toHaveLength(2);
    expect(new Set(removed)).toEqual(new Set(hooks.keys()));
  });
});

describe("project-prefixed workspaces (Better Projects compatibility)", () => {
  it("strips active project prefixes from agent titles, guidance, and set_titles inspection while writing prefixed titles in one shot", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(
      makeWorkspace({
        id: "wks_1",
        title: "PBP - Explore auth",
        metadata: { [WORKSPACE_PREFIX_KEY]: "PBP" },
      }),
    );
    fake.putAgent(makeAgent({ id: "a1", workspaceId: "wks_1", title: "Raw prompt" }));

    const coord = new TitleCoordinator(fake.renameAgent, () => {}, await titleAdapter(), {
      prefixCoalesceMs: 10,
    });
    const api = fake.api();
    await coord.start(api);
    await coord.flush();

    // Option C: agent title carries the clean topic without the project key.
    expect(fake.agents.get("a1")?.title).toBe("#1 - Explore auth");

    // Inspection shows clean topic, saved prefixed display, and unambiguous Agent prefix label.
    const inspect = await coord.handleSetTitles({}, { id: "a1", workspaceId: "wks_1" }, api);
    expect(inspect.isError).toBeFalsy();
    expect(inspect.text).toContain('Workspace: "Explore auth" (displayed as "PBP - Explore auth")');
    expect(inspect.text).toContain('Agent: "#1 - Explore auth"');
    expect(inspect.text).toContain("Agent prefix: #1 (default)");

    // Passing plain topic writes "PBP - Implement OAuth" directly in one setTitle call.
    const writePlain = await coord.handleSetTitles(
      { workspace: "Implement OAuth" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(writePlain.isError).toBeFalsy();
    expect(fake.workspaces.get("wks_1")?.title).toBe("PBP - Implement OAuth");
    expect(fake.agents.get("a1")?.title).toBe("#1 - Implement OAuth");
    expect(writePlain.text).toContain(
      'Workspace: "Implement OAuth" (saved as "PBP - Implement OAuth")',
    );

    // Passing a redundant leading project prefix strips it once without doubling.
    const writeDup = await coord.handleSetTitles(
      { workspace: "PBP - Fix tokens" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(writeDup.isError).toBeFalsy();
    expect(fake.workspaces.get("wks_1")?.title).toBe("PBP - Fix tokens");
    expect(fake.agents.get("a1")?.title).toBe("#1 - Fix tokens");

    // Passing bare separator rejects BEFORE mutating agentPrefix.
    const metaWritesBefore = fake.metadataWrites.length;
    const writeBare = await coord.handleSetTitles(
      { workspace: "PBP - ", agentPrefix: "Reviewer" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(writeBare.isError).toBe(true);
    const writeBlank = await coord.handleSetTitles(
      { workspace: "   ", agentPrefix: "Reviewer" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(writeBlank.isError).toBe(true);
    expect(fake.workspaceTitleWrites).toEqual([
      { workspaceId: "wks_1", title: "PBP - Implement OAuth" },
      { workspaceId: "wks_1", title: "PBP - Fix tokens" },
    ]);
    expect(fake.metadataWrites.length).toBe(metaWritesBefore);
    expect(fake.workspaces.get("wks_1")?.title).toBe("PBP - Fix tokens");

    // Agent-prefix-only response also reports clean topic + saved prefixed form consistently.
    const prefixOnly = await coord.handleSetTitles(
      { agentPrefix: "Reviewer" },
      { id: "a1", workspaceId: "wks_1" },
      api,
    );
    expect(prefixOnly.isError).toBeFalsy();
    expect(fake.agents.get("a1")?.title).toBe("Reviewer - Fix tokens");
    expect(prefixOnly.text).toContain('Workspace: "Fix tokens" (saved as "PBP - Fix tokens")');

    coord.stop();
  });

  it("writes prefixed title on first set_titles for an untitled tagged workspace and falls back cleanly after uninstall", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(
      makeWorkspace({
        id: "wks_new",
        title: null,
        metadata: { [WORKSPACE_PREFIX_KEY]: "PBP" },
      }),
    );
    fake.putAgent(makeAgent({ id: "a1", workspaceId: "wks_new", title: "Raw prompt" }));

    const coord = new TitleCoordinator(fake.renameAgent, () => {}, await titleAdapter(), {
      prefixCoalesceMs: 10,
    });
    const api = fake.api();
    await coord.start(api);
    await coord.flush();

    const inspectUntitled = await coord.handleSetTitles(
      {},
      { id: "a1", workspaceId: "wks_new" },
      api,
    );
    expect(inspectUntitled.text).toContain('project prefix "PBP - "');

    const firstWrite = await coord.handleSetTitles(
      { workspace: "Kickoff" },
      { id: "a1", workspaceId: "wks_new" },
      api,
    );
    expect(firstWrite.isError).toBeFalsy();
    expect(fake.workspaces.get("wks_new")?.title).toBe("PBP - Kickoff");
    expect(fake.agents.get("a1")?.title).toBe("#1 - Kickoff");

    // Simulate Better Projects uninstalled and user manually removing "PBP - " in Paseo UI.
    fake.putWorkspace(
      makeWorkspace({
        id: "wks_new",
        title: "Plain title",
        metadata: { [WORKSPACE_PREFIX_KEY]: "PBP" },
      }),
      true,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    await coord.flush();
    expect(fake.agents.get("a1")?.title).toBe("#1 - Plain title");

    // Subsequent set_titles no longer re-applies the stale prefix.
    const nextWrite = await coord.handleSetTitles(
      { workspace: "Next topic" },
      { id: "a1", workspaceId: "wks_new" },
      api,
    );
    expect(nextWrite.isError).toBeFalsy();
    expect(fake.workspaceTitleWrites).toEqual([
      { workspaceId: "wks_new", title: "PBP - Kickoff" },
      { workspaceId: "wks_new", title: "Next topic" },
    ]);
    expect(fake.workspaces.get("wks_new")?.title).toBe("Next topic");
    expect(fake.agents.get("a1")?.title).toBe("#1 - Next topic");

    coord.stop();
  });

  it("coalesces non-atomic setTitle + setMetadata key changes without bouncing agent titles", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(
      makeWorkspace({
        id: "wks_1",
        title: "PBP - Design",
        metadata: { [WORKSPACE_PREFIX_KEY]: "PBP" },
      }),
    );
    fake.putAgent(
      makeAgent({
        id: "a1",
        workspaceId: "wks_1",
        title: "#1 - Design",
        metadata: { [ORDINAL_METADATA_KEY]: 1 },
      }),
    );

    const coord = new TitleCoordinator(fake.renameAgent, () => {}, await titleAdapter(), {
      prefixCoalesceMs: 30,
    });
    const api = fake.api();
    await coord.start(api);
    await coord.flush();
    const renamesBefore = fake.renames.length;

    // Better Projects changes key PBP -> BP: setTitle arrives first, then setMetadata 10ms later.
    fake.putWorkspace(
      makeWorkspace({
        id: "wks_1",
        title: "BP - Design",
        metadata: { [WORKSPACE_PREFIX_KEY]: "PBP" },
      }),
      true,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    fake.putWorkspace(
      makeWorkspace({
        id: "wks_1",
        title: "BP - Design",
        metadata: { [WORKSPACE_PREFIX_KEY]: "BP" },
      }),
      true,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    await coord.flush();

    expect(fake.renames.length).toBe(renamesBefore);
    expect(fake.agents.get("a1")?.title).toBe("#1 - Design");
    coord.stop();
  });

  it("renders session-open guidance with clean topic and automatic project prefix note only when active", () => {
    const titledPrefixed = buildGuidance({
      hasWorkspace: true,
      workspaceTitle: "Auth refactor",
      projectPrefix: "PBP",
      agentPrefix: "Reviewer",
    });
    expect(titledPrefixed).toContain('workspace title "Auth refactor"');
    expect(titledPrefixed).toContain('project prefix "PBP - "');
    expect(titledPrefixed).toContain("pass only the topic");

    const untitledPrefixed = buildGuidance({
      hasWorkspace: true,
      workspaceTitle: null,
      projectPrefix: "PBP",
      agentPrefix: null,
    });
    expect(untitledPrefixed).toContain('workspace is untitled (project prefix "PBP - "');
    expect(untitledPrefixed).toContain("pass only the topic");

    const unprefixed = buildGuidance({
      hasWorkspace: true,
      workspaceTitle: "Auth refactor",
      projectPrefix: null,
      agentPrefix: null,
    });
    expect(unprefixed).not.toContain("project prefix");
  });

  it("coalesces first-time key assignment (null -> KEY) and blocks agent churn from flushing mid-coalesce", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "Design", metadata: {} }));
    fake.putAgent(
      makeAgent({
        id: "a1",
        workspaceId: "wks_1",
        title: "#1 - Design",
        metadata: { [ORDINAL_METADATA_KEY]: 1 },
      }),
    );

    const coord = new TitleCoordinator(fake.renameAgent, () => {}, await titleAdapter(), {
      prefixCoalesceMs: 30,
    });
    const api = fake.api();
    await coord.start(api);
    await coord.flush();
    const renamesBefore = fake.renames.length;

    // Better Projects applies key PBP for the first time: setTitle arrives before setMetadata.
    fake.putWorkspace(makeWorkspace({ id: "wks_1", title: "PBP - Design", metadata: {} }), true);
    // An unrelated agent activity update arrives mid-coalesce; it must not flush "#1 - PBP - Design".
    fake.putAgent(
      makeAgent({
        id: "a1",
        workspaceId: "wks_1",
        title: "#1 - Design",
        lastUserMessageAt: "2026-12-25T17:50:00.000Z",
        metadata: { [ORDINAL_METADATA_KEY]: 1 },
      }),
      true,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    fake.putWorkspace(
      makeWorkspace({
        id: "wks_1",
        title: "PBP - Design",
        metadata: { [WORKSPACE_PREFIX_KEY]: "PBP" },
      }),
      true,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    await coord.flush();

    expect(fake.renames.length).toBe(renamesBefore);
    expect(fake.agents.get("a1")?.title).toBe("#1 - Design");
    coord.stop();
  });

  it("recovers WorkspaceFeed after stream error and drops removed workspaces on reconnect reset", async () => {
    const fake = new FakePaseo();
    fake.putWorkspace(makeWorkspace({ id: "wks_old", title: "Old" }));
    fake.putAgent(makeAgent({ id: "a1", workspaceId: "wks_new", title: "Raw prompt" }));

    let wsObserver:
      | {
          snapshot: (page: {
            entries: PaseoWorkspace[];
            pageInfo: { hasMore: boolean; nextCursor: string | null };
          }) => void;
          update: (message: { type: "workspace_update"; payload: PaseoWorkspaceUpdate }) => void;
          error: (error: unknown) => void;
        }
      | undefined;
    let wsListCount = 0;
    const baseApi = fake.api();
    const api = {
      ...baseApi,
      workspaces: {
        ...baseApi.workspaces,
        list: async (options?: { subscribe?: Record<string, never> }) => {
          const page = {
            entries: [...fake.workspaces.values()],
            pageInfo: { hasMore: false, nextCursor: null },
          };
          if (!options?.subscribe) return page;
          wsListCount++;
          return {
            ...page,
            subscriptionId: `sub_w_${wsListCount}`,
            subscription: {
              subscribe: (obs: NonNullable<typeof wsObserver>) => {
                wsObserver = obs;
                obs.snapshot(page);
                return () => {
                  wsObserver = undefined;
                };
              },
              release: async () => {},
            },
          };
        },
      },
    } as unknown as PaseoApi;

    const errors: unknown[] = [];
    const coord = new TitleCoordinator(
      fake.renameAgent,
      (e) => errors.push(e),
      await titleAdapter(),
      {
        prefixCoalesceMs: 10,
      },
    );
    await coord.start(api);
    await coord.flush();
    expect(wsListCount).toBe(1);

    // Fatal stream error marks workspace feed disconnected so next start() recovers cleanly.
    wsObserver?.error(new Error("workspace stream dropped"));
    expect(errors).toHaveLength(1);

    // Meanwhile wks_old was removed and wks_new appeared with a project prefix.
    fake.workspaces.delete("wks_old");
    fake.workspaces.set(
      "wks_new",
      makeWorkspace({
        id: "wks_new",
        title: "PBP - Recovered",
        metadata: { [WORKSPACE_PREFIX_KEY]: "PBP" },
      }),
    );

    await coord.start(api);
    await coord.flush();
    expect(wsListCount).toBe(2);
    expect(fake.agents.get("a1")?.title).toBe("#1 - Recovered");
    // Removed workspace was cleared on reset (refresh returns null, not stale cached "Old").
    expect(await coord.currentWorkspaceState("wks_old", api)).toEqual({
      workspaceTitle: null,
      projectPrefix: null,
    });
    coord.stop();
  });
});
