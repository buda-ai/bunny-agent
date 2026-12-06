import type { Api, Model } from "@earendil-works/pi-ai";
import { z } from "zod";

export const toolSearchConfig = z
  .object({
    model: z.string().min(1),
    baseUrl: z.url(),
    hostedResponses: z.boolean().optional(),
    namespaces: z
      .array(
        z.object({
          name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
          description: z.string().min(1),
          tools: z.array(z.string().min(1)).min(1),
        }),
      )
      .min(1),
  })
  .refine(
    ({ namespaces }) =>
      new Set(namespaces.map(({ name }) => name)).size === namespaces.length &&
      new Set(namespaces.flatMap(({ tools }) => tools)).size ===
        namespaces.reduce((count, { tools }) => count + tools.length, 0),
    "Namespaces and tool assignments must be unique",
  );

export type ToolSearchNamespace = z.infer<
  typeof toolSearchConfig
>["namespaces"][number];

export function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

export function parseToolSearchConfig(value: string | undefined) {
  if (!value) return;
  try {
    const result = toolSearchConfig.safeParse(JSON.parse(value));
    if (result.success) return result.data;
  } catch {
    // A malformed optional setting leaves the ordinary tool list available.
  }
}

export function selectToolSearch(
  model: Model<Api>,
  configValue: string | undefined,
  legacyHosted: string | undefined,
  legacyClient: string | undefined,
): { hosted?: string; client?: string } {
  if (configValue === undefined)
    return { hosted: legacyHosted, client: legacyClient };

  const config = parseToolSearchConfig(configValue);
  const baseUrl = normalizeBaseUrl(model.baseUrl);
  if (
    !config ||
    config.model !== model.id ||
    normalizeBaseUrl(config.baseUrl) !== baseUrl
  ) {
    return {};
  }

  if (model.api === "openai-responses" && model.provider === "openai") {
    const compat = (model as Model<"openai-responses">).compat;
    if (
      compat?.supportsToolSearch &&
      (config.hostedResponses || baseUrl === "https://api.openai.com/v1")
    ) {
      return { hosted: configValue };
    }
  }

  if (
    model.api === "openai-completions" ||
    model.api === "anthropic-messages"
  ) {
    return { client: configValue };
  }

  return {};
}
