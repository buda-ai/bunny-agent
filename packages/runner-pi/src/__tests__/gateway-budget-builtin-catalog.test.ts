import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPiRunner } from "../pi-runner.js";
import { startFakeOpenAiServer } from "./fake-openai-server.js";

let workspace: string;
beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "pi-budget-catalog-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(workspace, "agent"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(workspace, { recursive: true, force: true });
});

it("a gateway input ceiling does not leak into Pi's shared built-in catalog", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const catalog = getBuiltinModel("openai", "gpt-4.1");
  if (!catalog) throw new Error("gpt-4.1 missing from Pi's built-in catalog");
  const originalWindow = catalog.contextWindow;
  const fake = await startFakeOpenAiServer(() => ({ text: "done" }));
  try {
    const runner = createPiRunner({
      cwd: workspace,
      yolo: true,
      model: "openai:gpt-4.1",
      env: {
        OPENAI_API_KEY: "fixture-key",
        OPENAI_BASE_URL: fake.baseUrl,
        BUNNY_PI_MAX_INPUT_TOKENS: "50000",
      },
    });
    for await (const _ of runner.run("hi")) {
      // drain
    }
  } finally {
    await fake.close();
  }
  const after = getBuiltinModel("openai", "gpt-4.1");
  if (!after) throw new Error("gpt-4.1 missing from Pi's built-in catalog");
  expect(after.contextWindow).toBe(originalWindow);
  expect(after.baseUrl).not.toContain("127.0.0.1");
  expect(
    (after as { bunnyUseConservativeTokenEstimate?: boolean })
      .bunnyUseConservativeTokenEstimate,
  ).toBeUndefined();
}, 15_000);
