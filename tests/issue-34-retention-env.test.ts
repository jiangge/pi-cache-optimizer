// Issue #34: PI_CACHE_RETENTION=long is forced only for Pi built-in transports.
// Extension providers (pi-devin's "devin-connect" api) read the variable with
// their own rules and pi-devin rejects `long` for models without a 24h lifetime.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { createJiti } from "jiti";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  PI_BUILT_IN_TRANSPORT_APIS,
  PI_CACHE_OPTIMIZER_FORCED_RETENTION_ENV,
  PI_CACHE_RETENTION_BASELINE_SYMBOL,
  captureCacheRetentionEnv,
  getOrCaptureCacheRetentionBaseline,
  isPiBuiltInTransportApi,
  requestLongCacheRetention,
  restoreCacheRetentionEnv,
  userRequestedLongCacheRetention,
} from "../src/retention.ts";

type Env = Record<string, string | undefined>;
type Hook = (event: unknown, ctx: ExtensionContext) => unknown;

const RETENTION = "PI_CACHE_RETENTION";
const MARKER = PI_CACHE_OPTIMIZER_FORCED_RETENTION_ENV;

function model(provider: string, id: string, api: string, baseUrl = `https://${provider}.example/v1`) {
  return {
    provider, id, name: id, api, baseUrl,
    compat: {}, reasoning: false,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000, maxTokens: 8192,
  };
}

const devin = model("devin", "swe-1.5", "devin-connect");
const anthropic = model("anthropic", "claude-sonnet-4-5", "anthropic-messages", "https://api.anthropic.com");
const virtual = { ...model("router", "auto", "pi-virtual", ""), api: "pi-virtual" };

/** Stand-in for pi-devin 0.1.17 `ii()` (dist/instance-NE6T5NUF.js:12) and its 24h check. */
function devinResolveRetention(options: { cacheRetention?: string; env?: Env }): string {
  return options.cacheRetention
    ? options.cacheRetention
    : (options.env?.PI_CACHE_RETENTION || process.env.PI_CACHE_RETENTION) === "long" ? "long" : "short";
}

function devinStream(variantHas24h: boolean): void {
  if (devinResolveRetention({}) === "long" && !variantHas24h) {
    throw new Error("Long cache lifetime is not confirmed for this Devin model.");
  }
}

describe("issue #34: built-in transport api contract", () => {
  // One-directional (older Pi hosts): every installed KnownApi must be listed; a listed api the host's
  // pi-ai does not know yet is allowed only when it is newer than that host.
  const NEWER_THAN_HOST = ["google-interactions"];

  async function installedKnownApis(): Promise<string[]> {
    const require = createRequire(join(process.cwd(), "package.json"));
    let typesPath: string;
    try {
      typesPath = join(dirname(require.resolve("@earendil-works/pi-ai/package.json")), "dist", "types.d.ts");
    } catch {
      typesPath = join(process.cwd(), "node_modules", "@earendil-works", "pi-ai", "dist", "types.d.ts");
    }
    const text = await readFile(typesPath, "utf8");
    const match = /export type KnownApi\s*=\s*([^;]+);/.exec(text);
    assert.ok(match, `KnownApi not found in ${typesPath}`);
    const installed = [...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]).sort();
    assert.ok(installed.length > 0);
    return installed;
  }

  test("every installed pi-ai KnownApi is in PI_BUILT_IN_TRANSPORT_APIS", async () => {
    const listed = new Set<string>(PI_BUILT_IN_TRANSPORT_APIS);
    const missing = (await installedKnownApis()).filter((api) => !listed.has(api));
    assert.deepEqual(missing, []);
  });

  test("PI_BUILT_IN_TRANSPORT_APIS lists nothing the host lacks except newer-than-host apis", async () => {
    const installed = new Set(await installedKnownApis());
    const extra = PI_BUILT_IN_TRANSPORT_APIS.filter((api) => !installed.has(api));
    for (const api of extra) assert.ok(NEWER_THAN_HOST.includes(api), `${api} is listed but unknown to the installed pi-ai`);
  });

  test("isPiBuiltInTransportApi", () => {
    for (const api of PI_BUILT_IN_TRANSPORT_APIS) assert.equal(isPiBuiltInTransportApi(api), true, api);
    for (const api of ["devin-connect", "pi-virtual", "", "ANTHROPIC-MESSAGES", undefined, null, 1]) {
      assert.equal(isPiBuiltInTransportApi(api), false, String(api));
    }
  });
});

describe("pi-ai long-retention source contract (src/long-retention.ts mirrors these)", () => {
  // longRetentionEffect classifies each api by what pi-ai sends under PI_CACHE_RETENTION=long. These markers pin
  // the pi-ai code it was written against (1.9.x). Older layouts skip instead of failing the older-host matrix.
  const WIRE_EFFECT_MARKERS: Record<string, string[]> = {
    "anthropic-messages": ['supportsLongCacheRetention ? "1h"'],
    "openai-responses": ['ttl: "30m"', '"24h"'],
    "openai-completions": ["prompt_cache_retention", 'cacheControlFormat !== "anthropic"', 'startsWith("anthropic/")'],
    "bedrock-converse-stream": ["CacheTTL.ONE_HOUR"],
    "pi-messages": ["PI_CACHE_RETENTION"],
  };
  const NO_EFFECT_APIS = ["azure-openai-responses", "openai-codex-responses", "google-generative-ai", "google-vertex", "google-interactions", "mistral-conversations"];

  async function piAiApiDir(): Promise<{ dir: string; version: string } | undefined> {
    const require = createRequire(join(process.cwd(), "package.json"));
    let root: string;
    try {
      root = dirname(require.resolve("@earendil-works/pi-ai/package.json"));
    } catch {
      root = join(process.cwd(), "node_modules", "@earendil-works", "pi-ai");
    }
    try {
      const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string };
      return { dir: join(root, "dist", "api"), version };
    } catch {
      return undefined;
    }
  }

  function atLeast19(version: string): boolean {
    const [major, minor] = version.split(".").map(Number);
    return major > 1 || (major === 1 && minor >= 9);
  }

  for (const [api, markers] of Object.entries(WIRE_EFFECT_MARKERS)) {
    test(`${api} still sends long retention the way longRetentionEffect assumes`, async (t) => {
      const found = await piAiApiDir();
      if (!found || !atLeast19(found.version)) return t.skip(`pi-ai ${found?.version ?? "(not found)"} predates the 1.9 layout`);
      let text: string;
      try { text = await readFile(join(found.dir, `${api}.js`), "utf8"); } catch { return t.skip(`${api}.js not found in pi-ai ${found.version}`); }
      for (const marker of markers) assert.ok(text.includes(marker), `${api}.js no longer contains ${marker}`);
    });
  }

  for (const api of NO_EFFECT_APIS) {
    test(`${api} sends no long-retention signal`, async (t) => {
      const found = await piAiApiDir();
      if (!found || !atLeast19(found.version)) return t.skip(`pi-ai ${found?.version ?? "(not found)"} predates the 1.9 layout`);
      let text: string;
      try { text = await readFile(join(found.dir, `${api}.js`), "utf8"); } catch { return t.skip(`${api}.js not found in pi-ai ${found.version}`); }
      assert.equal(text.includes('"long"'), false, `${api}.js now references "long"`);
    });
  }
});

describe("issue #34: forced-retention marker and baseline", () => {
  test("forcing writes the marker; restore drops it and puts the user value back", () => {
    const env: Env = { [RETENTION]: "short" };
    const baseline = captureCacheRetentionEnv(env);
    requestLongCacheRetention(env, baseline);
    assert.equal(env[RETENTION], "long");
    assert.equal(env[MARKER], "1");
    restoreCacheRetentionEnv(baseline, env);
    assert.deepEqual(env, { [RETENTION]: "short" });
  });

  test("a user's own long gets no marker and survives restore", () => {
    const env: Env = { [RETENTION]: "long" };
    const baseline = captureCacheRetentionEnv(env);
    assert.equal(userRequestedLongCacheRetention(baseline), true);
    requestLongCacheRetention(env, baseline);
    assert.equal(env[MARKER], undefined);
    restoreCacheRetentionEnv(baseline, env);
    assert.deepEqual(env, { [RETENTION]: "long" });
  });

  test("a long inherited with the marker (child process) counts as unset", () => {
    const env: Env = { [RETENTION]: "long", [MARKER]: "1" };
    const baseline = captureCacheRetentionEnv(env);
    assert.deepEqual(baseline, { wasSet: false, value: undefined });
    assert.equal(userRequestedLongCacheRetention(baseline), false);
    const globals: Record<symbol, unknown> = {};
    assert.deepEqual(getOrCaptureCacheRetentionBaseline(env, globals), { wasSet: false, value: undefined });
    restoreCacheRetentionEnv(baseline, env);
    assert.deepEqual(env, {});
  });

  test("a stale marker next to a non-long value keeps the user's value", () => {
    const env: Env = { [RETENTION]: "short", [MARKER]: "1" };
    assert.deepEqual(captureCacheRetentionEnv(env), { wasSet: true, value: "short" });
  });
});

describe("issue #34: syncCacheRetentionEnvForModel", () => {
  async function loadSync() {
    const jiti = createJiti(join(process.cwd(), "tests", "issue-34-retention-env.test.ts"), { interopDefault: false, moduleCache: false });
    const sync = await jiti.import<typeof import("../src/retention-sync.ts")>(join(process.cwd(), "src", "retention-sync.ts"));
    return { sync };
  }

  for (const [label, start] of [["unset", {}], ["short", { [RETENTION]: "short" }], ["other value", { [RETENTION]: "1h" }]] as const) {
    test(`devin-connect restores the startup baseline (${label}); anthropic forces long again`, async () => {
      const { sync } = await loadSync();
      const env: Env = { ...start };
      const baseline = captureCacheRetentionEnv(env);
      requestLongCacheRetention(env, baseline); // module-load state
      assert.equal(sync.syncCacheRetentionEnvForModel(devin as any, undefined, env, baseline).reason, "extension-api");
      assert.deepEqual(env, { ...start });
      const decision = sync.syncCacheRetentionEnvForModel(anthropic as any, undefined, env, baseline);
      assert.deepEqual(decision, { forceLong: true, reason: "built-in-api", api: "anthropic-messages" });
      assert.equal(env[RETENTION], "long");
      assert.equal(env[MARKER], "1");
      sync.syncCacheRetentionEnvForModel(devin as any, undefined, env, baseline);
      assert.deepEqual(env, { ...start });
    });
  }

  test("a user's own long is never removed, even for devin", async () => {
    const { sync } = await loadSync();
    const env: Env = { [RETENTION]: "long" };
    const baseline = captureCacheRetentionEnv(env);
    sync.syncCacheRetentionEnvForModel(devin as any, undefined, env, baseline);
    assert.deepEqual(env, { [RETENTION]: "long" });
    sync.syncCacheRetentionEnvForModel(anthropic as any, undefined, env, baseline);
    assert.deepEqual(env, { [RETENTION]: "long" });
  });

  test("a marker-inherited long is treated as unset and removed for devin", async () => {
    const { sync } = await loadSync();
    const env: Env = { [RETENTION]: "long", [MARKER]: "1" };
    const baseline = captureCacheRetentionEnv(env);
    sync.syncCacheRetentionEnvForModel(devin as any, undefined, env, baseline);
    assert.deepEqual(env, {});
  });

  test("a short-only lifetime stays eligible for warming on a proxy without overriding a user's long", async () => {
    const { sync } = await loadSync();
    const selected = { ...model("proxy", "gpt-x", "openai-completions", "https://proxy.example/v1"), promptCache: { short: 300 } };
    const env: Env = {};
    const baseline = captureCacheRetentionEnv(env);
    requestLongCacheRetention(env, baseline);
    sync.syncCacheRetentionEnvForModel(selected as any, undefined, env, baseline);
    assert.deepEqual(env, {});
    sync.syncCacheRetentionEnvForModel({ ...selected, promptCache: { short: 300, long: 3600 } } as any, undefined, env, baseline);
    assert.equal(env[RETENTION], "long");
    assert.equal(env[MARKER], "1");

    const userEnv: Env = { [RETENTION]: "long" };
    sync.syncCacheRetentionEnvForModel(selected as any, undefined, userEnv, captureCacheRetentionEnv(userEnv));
    assert.deepEqual(userEnv, { [RETENTION]: "long" });
  });

  test("native virtual selections keep forcing long (fail-open)", async () => {
    const { sync } = await loadSync();
    const env: Env = {};
    const baseline = captureCacheRetentionEnv(env);
    assert.equal(sync.syncCacheRetentionEnvForModel(virtual as any, undefined, env, baseline).reason, "native-virtual");
    assert.equal(env[RETENTION], "long");
  });

  test("disabled optimizer restores the baseline for every model", async () => {
    const { sync } = await loadSync();
    const env: Env = { [RETENTION]: "short" };
    const baseline = captureCacheRetentionEnv(env);
    for (const current of [anthropic, devin, virtual, undefined]) {
      requestLongCacheRetention(env, baseline);
      assert.equal(sync.syncCacheRetentionEnvForModel(current as any, undefined, env, baseline, false).reason, "disabled");
      assert.deepEqual(env, { [RETENTION]: "short" });
    }
  });

  test("a legacy route snapshot is judged by its physical model", async () => {
    const { sync } = await loadSync();
    const symbol = Symbol.for("pi.routing.registry.v1");
    const original = (globalThis as any)[symbol];
    const routerModel = model("legacy-router", "auto", "openai-completions");
    const ctx = {
      sessionManager: { getSessionId: () => "s", getBranch: () => [] },
      modelRegistry: { find: (p: string, id: string) => (p === "devin" && id === devin.id ? devin : undefined), getAvailable: () => [], getAll: () => [] },
    };
    try {
      (globalThis as any)[symbol] = {
        version: 1,
        registerRouter: () => () => undefined,
        getRouter: (provider: string) => provider === "legacy-router"
          ? { resolveActiveRoute: () => ({ provider: "devin", modelId: devin.id, api: "devin-connect" }) }
          : undefined,
      };
      const env: Env = {};
      const baseline = captureCacheRetentionEnv(env);
      const decision = sync.syncCacheRetentionEnvForModel(routerModel as any, ctx as any, env, baseline);
      assert.equal(decision.reason, "extension-api", JSON.stringify(decision));
      assert.equal(decision.api, "devin-connect");
      assert.deepEqual(env, {});
    } finally {
      if (original === undefined) delete (globalThis as any)[symbol];
      else (globalThis as any)[symbol] = original;
    }
  });
});

describe("short-only models: long stays forced only where it reaches the provider (PR #35 follow-up, H1)", () => {
  const PROXY = "https://proxy.example/v1";
  const shortOnly = (m: Record<string, unknown>) => ({ ...m, promptCache: { short: 300 } });

  async function withAgentDir<T>(modelsJson: unknown, run: (mods: {
    sync: typeof import("../src/retention-sync.ts");
    lr: typeof import("../src/long-retention.ts");
    retention: typeof import("../src/retention.ts");
  }) => Promise<T> | T): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "pi-cache-h1-"));
    const saved = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      if (modelsJson !== undefined) await writeFile(join(dir, "models.json"), JSON.stringify(modelsJson));
      // MODELS_JSON_PATH is resolved at module load, so load fresh copies against this agent dir.
      const jiti = createJiti(join(process.cwd(), "tests", "issue-34-retention-env.test.ts"), { interopDefault: false, moduleCache: false });
      const sync = await jiti.import<typeof import("../src/retention-sync.ts")>(join(process.cwd(), "src", "retention-sync.ts"));
      const lr = await jiti.import<typeof import("../src/long-retention.ts")>(join(process.cwd(), "src", "long-retention.ts"));
      const retention = await jiti.import<typeof import("../src/retention.ts")>(join(process.cwd(), "src", "retention.ts"));
      return await run({ sync, lr, retention });
    } finally {
      if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = saved;
      await rm(dir, { recursive: true, force: true });
    }
  }

  function syncFrom(sync: typeof import("../src/retention-sync.ts"), selected: unknown) {
    const env: Env = {};
    const baseline = captureCacheRetentionEnv(env);
    requestLongCacheRetention(env, baseline); // module-load state
    const decision = sync.syncCacheRetentionEnvForModel(selected as any, undefined, env, baseline, true);
    return { decision, env };
  }

  const FORCED: Array<[string, Record<string, unknown>, string]> = [
    ["(i) anthropic-messages, default compat", model("anthropic", "claude-sonnet-4-5", "anthropic-messages", "https://api.anthropic.com"), "anthropic-ttl-1h"],
    ["(iii) bedrock with supportsLongCacheRetention:false", { ...model("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0", "bedrock-converse-stream"), compat: { supportsLongCacheRetention: false } }, "bedrock-ttl-1h"],
    ["(iii) pi-messages with supportsLongCacheRetention:false", { ...model("radius", "r1", "pi-messages"), compat: { supportsLongCacheRetention: false } }, "radius-long"],
    ["(iv-b) completions proxy + supportsLongCacheRetention:true", { ...model("proxy", "gpt-x", "openai-completions", PROXY), compat: { supportsLongCacheRetention: true } }, "openai-24h-opt-in"],
    ["(iv-c) completions official OpenAI", model("openai", "gpt-4o", "openai-completions", "https://api.openai.com/v1"), "openai-24h-official"],
    ["(v) responses proxy + supportsExplicitPromptCacheMode:true", { ...model("proxy", "gpt-x", "openai-responses", PROXY), compat: { supportsExplicitPromptCacheMode: true } }, "explicit-cache-mode-ttl-30m"],
    ["(v) responses official OpenAI", model("openai", "gpt-5", "openai-responses", "https://api.openai.com/v1"), "openai-24h-official"],
    ["(vi) completions openrouter anthropic/*", model("openrouter", "anthropic/claude-sonnet-4", "openai-completions", "https://openrouter.ai/api/v1"), "anthropic-format-ttl-1h"],
    ["(vi) completions proxy + cacheControlFormat:anthropic", { ...model("proxy", "c", "openai-completions", PROXY), compat: { cacheControlFormat: "anthropic" } }, "anthropic-format-ttl-1h"],
  ];
  for (const [label, base, via] of FORCED) {
    test(`forced: ${label}`, async () => {
      await withAgentDir(undefined, ({ sync }) => {
        const { decision, env } = syncFrom(sync, shortOnly(base));
        assert.equal(decision.forceLong, true);
        assert.equal(decision.reason, "short-only-long-effective");
        assert.deepEqual(decision.longEffect, { effective: true, via });
        assert.equal(env[RETENTION], "long");
        assert.equal(env[MARKER], "1");
      });
    });
  }

  const NOT_FORCED: Array<[string, Record<string, unknown>]> = [
    ["(ii) anthropic-messages with supportsLongCacheRetention:false", { ...model("fireworks", "accounts/fireworks/models/claude", "anthropic-messages"), compat: { supportsLongCacheRetention: false } }],
    ["(iv-a) completions proxy, default compat", model("proxy", "gpt-x", "openai-completions", PROXY)],
    ["(v) responses proxy, default compat", model("proxy", "gpt-x", "openai-responses", PROXY)],
    ["completions openrouter by baseUrl only (provider is not openrouter)", model("my-or", "anthropic/claude", "openai-completions", "https://openrouter.ai/api/v1")],
    ["(vii) google-generative-ai", model("google", "gemini-2.5-pro", "google-generative-ai")],
    ["(vii) mistral-conversations", model("mistral", "mistral-large", "mistral-conversations")],
    ["(vii) google-interactions", model("google-ai-ultra", "gemini-4-neon", "google-interactions")],
    ["(vii) azure-openai-responses", model("azure", "gpt-5", "azure-openai-responses")],
  ];
  for (const [label, base] of NOT_FORCED) {
    test(`not forced: ${label}`, async () => {
      await withAgentDir(undefined, ({ sync }) => {
        const { decision, env } = syncFrom(sync, shortOnly(base));
        assert.deepEqual(decision, { forceLong: false, reason: "short-only", api: base.api });
        assert.deepEqual(env, {});
      });
    });
  }

  test("(iv-d) a models.json false beats a runtime true: not forced", async () => {
    const config = { providers: { "mj-proxy": { models: [{ id: "gpt-mj", compat: { supportsLongCacheRetention: false } }] } } };
    await withAgentDir(config, ({ sync }) => {
      const selected = shortOnly({ ...model("mj-proxy", "gpt-mj", "openai-completions", PROXY), compat: { supportsLongCacheRetention: true } });
      const { decision, env } = syncFrom(sync, selected);
      assert.equal(decision.reason, "short-only");
      assert.deepEqual(env, {});
    });
  });

  test("(viii) a user's own long is never removed for a short-only model", async () => {
    await withAgentDir(undefined, ({ sync }) => {
      const selected = shortOnly(model("proxy", "gpt-x", "openai-completions", PROXY));
      const env: Env = { [RETENTION]: "long" };
      sync.syncCacheRetentionEnvForModel(selected as any, undefined, env, captureCacheRetentionEnv(env), true);
      assert.deepEqual(env, { [RETENTION]: "long" });
    });
  });

  test("models without promptCache and models declaring both tiers are forced as before", async () => {
    await withAgentDir(undefined, ({ sync }) => {
      const proxy = model("proxy", "gpt-x", "openai-completions", PROXY);
      assert.deepEqual(syncFrom(sync, proxy).decision, { forceLong: true, reason: "built-in-api", api: "openai-completions" });
      assert.deepEqual(syncFrom(sync, { ...proxy, promptCache: { short: 300, long: 3600 } }).decision, { forceLong: true, reason: "built-in-api", api: "openai-completions" });
    });
  });

  test("shared gate: for the 24h path, gate keep <=> longRetentionEffect is openai-24h-*", async () => {
    const config = { providers: { "mj-proxy": { models: [{ id: "gpt-mj", compat: { supportsLongCacheRetention: false } }] } } };
    await withAgentDir(config, ({ lr, retention }) => {
      const cases = [
        model("proxy", "gpt-x", "openai-completions", PROXY),
        { ...model("proxy", "gpt-x", "openai-completions", PROXY), compat: { supportsLongCacheRetention: true } },
        model("openai", "gpt-4o", "openai-completions", "https://api.openai.com/v1"),
        { ...model("mj-proxy", "gpt-mj", "openai-completions", PROXY), compat: { supportsLongCacheRetention: true } },
        model("proxy", "gpt-x", "openai-responses", PROXY),
        { ...model("proxy", "gpt-x", "openai-responses", PROXY), compat: { supportsLongCacheRetention: true } },
        model("openai", "gpt-5", "openai-responses", "https://api.openai.com/v1"),
      ];
      for (const m of cases) {
        const gate = retention.decidePromptCacheRetention(lr.promptCacheRetentionGateInputFor(m as any, { providerRejected: false, userRequestedLong: false }));
        const effect = lr.longRetentionEffect(m as any);
        const via24h = effect.effective && (effect.via === "openai-24h-official" || effect.via === "openai-24h-opt-in");
        assert.equal(gate.keep, via24h, JSON.stringify({ m: [m.provider, m.api, m.compat], gate, effect }));
      }
    });
  });

  test("promptCacheRetentionGateInputFor without a model", async () => {
    await withAgentDir(undefined, ({ lr }) => {
      assert.deepEqual(lr.promptCacheRetentionGateInputFor(undefined, { providerRejected: true, userRequestedLong: true }),
        { providerRejected: false, officialOpenAI: false, explicitOptIn: false, userRequestedLong: true });
    });
  });

  test("doctor explains forced long for a short-only model; the compat opt-out only where Pi reads it", async () => {
    await withAgentDir(undefined, ({ sync }) => {
      const env: Env = {};
      const anthropicLines = sync.describeCacheRetentionSyncForDoctor(shortOnly(anthropic) as any, undefined, env, captureCacheRetentionEnv(env));
      assert.equal(anthropicLines.length, 1);
      assert.match(anthropicLines[0], /long retention: forced \(Anthropic cache_control ttl 1h\); the model declares only promptCache\.short/);
      assert.match(anthropicLines[0], /add the long lifetime your provider documents/);
      assert.match(anthropicLines[0], /set supportsLongCacheRetention: false to keep short retention with warming/);
      const bedrock = shortOnly(model("amazon-bedrock", "us.anthropic.claude", "bedrock-converse-stream"));
      const bedrockLines = sync.describeCacheRetentionSyncForDoctor(bedrock as any, undefined, env, captureCacheRetentionEnv(env));
      assert.match(bedrockLines[0], /forced \(Bedrock cachePoint ttl 1h\)/);
      assert.doesNotMatch(bedrockLines[0], /supportsLongCacheRetention/);
      const proxyLines = sync.describeCacheRetentionSyncForDoctor(shortOnly(model("proxy", "gpt-x", "openai-completions", PROXY)) as any, undefined, env, captureCacheRetentionEnv(env));
      assert.deepEqual(proxyLines, ["long retention: not forced; model declares only a short cache lifetime (startup setting preserved)."]);
    });
  });

  test("describeWarmingTier names where the long tier comes from", async () => {
    await withAgentDir(undefined, ({ sync }) => {
      const proxy = model("proxy", "gpt-x", "openai-completions", PROXY);
      assert.deepEqual(sync.describeWarmingTier(proxy as any, undefined, {}), { tier: "short" });
      assert.deepEqual(sync.describeWarmingTier(proxy as any, undefined, { [RETENTION]: "long" }), { tier: "long", longSource: "user" });
      const forced = { [RETENTION]: "long", [MARKER]: "1" };
      assert.deepEqual(sync.describeWarmingTier(proxy as any, undefined, forced),
        { tier: "long", longSource: "optimizer-no-effect", longEffect: { effective: false, why: "stripped-by-gate" } });
      assert.deepEqual(sync.describeWarmingTier(anthropic as any, undefined, forced),
        { tier: "long", longSource: "optimizer-effective", longEffect: { effective: true, via: "anthropic-ttl-1h" } });
      assert.deepEqual(sync.describeWarmingTier(virtual as any, undefined, forced), { tier: "long", longSource: "native-virtual" });
    });
  });
});

describe("issue #34: route snapshot without api (deviation 1)", () => {
  async function decideWithSnapshot(routerApi: string) {
    const jiti = createJiti(join(process.cwd(), "tests", "issue-34-retention-env.test.ts"), { interopDefault: false, moduleCache: false });
    const sync = await jiti.import<typeof import("../src/retention-sync.ts")>(join(process.cwd(), "src", "retention-sync.ts"));
    const symbol = Symbol.for("pi.routing.registry.v1");
    const original = (globalThis as any)[symbol];
    const routerModel = model("x-router", "auto", routerApi);
    const ctx = {
      sessionManager: { getSessionId: () => "s", getBranch: () => [] },
      // The physical model is not registered, so its api cannot be resolved.
      modelRegistry: { find: () => undefined, getAvailable: () => [], getAll: () => [] },
    };
    try {
      (globalThis as any)[symbol] = {
        version: 1,
        registerRouter: () => () => undefined,
        getRouter: (provider: string) => provider === "x-router"
          ? { resolveActiveRoute: () => ({ provider: "x", modelId: "y" }) }
          : undefined,
      };
      const env: Env = {};
      const baseline = captureCacheRetentionEnv(env);
      const decision = sync.syncCacheRetentionEnvForModel(routerModel as any, ctx as any, env, baseline);
      return { decision, env };
    } finally {
      if (original === undefined) delete (globalThis as any)[symbol];
      else (globalThis as any)[symbol] = original;
    }
  }

  test("falls back to the selected model's api: a built-in router api keeps long", async () => {
    const { decision, env } = await decideWithSnapshot("openai-completions");
    assert.deepEqual(decision, { forceLong: true, reason: "built-in-api", api: "openai-completions" });
    assert.equal(env[RETENTION], "long");
  });

  test("falls back to the selected model's api: a router's own api restores the baseline", async () => {
    const { decision, env } = await decideWithSnapshot("router-api");
    assert.deepEqual(decision, { forceLong: false, reason: "extension-api", api: "router-api" });
    assert.deepEqual(env, {});
  });
});

describe("issue #34: extension hooks and command", () => {
  const ENV_NAMES = ["PI_CODING_AGENT_DIR", RETENTION, MARKER, "PI_CACHE_OPTIMIZER_FOOTER_MODE"];

  async function withHarness(startEnv: Env, run: (h: Awaited<ReturnType<typeof loadHarness>>) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), "pi-cache-issue34-"));
    const saved = new Map(ENV_NAMES.map((name) => [name, process.env[name]]));
    const globals = globalThis as Record<symbol, unknown>;
    const savedBaseline = globals[PI_CACHE_RETENTION_BASELINE_SYMBOL];
    for (const name of ENV_NAMES) delete process.env[name];
    Object.assign(process.env, startEnv);
    process.env.PI_CODING_AGENT_DIR = dir;
    // The startup baseline is per process; capture this case's own.
    delete globals[PI_CACHE_RETENTION_BASELINE_SYMBOL];
    let harness: Awaited<ReturnType<typeof loadHarness>> | undefined;
    try {
      harness = await loadHarness();
      await run(harness);
    } finally {
      try { await harness?.close(); } finally {
        for (const [name, value] of saved) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        if (savedBaseline === undefined) delete globals[PI_CACHE_RETENTION_BASELINE_SYMBOL];
        else globals[PI_CACHE_RETENTION_BASELINE_SYMBOL] = savedBaseline;
        await rm(dir, { recursive: true, force: true });
      }
    }
  }

  async function loadHarness() {
    const jiti = createJiti(join(process.cwd(), "tests", "issue-34-retention-env.test.ts"), { interopDefault: false, moduleCache: false });
    const loaded = await jiti.import<typeof import("../index.ts")>(join(process.cwd(), "index.ts"));
    const hooks = new Map<string, Hook>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
    loaded.default({
      on(name: string, handler: Hook) { hooks.set(name, handler); },
      registerCommand(name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) { commands.set(name, command); },
    } as unknown as ExtensionAPI);
    const notices: string[] = [];
    const ctx: Record<string, unknown> = {
      model: anthropic, mode: "json", hasUI: false,
      sessionManager: { getSessionId: () => "issue34-session", getBranch: () => [] },
      modelRegistry: { find: () => undefined, getAvailable: () => [], getAll: () => [] },
      ui: { notify: (text: string) => notices.push(text), setStatus() {} },
    };
    const hook = async (name: string, event: unknown = {}) => {
      const handler = hooks.get(name);
      assert.ok(handler, `Missing hook ${name}`);
      return await handler(event, ctx as unknown as ExtensionContext);
    };
    const command = async (args: string) => {
      await commands.get("cache-optimizer")!.handler(args, ctx as unknown as ExtensionCommandContext);
    };
    const select = async (next: unknown) => {
      ctx.model = next;
      await hook("model_select", { model: next, source: "set" });
    };
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await hook("session_shutdown"); } };
    return { loaded, I: loaded.__internals_for_tests, ctx, notices, hook, command, select, close };
  }

  async function start(h: Awaited<ReturnType<typeof loadHarness>>, current: unknown) {
    h.ctx.model = current;
    await h.hook("session_start", { reason: "startup" });
    await h.I.waitForStatsRestore();
  }

  test("pi-devin stand-in reads short after session_start / model_select / turn_start on a devin model", async () => {
    await withHarness({}, async (h) => {
      // Module load still forces long.
      assert.equal(process.env[RETENTION], "long");
      await start(h, devin);
      assert.equal(devinResolveRetention({}), "short");
      assert.doesNotThrow(() => devinStream(false));

      await h.select(anthropic);
      await h.hook("turn_start", { turnIndex: 0, timestamp: Date.now() });
      assert.equal(process.env[RETENTION], "long");
      assert.equal(process.env[MARKER], "1");

      await h.select(devin);
      assert.equal(devinResolveRetention({}), "short");
      // Something else forced long between hooks; turn_start corrects it.
      process.env[RETENTION] = "long";
      await h.hook("turn_start", { turnIndex: 1, timestamp: Date.now() });
      assert.equal(devinResolveRetention({}), "short");
      assert.doesNotThrow(() => devinStream(false));
      // before_provider_headers is the last sync point.
      process.env[RETENTION] = "long";
      await h.hook("before_provider_headers", { headers: {} });
      assert.equal(devinResolveRetention({}), "short");
      assert.equal(process.env[MARKER], undefined);
    });
  });

  test("a user's short value is restored, not deleted, for devin", async () => {
    await withHarness({ [RETENTION]: "short" }, async (h) => {
      await start(h, devin);
      assert.equal(process.env[RETENTION], "short");
      await h.select(anthropic);
      assert.equal(process.env[RETENTION], "long");
      await h.select(devin);
      assert.equal(process.env[RETENTION], "short");
    });
  });

  test("a user's own long is kept for devin and doctor warns about it", async () => {
    await withHarness({ [RETENTION]: "long" }, async (h) => {
      await start(h, devin);
      assert.equal(process.env[RETENTION], "long");
      assert.equal(process.env[MARKER], undefined);
      await h.command("doctor");
      assert.match(h.notices.at(-1) ?? "", /extension provider api devin-connect may reject long retention/);
    });
  });

  test("a marker-inherited long (child of a forcing parent) is treated as unset", async () => {
    await withHarness({ [RETENTION]: "long", [MARKER]: "1" }, async (h) => {
      await start(h, devin);
      assert.equal(process.env[RETENTION], undefined);
      assert.equal(process.env[MARKER], undefined);
      await h.command("doctor");
      const doctor = h.notices.at(-1) ?? "";
      assert.match(doctor, /long retention: not forced for extension provider api devin-connect/);
      assert.doesNotMatch(doctor, /may reject long retention/);
      // The prompt_cache_retention gate must not see a user-requested long either.
      await h.select(model("proxy", "gpt-x", "openai-completions"));
      const result = await h.hook("before_provider_request", { payload: { model: "gpt-x", prompt_cache_retention: "24h" } }) as Record<string, unknown> | undefined;
      assert.ok(result && !("prompt_cache_retention" in result));
    });
  });

  test("/cache-optimizer disable and enable sync by the current model, including enable on devin", async () => {
    await withHarness({}, async (h) => {
      await start(h, anthropic);
      assert.equal(process.env[RETENTION], "long");
      await h.command("disable");
      assert.equal(process.env[RETENTION], undefined);
      assert.equal(process.env[MARKER], undefined);
      await h.command("enable");
      assert.equal(process.env[RETENTION], "long");
      assert.equal(process.env[MARKER], "1");

      await h.select(devin);
      await h.command("disable");
      assert.equal(process.env[RETENTION], undefined);
      await h.command("enable");
      assert.equal(process.env[RETENTION], undefined);
      assert.doesNotThrow(() => devinStream(false));
      await h.command("doctor");
      assert.match(h.notices.at(-1) ?? "", /long retention: not forced for extension provider api devin-connect/);
    });
  });

  test("native virtual selections keep forcing long", async () => {
    await withHarness({}, async (h) => {
      await start(h, virtual);
      assert.equal(process.env[RETENTION], "long");
      await h.hook("turn_start", { turnIndex: 0, timestamp: Date.now() });
      assert.equal(process.env[RETENTION], "long");
    });
  });

  test("before_agent_start publishes a cache hint whose cacheRetention matches the synced value", async () => {
    await withHarness({}, async (h) => {
      await start(h, anthropic);
      const hints: Array<Record<string, unknown>> = [];
      const service = (globalThis as any)[h.I.PI_CACHE_HINTS_SYMBOL];
      const readHint = () => {
        const hint = service?.getHints?.({});
        if (hint) hints.push(hint);
        return hint as Record<string, unknown> | undefined;
      };
      const event = { prompt: "hi", systemPrompt: "You are Pi.", systemPromptOptions: { skills: [] } };

      // A stale forced long left over from an earlier model must not leak into
      // a devin hint: the sync runs before the hint is built.
      h.ctx.model = devin;
      process.env[RETENTION] = "long";
      await h.hook("before_agent_start", event);
      assert.equal(process.env[RETENTION], undefined);
      const devinHint = readHint();
      assert.ok(devinHint, "before_agent_start published a hint for devin");
      assert.equal(devinHint.cacheRetention, undefined);

      h.ctx.model = anthropic;
      await h.hook("before_agent_start", event);
      assert.equal(process.env[RETENTION], "long");
      assert.equal(readHint()?.cacheRetention, "long");
      assert.equal(hints.length, 2, "cache hints service exposes the latest hint");
    });
  });

  test("session_shutdown restores the startup value and drops the marker", async () => {
    await withHarness({}, async (h) => {
      await start(h, anthropic);
      assert.equal(process.env[RETENTION], "long");
      assert.equal(process.env[MARKER], "1");
      await h.close();
      assert.deepEqual([process.env[RETENTION], process.env[MARKER]], [undefined, undefined]);
    });
  });

  test("another startup value (1h) is restored exactly for devin and on session_shutdown", async () => {
    await withHarness({ [RETENTION]: "1h" }, async (h) => {
      await start(h, devin);
      assert.deepEqual([process.env[RETENTION], process.env[MARKER]], ["1h", undefined]);
      await h.select(anthropic);
      assert.deepEqual([process.env[RETENTION], process.env[MARKER]], ["long", "1"]);
      await h.close();
      assert.deepEqual([process.env[RETENTION], process.env[MARKER]], ["1h", undefined]);
    });
  });

  test("no model at session_start keeps long; selecting devin then restores (deviation 2)", async () => {
    await withHarness({}, async (h) => {
      await start(h, undefined);
      assert.equal(process.env[RETENTION], "long");
      await h.select(devin);
      assert.equal(process.env[RETENTION], undefined);
      assert.equal(process.env[MARKER], undefined);
    });
  });

  test("doctor explains that native virtual models still force long", async () => {
    await withHarness({}, async (h) => {
      await start(h, virtual);
      await h.command("doctor");
      assert.match(h.notices.at(-1) ?? "", /long retention: forced \(native virtual model; physical model is chosen after the hooks/);
    });
  });
});
