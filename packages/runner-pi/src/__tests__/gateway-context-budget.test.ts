import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPiRunner } from "../pi-runner.js";
import {
  type FakeChatRequest,
  type FakeOpenAiServer,
  startFakeOpenAiServer,
} from "./fake-openai-server.js";

const toolCall = { toolCall: { name: "lookup", arguments: {} } };
const overflow = {
  error: {
    message:
      "litellm.ContextWindowExceededError: Context Window exceeded for given call. Input tokens: 201682. Maximum input tokens: 200000.",
  },
};

function isSummary(request: FakeChatRequest): boolean {
  return JSON.stringify(request.messages).includes(
    "context summarization assistant",
  );
}

describe("Pi gateway input ceiling", () => {
  let workspace: string;
  let fake: FakeOpenAiServer | undefined;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "pi-gateway-budget-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", join(workspace, "agent"));
  });

  afterEach(async () => {
    await fake?.close();
    fake = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(workspace, { recursive: true, force: true });
  });

  async function run(
    fake: FakeOpenAiServer,
    tokenLimit = 50_000,
  ): Promise<string[]> {
    const runner = createPiRunner({
      cwd: workspace,
      yolo: true,
      model: "openai:claude-sonnet-5-5",
      allowedTools: ["lookup"],
      env: {
        OPENAI_API_KEY: "fixture-key",
        OPENAI_BASE_URL: fake.baseUrl,
        BUNNY_PI_MAX_INPUT_TOKENS: String(tokenLimit),
        BUNNY_PI_RUN_ID: "fixture-run",
      },
      toolRefs: [
        {
          name: "lookup",
          description: "Returns multilingual data",
          inputSchema: { type: "object", properties: {} },
          runtime: { type: "http", url: `${fake.baseUrl}/lookup` },
        },
      ],
    });
    const chunks = [];
    for await (const chunk of runner.run("Look up the data and report")) {
      chunks.push(chunk);
    }
    return chunks;
  }

  it("compacts multilingual tool output before the next request exceeds the gateway ceiling", async () => {
    const limit = 200_000;
    const lookups = 26;
    const inputLengths: number[] = [];
    const summaryInputLengths: number[] = [];
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fake = await startFakeOpenAiServer(
      (request) => {
        const tokens = Math.ceil(
          Buffer.byteLength(JSON.stringify(request)) / 4,
        );
        if (isSummary(request)) {
          summaryInputLengths.push(tokens);
          return tokens >= limit
            ? overflow
            : { text: "Completed the earlier lookups." };
        }
        inputLengths.push(tokens);
        if (tokens >= limit) return overflow;
        return inputLengths.length <= lookups
          ? toolCall
          : { text: "report ready" };
      },
      { toolBody: "日期客户跟进记录。".repeat(1_200) },
    );

    const chunks = (await run(fake, limit)).join("");

    expect(summaryInputLengths.length).toBeGreaterThan(0);
    expect(inputLengths).toHaveLength(lookups + 1);
    expect(Math.max(...inputLengths, ...summaryInputLengths)).toBeLessThan(
      limit,
    );
    expect(fake.toolRequests).toBe(lookups);
    expect(chunks).toContain("report ready");
    expect(chunks).not.toContain('"type":"error"');
    const diagnostic = log.mock.calls
      .map(([line]) => String(line))
      .find((line) => line.includes('"reason":"threshold"'));
    expect(diagnostic).toContain('"runId":"fixture-run"');
    expect(diagnostic).toContain('"inputTokenLimit":200000');
    const tokens = diagnostic?.match(
      /"estimatedTokensBefore":(\d+),"estimatedTokensAfter":(\d+)/,
    );
    expect(Number(tokens?.[1])).toBeGreaterThan(Number(tokens?.[2]));
  }, 15_000);

  it.each([
    "recovered",
    "retry rejected",
    "summary rejected",
  ])("recovers the failed model call without replaying tools (%s)", async (outcome) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let agentCalls = 0;
    fake = await startFakeOpenAiServer(
      (request) => {
        if (isSummary(request)) {
          return outcome === "summary rejected"
            ? overflow
            : { text: "Two lookups completed." };
        }
        agentCalls++;
        if (agentCalls <= 2) return toolCall;
        if (agentCalls === 3 || outcome === "retry rejected") return overflow;
        return { text: "report ready" };
      },
      { toolBody: "lookup output ".repeat(900) },
    );

    const chunks = (await run(fake)).join("");

    expect(fake.requests.some(isSummary)).toBe(true);
    const summaryRejected = outcome === "summary rejected";
    expect(agentCalls).toBe(summaryRejected ? 3 : 4);
    expect(fake.toolRequests).toBe(2);
    const diagnostic = log.mock.calls.flat().join("\n");
    expect(diagnostic).toContain('"reason":"overflow"');
    if (summaryRejected) {
      expect(diagnostic).toContain('"result":"failed"');
      expect(diagnostic).not.toContain('"willRetry":true');
    } else {
      expect(diagnostic).toContain('"willRetry":true');
    }
    if (outcome !== "recovered") {
      expect(chunks).toContain('"type":"error"');
      expect(chunks).toContain("ContextWindowExceededError");
    } else {
      expect(chunks).toContain("report ready");
      expect(chunks).not.toContain('"type":"error"');
    }
  });
});
