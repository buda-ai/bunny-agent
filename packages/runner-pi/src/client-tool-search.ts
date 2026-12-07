import type { Api, Model } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import type {
  AgentSession,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { PiToolRef } from "./tool-refs.js";
import {
  normalizeBaseUrl,
  parseToolSearchConfig,
} from "./tool-search-config.js";

export const PI_TOOL_SEARCH = "tool_search";

export function getDeferredToolNamespaces(
  model: Model<Api>,
  rawConfig: string | undefined,
  toolRefs: PiToolRef[] | undefined,
  allowedTools: string[] | undefined,
) {
  const config = parseToolSearchConfig(rawConfig);
  if (
    !config ||
    (model.api !== "openai-completions" &&
      model.api !== "openai-responses" &&
      model.api !== "anthropic-messages") ||
    config.model !== model.id ||
    normalizeBaseUrl(config.baseUrl) !== normalizeBaseUrl(model.baseUrl) ||
    !toolRefs?.length ||
    toolRefs.some((tool) => tool.name === PI_TOOL_SEARCH)
  ) {
    return new Map<string, NonNullable<ToolDefinition["namespace"]>>();
  }

  const allowed = allowedTools ? new Set(allowedTools) : undefined;
  const available = new Set(
    toolRefs
      .filter(({ name }) => !allowed || allowed.has(name))
      .map(({ name }) => name),
  );
  const deferred = new Map<string, NonNullable<ToolDefinition["namespace"]>>();
  for (const { name, description, tools } of config.namespaces) {
    for (const tool of tools) {
      if (available.has(tool)) deferred.set(tool, { name, description });
    }
  }
  return deferred;
}

export function initializeToolSearch(
  session: AgentSession,
  deferredNames: ReadonlyMap<string, unknown>,
): void {
  const { messages } = session.sessionManager.buildSessionContext();
  const previousTools = new Set(
    getCurrentTools(messages).map(({ name }) => name),
  );
  const activeTools = session.getActiveToolNames();
  if (!activeTools.includes(PI_TOOL_SEARCH)) activeTools.push(PI_TOOL_SEARCH);

  // Pi's explicit allowlist also selects the initial tool loadout. Keep those
  // permissions in place while using the saved Pi loadout for deferred tools.
  const hasPreviousSearch = previousTools.has(PI_TOOL_SEARCH);
  session.setActiveToolsByName(
    activeTools.filter(
      (name) =>
        !deferredNames.has(name) ||
        (hasPreviousSearch && previousTools.has(name)),
    ),
  );
}
