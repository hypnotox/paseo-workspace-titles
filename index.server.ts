import type { PluginServerContext } from "@getpaseo/plugin/server";
import { type Adapter, createAdapter } from "paseo-plugin-core/runtime";
import { appendSessionTools } from "paseo-plugin-core/sdk";
import { createCliAgentRenamer } from "./server/agent-rename.js";
import { createSetTitlesTool, TitleCoordinator } from "./server/coordinator.js";
import { buildGuidance, SET_TITLES_TOOL_NAME } from "./server/guidance.js";
import { ownToolApproval } from "./server/permissions.js";
import { readAgentTitleMeta } from "./server/titles.js";

const report = (error: unknown) => console.error("workspace-titles:", error);
const TOOL_NAMES = [SET_TITLES_TOOL_NAME] as const;

export default createAdapter({ id: "hypnotox-workspace-titles", report }, contribute);

function contribute(server: PluginServerContext, adapter: Adapter) {
  const coordinator = new TitleCoordinator(createCliAgentRenamer(), report, adapter);
  const setTitlesTool = createSetTitlesTool(coordinator);

  const startFeeds = (paseo: Parameters<TitleCoordinator["start"]>[0]) => {
    void coordinator.start(paseo).catch(report);
  };

  const removeCreateBefore = server.addHook(
    "agent.create.before",
    async ({ request }, { paseo }) => {
      const metadata = await coordinator.inheritHandoffMetadata(request, paseo);
      if (metadata === undefined) return;
      return { ...request, metadata };
    },
  );

  const removeOpen = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    startFeeds(paseo);
    if (request.purpose !== "interactive" || request.background) return;
    if (!request.capabilities.tools) return;

    const { prefix } = readAgentTitleMeta(request.metadata);
    const { workspaceTitle, projectPrefix } =
      request.workspaceId !== null
        ? await coordinator.currentWorkspaceState(request.workspaceId, paseo)
        : { workspaceTitle: null, projectPrefix: null };

    const guidance = buildGuidance({
      hasWorkspace: request.workspaceId !== null,
      workspaceTitle,
      projectPrefix,
      agentPrefix: prefix,
    });

    return appendSessionTools(request, [setTitlesTool], [guidance]);
  });

  // Auto-approve `set_titles` across harness permission modes so renaming never stalls a turn.
  const removePermission = server.addHook(
    "agent.permission.before",
    async ({ agent, request }, { paseo }) => {
      const response = ownToolApproval(request, TOOL_NAMES);
      if (response === undefined) return;
      await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response });
    },
  );

  const removeCreate = server.addHook("agent.create.after", async (_payload, { paseo }) => {
    startFeeds(paseo);
  });

  const removeTurn = server.addHook("agent.turn.before", async (_payload, { paseo }) => {
    startFeeds(paseo);
  });

  const removeAgentArchive = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    startFeeds(paseo);
    coordinator.onAgentArchived(agent.id);
  });

  const removeWorkspaceCreate = server.addHook(
    "workspace.create.after",
    async (_payload, { paseo }) => {
      startFeeds(paseo);
    },
  );

  const removeWorkspaceArchive = server.addHook(
    "workspace.archive.after",
    async ({ workspace }, { paseo }) => {
      startFeeds(paseo);
      coordinator.onWorkspaceArchived(workspace.id);
    },
  );

  return () => {
    removeWorkspaceArchive();
    removeWorkspaceCreate();
    removeAgentArchive();
    removeTurn();
    removeCreate();
    removePermission();
    removeOpen();
    removeCreateBefore();
    coordinator.stop();
  };
}
