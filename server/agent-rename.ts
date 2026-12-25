import { execCommand } from "@getpaseo/plugin/server";
import { errorMessage } from "paseo-plugin-core";

const DEFAULT_CLI_TIMEOUT_MS = 15_000;

export type AgentRenamer = (agentId: string, name: string) => Promise<void>;

export interface CliAgentRenamerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

function cliErrorDetail(error: unknown, cli: string): string {
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; killed?: unknown; stderr?: unknown };
    if (record.code === "ENOENT") {
      return `Paseo CLI ("${cli}") not found on daemon PATH. Install paseo on PATH or set PASEO_CLI.`;
    }
    if (record.killed === true || record.code === "ETIMEDOUT") {
      return "Paseo CLI timed out.";
    }
    if (typeof record.stderr === "string" && record.stderr.trim().length > 0) {
      return record.stderr.trim();
    }
  }
  return errorMessage(error);
}

/**
 * Renames an agent via the local `paseo` CLI because `@getpaseo/client` does
 * not expose `updateAgent` on `PaseoAgentHandle`. Uses Paseo's `execCommand`
 * (no shell on POSIX, safe quoting for Windows `.cmd` shims) and `--name=<title>`
 * so titles starting with `-` are never parsed as flags.
 */
export function createCliAgentRenamer(options: CliAgentRenamerOptions = {}): AgentRenamer {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  return async (agentId: string, name: string): Promise<void> => {
    const sourceEnv = options.env ?? process.env;
    const cli = sourceEnv.PASEO_CLI?.trim() || "paseo";
    const args = ["agent", "update", agentId, `--name=${name}`];
    const home = sourceEnv.PASEO_HOME?.trim();
    if (home) {
      args.push("--home", home);
    }
    const env: NodeJS.ProcessEnv = { ...sourceEnv };
    delete env.PASEO_HOST;
    delete env.PASEO_PASSWORD;
    try {
      await execCommand(cli, args, { timeout: timeoutMs, env });
    } catch (error) {
      throw new Error(`Failed to rename agent ${agentId}: ${cliErrorDetail(error, cli)}`, {
        cause: error,
      });
    }
  };
}
