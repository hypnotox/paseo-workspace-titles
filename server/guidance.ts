export const SET_TITLES_TOOL_NAME = "set_titles";

export const SET_TITLES_TOOL_DESCRIPTION =
  "Inspect (with no arguments) or update the Paseo workspace topic title and/or this agent's prefix when the session's topic shifts.";

export interface GuidanceInput {
  readonly hasWorkspace: boolean;
  readonly workspaceTitle: string | null;
  readonly projectPrefix?: string | null | undefined;
  readonly agentPrefix: string | null;
}

/** Compact system-prompt guidance appended on interactive session open. */
export function buildGuidance(input: GuidanceInput): string {
  if (!input.hasWorkspace) {
    const lines = [
      `Paseo titles: This session has no workspace; \`${SET_TITLES_TOOL_NAME}({ agentPrefix })\` sets this agent's full concise topic title directly (about 3–7 words, non-empty).`,
      "- Update the title only when the topic or goal meaningfully shifts, never for phase changes or progress updates.",
      `- Call \`${SET_TITLES_TOOL_NAME}\` with no arguments to check the current title.`,
    ];
    if (input.agentPrefix !== null) {
      lines.push(`At session open: title "${input.agentPrefix}" (may change later).`);
    }
    return lines.join("\n");
  }

  const lines = [
    `Paseo titles: \`${SET_TITLES_TOOL_NAME}\` updates the workspace topic (\`workspace\`) and your optional agent prefix (\`agentPrefix\`). Paseo titles new workspaces automatically on the first prompt, and active agents in a workspace mirror \`<agentPrefix> - <workspace>\` (default \`#1\`, \`#2\`, ...), so changing \`workspace\` updates all of them.`,
    "- Update `workspace` only when the topic or goal meaningfully shifts after initial titling: a question turns into implementation, a finished task moves to an unrelated follow-up, or a brainstorm settles into a concrete goal.",
    "- Do not update `workspace` for phase changes within the same task (planning, coding, debugging, testing, committing) or progress prefixes (`WIP`, `Done`). Expect 0–2 calls in a typical session.",
    "- Keep `workspace` concise (about 3–7 words).",
    "- Leave `agentPrefix` unset by default; set a short role prefix (1–2 words, e.g. `Reviewer`) only to distinguish a specialized agent in a multi-agent workspace, or pass `agentPrefix: null` to reset it to `#N`.",
    `- Call \`${SET_TITLES_TOOL_NAME}\` with no arguments to check the current titles.`,
  ];

  const projectPrefix = input.projectPrefix ?? null;
  const openState: string[] = [];
  if (input.workspaceTitle !== null) {
    openState.push(
      projectPrefix !== null
        ? `workspace title "${input.workspaceTitle}" (project prefix "${projectPrefix} - " is added automatically in Paseo; pass only the topic to \`workspace\`)`
        : `workspace title "${input.workspaceTitle}"`,
    );
  } else if (projectPrefix !== null) {
    openState.push(
      `workspace is untitled (project prefix "${projectPrefix} - " is added automatically in Paseo once titled; pass only the topic to \`workspace\`)`,
    );
  }
  if (input.agentPrefix !== null) {
    openState.push(`agent prefix "${input.agentPrefix}"`);
  }
  if (openState.length > 0) {
    lines.push(`At session open: ${openState.join(", ")} (may change later).`);
  }
  return lines.join("\n");
}
