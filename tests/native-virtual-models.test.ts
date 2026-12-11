import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { derivePromptCacheKey } from "../src/request-payload.ts";

// Pi 0.99+ native virtual models keep ctx.model virtual (api "pi-virtual")
// while Pi dispatches each request to a physical model. These tests pin how
// the extension resolves that physical model for request hooks, footer stats,
// and diagnostics.

const OPTIMIZER_ENV = [
  "PI_CACHE_OPTIMIZER_NO_OPENAI_CACHE_KEY",
  "PI_CACHE_OPTIMIZER_OPENAI_CACHE_KEY",
  "PI_CACHE_OPTIMIZER_NO_PROMPT_REWRITE",
  "PI_CACHE_OPTIMIZER_VIRTUAL_REWRITE",
  "PI_CACHE_OPTIMIZER_NO_SKILL_COMPRESSION",
  "PI_CACHE_OPTIMIZER_TOOL_ORDER",
  "PI_CACHE_OPTIMIZER_FOOTER_MODE",
  "PI_CACHE_RETENTION",
];

let agentDir: string;
let previousAgentDir: string | undefined;
const previousOptimizerEnv = new Map<string, string | undefined>();
let extension: typeof import("../index.ts");
let jiti: ReturnType<typeof createJiti>;
let t: (typeof import("../index.ts"))["__internals_for_tests"];

before(async () => {
  agentDir = await mkdtemp(join(tmpdir(), "pi-cache-native-virtual-"));
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  for (const name of OPTIMIZER_ENV) {
    previousOptimizerEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  // The extension config is read at module load; create the omit rule first.
  await writeFile(
    join(agentDir, "pi-cache-optimizer-config.json"),
    JSON.stringify({ version: 2, promptCacheKey: { omit: ["strict-proxy/omit-model"] } }),
  );
  jiti = createJiti(join(process.cwd(), "tests", "native-virtual-models.test.ts"), {
    interopDefault: false,
    moduleCache: false,
  });
  extension = await jiti.import<typeof import("../index.ts")>(join(process.cwd(), "index.ts"));
  t = extension.__internals_for_tests;
});

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  for (const [name, value] of previousOptimizerEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(agentDir, { recursive: true, force: true });
});

type TestModel = {
  provider: string;
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  compat?: Record<string, unknown>;
  reasoning: boolean;
  input: Array<"text" | "image">;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
};

function physical(provider: string, id: string, overrides: Partial<TestModel> = {}): TestModel {
  return {
    provider,
    id,
    name: id,
    api: "openai-completions",
    baseUrl: "https://proxy.example/v1",
    compat: {},
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8192,
    ...overrides,
  };
}

function virtualModel(provider = "jev", id = "auto", name = "Auto"): TestModel {
  return { ...physical(provider, id), name, api: "pi-virtual", baseUrl: "", compat: undefined };
}

function assistantEntry(provider: string, model: string, api: string, extra: Record<string, unknown> = {}) {
  return { type: "message", message: { role: "assistant", provider, model, api, stopReason: "stop", ...extra } };
}

function context(
  model: TestModel,
  options: { branch?: unknown[]; available?: TestModel[]; all?: TestModel[]; sessionId?: string } = {},
  ui: { statuses?: Array<string | undefined>; notifications?: string[] } = {},
) {
  const available = options.available ?? [];
  const all = options.all ?? available;
  return {
    model,
    hasUI: true,
    sessionManager: {
      getSessionId: () => options.sessionId ?? "native-virtual-session",
      getBranch: () => options.branch ?? [],
    },
    modelRegistry: {
      find: (provider: string, id: string) => all.find((candidate) => candidate.provider === provider && candidate.id === id),
      getAvailable: () => available,
      getAll: () => all,
    },
    ui: {
      notify: (text: string) => ui.notifications?.push(text),
      setStatus: (_key: string, text: string | undefined) => ui.statuses?.push(text),
    },
  } as any;
}

function setup() {
  const hooks = new Map<string, (event: any, ctx: any) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  extension.default({
    on(name: string, handler: (event: any, ctx: any) => unknown) {
      hooks.set(name, handler);
    },
    registerCommand(name: string, command: any) {
      commands.set(name, command);
    },
  } as any);
  return { hooks, commands };
}

describe("native virtual model contracts", () => {
  test("installed Pi marks native virtual models with the pi-virtual API", async () => {
    const piVirtual = await jiti.import<typeof import("../node_modules/@earendil-works/pi-coding-agent/dist/core/virtual-models.js")>(
      join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "virtual-models.js"),
    );
    assert.equal(t.PI_VIRTUAL_MODEL_API, piVirtual.VIRTUAL_MODEL_API);
    const created = piVirtual.createVirtualModel({ provider: "jev", id: "auto", name: "Auto" });
    assert.equal(piVirtual.isVirtualModel(created), true);
    assert.equal(t.isNativeVirtualModel(created), true);
    assert.equal(t.isNativeVirtualModel(physical("proxy", "kimi-k3")), false);

    const piRuntimeModule = await jiti.import<typeof import("../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js")>(
      join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "model-runtime.js"),
    );
    const runtimeDir = await mkdtemp(join(tmpdir(), "pi-cache-native-virtual-runtime-"));
    try {
      await writeFile(join(runtimeDir, "models.json"), JSON.stringify({ providers: {} }));
      const runtime = await piRuntimeModule.ModelRuntime.create({
        modelsPath: join(runtimeDir, "models.json"),
        authPath: join(runtimeDir, "auth.json"),
        modelsStorePath: join(runtimeDir, "models-store.json"),
        allowModelNetwork: false,
        refreshOnCreate: false,
      });
      runtime.registerVirtualModel({ provider: "jev", id: "auto", name: "Auto", route: () => { throw new Error("not routed in this test"); } });
      const registered = runtime.getModel("jev", "auto");
      assert.ok(registered);
      assert.equal(t.isNativeVirtualModel(registered), true);
      assert.equal(t.isVirtualRoutingModel(registered as any), true);
    } finally {
      // ModelRuntime may still be persisting its store file asynchronously.
      await rm(runtimeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("branch resolution follows the latest physical response like Pi", () => {
    const branch = [
      assistantEntry("old-proxy", "glm-5.2", "openai-completions"),
      assistantEntry("jev", "auto", "pi-virtual", { stopReason: "error" }),
      { type: "model_change", provider: "jev", modelId: "auto" },
      assistantEntry("proxy", "kimi-k3", "openai-completions", { responseModel: "kimi-k3-0930" }),
      assistantEntry("fallback-proxy", "deepseek-v4-pro", "openai-completions", { stopReason: "error" }),
    ];
    const dispatches = t.findNativeVirtualDispatches(context(virtualModel(), { branch }));
    // The catalog id in `message.model` wins over the echoed responseModel.
    assert.deepEqual(dispatches.latestSuccessful, { provider: "proxy", id: "kimi-k3", api: "openai-completions" });
    assert.deepEqual(dispatches.latestAny, { provider: "fallback-proxy", id: "deepseek-v4-pro", api: "openai-completions" });

    const kimi = physical("proxy", "kimi-k3", { name: "Kimi K3" });
    const routed = t.resolveNativeVirtualRouteModel(virtualModel() as any, context(virtualModel(), { branch, all: [kimi] }));
    assert.equal(routed?.name, "Kimi K3");
    assert.equal(routed?.baseUrl, "https://proxy.example/v1");
    assert.equal(t.resolveRouteModel(virtualModel() as any, context(virtualModel(), { branch, all: [kimi] }))?.id, "kimi-k3");

    // Physical selections and hosts without getBranch() keep legacy behavior.
    assert.equal(t.resolveNativeVirtualRouteModel(kimi as any, context(kimi, { branch })), undefined);
    assert.equal(t.resolveNativeVirtualRouteModel(virtualModel() as any, { sessionManager: { getSessionId: () => "s" } } as any), undefined);
  });

  test("request resolution matches the dispatched payload id and fails closed on conflicting providers", () => {
    const kimi = physical("proxy", "kimi-k3");
    const openai = physical("openai", "gpt-6.1-sol", { api: "openai-responses", baseUrl: "https://api.openai.com/v1" });
    const codex = physical("openai-codex", "gpt-6.1-sol", { api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" });
    const zen = physical("opencode", "deepseek-v4-pro", { baseUrl: "https://opencode.example/zen/v1" });
    const go = physical("opencode-go", "deepseek-v4-pro", { baseUrl: "https://opencode.example/zen/v1" });
    const policy = (candidate: any) => JSON.stringify([candidate.api, candidate.baseUrl]);
    const selected = virtualModel();
    const branch = [assistantEntry("proxy", "kimi-k3", "openai-completions")];
    const resolve = (payload: unknown, available: TestModel[], all = available) =>
      t.resolveNativeVirtualRequestModel(selected as any, payload, context(selected, { branch, available, all }), policy);

    assert.deepEqual(
      [resolve({ model: "kimi-k3" }, [kimi, openai])?.model.provider, resolve({ model: "kimi-k3" }, [kimi])?.identityAmbiguous],
      ["proxy", false],
    );
    // A router switch to another credentialed model is recognized from the payload.
    assert.equal(resolve({ model: "gpt-6.1-sol" }, [kimi, openai])?.model.provider, "openai");
    // A shared id with identical request treatment resolves but stays ambiguous.
    assert.deepEqual(
      [resolve({ model: "deepseek-v4-pro" }, [zen, go])?.model.id, resolve({ model: "deepseek-v4-pro" }, [zen, go])?.identityAmbiguous],
      ["deepseek-v4-pro", true],
    );
    // Providers with different request treatment are never guessed.
    assert.equal(resolve({ model: "gpt-6.1-sol" }, [openai, codex]), undefined);
    // Without a credentialed match, the sticky branch candidate is used.
    assert.deepEqual(
      [resolve({ model: "kimi-k3" }, [], [kimi])?.model.provider, resolve({ model: "kimi-k3" }, [], [kimi])?.identityAmbiguous],
      ["proxy", false],
    );
    assert.equal(resolve({ model: "unknown" }, [kimi]), undefined);
    assert.equal(resolve({ messages: [] }, [kimi]), undefined);
    assert.equal(t.getProviderPayloadModelId({ modelId: "anthropic.claude-sonnet-5-5" }), "anthropic.claude-sonnet-5-5");
    assert.equal(t.resolveNativeVirtualRequestModel(kimi as any, { model: "kimi-k3" }, context(kimi, { available: [kimi] }), policy), undefined);
  });
});

describe("native virtual model hooks", () => {
  test("native virtual prompt rewrite requires an explicit safe candidate chain", async () => {
    const { hooks } = setup();
    const selected = virtualModel("router", "auto");
    const registry = Symbol.for("pi.routing.registry.v1");
    const previous = (globalThis as any)[registry];
    const install = (api: string) => {
      (globalThis as any)[registry] = {
        version: 1,
        registerRouter() { return () => {}; },
        getRouter() {
          return {
            virtualProvider: "router",
            resolveActiveRoute() { return undefined; },
            resolveCandidateRoutes() {
              return [{ virtualProvider: "router", virtualModelId: "auto", provider: "proxy", modelId: "kimi-k3", api, timestamp: 1 }];
            },
          };
        },
      };
    };
    const event = {
      systemPrompt: [
        "stable project instructions",
        "<session-overview>",
        "## RECENT COMMITS",
        "abc123 changed something",
        "</session-overview>",
      ].join("\n"),
      systemPromptOptions: { cwd: "/tmp", contextFiles: [], skills: [] },
    };
    try {
      process.env.PI_CACHE_OPTIMIZER_VIRTUAL_REWRITE = "1";
      const proxy = physical("proxy", "kimi-k3", { api: "openai-completions" });
      install("openai-completions");
      const allowed = await hooks.get("before_agent_start")!(event, context(selected, { all: [proxy] })) as any;
      assert.equal(typeof allowed?.systemPrompt, "string");

      install("openai-responses");
      const responses = physical("proxy", "kimi-k3", { api: "openai-responses" });
      const blockedResponses = await hooks.get("before_agent_start")!(event, context(selected, { all: [responses] }));
      assert.deepEqual(blockedResponses, {});

      install("openai-codex-responses");
      const codex = physical("proxy", "kimi-k3", { api: "openai-codex-responses" });
      const blockedCodex = await hooks.get("before_agent_start")!(event, context(selected, { all: [codex] }));
      assert.deepEqual(blockedCodex, {});
    } finally {
      delete process.env.PI_CACHE_OPTIMIZER_VIRTUAL_REWRITE;
      if (previous === undefined) delete (globalThis as any)[registry];
      else (globalThis as any)[registry] = previous;
    }
  });

  test("native virtual prompt rewrite fails closed for unsafe or malformed candidate chains", async () => {
    const { hooks } = setup();
    const selected = virtualModel("router", "auto");
    const registry = Symbol.for("pi.routing.registry.v1");
    const previous = (globalThis as any)[registry];
    const event = { systemPrompt: "stable project instructions", systemPromptOptions: { cwd: "/tmp", contextFiles: [], skills: [] } };
    const proxy = physical("proxy", "kimi-k3", { api: "openai-completions" });
    const variants = [
      () => undefined,
      () => [{ provider: "proxy", modelId: "kimi-k3", timestamp: 1 }],
      () => [{ provider: "proxy", modelId: "kimi-k3", api: "openai-completions", timestamp: 1 }, { provider: "proxy", modelId: "fallback", api: "openai-codex-responses", timestamp: 2 }],
    ];
    try {
      process.env.PI_CACHE_OPTIMIZER_VIRTUAL_REWRITE = "1";
      for (const resolveCandidateRoutes of variants) {
        (globalThis as any)[registry] = {
          version: 1,
          getRouter() {
            return { virtualProvider: "router", resolveCandidateRoutes };
          },
        };
        const result = await hooks.get("before_agent_start")!(event, context(selected, { all: [proxy] }));
        assert.deepEqual(result, {});
      }
      (globalThis as any)[registry] = {
        version: 1,
        getRouter() {
          return { virtualProvider: "router", resolveCandidateRoutes() { throw new Error("route unavailable"); } };
        },
      };
      assert.deepEqual(await hooks.get("before_agent_start")!(event, context(selected, { all: [proxy] })), {});
    } finally {
      delete process.env.PI_CACHE_OPTIMIZER_VIRTUAL_REWRITE;
      if (previous === undefined) delete (globalThis as any)[registry];
      else (globalThis as any)[registry] = previous;
    }
  });

  test("native virtual prompt rewrite fails closed without candidate route metadata", async () => {
    const { hooks } = setup();
    const selected = virtualModel("unregistered", "auto");
    process.env.PI_CACHE_OPTIMIZER_VIRTUAL_REWRITE = "1";
    try {
      const result = await hooks.get("before_agent_start")!({
        systemPrompt: "stable project instructions",
        systemPromptOptions: { cwd: "/tmp", contextFiles: [], skills: [] },
      }, context(selected));
      assert.deepEqual(result, {});
    } finally {
      delete process.env.PI_CACHE_OPTIMIZER_VIRTUAL_REWRITE;
    }
  });

  test("native virtual requests fail closed instead of reusing stale branch routing", async () => {
    const { hooks } = setup();
    const selected = virtualModel();
    const previous = physical("openai", "shared-model", { api: "openai-responses", baseUrl: "https://api.openai.com/v1" });
    const direct = physical("anthropic", "shared-model", { api: "anthropic-messages", baseUrl: "https://api.anthropic.com" });
    const branch = [assistantEntry(previous.provider, previous.id, previous.api)];
    const result = await hooks.get("before_provider_request")!({
      payload: { model: direct.id, input: [], prompt_cache_retention: "24h" },
    }, context(selected, { branch, available: [previous, direct], all: [previous, direct] }));

    assert.equal((result as any)?.prompt_cache_retention, undefined);
    assert.equal((result as any)?.prompt_cache_key, undefined);
  });

  test("pi-router-style mirror models do not make a native physical match ambiguous", async () => {
    const { hooks } = setup();
    const selected = virtualModel();
    const physicalModel = physical("fakeproxy", "kimi-k3");
    const routerMirror = physical("router", "kimi-k3", { api: "pi-router", baseUrl: "https://router.internal" });
    const resolved = t.resolveNativeVirtualRequestModel(
      selected as any,
      { model: "kimi-k3" },
      context(selected, { available: [physicalModel, routerMirror], all: [physicalModel, routerMirror] }),
      (candidate: any) => JSON.stringify([candidate.api, candidate.baseUrl]),
    );
    assert.equal(resolved?.model.provider, "fakeproxy");
    assert.equal(resolved?.identityAmbiguous, false);

    const payload = { model: "kimi-k3", messages: [], prompt_cache_key: "pi-key" };
    const result = await hooks.get("before_provider_request")!({ payload }, context(selected, { available: [physicalModel, routerMirror], all: [physicalModel, routerMirror] }));
    assert.equal(result, undefined);
    assert.equal(payload.prompt_cache_key, "pi-key");
  });

  test("native virtual UX does not consult a pi-router registry adapter", async () => {
    const { commands } = setup();
    const notifications: string[] = [];
    const selected = virtualModel("router", "auto", "Auto");
    const physicalModel = physical("fakeproxy", "kimi-k3", { name: "Kimi K3" });
    const registry = Symbol.for("pi.routing.registry.v1");
    const previous = (globalThis as any)[registry];
    (globalThis as any)[registry] = {
      version: 1,
      registerRouter() { return () => {}; },
      getRouter() {
        return {
          virtualProvider: "router",
          resolveActiveRoute() { return { virtualProvider: "router", virtualModelId: "auto", provider: "fakeproxy", modelId: "kimi-k3", timestamp: Date.now() }; },
        };
      },
    };
    try {
      await commands.get("cache-optimizer")!.handler("doctor", context(selected, {
        branch: [],
        all: [physicalModel],
      }, { notifications }));
      assert.match(notifications.at(-1) ?? "", /none has answered on this session branch yet/);
      assert.doesNotMatch(notifications.at(-1) ?? "", /Provider: fakeproxy/);
    } finally {
      if (previous === undefined) delete (globalThis as any)[registry];
      else (globalThis as any)[registry] = previous;
    }
  });

  test("request hook applies the routed physical model's request policy", async () => {
    const { hooks } = setup();
    const selected = virtualModel();
    const proxy = physical("proxy", "kimi-k3");
    const openai = physical("openai", "gpt-6.1-sol", { api: "openai-responses", baseUrl: "https://api.openai.com/v1" });
    const codex = physical("openai-codex", "gpt-6.1-sol", { api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" });
    const claude = physical("anthropic", "claude-sonnet-5.5", { api: "anthropic-messages", baseUrl: "https://api.anthropic.com" });
    const omitted = physical("strict-proxy", "omit-model");
    const send = async (payload: any, available: TestModel[]) => {
      const result = await hooks.get("before_provider_request")!({ payload }, context(selected, { available }));
      return result ?? payload;
    };

    const toProxy = await send({ model: "kimi-k3", messages: [], prompt_cache_retention: "24h" }, [proxy]);
    assert.equal(toProxy.prompt_cache_key, derivePromptCacheKey("native-virtual-session"));
    assert.equal(toProxy.prompt_cache_retention, undefined);

    const toOpenAI = await send({ model: "gpt-6.1-sol", input: [], prompt_cache_retention: "24h", prompt_cache_key: "pi-key" }, [openai]);
    assert.equal(toOpenAI.prompt_cache_retention, "24h");
    assert.equal(toOpenAI.prompt_cache_key, "pi-key");

    const toClaude = await send({
      model: "claude-sonnet-5.5",
      system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "u", cache_control: { type: "ephemeral", ttl: "1h" } }] }],
    }, [claude]);
    assert.equal(toClaude.messages[0].content[0].cache_control.ttl, undefined);

    const toOmitted = await send({ model: "omit-model", messages: [], prompt_cache_key: "pi-key" }, [omitted]);
    assert.equal("prompt_cache_key" in toOmitted, false);

    // A shared id across providers with different policies fails closed.
    const ambiguous = await send({ model: "gpt-6.1-sol", input: [], prompt_cache_retention: "24h" }, [openai, codex]);
    assert.equal(ambiguous.prompt_cache_retention, undefined);
    assert.equal(ambiguous.prompt_cache_key, undefined);
  });

  test("native virtual request policy fails closed when same-id providers disagree on promptCacheKeyMode", async () => {
    const { hooks } = setup();
    const selected = virtualModel();
    const enabledA = physical("proxy-a", "shared-chat", { compat: { promptCacheKeyMode: "enabled" } });
    const enabledB = physical("proxy-b", "shared-chat", { compat: { promptCacheKeyMode: "enabled" } });
    const disabledB = physical("proxy-b", "shared-chat", { compat: { promptCacheKeyMode: "disabled" } });
    const disabledA = physical("proxy-a", "shared-chat", { compat: { promptCacheKeyMode: "disabled" } });
    const send = async (available: TestModel[]) => {
      const payload = { model: "shared-chat", messages: [] };
      const result = await hooks.get("before_provider_request")!({ payload }, context(selected, { available }));
      return (result ?? payload) as Record<string, unknown>;
    };

    assert.equal((await send([enabledA, disabledB])).prompt_cache_key, undefined);
    assert.equal((await send([disabledB, enabledA])).prompt_cache_key, undefined);

    const expectedKey = derivePromptCacheKey("native-virtual-session");
    assert.equal((await send([enabledA, enabledB])).prompt_cache_key, expectedKey);
    assert.equal((await send([enabledB, enabledA])).prompt_cache_key, expectedKey);
    assert.equal((await send([disabledA, disabledB])).prompt_cache_key, undefined);

    // "enabled", "auto" and an unset mode all inject: they must not split candidates.
    const unsetB = physical("proxy-b", "shared-chat");
    const autoB = physical("proxy-b", "shared-chat", { compat: { promptCacheKeyMode: "auto" } });
    assert.equal((await send([enabledA, unsetB])).prompt_cache_key, expectedKey);
    assert.equal((await send([unsetB, enabledA])).prompt_cache_key, expectedKey);
    assert.equal((await send([enabledA, autoB])).prompt_cache_key, expectedKey);
    assert.equal((await send([disabledA, unsetB])).prompt_cache_key, undefined);
    assert.equal((await send([unsetB, disabledA])).prompt_cache_key, undefined);
  });

  test("request policy: getAll fallback, non-proxy apis and the final cache-key action (2.10.8 L2/L3)", async () => {
    const { hooks } = setup();
    const selected = virtualModel();
    const send = async (payload: Record<string, unknown>, options: { available?: TestModel[]; all?: TestModel[] }) => {
      const result = await hooks.get("before_provider_request")!({ payload }, context(selected, options));
      return (result ?? payload) as Record<string, unknown>;
    };
    const enabledA = physical("proxy-a", "shared-chat", { compat: { promptCacheKeyMode: "enabled" } });
    const disabledB = physical("proxy-b", "shared-chat", { compat: { promptCacheKeyMode: "disabled" } });
    const enabledB = physical("proxy-b", "shared-chat", { compat: { promptCacheKeyMode: "enabled" } });
    const expectedKey = derivePromptCacheKey("native-virtual-session");

    // No credentialed candidate: the getAll() fallback must split on the mode too.
    assert.equal((await send({ model: "shared-chat", messages: [] }, { available: [], all: [enabledA, disabledB] })).prompt_cache_key, undefined);
    assert.equal((await send({ model: "shared-chat", messages: [] }, { available: [], all: [enabledA, enabledB] })).prompt_cache_key, expectedKey);

    // Non-proxy apis never act on prompt_cache_key, so the mode must not split them.
    const official = { api: "openai-responses", baseUrl: "https://api.openai.com/v1" };
    const responsesA = physical("openai", "gpt-6.1-sol", { ...official, compat: {} });
    const responsesB = physical("openai-alt", "gpt-6.1-sol", { ...official, compat: { promptCacheKeyMode: "disabled" } });
    const responses = await send(
      { model: "gpt-6.1-sol", input: [], prompt_cache_retention: "24h", prompt_cache_key: "pi-key" },
      { available: [responsesA, responsesB] },
    );
    assert.equal(responses.prompt_cache_retention, "24h");
    assert.equal(responses.prompt_cache_key, "pi-key");

    // Both providers omit the key: their differing modes do not change the action.
    const previousConfig = t.readPersistedCacheOptimizerConfig();
    t.setPersistedCacheOptimizerConfig({ version: 2, promptCacheKey: { omit: ["omit-a/omit-shared", "omit-b/omit-shared"] } } as any);
    try {
      const omitA = physical("omit-a", "omit-shared", { compat: { promptCacheKeyMode: "enabled" } });
      const omitB = physical("omit-b", "omit-shared", { compat: { promptCacheKeyMode: "disabled" } });
      const omitted = await send({ model: "omit-shared", messages: [], prompt_cache_key: "pi-key" }, { available: [omitA, omitB] });
      assert.equal("prompt_cache_key" in omitted, false);
    } finally {
      t.setPersistedCacheOptimizerConfig(previousConfig);
    }
  });

  test("promptCacheKeyMode set only in models.json and unknown modes are honored (2.10.8 L1/L4)", async () => {
    const { hooks } = setup();
    const selected = virtualModel();
    const modelsPath = join(agentDir, "models.json");
    await writeFile(modelsPath, JSON.stringify({ providers: { "proxy-b": { compat: { promptCacheKeyMode: "disabled" } } } }));
    try {
      const enabledA = physical("proxy-a", "shared-chat", { compat: { promptCacheKeyMode: "enabled" } });
      const runtimeB = physical("proxy-b", "shared-chat", { compat: {} });
      const send = async (available: TestModel[]) => {
        const payload = { model: "shared-chat", messages: [] };
        const result = await hooks.get("before_provider_request")!({ payload }, context(selected, { available }));
        return (result ?? payload) as Record<string, unknown>;
      };
      assert.equal(t.shouldInjectOpenAIPromptCacheKeyForModel(runtimeB), false);
      assert.equal((await send([runtimeB])).prompt_cache_key, undefined);
      assert.equal((await send([enabledA, runtimeB])).prompt_cache_key, undefined);
      // Non-virtual request to the same provider.
      const direct = { model: "shared-chat", messages: [] };
      const directResult = (await hooks.get("before_provider_request")!({ payload: direct }, context(runtimeB))) ?? direct;
      assert.equal((directResult as Record<string, unknown>).prompt_cache_key, undefined);
    } finally {
      await rm(modelsPath, { force: true });
    }

    // Pi sends no key for any present mode other than "auto" or "enabled".
    assert.equal(t.shouldInjectOpenAIPromptCacheKeyForModel(physical("ext", "m", { compat: { promptCacheKeyMode: "off" } })), false);
    assert.equal(t.shouldInjectOpenAIPromptCacheKeyForModel(physical("ext", "m", { compat: { promptCacheKeyMode: null } })), true);
    assert.equal(t.shouldInjectOpenAIPromptCacheKeyForModel(physical("ext", "m", { compat: { promptCacheKeyMode: "auto" } })), true);
  });

  test("a retryable error response does not consume the request's identity (Pi 1.6.1+)", async () => {
    const { hooks } = setup();
    const requested = physical("proxy-a", "chat-a");
    const switched = physical("proxy-b", "chat-b");
    const notifications: string[] = [];
    await hooks.get("before_provider_request")!({ payload: { model: "chat-a", messages: [] } }, context(requested));
    // Pi 1.6.1+ reports the 429 attempt, retries, then reports the final 400.
    // The selection changed meanwhile; the 400 still belongs to proxy-a.
    await hooks.get("after_provider_response")!({ status: 429, headers: { "retry-after": "1" } }, context(switched, {}, { notifications }));
    await hooks.get("after_provider_response")!(
      { status: 400, headers: { "x-error": "Unsupported parameter: prompt_cache_key" } },
      context(switched, {}, { notifications }),
    );
    assert.ok(notifications.some((text) => text.includes("proxy-a/chat-a") && text.includes("prompt_cache_key")), notifications.join("\n"));
    assert.equal(notifications.some((text) => text.includes("proxy-b/chat-b")), false);
    assert.equal(t.isRetryableProviderStatus(503, {}), true);
    assert.equal(t.isRetryableProviderStatus(503, { "X-Should-Retry": "false" }), false);
    assert.equal(t.isRetryableProviderStatus(400, { "x-should-retry": "true" }), true);
    assert.equal(t.isRetryableProviderStatus(400, {}), false);
  });

  test("models.json may add a promptCacheKeyMode restriction but never lift a runtime \"disabled\" (2.10.10 review M1/M2)", async () => {
    const { hooks, commands } = setup();
    const selected = virtualModel();
    const modelsPath = join(agentDir, "models.json");
    const send = async (available: TestModel[]) => {
      const payload = { model: "shared-chat", messages: [] };
      const result = await hooks.get("before_provider_request")!({ payload }, context(selected, { available }));
      return (result ?? payload) as Record<string, unknown>;
    };
    // Extension provider says "disabled"; models.json provider layer says "enabled" (Pi drops it for extension models).
    await writeFile(modelsPath, JSON.stringify({ providers: { "proxy-b": { compat: { promptCacheKeyMode: "enabled" } } } }));
    try {
      const runtimeDisabledB = physical("proxy-b", "shared-chat", { compat: { promptCacheKeyMode: "disabled" } });
      const enabledA = physical("proxy-a", "shared-chat", { compat: { promptCacheKeyMode: "enabled" } });
      assert.equal(t.shouldInjectOpenAIPromptCacheKeyForModel(runtimeDisabledB), false);
      assert.equal((await send([runtimeDisabledB])).prompt_cache_key, undefined);
      assert.equal((await send([enabledA, runtimeDisabledB])).prompt_cache_key, undefined);
    } finally {
      await rm(modelsPath, { force: true });
    }

    // "disabled" only in models.json for an extension-defined model: Pi may still
    // send the key, so the fix command must not claim it is already omitted.
    await writeFile(modelsPath, JSON.stringify({ providers: { "proxy-b": { compat: { promptCacheKeyMode: "disabled" } } } }));
    try {
      const runtimeB = physical("proxy-b", "shared-chat", { compat: {} });
      assert.equal(t.getPromptCacheKeyMode(runtimeB), undefined);
      assert.equal(t.isPromptCacheKeyDisabledInModelsJson(runtimeB), true);
      const notifications: string[] = [];
      const ctx = { ...context(runtimeB, {}, { notifications }), hasUI: false };
      await commands.get("cache-optimizer")!.handler("fix prompt-cache-key", ctx);
      const text = notifications.join("\n");
      assert.doesNotMatch(text, /already omitted/);
      assert.match(text, /modelOverrides\["shared-chat"\]\.compat/);
      assert.match(text, /Non-interactive terminal/);

      // A runtime "disabled" (what Pi's transport reads) is still reported as already omitted.
      const disabledNotifications: string[] = [];
      const runtimeDisabled = physical("proxy-b", "shared-chat", { compat: { promptCacheKeyMode: "disabled" } });
      await commands.get("cache-optimizer")!.handler("fix prompt-cache-key", { ...context(runtimeDisabled, {}, { notifications: disabledNotifications }), hasUI: false });
      assert.match(disabledNotifications.join("\n"), /already omitted/);
    } finally {
      await rm(modelsPath, { force: true });
    }
  });

  test("a final retryable error stops holding correlation after the retry window (2.10.10 review L1)", async () => {
    const { hooks } = setup();
    const warmed = physical("proxy-a", "chat-a");
    const next = physical("proxy-b", "chat-b");
    const notifications: string[] = [];
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      // A cache-warming request ends in a final 429 and never gets message_end.
      await hooks.get("before_provider_request")!({ payload: { model: "chat-a", messages: [] } }, context(warmed));
      await hooks.get("after_provider_response")!({ status: 429, headers: {} }, context(warmed));
      now += t.RETRY_PENDING_WINDOW_MS + 1;
      await hooks.get("before_provider_request")!({ payload: { model: "chat-b", messages: [] } }, context(next));
      await hooks.get("after_provider_response")!(
        { status: 400, headers: { "x-error": "Unsupported parameter: prompt_cache_key" } },
        context(next, {}, { notifications }),
      );
      assert.ok(notifications.some((text) => text.includes("proxy-b/chat-b") && text.includes("prompt_cache_key")), notifications.join("\n"));
    } finally {
      Date.now = realNow;
    }
    assert.equal(t.isAwaitingProviderResponse({ responseReceived: false }, 0), true);
    assert.equal(t.isAwaitingProviderResponse({ responseReceived: true }, 0), false);
    assert.equal(t.isAwaitingProviderResponse({ responseReceived: false, retryableErrorAt: 0 }, t.RETRY_PENDING_WINDOW_MS), true);
    assert.equal(t.isAwaitingProviderResponse({ responseReceived: false, retryableErrorAt: 0 }, t.RETRY_PENDING_WINDOW_MS + 1), false);
    for (const status of [408, 409, 429, 500, 529, 599]) assert.equal(t.isRetryableProviderStatus(status, {}), true, String(status));
    for (const status of [400, 401, 403, 404, 422]) assert.equal(t.isRetryableProviderStatus(status, {}), false, String(status));
    assert.equal(t.isRetryableProviderStatus(undefined, {}), false);
    assert.equal(t.isRetryableProviderStatus(429, undefined), true);
  });

  test("an API-level JSON 403 does not trigger the SDK-header WAF advice (Pi 1.6.1+)", async () => {
    const { hooks } = setup();
    const proxy = physical("waf-proxy", "chat-w", { baseUrl: "https://api.waf-proxy.example/v1" });
    assert.equal(t.isOpenAISdkHeader403Applicable(proxy), true);
    const fire = async (headers: Record<string, string>) => {
      const notifications: string[] = [];
      await hooks.get("before_provider_request")!({ payload: { model: "chat-w", messages: [] } }, context(proxy));
      await hooks.get("after_provider_response")!({ status: 403, headers }, context(proxy, {}, { notifications }));
      return notifications.join("\n");
    };
    assert.doesNotMatch(await fire({ "Content-Type": "application/json; charset=utf-8" }), /User-Agent/);
    assert.match(await fire({ "content-type": "text/html" }), /User-Agent/);
    // Same for the session-affinity 403 advice: a JSON 403 records no fix suggestion.
    const affinity = physical("aff-proxy", "chat-s", { baseUrl: "https://api.aff-proxy.example/v1", compat: { sendSessionAffinityHeaders: true } });
    assert.equal(t.isSessionAffinity403Applicable(affinity), true);
    const fireAffinity = async (headers: Record<string, string>) => {
      const notifications: string[] = [];
      await hooks.get("before_provider_request")!({ payload: { model: "chat-s", messages: [] } }, context(affinity));
      await hooks.get("after_provider_response")!({ status: 403, headers }, context(affinity, {}, { notifications }));
      return notifications.join("\n");
    };
    assert.doesNotMatch(await fireAffinity({ "content-type": "application/json" }), /sendSessionAffinityHeaders/);
    assert.match(await fireAffinity({ "content-type": "text/html" }), /sendSessionAffinityHeaders/);
    assert.equal(t.isJsonContentType({ "content-type": "application/problem+json" }), true);
    assert.equal(t.isJsonContentType({ "content-type": "text/html" }), false);
  });

  test("session-affinity header bridge fails closed for native virtual selections", async () => {
    const modelsPath = join(agentDir, "models.json");
    await writeFile(modelsPath, JSON.stringify({ providers: { proxy: { compat: { sendSessionAffinityHeaders: true } } } }));
    try {
      const { hooks } = setup();
      const proxy = physical("proxy", "kimi-k3");
      const direct: Record<string, string> = {};
      await hooks.get("before_provider_headers")!({ headers: direct }, context(proxy));
      assert.ok(direct["x-session-affinity"], "direct physical selection is bridged");

      const routed: Record<string, string> = {};
      const branch = [assistantEntry("proxy", "kimi-k3", "openai-completions")];
      await hooks.get("before_provider_headers")!({ headers: routed }, context(virtualModel(), { branch, all: [proxy] }));
      assert.deepEqual(routed, {});
    } finally {
      await rm(modelsPath, { force: true });
    }
  });

  test("footer and stats follow the physical model a virtual selection routed to", async () => {
    const { hooks, commands } = setup();
    const statuses: Array<string | undefined> = [];
    const notifications: string[] = [];
    const kimi = physical("proxy", "kimi-k3", { name: "Kimi K3" });
    const selected = virtualModel();
    const message = {
      role: "assistant",
      provider: "proxy",
      model: "kimi-k3",
      api: "openai-completions",
      stopReason: "stop",
      usage: { input: 200, output: 10, cacheRead: 800, cacheWrite: 0, totalTokens: 1010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const options = { sessionId: "footer-session", all: [kimi], available: [kimi] };
    const startCtx = context(selected, options, { statuses, notifications });
    const routedCtx = context(selected, { ...options, branch: [{ type: "message", message }] }, { statuses, notifications });

    await hooks.get("session_start")!({ reason: "startup" }, startCtx);
    await extension.__internals_for_tests.waitForStatsRestore();
    await hooks.get("message_end")!({ message }, routedCtx);
    await extension.__internals_for_tests.statsRefreshSettled();
    const routedStatus = statuses.at(-1);
    assert.match(routedStatus ?? "", /^· Kimi cache 1\/1·/);

    // Later lifecycle refreshes resolve the same physical model instead of
    // clearing the footer for the virtual selection.
    await hooks.get("agent_settled")!({}, routedCtx);
    await extension.__internals_for_tests.statsRefreshSettled();
    assert.equal(statuses.at(-1), routedStatus);

    await commands.get("cache-optimizer")!.handler("stats", routedCtx);
    assert.ok(notifications.at(-1)?.includes("proxy/kimi-k3"));
    assert.ok(!notifications.at(-1)?.includes("jev/auto"));
    await hooks.get("session_shutdown")!({}, routedCtx);

    // After /reload, a fresh instance has no cached footer text; it must
    // resolve the routed physical model from the session branch alone.
    const reloaded = setup();
    const reloadStatuses: Array<string | undefined> = [];
    const reloadCtx = context(selected, { ...options, branch: [{ type: "message", message }] }, { statuses: reloadStatuses });
    await reloaded.hooks.get("session_start")!({ reason: "reload" }, reloadCtx);
    await extension.__internals_for_tests.waitForStatsRestore();
    assert.match(reloadStatuses.at(-1) ?? "", /^· Kimi cache 1\/1·/);
    await reloaded.hooks.get("session_shutdown")!({}, reloadCtx);
  });

  test("an unrouted native virtual selection never keys stats by its virtual id", async () => {
    const { hooks, commands } = setup();
    const statuses: Array<string | undefined> = [];
    const notifications: string[] = [];
    // The display name contains an adapter token; the selection still has no
    // physical cache identity until Pi routes a request.
    const selected = virtualModel("jev", "deepseek-auto", "DeepSeek Auto");
    const ctx = context(selected, { sessionId: "unrouted-session" }, { statuses, notifications });

    await hooks.get("agent_settled")!({}, ctx);
    await extension.__internals_for_tests.statsRefreshSettled();
    assert.deepEqual(statuses.filter((status) => status !== undefined), []);

    await commands.get("cache-optimizer")!.handler("compat", ctx);
    assert.match(notifications.at(-1) ?? "", /Native virtual model: Pi routes each request/);
  });

  test("doctor and compat name the virtual selection and its routed physical model", async () => {
    const { commands } = setup();
    const notifications: string[] = [];
    const kimi = physical("proxy", "kimi-k3", { name: "Kimi K3" });
    const branch = [assistantEntry("proxy", "kimi-k3", "openai-completions")];
    const ctx = context(virtualModel(), { branch, all: [kimi], sessionId: "doctor-session" }, { notifications });

    await commands.get("cache-optimizer")!.handler("doctor", ctx);
    assert.match(notifications.at(-1) ?? "", /Native virtual model jev\/auto → latest routed physical model proxy\/kimi-k3/);
    assert.match(notifications.at(-1) ?? "", /Provider: proxy/);

    await commands.get("cache-optimizer")!.handler("compat", ctx);
    assert.match(notifications.at(-1) ?? "", /^🔀 Native virtual model jev\/auto/);
  });

  test("native virtual selections keep Pi's system prompt unchanged", async () => {
    const { hooks } = setup();
    const systemPrompt = [
      "You are a coding assistant.",
      "<session-overview>",
      "Branch: main",
      "## RECENT COMMITS",
      "abc123 changed something",
      "## PATHS",
      "Tasks: .trellis/tasks/",
      "</session-overview>",
    ].join("\n");
    const event = { systemPrompt, systemPromptOptions: { cwd: "/tmp", contextFiles: [], skills: [] } };
    const proxy = physical("proxy", "kimi-k3");

    const direct = await hooks.get("before_agent_start")!(event, context(proxy)) as { systemPrompt?: string };
    assert.ok(direct.systemPrompt && !direct.systemPrompt.includes("RECENT COMMITS"), "physical selection is optimized");

    const routed = await hooks.get("before_agent_start")!(event, context(virtualModel(), { branch: [assistantEntry("proxy", "kimi-k3", "openai-completions")], all: [proxy] }));
    assert.deepEqual(routed, {});
  });


  test("every API gets in-place edits only and Pi's section order is never changed", async () => {
    const { hooks } = setup();
    const sourceInfo = { path: "", source: "local", scope: "user", origin: "top-level" };
    const skills = ["alpha", "beta", "gamma", "delta"].map((name) => ({
      name, description: `${name} skill description`, filePath: `/skills/${name}/SKILL.md`, baseDir: `/skills/${name}`, sourceInfo, disableModelInvocation: false,
    }));
    const agents = "Project rules that are long enough to be lifted as a stable prefix candidate by the reorder step.";
    const systemPrompt = [
      "You are a coding assistant.",
      "<project_context>",
      `<project_instructions path="/repo/AGENTS.md">\n${agents}\n</project_instructions>`,
      "</project_context>",
      "",
      `<skills>\n${t.formatSkillsForPrompt(skills as any).trim()}\n</skills>`,
      "",
      "<session-overview>",
      "Branch: main",
      "## RECENT COMMITS",
      "abc123 changed something",
      "## PATHS",
      "Tasks: .trellis/tasks/",
      "</session-overview>",
    ].join("\n");
    const event = { systemPrompt, systemPromptOptions: { cwd: "/repo", contextFiles: [{ path: "/repo/AGENTS.md", content: agents }], skills } };

    for (const codex of [
      physical("openai-codex", "gpt-6-luna", { api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" }),
      physical("openai", "gpt-6", { api: "openai-responses", baseUrl: "https://api.openai.com/v1" }),
    ]) {
      const result = await hooks.get("before_agent_start")!(event, context(codex)) as { systemPrompt?: string };
      const out = result.systemPrompt ?? "";
      assert.ok(out.startsWith("You are a coding assistant.\n<project_context>"), `${codex.api}: section order kept`);
      assert.ok(out.includes(`<project_instructions path="/repo/AGENTS.md">\n${agents}`), `${codex.api}: AGENTS.md stays in its section`);
      if (codex.api === "openai-codex-responses") {
        assert.ok(out.includes("<available_skills>") && !out.includes("- alpha: alpha skill description"), `${codex.api}: native Pi skill index preserved`);
      } else {
        assert.ok(!out.includes("<available_skills>") && out.includes("- alpha: alpha skill description"), `${codex.api}: skills compressed`);
      }
      assert.ok(!out.includes("RECENT COMMITS"), `${codex.api}: churn stripped`);
    }

    // Chat Completions models get the identical in-place treatment: nothing is lifted out of its section.
    const completions = await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3"))) as { systemPrompt?: string };
    const out = completions.systemPrompt ?? "";
    assert.ok(out.startsWith("You are a coding assistant.\n<project_context>"), "completions: section order kept");
    assert.ok(out.includes(`<project_instructions path="/repo/AGENTS.md">\n${agents}`), "completions: AGENTS.md stays in its section");
    assert.ok(!out.includes("<available_skills>") && out.includes("- alpha: alpha skill description"), "completions: skills compressed");
    assert.ok(!out.includes("RECENT COMMITS"), "completions: churn stripped");
    assert.ok(!/<skills>\n\s*\n<\/skills>/.test(out), "completions: no empty section shells");
  });

  test("OpenAI Codex keeps Pi's native skill index while other APIs may compress it", async () => {
    const { hooks } = setup();
    const codex = physical("openai-codex", "gpt-6-luna", { api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" });
    const openai = physical("openai", "gpt-6-luna", { api: "openai-completions", baseUrl: "https://api.openai.com/v1" });
    const sourceInfo = { path: "", source: "local", scope: "user", origin: "top-level" };
    const skills = Array.from({ length: 4 }, (_, index) => ({
      name: `skill-${index}`,
      description: `description ${index}`,
      filePath: `/tmp/skills/skill-${index}/SKILL.md`,
      baseDir: `/tmp/skills/skill-${index}`,
      sourceInfo,
      disableModelInvocation: false,
    }));

    const run = async (selectedModel: TestModel) => {
      const verbose = t.formatSkillsForPrompt(skills as any, "read").trim();
      const event = {
        systemPrompt: `prefix\n${verbose}\nsuffix`,
        systemPromptOptions: {
          skills,
          selectedTools: ["read", "bash", "edit", "write"],
        },
      } as any;
      const result = await hooks.get("before_agent_start")!(event, context(selectedModel)) as { systemPrompt?: string };
      return { result, event, verbose };
    };

    const codexRun = await run(codex);
    assert.equal(codexRun.result?.systemPrompt, undefined);
    assert.ok(codexRun.event.systemPrompt.includes(codexRun.verbose));
    assert.match(t.getLastSkillCompressionOutcome()?.reason ?? "", /native skill index/);

    const openaiRun = await run(openai);
    assert.ok(openaiRun.result?.systemPrompt?.includes("- skill-0: description 0"));
    assert.ok(!openaiRun.result?.systemPrompt?.includes("<available_skills>"));
  });

  describe("skill compression as a section edit", () => {
    const sourceInfo = { path: "", source: "local", scope: "user", origin: "top-level" };
    const skills = ["alpha", "beta", "gamma", "delta", "epsilon"].map((name) => ({
      name, description: `${name} skill\n description`, filePath: `/skills/${name}/SKILL.md`, baseDir: `/skills/${name}`, sourceInfo, disableModelInvocation: false,
    }));
    const loadPi = async () => createJiti(join(process.cwd(), "tests", "pi-system-prompt-test.ts"), { interopDefault: false, moduleCache: false }).import<typeof import("../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js")>(
      join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "system-prompt.js"),
    );
    /** Mimics ExtensionRunner.emitBeforeAgentStart: options are mutable and `systemPrompt` re-renders from them. */
    const piEvent = (pi: Awaited<ReturnType<typeof loadPi>>, extra: Record<string, unknown> = {}) => {
      const options = pi.normalizeBuildSystemPromptOptions({ cwd: "/repo", skills, selectedTools: ["read", "bash"], ...extra } as any);
      return { options, event: { type: "before_agent_start", prompt: "hi", get systemPrompt() { return pi.buildSystemPrompt(options); }, systemPromptOptions: options } };
    };

    /**
     * Whether the host Pi renders its own skills section in the extension's `formatSkillsForPrompt` wording.
     * Older hosts (e.g. Pi 1.3) use another wording, so their own section compresses into a different variant;
     * tests that count the extension's compressed variant only count the copies they inserted there.
     */
    const hostWordingMatches = (pi: Awaited<ReturnType<typeof loadPi>>) =>
      pi.buildSystemPrompt(pi.normalizeBuildSystemPromptOptions({ cwd: "/repo", skills, selectedTools: ["read", "bash"] } as any))
        .includes(t.formatSkillsForPrompt(skills as any).trim());

    test("edits sections.skills, keeps Pi's order and wrapper, and returns no forced prompt", async () => {
      const pi = await loadPi();
      const { hooks } = setup();
      const { options, event } = piEvent(pi);
      const before = event.systemPrompt;
      const result = await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3")));
      assert.deepEqual(result, {}, "no forced prompt: Pi renders the edited section itself");
      assert.equal(typeof options.sections.skills, "string");
      const after = event.systemPrompt;
      assert.ok(!after.includes("<available_skills>") && after.length < before.length);
      assert.match(after, /<skills>\nThe following skills provide[\s\S]*- alpha: alpha skill description[\s\S]*<\/skills>/);
      // Section order is Pi's: skills still sits between the docs and the cwd.
      assert.ok(after.indexOf("<docs>") < after.indexOf("<skills>") && after.indexOf("<skills>") < after.indexOf("<cwd>"));
      assert.equal(pi.buildSystemPromptSections(options as any).skills, `<skills>\n${options.sections.skills}\n</skills>`);
    });

    test("strips session-overview churn without freezing subsequent prompt sections", async () => {
      const pi = await loadPi();
      const { hooks } = setup();
      const body = "Working directory: volatile\r\n## RECENT COMMITS\r\n## ACTIVE TASKS\r\nkeep task";
      const embedded = `<session-overview>\n${body}\n</session-overview>`;
      const file = { path: "/repo/AGENTS.md", content: embedded };
      const { options, event } = piEvent(pi, {
        customPrompt: embedded, appendSystemPrompt: embedded, contextFiles: [file],
        sections: { "session-overview": body, stable: "Working directory: keep literal" },
      });
      const result = await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3")));
      assert.deepEqual(result, {}, "no forced system prompt");
      options.sections.later = "added after the optimizer";
      assert.match(event.systemPrompt, /<later>\nadded after the optimizer\n<\/later>/);
      assert.doesNotMatch(event.systemPrompt, /volatile|RECENT COMMITS/);
      assert.equal(event.systemPrompt.split("keep task").length - 1, 4);
      assert.ok(event.systemPrompt.includes("Working directory: keep literal"));
      assert.equal(file.content, embedded, "the original context file stays unchanged");
    });

    describe("session overview per input and residual blocks (PR #35 follow-up, L2)", () => {
      const body = "Working directory: volatile\n## RECENT COMMITS\nabc123 commit\n## ACTIVE TASKS\nkeep task";
      const block = `<session-overview>\n${body}\n</session-overview>`;
      const cases: Array<[string, Record<string, unknown>]> = [
        ["customPrompt", { customPrompt: `base\n${block}` }],
        ["appendSystemPrompt", { appendSystemPrompt: block }],
        ["contextFiles", { contextFiles: [{ path: "/repo/AGENTS.md", content: block }] }],
        ["sections.session-overview", { sections: { "session-overview": body } }],
        ["another custom section", { sections: { trellis: block } }],
      ];
      for (const [label, extra] of cases) {
        test(`strips the overview in ${label} without a forced prompt`, async () => {
          const pi = await loadPi();
          const { hooks } = setup();
          const { event } = piEvent(pi, extra);
          assert.deepEqual(await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3"))), {}, "no forced prompt");
          assert.doesNotMatch(event.systemPrompt, /volatile|RECENT COMMITS|abc123/);
          assert.match(event.systemPrompt, /keep task/);
          assert.equal(t.getLastOverviewStripOutcome(), undefined);
          assert.equal(t.describeOverviewStripOutcome(), undefined);
        });
      }

      test("an overview in promptGuidelines stays, no forced prompt, doctor shows the residual", async () => {
        const pi = await loadPi();
        const { hooks } = setup();
        const { options, event } = piEvent(pi, { promptGuidelines: [block] });
        assert.deepEqual(await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3"))), {}, "no forced prompt");
        assert.deepEqual(options.promptGuidelines, [block], "promptGuidelines are not edited");
        assert.equal(t.getLastOverviewStripOutcome()?.residual, 1);
        assert.equal(t.describeOverviewStripOutcome(),
          "Session overview: 1 block(s) still carry churn; they come from an input the extension does not edit (e.g. promptGuidelines)");
      });

      test("two overviews where only the second is unstripped count as one residual (L-4)", async () => {
        const pi = await loadPi();
        const { hooks } = setup();
        // The tools section (a clean block in a tool snippet) renders before the rules (the churned block).
        const clean = "<session-overview>\n## ACTIVE TASKS\nkeep task\n</session-overview>";
        const { event } = piEvent(pi, { toolSnippets: { read: `Read files. ${clean}` }, promptGuidelines: [block] });
        await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3")));
        assert.equal(event.systemPrompt.split("<session-overview>").length - 1, 2);
        assert.ok(event.systemPrompt.indexOf(clean) < event.systemPrompt.indexOf("volatile"), "the clean block comes first");
        assert.equal(t.stripSessionOverviewChurn(event.systemPrompt), event.systemPrompt, "a first-block-only check sees nothing");
        assert.equal(t.countUnstrippedOverviews(event.systemPrompt), 1);
        assert.equal(t.getLastOverviewStripOutcome()?.residual, 1);
        // The next build without residual churn clears the doctor line.
        const next = piEvent(pi, { customPrompt: `base\n${block}` });
        await hooks.get("before_agent_start")!(next.event, context(physical("proxy", "kimi-k3")));
        assert.equal(t.describeOverviewStripOutcome(), undefined);
      });
    });

    describe("Pi 1.9 sections added after this handler (codemode, mcp_servers, model)", () => {
      test("a later codemode/MCP handler's sections survive with compressed skills and a stripped overview", async () => {
        const pi = await loadPi();
        const { hooks } = setup();
        const overview = "<session-overview>\nWorking directory: volatile\n## ACTIVE TASKS\nkeep task\n</session-overview>";
        const { options, event } = piEvent(pi, { appendSystemPrompt: overview });
        const result = await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3")));
        assert.deepEqual(result, {}, "no forced prompt, so later sections are not shadowed");
        // Built-in extensions (Pi 1.9 codemode, mcp) load after package extensions and run later in the chain.
        options.sections.codemode = "tool catalog";
        options.sections.mcp_servers = "server list";
        const final = event.systemPrompt;
        assert.match(final, /<codemode>\ntool catalog\n<\/codemode>/);
        assert.match(final, /<mcp_servers>\nserver list\n<\/mcp_servers>/);
        // Only Pi's own section carries a list here; on a host with another wording it compresses into that wording's variant.
        if (hostWordingMatches(pi)) assert.ok(final.includes(t.formatSkillsForPromptCompressed(skills as any).trim()));
        assert.ok(!final.includes("<available_skills>"));
        assert.match(final, /<skills>[\s\S]*- alpha: alpha skill description[\s\S]*<\/skills>/);
        assert.doesNotMatch(final, /volatile/);
      });

      test("Pi's model section renders between skills and cwd and compression stays a section edit", async (tc) => {
        const pi = await loadPi();
        const probe = pi.buildSystemPromptSections({ cwd: "/repo", model: { id: "m", name: "m", provider: "p" } } as any) as Record<string, string>;
        if (probe.model === undefined) return tc.skip("this Pi host has no model prompt section (Pi < 1.9)");
        const { hooks } = setup();
        const { event } = piEvent(pi, { model: { id: "kimi-k3", name: "Kimi K3", provider: "proxy" } });
        assert.deepEqual(await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3"))), {});
        assert.equal(t.getLastSkillCompressionOutcome()?.applied, "section");
        const final = event.systemPrompt;
        assert.ok(final.indexOf("<skills>") < final.indexOf("<model>") && final.indexOf("<model>") < final.indexOf("<cwd>"));
        assert.ok(!final.includes("<available_skills>"));
      });
    });

    test("a handler that runs later still sees, and can edit, the sections", async () => {
      const pi = await loadPi();
      const { hooks } = setup();
      const { options, event } = piEvent(pi);
      await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3")));
      options.sections.extra = "from a later extension";
      assert.match(event.systemPrompt, /<extra>\nfrom a later extension\n<\/extra>/);
      assert.ok(event.systemPrompt.includes("- alpha: alpha skill description"), "earlier compression survives later section edits");
    });

    test("compresses a verbose copy in customPrompt too, so an inherited parent prompt is not forced", async () => {
      const pi = await loadPi();
      const { hooks } = setup();
      // pi-subagents passes an idle parent's base render (verbose skills list) as the child's customPrompt.
      const parent = pi.buildSystemPrompt(pi.normalizeBuildSystemPromptOptions({ cwd: "/repo", skills, selectedTools: ["read", "bash"] } as any));
      const { options, event } = piEvent(pi, { customPrompt: parent + "\n\n<sub_agent_context/>" });
      assert.ok(event.systemPrompt.split("<available_skills>").length === 3, "both copies are verbose before");
      const result = await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3")));
      assert.deepEqual(result, {}, "no forced prompt");
      assert.equal(typeof options.sections.skills, "string");
      assert.ok(!event.systemPrompt.includes("<available_skills>"));
      assert.equal(event.systemPrompt.split("- alpha: alpha skill description").length, 3, "both copies are compressed");
      assert.ok(options.customPrompt?.endsWith("<sub_agent_context/>"));
    });

    test("compresses an inherited list without adding a skills section when Pi renders none (no read/bash tool)", async () => {
      const pi = await loadPi();
      const { hooks } = setup();
      const parent = pi.buildSystemPrompt(pi.normalizeBuildSystemPromptOptions({ cwd: "/repo", skills, selectedTools: ["read", "bash"] } as any));
      const { options, event } = piEvent(pi, { customPrompt: parent, selectedTools: ["edit", "write"] });
      assert.equal(pi.buildSystemPromptSections(options as any).skills, undefined, "Pi renders no skills section for this child");
      const result = await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3")));
      assert.deepEqual(result, {}, "no forced prompt");
      assert.equal(options.sections.skills, undefined, "no skills section is added");
      assert.equal(pi.buildSystemPromptSections(options as any).skills, undefined);
      assert.ok(!event.systemPrompt.includes("<available_skills>"));
      assert.ok(event.systemPrompt.includes("- alpha: alpha skill description"));
      assert.equal(t.getLastSkillCompressionOutcome()?.applied, "section");
    });

    test("rolls customPrompt back when the re-render drops the verbose list but not into the compressed one", async () => {
      const rw = await jiti.import<typeof import("../src/prompt-rewrite.ts")>(join(process.cwd(), "src", "prompt-rewrite.ts"));
      const options: any = { customPrompt: "", sections: {}, skills, selectedTools: ["read"] };
      const verbose = t.formatSkillsForPrompt(skills as any).trim();
      options.customPrompt = `head\n${verbose}`;
      const original = options.customPrompt;
      let reads = 0;
      // First read (gate) sees the verbose list; later reads see neither form.
      const event = { get systemPrompt() { return reads++ === 0 ? original : "unrelated"; }, systemPromptOptions: options };
      assert.equal(rw.compressSkillsViaSection(event as any), false);
      assert.equal(options.customPrompt, original);
      assert.equal(options.sections.skills, undefined);
    });

    test("compresses a verbose copy in appendSystemPrompt next to an inherited customPrompt (M1)", async () => {
      const pi = await loadPi();
      const { hooks } = setup();
      const parent = pi.buildSystemPrompt(pi.normalizeBuildSystemPromptOptions({ cwd: "/repo", skills, selectedTools: ["read", "bash"] } as any));
      const { options, event } = piEvent(pi, { customPrompt: parent });
      // A later-applied verbose copy outside customPrompt and sections used to keep the re-render verbose.
      options.appendSystemPrompt = t.formatSkillsForPrompt(skills as any).trim();
      const result = await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3")));
      assert.deepEqual(result, {}, "no forced prompt");
      assert.ok(!event.systemPrompt.includes("<available_skills>"));
      assert.equal(event.systemPrompt.split("- alpha: alpha skill description").length - 1, 3, "customPrompt, appendSystemPrompt and Pi's section");
      assert.deepEqual(t.getLastSkillCompressionOutcome(), { applied: "section", visibleSkills: 5, at: t.getLastSkillCompressionOutcome()!.at });
    });

    describe("every editable input (PR #35 follow-up, M1)", () => {
      const verbose = () => t.formatSkillsForPrompt(skills as any).trim();
      const compressed = () => t.formatSkillsForPromptCompressed(skills as any).trim();
      /**
       * `copies` counts Pi's own section when it renders one (`ownSection`). On a host whose own wording differs from
       * `formatSkillsForPrompt` (e.g. Pi 1.3), that section compresses into its own wording's variant, so it is checked
       * through "no verbose copy left" and "the prompt got shorter" instead of the extension's variant count.
       */
      const assertCompressedEverywhere = (pi: Awaited<ReturnType<typeof loadPi>>, before: string, prompt: string, copies: number, ownSection = true) => {
        assert.equal(prompt.split("<available_skills>").length - 1, 0, "no verbose copy left");
        assert.ok(prompt.length < before.length, "the prompt got shorter");
        const expected = ownSection && !hostWordingMatches(pi) ? copies - 1 : copies;
        assert.equal(prompt.split(compressed()).length - 1, expected, "every copy compressed");
        const outcome = t.getLastSkillCompressionOutcome();
        assert.equal(outcome?.applied, "section");
        assert.equal(outcome?.partial, undefined);
      };

      test("appendSystemPrompt", async () => {
        const pi = await loadPi();
        const { hooks } = setup();
        const { options, event } = piEvent(pi, { appendSystemPrompt: `extra\n${verbose()}` });
        const before = event.systemPrompt;
        assert.deepEqual(await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3"))), {});
        assertCompressedEverywhere(pi, before, event.systemPrompt, 2);
        assert.ok(options.appendSystemPrompt.startsWith("extra\n"));
      });

      test("context files: new array and entries, the originals untouched", async () => {
        const pi = await loadPi();
        const { hooks } = setup();
        const { options, event } = piEvent(pi, { contextFiles: [{ path: "/repo/AGENTS.md", content: verbose() }, { path: "/repo/OTHER.md", content: "other" }] });
        const before = event.systemPrompt;
        const originalArray = options.contextFiles;
        const [first, second] = originalArray;
        assert.deepEqual(await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3"))), {});
        assertCompressedEverywhere(pi, before, event.systemPrompt, 2);
        assert.notEqual(options.contextFiles, originalArray, "a new array");
        assert.notEqual(options.contextFiles[0], first, "a new entry for the edited file");
        assert.equal(options.contextFiles[1], second, "an unchanged entry keeps its identity");
        assert.equal(first.content, verbose(), "the original entry is not mutated");
        assert.equal(originalArray[0], first);
      });

      test("a custom section", async () => {
        const pi = await loadPi();
        const { hooks } = setup();
        const { options, event } = piEvent(pi, { sections: { foo: `copied:\n${verbose()}` } });
        const before = event.systemPrompt;
        assert.deepEqual(await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3"))), {});
        assertCompressedEverywhere(pi, before, event.systemPrompt, 2);
        assert.ok(options.sections.foo.startsWith("copied:\n"));
      });

      test("customPrompt and appendSystemPrompt together (no own Pi section)", async () => {
        const pi = await loadPi();
        const { hooks } = setup();
        const { options, event } = piEvent(pi, { customPrompt: `parent\n${verbose()}`, appendSystemPrompt: verbose(), selectedTools: ["edit"] });
        const before = event.systemPrompt;
        assert.deepEqual(await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3"))), {});
        assertCompressedEverywhere(pi, before, event.systemPrompt, 2, false);
        assert.equal(options.sections.skills, undefined, "no skills section is added where Pi renders none");
      });

      test("a non-string custom section is left alone", async () => {
        const pi = await loadPi();
        const { hooks } = setup();
        const odd = { toString: () => verbose() };
        const { options, event } = piEvent(pi, {});
        (options.sections as Record<string, unknown>).odd = odd;
        const rw = await jiti.import<typeof import("../src/prompt-rewrite.ts")>(join(process.cwd(), "src", "prompt-rewrite.ts"));
        // Pi stringifies it when rendering, so its copy remains: Pi's own section is compressed, the odd one is not touched.
        assert.deepEqual(rw.compressSkillsViaSectionDetailed({ get systemPrompt() { return pi.buildSystemPrompt(options as any); }, systemPromptOptions: options as any }), { partial: true, residual: 1 });
        assert.equal((options.sections as Record<string, unknown>).odd, odd);
        void hooks; void event;
      });

      test("a copy in promptGuidelines: partial success, no forced prompt, doctor names it", async () => {
        const pi = await loadPi();
        const { hooks } = setup();
        const { options, event } = piEvent(pi, { promptGuidelines: [verbose()] });
        const before = event.systemPrompt;
        assert.equal(before.split("<available_skills>").length - 1, 2);
        assert.deepEqual(await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3"))), {}, "no forced prompt");
        assert.equal(event.systemPrompt.split("<available_skills>").length - 1, 1, "the guideline copy stays");
        assert.ok(event.systemPrompt.includes(compressed()), "Pi's own section is compressed");
        assert.deepEqual(options.promptGuidelines, [verbose()], "promptGuidelines are not edited");
        const outcome = t.getLastSkillCompressionOutcome()!;
        assert.equal(outcome.applied, "section");
        assert.equal(outcome.partial, true);
        assert.equal(outcome.residual, 1);
        assert.equal(outcome.residualIn, "promptGuidelines");
        const text = t.describeSkillCompressionOutcome(outcome);
        assert.match(text, /applied \(structured skills section, 5 visible skill\(s\)\), partial: 1 copy\(ies\) left in inputs the extension does not edit \(promptGuidelines\)/);
        assert.doesNotMatch(text, /would not be shorter/);
      });

      test("only a copy in promptGuidelines and no own Pi section: nothing applied, the skip names it", async () => {
        const pi = await loadPi();
        const { hooks } = setup();
        const { options, event } = piEvent(pi, { promptGuidelines: [verbose()], selectedTools: ["edit"] });
        assert.deepEqual(await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3"))), {}, "no forced prompt");
        assert.equal(options.sections.skills, undefined, "no section added");
        const outcome = t.getLastSkillCompressionOutcome()!;
        assert.equal(outcome.applied, false);
        assert.equal(outcome.reason, "a verbose skill list sits in promptGuidelines, which the extension does not edit");
      });

      test("partial guard: everything rolls back when the re-render does not show the compressed list", async () => {
        const rw = await jiti.import<typeof import("../src/prompt-rewrite.ts")>(join(process.cwd(), "src", "prompt-rewrite.ts"));
        const file = { path: "/repo/AGENTS.md", content: verbose() };
        const options: any = { customPrompt: `head\n${verbose()}`, appendSystemPrompt: verbose(), contextFiles: [file], sections: { foo: verbose() }, skills, selectedTools: ["read"] };
        const snapshot = { customPrompt: options.customPrompt, appendSystemPrompt: options.appendSystemPrompt, contextFiles: options.contextFiles, foo: options.sections.foo };
        let reads = 0;
        // Another handler owns the rendering: the first read sees the verbose list, later reads see neither form.
        const event = { get systemPrompt() { return reads++ === 0 ? `x${verbose()}` : "unrelated"; }, systemPromptOptions: options };
        assert.equal(rw.compressSkillsViaSectionDetailed(event as any), undefined);
        assert.deepEqual({ customPrompt: options.customPrompt, appendSystemPrompt: options.appendSystemPrompt, contextFiles: options.contextFiles, foo: options.sections.foo }, snapshot);
        assert.equal(options.contextFiles, snapshot.contextFiles);
        assert.equal(file.content, verbose());
        assert.deepEqual(Object.keys(options.sections), ["foo"]);
      });
    });

    test("compresses every inherited copy byte-safely, deterministically, and keeps the parent's sent prompt as the child's prefix", async () => {
      const pi = await loadPi();
      const { hooks } = setup();
      // `$&`/`$'` would be expanded by a String#replace with a string replacement; two copies need a global replace.
      const dollarSkills = skills.map((skill, index) => index === 0 ? { ...skill, description: "costs $& and $' tokens" } : skill);
      const base = { cwd: "/repo", skills: dollarSkills, selectedTools: ["read", "bash"] };
      const parentIdle = pi.buildSystemPrompt(pi.normalizeBuildSystemPromptOptions(base as any));
      // What the parent actually sends while running (its own hook compressed the section).
      const parent = piEvent(pi, { skills: dollarSkills });
      assert.deepEqual(await hooks.get("before_agent_start")!(parent.event, context(physical("proxy", "kimi-k3"))), {});
      const parentSent = parent.event.systemPrompt;
      const compressed = t.formatSkillsForPromptCompressed(dollarSkills as any).trim();
      assert.ok(parentSent.includes(compressed));

      const childRender = async (customPrompt: string) => {
        const child = piEvent(pi, { skills: dollarSkills, customPrompt });
        assert.deepEqual(await hooks.get("before_agent_start")!(child.event, context(physical("proxy", "kimi-k3"))), {}, "no forced prompt");
        return child.event.systemPrompt;
      };
      const first = await childRender(parentIdle + "\n\n<sub_agent_context/>");
      assert.equal(first, await childRender(parentIdle + "\n\n<sub_agent_context/>"), "byte-identical across runs (cache-stable)");
      assert.ok(first.startsWith(parentSent), "child prefix equals the prompt the parent sends");
      assert.ok(!first.includes("<available_skills>"));

      const twice = await childRender(parentIdle + "\n\n" + parentIdle);
      assert.ok(!twice.includes("<available_skills>"), "every copy is compressed");
      assert.equal(twice.split(compressed).length, 4, "two inherited copies plus the child's own section");
    });

    test("compresses inherited and own lists in different Pi wordings without forcing the prompt", async () => {
      const pi = await loadPi();
      const { hooks } = setup();
      const [current, legacyRule] = t.SKILL_PATH_RULE_WORDINGS;
      const listIn = (rule: string) => t.formatSkillsForPrompt(skills as any, "read", rule as any).trim();

      // A: Pi 1.5 renders its own section; the inherited parent prompt was rendered by Pi <= 1.4.
      const a = piEvent(pi, { customPrompt: `parent\n${listIn(legacyRule)}\n<sub/>` });
      assert.equal(a.event.systemPrompt.split("<available_skills>").length - 1, 2);
      assert.deepEqual(await hooks.get("before_agent_start")!(a.event, context(physical("proxy", "kimi-k3"))), {}, "A: no forced prompt");
      assert.ok(!a.event.systemPrompt.includes("<available_skills>"), "A: both copies compressed");
      assert.ok(a.options.customPrompt!.includes(legacyRule) && a.options.sections.skills.includes(current), "A: each copy keeps its own wording");
      assert.equal(t.getLastSkillCompressionOutcome()?.applied, "section");

      // B: the section carries the legacy wording (older Pi), the inherited prompt the new one.
      const b = piEvent(pi, { customPrompt: `parent\n${listIn(current)}\n<sub/>` });
      b.options.sections.skills = listIn(legacyRule);
      assert.deepEqual(await hooks.get("before_agent_start")!(b.event, context(physical("proxy", "kimi-k3"))), {}, "B: no forced prompt");
      assert.ok(!b.event.systemPrompt.includes("<available_skills>"), "B: both copies compressed");
      assert.ok(b.options.sections.skills.includes(legacyRule) && b.options.customPrompt!.includes(current), "B: each copy keeps its own wording");
      assert.equal(t.getLastSkillCompressionOutcome()?.applied, "section");
    });

    test("falls back to the string substitution after a forced prompt or without sections support", async () => {
      const pi = await loadPi();
      const { hooks } = setup();

      const forced = piEvent(pi);
      forced.options.forceSystemPrompt = pi.buildSystemPrompt(forced.options); // an earlier handler already forced the prompt
      const forcedResult = await hooks.get("before_agent_start")!(forced.event, context(physical("proxy", "kimi-k3"))) as { systemPrompt?: string };
      assert.equal(forced.options.sections.skills, undefined, "sections are ignored once forced");
      assert.ok(forcedResult.systemPrompt && !forcedResult.systemPrompt.includes("<available_skills>"));
      assert.ok(forcedResult.systemPrompt.includes("- alpha: alpha skill description"));

      // Pre-0.86 shape: no `sections`, prompt supplied as a string.
      const legacyPrompt = `base${t.formatSkillsForPrompt(skills as any)}\n\nCurrent working directory: /repo`;
      const legacy = { systemPrompt: legacyPrompt, systemPromptOptions: { cwd: "/repo", contextFiles: [], skills } };
      const legacyResult = await hooks.get("before_agent_start")!(legacy, context(physical("proxy", "kimi-k3"))) as { systemPrompt?: string };
      assert.ok(legacyResult.systemPrompt?.includes("- alpha: alpha skill description"));
      assert.ok(!legacyResult.systemPrompt?.includes("<available_skills>"));
    });

    test("an opt-out leaves sections untouched", async () => {
      const pi = await loadPi();
      const { hooks } = setup();
      const previous = process.env.PI_CACHE_OPTIMIZER_NO_SKILL_COMPRESSION;
      process.env.PI_CACHE_OPTIMIZER_NO_SKILL_COMPRESSION = "1";
      try {
        const { options, event } = piEvent(pi);
        const before = event.systemPrompt;
        assert.deepEqual(await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3"))), {});
        assert.equal(options.sections.skills, undefined);
        assert.equal(event.systemPrompt, before);
      } finally {
        if (previous === undefined) delete process.env.PI_CACHE_OPTIMIZER_NO_SKILL_COMPRESSION;
        else process.env.PI_CACHE_OPTIMIZER_NO_SKILL_COMPRESSION = previous;
      }
    });
  });

  describe("skill compression outcome is visible", () => {
    const sourceInfo = { path: "", source: "local", scope: "user", origin: "top-level" };
    const mkSkills = (n: number) => Array.from({ length: n }, (_, i) => ({
      name: `s${i}`, description: `skill ${i}`, filePath: `/skills/s${i}/SKILL.md`, baseDir: `/skills/s${i}`, sourceInfo, disableModelInvocation: false,
    }));
    const loadPi = async () => createJiti(join(process.cwd(), "tests", "pi-outcome-test.ts"), { interopDefault: false, moduleCache: false }).import<typeof import("../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js")>(
      join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "system-prompt.js"),
    );
    const piEvent = (pi: Awaited<ReturnType<typeof loadPi>>, skills: unknown[]) => {
      const options = pi.normalizeBuildSystemPromptOptions({ cwd: "/repo", skills, selectedTools: ["read"] } as any);
      return { options, event: { type: "before_agent_start", prompt: "hi", get systemPrompt() { return pi.buildSystemPrompt(options); }, systemPromptOptions: options } };
    };
    const withEnv = async (name: string, value: string, fn: () => Promise<void>) => {
      const previous = process.env[name];
      process.env[name] = value;
      try { await fn(); } finally { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; }
    };

    test("records which path applied, and why it did not", async () => {
      const pi = await loadPi();
      const { hooks } = setup();
      const run = async (event: unknown) => { await hooks.get("before_agent_start")!(event, context(physical("proxy", "kimi-k3"))); return t.getLastSkillCompressionOutcome(); };

      assert.equal((await run(piEvent(pi, mkSkills(5)).event))?.applied, "section");

      const forced = piEvent(pi, mkSkills(5));
      forced.options.forceSystemPrompt = pi.buildSystemPrompt(forced.options);
      assert.equal((await run(forced.event))?.applied, "string");

      const few = await run(piEvent(pi, mkSkills(2)).event);
      assert.equal(few?.applied, false);
      assert.match(few?.reason ?? "", /only 2 visible skill/);

      // A skill list Pi rendered differently (the 0.86 regression) must be reported, not silently skipped.
      const changed = { systemPrompt: "base\n<skills>\n<available_skills>\n  <skill>something new</skill>\n</available_skills>\n</skills>", systemPromptOptions: { cwd: "/repo", contextFiles: [], skills: mkSkills(5) } };
      const unrecognised = await run(changed);
      assert.equal(unrecognised?.applied, false);
      assert.match(unrecognised?.reason ?? "", /format was not recognised/);
      assert.match(t.describeSkillCompressionOutcome(unrecognised), /^Skill compression: not applied — Pi's skill list format was not recognised/);

      await withEnv("PI_CACHE_OPTIMIZER_NO_PROMPT_REWRITE", "1", async () => {
        const off = await run(piEvent(pi, mkSkills(5)).event);
        assert.match(off?.reason ?? "", /prompt rewrite is turned off/);
      });
      await withEnv("PI_CACHE_OPTIMIZER_NO_SKILL_COMPRESSION", "1", async () => {
        const off = await run(piEvent(pi, mkSkills(5)).event);
        assert.match(off?.reason ?? "", /skill compression is turned off/);
      });
    });

    test("runtime status reports skill compression as inactive when prompt rewrite is off", async () => {
      assert.ok(t.getOptimizerRuntimeModeLines().some((line: string) => /^• Skill compression: on$/.test(line)));
      assert.ok(t.getOptimizerRuntimeModeLines().some((line: string) => /^• Prompt rewrite: on \(in-place: .*never reorders/.test(line)));
      await withEnv("PI_CACHE_OPTIMIZER_NO_PROMPT_REWRITE", "1", async () => {
        assert.ok(t.getOptimizerRuntimeModeLines().some((line: string) => line === "• Skill compression: on (inactive: prompt rewrite is off)"));
      });
      await withEnv("PI_CACHE_OPTIMIZER_NO_SKILL_COMPRESSION", "1", async () => {
        assert.ok(t.getOptimizerRuntimeModeLines().some((line: string) => line === "• Skill compression: off"));
      });
    });
  });

  test("cache hints follow the effective prompt-rewrite setting, not only the environment", async () => {
    const { hooks } = setup();
    const previousEnv = process.env.PI_CACHE_OPTIMIZER_NO_PROMPT_REWRITE;
    const previousConfig = t.readPersistedCacheOptimizerConfig();
    process.env.PI_CACHE_OPTIMIZER_NO_PROMPT_REWRITE = "1";
    // Persisted config overrides the environment variable and turns prompt rewrite back on.
    t.setPersistedCacheOptimizerConfig({ ...previousConfig, version: 3, features: { promptRewrite: true } });
    try {
      const systemPrompt = ["You are a coding assistant.", "<session-overview>", "Branch: main", "## RECENT COMMITS", "abc123 x", "## PATHS", "p", "</session-overview>"].join("\n");
      const result = await hooks.get("before_agent_start")!({ systemPrompt, systemPromptOptions: { cwd: "/tmp", contextFiles: [], skills: [] } }, context(physical("proxy", "kimi-k3"))) as { systemPrompt?: string };
      assert.ok(result.systemPrompt && !result.systemPrompt.includes("RECENT COMMITS"), "prompt was rewritten");
      const service = (globalThis as any)[Symbol.for("pi.cache.hints.v1")];
      const hint = service?.getHints({ upstreamProvider: "proxy", upstreamModelId: "kimi-k3" });
      assert.equal(hint?.systemPrompt, result.systemPrompt, "router consumers receive the prompt that was actually sent");
    } finally {
      if (previousEnv === undefined) delete process.env.PI_CACHE_OPTIMIZER_NO_PROMPT_REWRITE;
      else process.env.PI_CACHE_OPTIMIZER_NO_PROMPT_REWRITE = previousEnv;
      t.setPersistedCacheOptimizerConfig(previousConfig);
    }
  });

  test("nested codemode tool calls do not refresh the footer on their own", async () => {
    const { hooks } = setup();
    const statuses: Array<string | undefined> = [];
    const ctx = context(physical("proxy", "kimi-k3", { name: "Kimi K3" }), { sessionId: "nested-session" }, { statuses });

    await hooks.get("tool_execution_end")!({ toolCallId: "nested", toolName: "read", parentToolCallId: "codemode-1", isError: false }, ctx);
    await extension.__internals_for_tests.statsRefreshSettled();
    assert.equal(statuses.length, 0);

    await hooks.get("tool_execution_end")!({ toolCallId: "codemode-1", toolName: "codemode", isError: false }, ctx);
    await extension.__internals_for_tests.statsRefreshSettled();
    assert.equal(statuses.length, 1);
    assert.match(statuses[0] ?? "", /^· Kimi cache 0\/0/);
  });

  test("provider request lifecycle records stay bounded", () => {
    const states = [
      { id: "pending-1", responseReceived: false },
      { id: "warm-done", responseReceived: true },
      { id: "pending-2", responseReceived: false },
      { id: "done", responseReceived: true },
    ];
    t.pruneProviderRequestStates(states, 2);
    assert.deepEqual(states.map((state) => state.id), ["pending-1", "pending-2"]);

    const pending = [{ id: "a", responseReceived: false }, { id: "b", responseReceived: false }];
    t.pruneProviderRequestStates(pending, 1);
    assert.deepEqual(pending.map((state) => state.id), ["b"]);
  });
});
