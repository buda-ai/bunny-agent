import { appendFileSync, existsSync, unlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  type AgentTurnInputV1,
  compileAgentTurnInput,
  type RegisterLiveRunController,
  type ToolInteractionHandler,
} from "@bunny-agent/manager";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
  Api,
  AssistantMessage,
  ImageContent,
  Model,
  OpenAIResponsesCompat,
} from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import {
  type AgentSession,
  type AgentSessionEvent,
  CONFIG_DIR_NAME,
  createAgentSession,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  type InlineExtension,
  ModelRuntime,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { ensureApplyPatchShim } from "./apply-patch-shim.js";
import { buildApplyPatchTool } from "./apply-patch-tool.js";
import {
  citationSourceGuidance,
  createCitationSessionRegistry,
} from "./citation-session-cache.js";
import {
  getDeferredToolNamespaces,
  initializeToolSearch,
  PI_TOOL_SEARCH,
} from "./client-tool-search.js";
import { buildImageEditTool, buildImageGenerateTool } from "./image-tools.js";
import { createPiLiveController } from "./live-control.js";
import {
  createMcpExtension,
  type McpConfig,
  shouldEnableMcp,
} from "./mcp-config.js";
import {
  createMediaSession,
  forkMediaSession,
  openMediaSession,
} from "./media-session-manager.js";
import { sessionMediaCodec } from "./session-media.js";
import { prepareSessionFile, resolveSessionPathById } from "./session-utils.js";
import {
  extractToolResultText,
  PiAISDKStreamConverter,
} from "./stream-converter.js";
import {
  type ApprovalGateOptions,
  ASK_USER_QUESTION_TOOL_NAME,
  buildAskUserQuestionTool,
  createToolApprovalExtension,
  DEFAULT_ASK_USER_QUESTION_TIMEOUT_MS,
  LEGACY_ASK_USER_QUESTION_TOOL_NAME,
} from "./tool-approval.js";
import {
  buildEnvInjectedBashTool,
  buildSecretAwareTools,
  createSecretGuardExtension,
} from "./tool-overrides.js";
import { buildToolDefinitionsFromRefs, type PiToolRef } from "./tool-refs.js";
import { getUsageFromAgentEndMessages } from "./usage-metadata.js";

const LOG_PREFIX = "[bunny-agent:pi]";
const INPUT_TOKEN_LIMIT_KEY = "BUNNY_PI_MAX_INPUT_TOKENS";

function applyInputTokenLimit(
  model: Model<Api>,
  settingsManager: SettingsManager,
  value: string | undefined,
): number | undefined {
  if (value === undefined) return undefined;
  const limit = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(
      `Pi runner: ${INPUT_TOKEN_LIMIT_KEY} must be a positive integer.`,
    );
  }
  const contextWindow = Math.min(limit, model.contextWindow);
  model.contextWindow = contextWindow;
  // The local Pi patch uses a UTF-8 estimate for tokens beyond the last
  // reported usage on routes with an explicit input limit.
  Object.assign(model, { bunnyUseConservativeTokenEstimate: true });
  const settings = settingsManager.getCompactionSettings(model);
  const targetHeadroom = Math.floor(contextWindow / 10);
  settingsManager.applyOverrides({
    compaction: {
      modelOverrides: {
        [`${model.provider}/${model.id}`]: {
          // Keep room for request framing and estimation differences. Bound
          // the reserve and retained tail on small gateway routes.
          reserveTokens: Math.min(
            Math.max(settings.reserveTokens, targetHeadroom),
            Math.floor(contextWindow / 4),
          ),
          keepRecentTokens: Math.min(settings.keepRecentTokens, targetHeadroom),
        },
      },
    },
  });
  return contextWindow;
}

export interface DynamicModelProfile {
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  thinkingLevelMap: Record<string, string | null>;
}

const DEFAULT_DYNAMIC_MODEL_PROFILE = {
  contextWindow: 200_000,
  maxTokens: 64_000,
  thinkingLevelMap: { off: null, xhigh: "xhigh" },
} as const;

/**
 * GPT-6 reasoning family on the Responses API, copied from pi-ai's catalog
 * entries for `gpt-6.1-sol` / `gpt-6-astra` (the ids 6.2 replaced).
 */
const GPT_6_RESPONSES_PROFILE = {
  contextWindow: 272_000,
  maxTokens: 128_000,
  reasoning: true,
  thinkingLevelMap: {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  },
  api: "openai-responses",
  compat: {
    supportsStrictMode: true,
    supportsOpenAIGrammarTools: true,
    supportsAdditionalTools: true,
    supportsToolSearch: true,
    supportsMidConvoSystemMessages: true,
    supportsExplicitPromptCacheMode: true,
    supportsMidConvoEffort: true,
  },
} as const satisfies DynamicModelSpec;

interface DynamicModelSpec
  extends Omit<DynamicModelProfile, "reasoning" | "thinkingLevelMap"> {
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  /** Defaults to Chat Completions. */
  api?: "openai-responses";
  compat?: OpenAIResponsesCompat;
}

const DYNAMIC_MODEL_PROFILES: Record<string, DynamicModelSpec> = {
  "gemini-3.7-flash": {
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    reasoning: true,
    thinkingLevelMap: {
      off: null,
      minimal: null,
      xhigh: null,
      max: null,
    },
  },
  "gemini-3.8-flash": {
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    reasoning: true,
    thinkingLevelMap: {
      off: null,
      minimal: null,
      xhigh: null,
      max: null,
    },
  },
  // Missing from the pinned pi-ai catalog. Without these entries they would be
  // self-registered on Chat Completions, which sends no prompt_cache_key or
  // session headers to a gateway, so the prompt cache rarely hits.
  "gpt-6.2-sol": GPT_6_RESPONSES_PROFILE,
  "gpt-6.2-astra": GPT_6_RESPONSES_PROFILE,
};

interface ModelIdentity {
  provider: string;
  modelId: string;
}

export interface PiRunnerOptions {
  toolInteraction?: ToolInteractionHandler;
  model?: string;
  systemPrompt?: string;
  cwd?: string;
  /**
   * Runner configuration (API keys, base URLs, etc.). Read via {@link getEnvValue} and
   * auth helpers; values are injected into bash spawn context only.
   */
  env?: Record<string, string>;
  /**
   * Optional caller-declared subset of `env` whose keys are safe to forward
   * to the bash tool's child process. When omitted, the runner classifies
   * `env` via the manager's whitelist so business credentials never leak
   * into the shell. Use this to opt specific business keys into bash when a
   * task genuinely needs them.
   */
  systemEnv?: Record<string, string>;
  abortController?: AbortController;
  /**
   * Session ID to resume (from previous run's message-metadata.sessionId).
   * When set, the runner resolves it to a session file via SessionManager.list(cwd) and opens it;
   * if the value contains '/', it is treated as a session file path and opened directly.
   * When NOT set, a brand-new session is created each time so no stale context
   * is loaded from previous runs.
   * Sessions live under pi's agent directory (`getAgentDir()`, default
   * ~/.pi/agent/sessions/...; override with PI_CODING_AGENT_DIR) so the workspace is not used.
   */
  sessionId?: string;
  /**
   * Source session ID to fork from. When set, the runner locates the source
   * session file, snapshot-clones it with media-aware persistence into a brand
   * new session (with a fresh id and header pointing at the source as
   * parentSession), and runs the current turn on top of that copied history.
   *
   * Mutually exclusive with `sessionId`. If both are set, `forkFrom` wins and
   * `sessionId` is ignored (the fork produces the new session id, which is
   * emitted back to the caller via message-metadata for subsequent resumes).
   *
   * The source may be either a raw pi session id or a full session file path
   * (contains '/'), mirroring how `sessionId` accepts both.
   */
  forkFrom?: string;
  /** Additional skill paths (files or directories) */
  skillPaths?: string[];
  /**
   * Explicit allowlist for tools. Undefined means expose the runner defaults.
   * When provided, it filters built-in tools, custom tools, and toolRefs so
   * resumed pi sessions cannot keep using tools the caller has disabled.
   */
  allowedTools?: string[];
  yolo?: boolean;
  /**
   * Serializable Bunny tool refs. Pi owns the conversion into pi-native
   * ToolDefinition objects so the shared runner harness stays runner-agnostic.
   */
  toolRefs?: PiToolRef[];
  /**
   * Request-scoped MCP servers. An explicit tool allowlist must include `mcp`
   * for the adapter extension to be loaded.
   */
  mcpConfig?: McpConfig;
  /**
   * Reasoning effort / thinking level for the model (e.g. "low", "medium", "high").
   * Mapped to pi-mono's ThinkingLevel and passed to createAgentSession.
   */
  effort?: string;
  /**
   * Maximum time to wait for an interactive question answer before returning
   * a timeout result to the model so the conversation can continue.
   */
  askUserQuestionTimeoutMs?: number;
  /**
   * Explicit opt-in to the versioned web search / answer citation contract.
   * Only version `1` is currently supported; `undefined` keeps legacy
   * text-only `web_search` tool output.
   */
  searchContractVersion?: 1;
  /**
   * Host hook invoked once this run's `AgentSession` exists and is ready to
   * accept mid-run input — immediately before the initial prompt stream
   * starts, never before. The host (daemon) uses this to register a live
   * steering handle for the run; it is not called again for this run.
   */
  liveControl?: RegisterLiveRunController;
}

export interface PiRunner {
  run(userInput: string | AgentTurnInputV1): AsyncIterable<string>;
}

export function resolveDynamicModelProfile(
  modelName: string,
  effort?: string,
): DynamicModelProfile {
  const profile = DYNAMIC_MODEL_PROFILES[modelName.toLowerCase()];
  return {
    contextWindow:
      profile?.contextWindow ?? DEFAULT_DYNAMIC_MODEL_PROFILE.contextWindow,
    maxTokens: profile?.maxTokens ?? DEFAULT_DYNAMIC_MODEL_PROFILE.maxTokens,
    reasoning: profile?.reasoning ?? Boolean(effort && effort !== "off"),
    thinkingLevelMap: {
      ...(profile?.thinkingLevelMap ??
        DEFAULT_DYNAMIC_MODEL_PROFILE.thinkingLevelMap),
    },
  };
}

/** Endpoint and compat flags for a model the pi-ai catalog does not know. */
export function resolveDynamicModelEndpoint(modelName: string): {
  api: "openai-completions" | "openai-responses";
  compat?: OpenAIResponsesCompat;
} {
  const spec = DYNAMIC_MODEL_PROFILES[modelName.toLowerCase()];
  return { api: spec?.api ?? "openai-completions", compat: spec?.compat };
}

export function resolveInitialThinkingLevel(
  effort: string | undefined,
  previousModel: ModelIdentity | null | undefined,
  currentModel: Pick<Model<Api>, "id" | "provider">,
): ThinkingLevel | undefined {
  if (effort) return effort as ThinkingLevel;
  if (
    previousModel &&
    (previousModel.provider !== currentModel.provider ||
      previousModel.modelId !== currentModel.id)
  ) {
    return "medium";
  }
  return undefined;
}

export async function disposePiSession(
  session: Pick<
    AgentSession,
    "dispose" | "extensionRunner" | "hasExtensionHandlers"
  >,
): Promise<void> {
  try {
    if (session.hasExtensionHandlers("session_shutdown")) {
      await session.extensionRunner.emit({
        type: "session_shutdown",
        reason: "quit",
      });
    }
  } finally {
    session.dispose();
  }
}

function applyAllowedTools(
  tools: ToolDefinition[],
  allowedTools: string[] | undefined,
): ToolDefinition[] {
  if (!allowedTools) return tools;
  const allowed = new Set(allowedTools);
  return tools.filter((tool) => allowed.has(tool.name));
}

function normalizeAllowedTools(
  allowedTools: string[] | undefined,
): string[] | undefined {
  if (!allowedTools) return undefined;
  return [
    ...new Set(
      allowedTools.map((toolName) =>
        toolName === LEGACY_ASK_USER_QUESTION_TOOL_NAME
          ? ASK_USER_QUESTION_TOOL_NAME
          : toolName,
      ),
    ),
  ];
}

export function parseModelSpec(model: string): {
  provider: string;
  modelName: string;
} {
  const trimmed = model.trim();
  const separator = trimmed.indexOf(":");

  if (separator <= 0 || separator === trimmed.length - 1) {
    throw new Error(
      `Invalid pi model "${model}". Expected format "<provider>:<model>", for example "google:gemini-2.5-pro".`,
    );
  }

  return {
    provider: trimmed.slice(0, separator),
    modelName: trimmed.slice(separator + 1),
  };
}

/**
 * Resolve the image model name from IMAGE_GENERATION_MODEL env var.
 * Only returns a model name if the image provider matches the chat provider.
 * Returns undefined if not set or provider mismatch.
 */
export function resolveImageModelName(
  chatProvider: string,
  env: Record<string, string> | undefined,
): string | undefined {
  const spec = env?.IMAGE_GENERATION_MODEL;
  if (!spec) return undefined;
  try {
    const { provider, modelName } = parseModelSpec(spec);
    return provider === chatProvider ? modelName : undefined;
  } catch {
    return undefined;
  }
}

function getEnvValue(
  optionsEnv: Record<string, string> | undefined,
  name: string,
): string | undefined {
  return optionsEnv?.[name] ?? process.env[name];
}

function applyModelOverrides(
  model: { baseUrl?: string } | null | undefined,
  provider: string,
  optionsEnv?: Record<string, string>,
): void {
  if (model == null) return;

  const openAiBaseUrl = getEnvValue(optionsEnv, "OPENAI_BASE_URL");
  const geminiBaseUrl = getEnvValue(optionsEnv, "GEMINI_BASE_URL");
  const anthropicBaseUrl = getEnvValue(optionsEnv, "ANTHROPIC_BASE_URL");

  if (provider === "openai" && openAiBaseUrl) {
    model.baseUrl = openAiBaseUrl;
  } else if (provider === "google" && geminiBaseUrl) {
    model.baseUrl = geminiBaseUrl;
  } else if (provider === "anthropic" && anthropicBaseUrl) {
    model.baseUrl = anthropicBaseUrl;
  }
}

/**
 * Extract error message from agent_end messages (e.g. 401 auth errors, model errors).
 * Pi agent sets stopReason:"error" and errorMessage on the assistant message.
 */
function getErrorFromAgentEndMessages(
  messages: Array<{
    role: string;
    stopReason?: string;
    errorMessage?: string;
  }>,
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant") {
      // Earlier provider generations can be intentionally preempted while
      // the native session continues successfully with a steering message.
      if (m.stopReason === "aborted")
        return (
          m.errorMessage ??
          "Generation interrupted before pending input could be consumed."
        );
      return m.stopReason === "error" ? m.errorMessage : undefined;
    }
  }
  return undefined;
}

/**
 * Debug trace: append raw Pi agent events to a JSON-lines file when DEBUG=true.
 * Same idea as runner-claude's claude-message-stream-debug.json.
 */
function traceRawMessage(
  debugCwd: string,
  data: unknown,
  reset = false,
  optionsEnv?: Record<string, string>,
): void {
  const debugVal = getEnvValue(optionsEnv, "DEBUG");
  const enabled = debugVal === "true" || debugVal === "1";
  if (!enabled) return;
  try {
    const file = join(debugCwd, "pi-message-stream-debug.json");
    if (reset && existsSync(file)) unlinkSync(file);
    const type =
      data !== null && typeof data === "object"
        ? (data as { type?: string }).type
        : undefined;
    let payload: unknown = data;
    try {
      payload =
        data !== undefined
          ? JSON.parse(
              JSON.stringify(data, (_key, value) => {
                if (
                  value &&
                  typeof value === "object" &&
                  value.type === "image" &&
                  typeof value.data === "string"
                ) {
                  const { data: imageData, ...metadata } = value;
                  return { ...metadata, omittedImageBytes: imageData.length };
                }
                return value;
              }),
            )
          : undefined;
    } catch {
      payload = "[non-serializable]";
    }
    const entry = { _t: new Date().toISOString(), type, payload };
    appendFileSync(file, JSON.stringify(entry, null, 2) + ",\n");
  } catch {
    // ignore
  }
}

export interface PiResourceLoaderOptions {
  cwd: string;
  agentDir: string;
  settingsManager?: SettingsManager;
  /** Extra skill files or directories, loaded with the agent dir and project `.pi` skills. */
  skillPaths?: string[];
  /** Caller system prompt, appended after any APPEND_SYSTEM.md like pi's --append-system-prompt. */
  systemPrompt?: string;
  extensionFactories?: InlineExtension[];
}

/** Build pi's DefaultResourceLoader with the runner's skills, prompt and extensions. */
export async function createPiResourceLoader(
  options: PiResourceLoaderOptions,
): Promise<DefaultResourceLoader> {
  const { systemPrompt } = options;
  // Skills come from the agent dir, the project's .pi dir and the caller's
  // paths. pi's own discovery of ~/.agents/skills and ancestor .agents/skills
  // stays off: it would pull a user's personal skills into local-mode agents.
  const defaultSkillDirs = [
    join(options.agentDir, "skills"),
    join(options.cwd, CONFIG_DIR_NAME, "skills"),
  ].filter((dir) => existsSync(dir));
  const loader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager: options.settingsManager,
    noSkills: true,
    additionalSkillPaths: [...defaultSkillDirs, ...(options.skillPaths ?? [])],
    appendSystemPromptOverride: systemPrompt
      ? (base) => [...base, systemPrompt]
      : undefined,
    extensionFactories: options.extensionFactories,
  });
  await loader.reload();
  if (options.skillPaths && options.skillPaths.length > 0) {
    logSkillLoad(options.cwd, options.skillPaths, loader.getSkills());
  }
  return loader;
}

function logSkillLoad(
  cwd: string,
  skillPaths: string[],
  result: ReturnType<DefaultResourceLoader["getSkills"]>,
): void {
  const lines = [`${LOG_PREFIX} loadSkills cwd=${cwd}`];
  for (const raw of skillPaths) {
    const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
    lines.push(
      `  ${raw} -> ${abs} (exists: ${existsSync(abs) ? "yes" : "no"})`,
    );
  }
  lines.push(
    `  loaded skills (${result.skills.length}): ${result.skills.map((s) => s.name).join(", ")}`,
  );
  for (const d of result.diagnostics) {
    lines.push(
      `  [${d.type}] ${d.message}${d.path !== undefined ? ` path=${d.path}` : ""}`,
    );
  }
  console.error(lines.join("\n"));
}

/**
 * Create a Pi agent runner that outputs SSE format (Data Stream Protocol).
 * Uses pi-coding-agent's AgentSession + SessionManager with pi's default
 * session dir under `getAgentDir()` (~/.pi/agent/sessions/...).
 * Resume: pass previous run's message-metadata.sessionFile as options.sessionId (--resume).
 */
export function createPiRunner(options: PiRunnerOptions = {}): PiRunner {
  const modelSpec = options.model;
  if (modelSpec == null || modelSpec.trim() === "") {
    throw new Error(
      "Pi runner: model is required. Pass a model in the form <provider>:<model>, e.g. openai:gpt-4o or google:gemini-2.5-flash.",
    );
  }
  const { provider, modelName } = parseModelSpec(modelSpec.trim());
  const cwd = options.cwd || process.cwd();
  const apiKeyEnvKey = `${provider.toUpperCase().replace(/-/g, "_")}_API_KEY`;
  /** Raw key from caller env map (e.g. daemon body); avoids relying on `process.env` for that provider. */
  const inlineApiKey =
    typeof options.env?.[apiKeyEnvKey] === "string" &&
    options.env[apiKeyEnvKey].length > 0
      ? options.env[apiKeyEnvKey]
      : undefined;

  // Unified image model for both generate_image and edit_image.
  const imageModelName = resolveImageModelName(provider, options.env);
  const mcpExtension = shouldEnableMcp(options.mcpConfig, options.allowedTools)
    ? createMcpExtension(options.mcpConfig!)
    : undefined;

  return {
    async *run(userInput: string | AgentTurnInputV1): AsyncIterable<string> {
      // One agent dir and settings instance for sessions, resources and the
      // session itself (PI_CODING_AGENT_DIR overrides the ~/.pi/agent default).
      const agentDir = getAgentDir();
      const settingsManager = SettingsManager.create(cwd, agentDir);
      const modelRuntime = await ModelRuntime.create({
        modelsPath: null,
        allowModelNetwork: false,
      });
      if (inlineApiKey !== undefined) {
        await modelRuntime.setRuntimeApiKey(provider, inlineApiKey);
      }
      try {
        const defaultModel = getBuiltinModel(provider, modelName);
        let model = (defaultModel ??
          modelRuntime.getModel(provider, modelName)) as Model<Api>;
        if (model == null) {
          // Auto-register: use <PROVIDER>_BASE_URL or fallback to OPENAI_BASE_URL
          const baseUrlEnvKey = `${provider.toUpperCase().replace(/-/g, "_")}_BASE_URL`;
          const baseUrl =
            getEnvValue(options.env, baseUrlEnvKey) ??
            getEnvValue(options.env, "OPENAI_BASE_URL");
          if (!baseUrl) {
            throw new Error(
              `Pi runner: model "${modelSpec}" not found in built-in catalog. ` +
                `Set ${baseUrlEnvKey} (or OPENAI_BASE_URL) to auto-register it.`,
            );
          }
          const profile = resolveDynamicModelProfile(modelName, options.effort);
          const { api, compat } = resolveDynamicModelEndpoint(modelName);
          // Pi resolves `apiKey` via resolveConfigValue: env var name -> process.env, else literal.
          modelRuntime.registerProvider(provider, {
            baseUrl,
            apiKey: inlineApiKey ?? apiKeyEnvKey,
            api,
            models: [
              {
                id: modelName,
                name: modelName,
                api,
                ...(compat ? { compat } : {}),
                reasoning: profile.reasoning,
                thinkingLevelMap: profile.thinkingLevelMap,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: profile.contextWindow,
                maxTokens: profile.maxTokens,
              },
            ],
          });
          const registered = modelRuntime.getModel(provider, modelName);
          if (!registered) {
            throw new Error(
              `Pi runner: failed to resolve model "${modelSpec}" after registration.`,
            );
          }
          model = registered;
        }
        // Built-in model records are shared across runs.
        model = { ...model };
        applyModelOverrides(model, provider, options.env);

        const forkFrom = options.forkFrom?.trim();
        const resume = options.sessionId?.trim();
        const sessionManager = await (async (): Promise<
          ReturnType<typeof createMediaSession>
        > => {
          // forkFrom wins over sessionId: snapshot-clone the source session
          // into a fresh session file (new id, header.parentSession = source)
          // and run the current turn on top of that copy. The new id is
          // emitted back via message-metadata so callers can resume from it.
          if (forkFrom) {
            const sourcePath = resolveSessionPathById(cwd, forkFrom);
            console.error(
              `${LOG_PREFIX} fork: sourceId=${forkFrom} sourcePath=${sourcePath ?? "(not found)"}`,
            );
            if (!sourcePath) {
              throw new Error(
                `Pi runner: forkFrom source session not found: ${forkFrom}`,
              );
            }
            prepareSessionFile(sourcePath, sessionMediaCodec.encode);
            return forkMediaSession(sourcePath, cwd);
          }
          if (resume) {
            const sessionPath = resolveSessionPathById(cwd, resume);
            console.error(
              `${LOG_PREFIX} resume: id=${resume} path=${sessionPath ?? "(not found)"}`,
            );
            if (sessionPath) {
              const preparation = prepareSessionFile(
                sessionPath,
                sessionMediaCodec.encode,
              );
              if (preparation.migrated) {
                console.error(
                  `${LOG_PREFIX} externalized session images: ${preparation.originalBytes} -> ${preparation.metadataBytes} JSONL bytes; original session preserved`,
                );
              }
              return openMediaSession(sessionPath);
            }
            return createMediaSession(cwd);
          }
          return createMediaSession(cwd);
        })();
        const sourceRegistry = createCitationSessionRegistry(
          sessionManager,
          options.searchContractVersion === 1,
        );
        const citationGuidance = citationSourceGuidance(
          options.searchContractVersion === 1,
          sourceRegistry,
        );
        // Make `apply_patch` resolvable as a real shell command in bash
        // children. GPT-5.x chains it after other commands
        // (`cd x && apply_patch <<'PATCH'`), which the native tool below
        // cannot intercept — only a PATH entry can.
        const applyPatchShimDir = ensureApplyPatchShim();

        const customTools: ToolDefinition[] =
          options.env && Object.keys(options.env).length > 0
            ? buildSecretAwareTools(
                cwd,
                options.env,
                {
                  systemEnv: options.systemEnv,
                  pathPrepend: applyPatchShimDir,
                },
                options.searchContractVersion,
                sourceRegistry,
              )
            : applyPatchShimDir
              ? [
                  buildEnvInjectedBashTool(cwd, {
                    pathPrepend: applyPatchShimDir,
                  }),
                ]
              : [];

        // GPT-5.1 and the Codex model family are trained against OpenAI's
        // apply_patch tool and reach for it by habit even when it isn't
        // exposed — either as an unrecognized bare tool call, or by piping
        // an `apply_patch <<'PATCH'` heredoc through bash, which fails in
        // any sandbox without that binary installed. Registering it
        // natively (only for openai-provider models, since that's the
        // family with this training prior) lets that habit work for us.
        if (provider === "openai") {
          customTools.push(buildApplyPatchTool(cwd));
        }

        if (imageModelName) {
          const auth = await modelRuntime.getAuth(provider, {
            apiKey: inlineApiKey,
            env: options.env,
          });
          const apiKey = auth?.auth.apiKey ?? "";
          customTools.push(
            buildImageGenerateTool(cwd, imageModelName, model.baseUrl, apiKey),
            buildImageEditTool(cwd, imageModelName, model.baseUrl, apiKey),
          );
        }

        const allowedTools = normalizeAllowedTools(options.allowedTools);
        const deferredToolNamespaces = getDeferredToolNamespaces(
          model,
          options.env?.BUNNY_TOOL_SEARCH,
          options.toolRefs,
          allowedTools,
        );
        const clientToolSearch = deferredToolNamespaces.size > 0;
        const toolRefDefinitions = buildToolDefinitionsFromRefs(
          options.toolRefs ?? [],
        ).map((tool) => {
          const namespace = deferredToolNamespaces.get(tool.name);
          return namespace
            ? { ...tool, exposure: "deferred" as const, namespace }
            : tool;
        });
        const discoverableGroups = new Map(
          [...deferredToolNamespaces.values()].map(({ name, description }) => [
            name,
            description,
          ]),
        );
        const discoveryGuidance = clientToolSearch
          ? [
              "Use tool_search with relevant English keywords to find deferred tools in these groups:",
              ...[...discoverableGroups].map(
                ([name, description]) => `- ${name}: ${description}`,
              ),
            ].join("\n")
          : undefined;
        const appendSystemPrompt =
          [options.systemPrompt, citationGuidance, discoveryGuidance]
            .filter(Boolean)
            .join("\n\n") || undefined;

        // Keep Pi's tool execution semantics aligned with Claude: non-yolo,
        // non-root runs gate tools through the file approval bridge, while
        // AskUserQuestion is always gated.
        const isRoot =
          typeof process.getuid === "function" && process.getuid() === 0;
        const bypassApproval =
          Boolean(options.yolo) || (isRoot && !options.toolInteraction);
        const approvalGate: ApprovalGateOptions = {
          cwd,
          fallbackSignal: options.abortController?.signal,
          toolInteraction: options.toolInteraction,
        };
        const askUserQuestionEnabled =
          allowedTools === undefined ||
          allowedTools.includes(ASK_USER_QUESTION_TOOL_NAME);

        const previousModel = sessionManager.buildSessionContext?.().model;
        const thinkingLevel = resolveInitialThinkingLevel(
          options.effort,
          previousModel,
          model,
        );

        // Pi hooks rather than per-tool wrappers, so extension (MCP) tools are
        // covered too. The secret guard goes first so a blocked env dump never
        // asks the user for approval.
        const resourceLoader = await createPiResourceLoader({
          cwd,
          agentDir,
          settingsManager,
          skillPaths: options.skillPaths,
          systemPrompt: appendSystemPrompt,
          extensionFactories: [
            createSecretGuardExtension(options.env ?? {}),
            ...(bypassApproval
              ? []
              : [createToolApprovalExtension(approvalGate)]),
            ...(mcpExtension ? [mcpExtension] : []),
            ...(clientToolSearch ? [createToolSearchExtension()] : []),
          ],
        });
        // The resource loader reloads Pi's settings from disk.
        const inputTokenLimit = applyInputTokenLimit(
          model,
          settingsManager,
          getEnvValue(options.env, INPUT_TOKEN_LIMIT_KEY),
        );

        const { session } = await createAgentSession({
          cwd,
          agentDir,
          model,
          sessionManager,
          settingsManager,
          modelRuntime,
          resourceLoader,
          thinkingLevel,
          tools:
            allowedTools && clientToolSearch
              ? [...allowedTools, PI_TOOL_SEARCH]
              : allowedTools,
          customTools: [
            ...applyAllowedTools(customTools, allowedTools),
            ...toolRefDefinitions,
            ...(askUserQuestionEnabled
              ? [
                  buildAskUserQuestionTool({
                    ...approvalGate,
                    timeoutMs:
                      options.askUserQuestionTimeoutMs ??
                      DEFAULT_ASK_USER_QUESTION_TIMEOUT_MS,
                  }),
                ]
              : []),
          ],
        });

        try {
          await session.bindExtensions({ mode: "print" });
          if (clientToolSearch)
            initializeToolSearch(session, deferredToolNamespaces);
        } catch (error) {
          await disposePiSession(session);
          throw error;
        }

        const eventQueue: AgentSessionEvent[] = [];
        let promptSettled = false;
        let promptError: unknown;
        let finalAgentEnd:
          | Extract<AgentSessionEvent, { type: "agent_end" }>
          | undefined;
        const assistantCompletions: AssistantMessage[] = [];
        let aborted = false;
        let wakeConsumer: (() => void) | null = null;

        const notify = () => {
          wakeConsumer?.();
          wakeConsumer = null;
        };

        // Install the live-control wrapper before the first prompt so its
        // wrapped `streamFunction` is in place for the very first provider
        // request too. The host is only told the run is steerable once that
        // wrapped `streamFunction` has actually been invoked for the first
        // time — i.e. at the first real provider-call boundary — never
        // before: `agent_start` fires too early (before any `streamFunction`
        // call), so registering there could hand the host a controller for
        // a run that hasn't reached a safe steering point yet.
        let liveControlRegistered = false;
        const registerLiveControl = options.liveControl;
        const liveController = registerLiveControl
          ? createPiLiveController(session, () => {
              if (liveControlRegistered) return;
              liveControlRegistered = true;
              registerLiveControl(liveController!);
            })
          : undefined;

        const unsubscribe = session.subscribe((e) => {
          if (inputTokenLimit !== undefined && e.type === "compaction_end") {
            console.error(
              `${LOG_PREFIX} context budget ${JSON.stringify({
                runId: options.env?.BUNNY_PI_RUN_ID,
                sessionId: session.sessionId,
                model: modelSpec,
                inputTokenLimit,
                reason: e.reason,
                result: e.result
                  ? "compacted"
                  : e.aborted
                    ? "aborted"
                    : "failed",
                estimatedTokensBefore: e.result?.tokensBefore,
                estimatedTokensAfter: e.result?.estimatedTokensAfter,
                willRetry: e.willRetry,
              })}`,
            );
          }
          eventQueue.push(e);
          notify();
        });

        const abortSignal = options.abortController?.signal;
        const abortHandler = () => {
          aborted = true;
          void session.abort();
          notify();
        };

        if (abortSignal) {
          abortSignal.addEventListener("abort", abortHandler);
          if (abortSignal.aborted) {
            abortHandler();
          }
        }

        try {
          traceRawMessage(cwd, null, true, options.env);

          const compiled =
            typeof userInput === "string"
              ? { text: userInput, images: [] }
              : compileAgentTurnInput(userInput);
          const images: ImageContent[] = compiled.images.map((image) => ({
            type: "image",
            data: image.data,
            mimeType: image.mediaType,
          }));
          const promptPromise = session.prompt(compiled.text, {
            images: images.length > 0 ? images : undefined,
          });
          void promptPromise.then(
            () => {
              promptSettled = true;
              notify();
            },
            (error: unknown) => {
              promptError = error;
              promptSettled = true;
              notify();
            },
          );

          const streamConverter = new PiAISDKStreamConverter({
            searchContractVersion: options.searchContractVersion,
            sourceRegistry,
            sessionId: session.sessionId,
            model,
            normalizeToolOutput: extractToolResultText,
            getUsageFromAgentEndMessages,
            getErrorFromAgentEndMessages,
          });

          while ((!promptSettled && !aborted) || eventQueue.length > 0) {
            while (eventQueue.length > 0) {
              const event = eventQueue.shift()!;
              traceRawMessage(cwd, event, false, options.env);
              if (event.type === "agent_end") {
                finalAgentEnd = event;
                continue;
              }
              if (
                event.type === "message_end" &&
                event.message.role === "assistant"
              )
                assistantCompletions.push(event.message);
              const chunks = streamConverter.handleEvent(event, aborted);
              for (const chunk of chunks) {
                yield chunk;
              }
            }

            if (aborted && !streamConverter.finished) {
              for (const chunk of streamConverter.forceError(
                "Run aborted by signal.",
              )) {
                yield chunk;
              }
              break;
            }

            if (!promptSettled && !aborted && eventQueue.length === 0) {
              await new Promise<void>((resolve) => {
                wakeConsumer = resolve;
              });
            }
          }

          if (aborted) {
            return;
          }

          if (promptError !== undefined) {
            const message =
              promptError instanceof Error
                ? promptError.message
                : "Pi agent run failed.";
            for (const chunk of streamConverter.forceError(message)) {
              yield chunk;
            }
            return;
          }

          if (finalAgentEnd) {
            // A provider preemption can create several native agent cycles
            // inside this one prompt. Include every completed generation once.
            const chunks = streamConverter.handleEvent(
              {
                ...finalAgentEnd,
                messages: assistantCompletions.length
                  ? assistantCompletions
                  : finalAgentEnd.messages,
              },
              false,
            );
            for (const chunk of chunks) {
              yield chunk;
            }
          } else if (session.agent.state.errorMessage) {
            for (const chunk of streamConverter.forceError(
              session.agent.state.errorMessage,
            )) {
              yield chunk;
            }
          } else {
            for (const chunk of streamConverter.forceError(
              "Pi agent run completed without an agent_end event.",
            )) {
              yield chunk;
            }
          }
        } finally {
          if (abortSignal) {
            abortSignal.removeEventListener("abort", abortHandler);
          }
          liveController?.dispose();
          unsubscribe();
          await disposePiSession(session);
        }
      } finally {
        if (inlineApiKey !== undefined) {
          await modelRuntime.removeRuntimeApiKey(provider);
        }
      }
    },
  };
}
