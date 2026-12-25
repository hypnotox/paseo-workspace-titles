import type { PluginHooks } from "@getpaseo/plugin/server";

export type {
  AgentPermissionRequest,
  PaseoAgent,
  PaseoAgentUpdate,
  PaseoApi,
  PaseoWorkspace,
  PaseoWorkspaceUpdate,
} from "paseo-plugin-core/sdk";

export type JsonValue = PluginHooks["agent.turn.after"]["payload"]["agent"]["metadata"][string];
