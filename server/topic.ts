import { isRecord, planWorkspaceTopicWrite, WORKSPACE_PREFIX_KEY } from "paseo-plugin-core";
import type { Feature, Json } from "paseo-plugin-core/runtime/modules";

export const SET_WORKSPACE_TITLE = "workspace.title.set";

function validate(input: Json): asserts input is { topic: string; prefix: string | null } {
  if (
    !isRecord(input) ||
    typeof input.topic !== "string" ||
    (input.prefix !== null && typeof input.prefix !== "string")
  ) {
    throw new Error("Expected a workspace topic and active project prefix.");
  }
  if (!input.topic.trim()) throw new Error("workspace title must not be empty.");
}

export default {
  operations: {
    [SET_WORKSPACE_TITLE]: {
      validate,
      execute(input) {
        validate(input);
        // The adapter already resolved whether the stored key is active.
        const plan = planWorkspaceTopicWrite(
          { metadata: { [WORKSPACE_PREFIX_KEY]: input.prefix } },
          input.topic,
        );
        if (!plan) {
          throw new Error(
            `workspace title must include a topic after removing project prefix "${input.prefix} - ".`,
          );
        }
        return plan.savedTitle;
      },
    },
  },
} satisfies Feature;
