import { z } from "zod";

export const toolSearchConfig = z
  .object({
    model: z.string().min(1),
    baseUrl: z.url(),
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
