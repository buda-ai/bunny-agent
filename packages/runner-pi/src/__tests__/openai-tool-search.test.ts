import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
} from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { expect, it } from "vitest";
import { withOpenAIHostedToolSearch } from "../openai-tool-search.js";
import { selectToolSearch } from "../tool-search-config.js";

it("selects hosted discovery using both the model capability and the upstream route", () => {
  const model = getBuiltinModel("openai", "gpt-5.4")!;
  const config = JSON.stringify({
    model: model.id,
    baseUrl: "https://proxy.test/v1",
    namespaces: [
      { name: "library", description: "Library lookup", tools: ["lookup"] },
    ],
  });
  expect(selectToolSearch(model, config, undefined, undefined)).toEqual({});

  const proxy = { ...model, baseUrl: "https://proxy.test/v1/" };
  expect(selectToolSearch(proxy, config, undefined, undefined)).toEqual({});
  const verified = JSON.stringify({
    ...JSON.parse(config),
    hostedResponses: true,
  });
  expect(selectToolSearch(proxy, verified, undefined, undefined)).toEqual({
    hosted: verified,
  });
  expect(
    selectToolSearch({ ...proxy, compat: {} }, verified, undefined, undefined),
  ).toEqual({});
  expect(
    selectToolSearch(
      { ...proxy, api: "openai-completions" },
      verified,
      undefined,
      undefined,
    ),
  ).toEqual({
    client: verified,
  });
  expect(
    selectToolSearch(
      { ...proxy, api: "anthropic-messages" },
      verified,
      undefined,
      undefined,
    ),
  ).toEqual({
    client: verified,
  });
  expect(selectToolSearch(proxy, "", verified, config)).toEqual({});
});

it("defers exposed tools and replays hosted search only on its configured route", async () => {
  const model = getBuiltinModel("openai", "gpt-5.4")!;
  const config = JSON.stringify({
    model: model.id,
    baseUrl: model.baseUrl,
    namespaces: [
      {
        name: "library",
        description: "Library lookup",
        tools: ["lookup", "unavailable"],
      },
    ],
  });
  const core = { type: "function", name: "read" };
  const lookup = { type: "function", name: "lookup" };
  const search = { type: "tool_search_call", id: "ts_1", execution: "server" };
  const loaded = {
    type: "tool_search_output",
    id: "tso_1",
    execution: "server",
    tools: [],
  };
  const call = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    namespace: "library",
    name: "lookup",
  };
  const result = {
    type: "function_call_output",
    call_id: "call_1",
    output: "found",
  };
  let request: unknown;
  let exposesLookup = true;
  const stream: StreamFn = async (currentModel, context, options) => {
    request = await options?.onPayload?.(
      {
        input: context.messages.length ? [call, result] : [],
        tools: exposesLookup ? [core, lookup] : [core],
      },
      currentModel,
    );
    if (!context.messages.length) {
      await options?.onProviderStreamEvent?.(
        {
          type: "response.completed",
          response: {
            output: [search, { ...loaded, created_by: "server" }, call],
          },
        },
        currentModel,
      );
    }
    const response = createAssistantMessageEventStream();
    response.end(fauxAssistantMessage("test"));
    return response;
  };
  const configured = withOpenAIHostedToolSearch(stream, config);
  const first = await configured(model, normalizeContext({ messages: [] }));
  expect(request).toEqual({
    input: [],
    tools: [
      core,
      {
        type: "namespace",
        name: "library",
        description: "Library lookup",
        tools: [{ ...lookup, defer_loading: true }],
      },
      { type: "tool_search" },
    ],
  });

  const saved = JSON.parse(JSON.stringify(await first.result()));
  const resumed = normalizeContext({ messages: [saved] });
  await configured(model, resumed);
  expect(request).toMatchObject({ input: [search, loaded, call, result] });
  expect((request as { input: object[] }).input[1]).toEqual(loaded);

  await configured(
    { ...model, baseUrl: "https://other-gateway.test/v1" },
    resumed,
  );
  expect(request).toEqual({
    input: [
      { type: "function_call", call_id: "call_1", name: "lookup" },
      result,
    ],
    tools: [core, lookup],
  });

  exposesLookup = false;
  await configured(model, resumed);
  expect(request).toEqual({
    input: [
      { type: "function_call", call_id: "call_1", name: "lookup" },
      result,
    ],
    tools: [core],
  });
});
