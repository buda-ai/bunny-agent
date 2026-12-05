import { createHash } from "node:crypto";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { z } from "zod";

const toolSearchConfig = z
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

type WireItem = Record<string, unknown> & {
  type: string;
  id?: string;
  call_id?: string | null;
  namespace?: string;
  name?: string;
};

type Replay = {
  route: string;
  items: { item: WireItem; before?: string; after?: string }[];
  calls: string[];
};

type SearchMessage = AssistantMessage & { openaiHostedToolSearch?: Replay };

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function itemKey(item: WireItem): string | undefined {
  if (item.type === "function_call" || item.type === "custom_tool_call") {
    return item.call_id ?? undefined;
  }
  if (item.type === "reasoning" || item.type === "message") return item.id;
}

function isSearchItem(item: WireItem): boolean {
  return (
    item.execution === "server" &&
    (item.type === "tool_search_call" || item.type === "tool_search_output")
  );
}

function captureSearch(output: WireItem[], route: string): Replay | undefined {
  const items: Replay["items"] = [];
  const calls: Replay["calls"] = [];
  let lastItem: string | undefined;
  let waiting: Replay["items"] = [];
  for (const item of output) {
    if (isSearchItem(item)) {
      // Output provenance is not part of a Responses input item.
      const { created_by: _createdBy, ...replayItem } = item;
      waiting.push({ item: replayItem, after: lastItem });
      continue;
    }
    const key = itemKey(item);
    if (!key) continue;
    if (item.type === "function_call" && item.namespace && item.call_id) {
      calls.push(item.call_id);
    }
    for (const pending of waiting) pending.before = key;
    items.push(...waiting);
    waiting = [];
    lastItem = key;
  }
  items.push(...waiting);
  return items.length || calls.length ? { route, items, calls } : undefined;
}

function replaySearch(
  input: WireItem[],
  history: Replay[],
  route: string | undefined,
): WireItem[] {
  const present = new Set(input.map(itemKey));
  const before = new Map<string, WireItem[]>();
  const after = new Map<string, WireItem[]>();
  const oldCalls = new Set<string>();
  for (const search of history) {
    if (!route || search.route !== route) {
      for (const call of search.calls) oldCalls.add(call);
      continue;
    }
    for (const entry of search.items) {
      const insertBefore = entry.before && present.has(entry.before);
      const anchor = insertBefore ? entry.before : entry.after;
      if (!anchor) continue;
      const placement = insertBefore ? before : after;
      const items = placement.get(anchor) ?? [];
      items.push(entry.item);
      placement.set(anchor, items);
    }
  }
  return input.flatMap((item) => {
    if (
      item.type === "function_call" &&
      item.call_id &&
      oldCalls.has(item.call_id)
    ) {
      const { id: _id, namespace: _namespace, ...call } = item;
      return [call];
    }
    const key = itemKey(item);
    return key
      ? [...(before.get(key) ?? []), item, ...(after.get(key) ?? [])]
      : [item];
  });
}

function configureTools(
  tools: WireItem[],
  namespaces: z.infer<typeof toolSearchConfig>["namespaces"],
): WireItem[] {
  const functions = new Map(
    tools.flatMap((tool) =>
      tool.type === "function" && tool.name ? [[tool.name, tool]] : [],
    ),
  );
  const deferred = new Set<WireItem>();
  const grouped: WireItem[] = [];
  for (const namespace of namespaces) {
    const members = namespace.tools.flatMap((name) => {
      const tool = functions.get(name);
      if (!tool) return [];
      deferred.add(tool);
      return [{ ...tool, defer_loading: true }];
    });
    if (members.length) {
      grouped.push({
        type: "namespace",
        name: namespace.name,
        description: namespace.description,
        tools: members,
      });
    }
  }
  if (!grouped.length) return tools;
  return [
    ...tools.filter((tool) => !deferred.has(tool)),
    ...grouped,
    { type: "tool_search" },
  ];
}

/** Wrap Pi's public stream hooks to keep OpenAI search private to the provider transcript. */
export function withOpenAIHostedToolSearch(
  stream: StreamFn,
  rawConfig: string | undefined,
): StreamFn {
  const config = rawConfig
    ? toolSearchConfig.parse(JSON.parse(rawConfig))
    : undefined;
  const matchRoute = (model: Model<Api>) => {
    if (!config || model.provider !== "openai" || model.id !== config.model)
      return;
    const url = normalizeBaseUrl(model.baseUrl);
    if (url === normalizeBaseUrl(config.baseUrl))
      return JSON.stringify([model.id, url]);
  };
  return async (model, context, options) => {
    if (model.api !== "openai-responses")
      return stream(model, context, options);
    const route = matchRoute(model);
    const history = context.messages.flatMap((message) => {
      const search =
        message.role === "assistant" &&
        (message as SearchMessage).openaiHostedToolSearch;
      return search ? [search] : [];
    });
    if (!route && !history.length) return stream(model, context, options);

    let replayRoute: string | undefined;
    let replay: Replay | undefined;
    const response = await stream(model, context, {
      ...options,
      async onPayload(payload, providerModel) {
        const modified = await options?.onPayload?.(payload, providerModel);
        const body = (modified === undefined ? payload : modified) as {
          input?: WireItem[];
          tools?: WireItem[];
        };
        if (route && config && Array.isArray(body?.tools)) {
          const tools = configureTools(body.tools, config.namespaces);
          if (tools !== body.tools) {
            // A resumed session may expose a different tool set. Discard old
            // search results if any deferred tool or namespace changed.
            const namespaces = tools.filter(({ type }) => type === "namespace");
            replayRoute = createHash("sha256")
              .update(route)
              .update(JSON.stringify(namespaces))
              .digest("hex");
            body.tools = tools;
          }
        }
        if (Array.isArray(body?.input) && history.length) {
          body.input = replaySearch(body.input, history, replayRoute);
        }
        return body;
      },
      async onProviderStreamEvent(data, providerModel) {
        const event = data as {
          type: string;
          response?: { output?: WireItem[] };
        };
        if (
          replayRoute &&
          (event.type === "response.completed" ||
            event.type === "response.incomplete") &&
          Array.isArray(event.response?.output)
        ) {
          replay = captureSearch(event.response.output, replayRoute);
        }
        await options?.onProviderStreamEvent?.(data, providerModel);
      },
    });
    if (route) {
      const result = response.result.bind(response);
      response.result = async () => {
        const message: SearchMessage = await result();
        if (replay) message.openaiHostedToolSearch = replay;
        return message;
      };
    }
    return response;
  };
}
