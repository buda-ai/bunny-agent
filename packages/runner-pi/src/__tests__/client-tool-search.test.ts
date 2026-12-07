import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { expect, it } from "vitest";
import { getDeferredToolNamespaces } from "../client-tool-search.js";
import type { PiToolRef } from "../tool-refs.js";

it("defers only authorized tool refs on the configured Responses route", () => {
  const model = getBuiltinModel("openai", "gpt-5.4")!;
  const toolRefs: PiToolRef[] = ["lookup", "restricted"].map((name) => ({
    name,
    description: "Fixture tool",
    inputSchema: { type: "object", properties: {} },
    runtime: { type: "http", url: "http://localhost/tool" },
  }));
  const namespace = { name: "fixtures", description: "Fixture tools" };
  const config = {
    model: model.id,
    baseUrl: model.baseUrl,
    namespaces: [{ ...namespace, tools: ["lookup", "restricted"] }],
  };
  expect(
    getDeferredToolNamespaces(model, JSON.stringify(config), toolRefs, [
      "lookup",
    ]),
  ).toEqual(new Map([["lookup", namespace]]));
  expect(
    getDeferredToolNamespaces(
      model,
      JSON.stringify({ ...config, baseUrl: "https://other.example/v1" }),
      toolRefs,
      ["lookup"],
    ).size,
  ).toBe(0);
});
