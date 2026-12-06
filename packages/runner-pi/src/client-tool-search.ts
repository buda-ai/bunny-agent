import { createHash } from "node:crypto";
import type { Api, Model } from "@earendil-works/pi-ai";
import { type AgentSession, defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PiToolRef } from "./tool-refs.js";
import {
  normalizeBaseUrl,
  parseToolSearchConfig,
} from "./tool-search-config.js";

export const DISCOVER_TOOLS = "discover_tools";

export function createClientToolSearch(
  model: Model<Api>,
  rawConfig: string | undefined,
  toolRefs: PiToolRef[] | undefined,
  allowedTools: string[] | undefined,
) {
  if (
    (model.api !== "openai-completions" &&
      model.api !== "anthropic-messages") ||
    !toolRefs?.length
  ) {
    return;
  }
  const config = parseToolSearchConfig(rawConfig);
  if (!config) return;
  const baseUrl = normalizeBaseUrl(model.baseUrl);
  if (config.model !== model.id || normalizeBaseUrl(config.baseUrl) !== baseUrl)
    return;
  if (toolRefs.some((tool) => tool.name === DISCOVER_TOOLS)) return;

  const allowed = allowedTools ? new Set(allowedTools) : undefined;
  const available = new Set(
    toolRefs
      .filter((tool) => !allowed || allowed.has(tool.name))
      .map((tool) => tool.name),
  );
  const namespaces = config.namespaces
    .map((namespace) => ({
      ...namespace,
      tools: namespace.tools.filter((name) => available.has(name)),
    }))
    .filter((namespace) => namespace.tools.length > 0);
  if (!namespaces.length) return;

  const groups = new Map(namespaces.map((group) => [group.name, group]));
  const deferred = new Set(namespaces.flatMap((group) => group.tools));
  const catalog = createHash("sha256")
    .update(JSON.stringify([model.provider, model.id, baseUrl, namespaces]))
    .digest("hex");
  let session: AgentSession;
  const tool = defineTool({
    name: DISCOVER_TOOLS,
    label: "Discover tools",
    exposure: "model-only",
    annotations: { readOnlyHint: true },
    description: [
      "Load the tools for one group. Call this first when you need a tool from one of these groups. The tools are callable on your next response.",
      ...namespaces.map((group) => `- ${group.name}: ${group.description}`),
    ].join("\n"),
    parameters: Type.Object({
      namespace: Type.Unsafe<string>({
        type: "string",
        enum: namespaces.map((group) => group.name),
      }),
    }),
    async execute(_callId, { namespace }) {
      const group = groups.get(namespace);
      if (!group) throw new Error(`Unknown tool group "${namespace}".`);

      session.setActiveToolsByName([
        ...session.getActiveToolNames(),
        ...group.tools,
      ]);
      return {
        content: [
          { type: "text", text: `Available tools: ${group.tools.join(", ")}.` },
        ],
        details: { catalog, namespace },
      };
    },
  });

  return {
    tool,
    bind(agentSession: AgentSession) {
      session = agentSession;
      const discovered = new Set<string>();
      for (const message of session.messages) {
        if (
          message.role !== "toolResult" ||
          message.toolName !== DISCOVER_TOOLS ||
          message.isError
        )
          continue;
        const { details } = message;
        if (
          !details ||
          typeof details !== "object" ||
          !("catalog" in details) ||
          details.catalog !== catalog ||
          !("namespace" in details) ||
          typeof details.namespace !== "string"
        )
          continue;
        for (const name of groups.get(details.namespace)?.tools ?? [])
          discovered.add(name);
      }
      session.setActiveToolsByName(
        session
          .getActiveToolNames()
          .filter((name) => !deferred.has(name) || discovered.has(name)),
      );
    },
  };
}
