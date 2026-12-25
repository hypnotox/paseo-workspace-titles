import {
  normalizeWorkspaceText,
  readTopicInput,
  WORKSPACE_PREFIX_SEPARATOR,
} from "paseo-plugin-core/contracts/better-projects";
import {
  SET_WORKSPACE_TITLE,
  type WorkspaceTitleInput,
} from "paseo-plugin-core/contracts/workspace-titles";
import type { Feature, Json } from "paseo-plugin-core/runtime/modules";

function validate(input: Json): asserts input is WorkspaceTitleInput {
  if (!SET_WORKSPACE_TITLE.isInput(input)) {
    throw new Error("Expected a workspace topic and active project prefix.");
  }
  if (!input.topic.trim()) throw new Error("workspace title must not be empty.");
}

export default {
  operations: {
    [SET_WORKSPACE_TITLE.name]: {
      validate,
      execute(input) {
        validate(input);
        const prefix = normalizeWorkspaceText(input.prefix);
        const topic = readTopicInput(input.topic, prefix);
        if (topic === null) {
          throw new Error(
            `workspace title must include a topic after removing project prefix "${input.prefix}${WORKSPACE_PREFIX_SEPARATOR}".`,
          );
        }
        // A second leading prefix is part of the topic and must survive the write.
        return prefix === null ? topic : `${prefix}${WORKSPACE_PREFIX_SEPARATOR}${topic}`;
      },
    },
  },
} satisfies Feature;
