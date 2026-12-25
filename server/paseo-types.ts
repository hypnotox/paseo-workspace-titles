import type { PluginHooks } from "@getpaseo/plugin/server";
import type { PaseoApi } from "paseo-plugin-core/sdk";

export type {
  AgentPermissionRequest,
  PaseoAgent,
  PaseoAgentUpdate,
  PaseoApi,
} from "paseo-plugin-core/sdk";

export type PaseoWorkspaceUpdate = Parameters<
  Parameters<PaseoApi["workspaces"]["subscribe"]>[0]
>[0];
export type PaseoWorkspace = Extract<PaseoWorkspaceUpdate, { kind: "upsert" }>["workspace"];

export type JsonValue = PluginHooks["agent.turn.after"]["payload"]["agent"]["metadata"][string];
