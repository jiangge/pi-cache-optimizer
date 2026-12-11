import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { createJiti } from "jiti";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import extension, { __internals_for_tests as internals } from "#extension";
import { derivePromptCacheKey, withAnthropicCacheTtlRepair, withoutPromptCacheRetention } from "../src/request-payload.ts";
import { decidePromptCacheRetention, userRequestedLongCacheRetention } from "../src/retention.ts";
import { clearStatsShardReadCache, readValidStatsShardsV7, writeStatsShardV7 } from "../src/stats-store.ts";

type PiModel = NonNullable<ExtensionContext["model"]>;
type Handler = (event: any, context: any) => unknown;

const originalRuntime = internals.isRuntimeOptimizerEnabled();
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
  internals.setRuntimeOptimizerEnabled(originalRuntime);
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

function model(overrides: Partial<PiModel> = {}): PiModel {
  return {
    provider: "policy-proxy",
    id: "policy-model",
    name: "Policy model",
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

function requestHook(): Handler {
  const handlers = new Map<string, Handler>();
  extension({ on(name: string, handler: Handler) { handlers.set(name, handler); }, registerCommand() {} } as any);
  const hook = handlers.get("before_provider_request");
  assert.ok(hook);
  return hook;
}

function context(requestModel: PiModel) {
  return {
    model: requestModel,
    sessionManager: { getSessionId: () => "policy-session" },
    modelRegistry: { find: () => undefined, getAvailable: () => [], getAll: () => [] },
    ui: { notify() {}, setStatus() {} },
  };
}

describe("prompt_cache_retention gate", () => {
  test("decision order: rejection > official > explicit opt-in > user env > unverified", () => {
    const base = { providerRejected: false, officialOpenAI: false, explicitOptIn: false, userRequestedLong: false };
    assert.deepEqual(decidePromptCacheRetention(base), { keep: false, reason: "unverified-endpoint" });
    assert.deepEqual(decidePromptCacheRetention({ ...base, userRequestedLong: true }), { keep: true, reason: "user-requested-long" });
    assert.deepEqual(decidePromptCacheRetention({ ...base, explicitOptIn: true }), { keep: true, reason: "explicit-opt-in" });
    assert.deepEqual(decidePromptCacheRetention({ ...base, officialOpenAI: true }), { keep: true, reason: "official-openai" });
    assert.deepEqual(
      decidePromptCacheRetention({ providerRejected: true, officialOpenAI: true, explicitOptIn: true, userRequestedLong: true }),
      { keep: false, reason: "provider-rejected" },
    );
  });

  test("only a pre-existing PI_CACHE_RETENTION=long counts as the user's own request", () => {
    assert.equal(userRequestedLongCacheRetention({ wasSet: true, value: "long" }), true);
    assert.equal(userRequestedLongCacheRetention({ wasSet: true, value: "short" }), false);
    assert.equal(userRequestedLongCacheRetention({ wasSet: false }), false);
  });

  test("strips the optimizer-injected field on unverified endpoints without mutating Pi's payload", async () => {
    const tempAgentDir = await mkdtemp(join(tmpdir(), "pi-cache-policy-"));
    try {
      process.env.PI_CODING_AGENT_DIR = tempAgentDir;
      internals.setRuntimeOptimizerEnabled(true);
      const payload = { messages: [], prompt_cache_retention: "24h" };
      const result = requestHook()({ payload }, context(model())) as Record<string, unknown>;
      assert.equal("prompt_cache_retention" in result, false);
      assert.equal(payload.prompt_cache_retention, "24h");
    } finally {
      await rm(tempAgentDir, { recursive: true, force: true });
    }
  });

  test("keeps the field when the runtime model compat explicitly opts in", async () => {
    const tempAgentDir = await mkdtemp(join(tmpdir(), "pi-cache-policy-"));
    try {
      process.env.PI_CODING_AGENT_DIR = tempAgentDir;
      internals.setRuntimeOptimizerEnabled(true);
      const payload = { messages: [], prompt_cache_retention: "24h" };
      const optedIn = model({ compat: { supportsLongCacheRetention: true } as any });
      const result = (requestHook()({ payload }, context(optedIn)) ?? payload) as Record<string, unknown>;
      assert.equal(result.prompt_cache_retention, "24h");
    } finally {
      await rm(tempAgentDir, { recursive: true, force: true });
    }
  });

  test("an explicit models.json false beats a runtime true", async () => {
    const tempAgentDir = await mkdtemp(join(tmpdir(), "pi-cache-policy-"));
    try {
      process.env.PI_CODING_AGENT_DIR = tempAgentDir;
      await writeFile(join(tempAgentDir, "models.json"), JSON.stringify({
        providers: { "policy-proxy": { modelOverrides: { "policy-model": { compat: { supportsLongCacheRetention: false } } } } },
      }));
      // MODELS_JSON_PATH is resolved at module load, so load a fresh copy.
      const jiti = createJiti(join(process.cwd(), "tests", "request-policy.test.ts"), { interopDefault: false, moduleCache: false });
      const fresh = await jiti.import<typeof import("../index.ts")>(join(process.cwd(), "index.ts"));
      const handlers = new Map<string, Handler>();
      fresh.default({ on(name: string, handler: Handler) { handlers.set(name, handler); }, registerCommand() {} } as any);
      const hook = handlers.get("before_provider_request");
      assert.ok(hook);
      const payload = { messages: [], prompt_cache_retention: "24h" };
      const optedIn = model({ compat: { supportsLongCacheRetention: true } as any });
      const result = hook({ payload }, context(optedIn)) as Record<string, unknown>;
      assert.equal("prompt_cache_retention" in result, false);
    } finally {
      await rm(tempAgentDir, { recursive: true, force: true });
    }
  });

  test("withoutPromptCacheRetention returns a copy or undefined", () => {
    const payload = { a: 1, prompt_cache_retention: "24h" };
    assert.deepEqual(withoutPromptCacheRetention(payload), { a: 1 });
    assert.equal(payload.prompt_cache_retention, "24h");
    assert.equal(withoutPromptCacheRetention({ a: 1 }), undefined);
  });
});

describe("session identifiers sent upstream", () => {
  test("derivePromptCacheKey is stable, opaque, and within OpenAI's 64-character limit", () => {
    const key = derivePromptCacheKey("  019a-session-id  ");
    assert.equal(key, derivePromptCacheKey("019a-session-id"));
    assert.match(key ?? "", /^pi-[0-9a-f]{32}$/);
    assert.ok((key ?? "").length <= 64);
    assert.equal(key?.includes("019a-session-id"), false);
    assert.notEqual(key, derivePromptCacheKey("another-session"));
    assert.equal(derivePromptCacheKey("   "), undefined);
    assert.equal(derivePromptCacheKey(undefined), undefined);
  });

  test("the injected prompt_cache_key never carries the raw session id", async () => {
    const tempAgentDir = await mkdtemp(join(tmpdir(), "pi-cache-policy-"));
    try {
      process.env.PI_CODING_AGENT_DIR = tempAgentDir;
      internals.setRuntimeOptimizerEnabled(true);
      const result = requestHook()({ payload: { messages: [] } }, context(model())) as Record<string, unknown>;
      assert.equal(result.prompt_cache_key, derivePromptCacheKey("policy-session"));
      assert.notEqual(result.prompt_cache_key, "policy-session");
    } finally {
      await rm(tempAgentDir, { recursive: true, force: true });
    }
  });
});

describe("Anthropic TTL repair", () => {
  test("repairs a copy and leaves the original payload untouched", () => {
    const payload = {
      system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "u", cache_control: { type: "ephemeral", ttl: "1h" } }] }],
    };
    const repaired = withAnthropicCacheTtlRepair(payload, false) as typeof payload;
    assert.ok(repaired);
    assert.equal((repaired.messages[0].content[0].cache_control as Record<string, unknown>).ttl, undefined);
    assert.equal(payload.messages[0].content[0].cache_control.ttl, "1h");
  });

  test("returns undefined when the payload is already valid", () => {
    const valid = { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }] };
    assert.equal(withAnthropicCacheTtlRepair(valid, false), undefined);
    assert.ok(withAnthropicCacheTtlRepair(valid, true), "known-rejecting models downgrade every 1h breakpoint");
  });
});

describe("stats shard reads", () => {
  test("re-reads a shard after it is replaced and forgets deleted shards", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cache-shards-"));
    try {
      clearStatsShardReadCache();
      const instanceId = "0f0e0d0c-0b0a-4908-8706-050403020100";
      const now = Date.now();
      const shard = (requests: number) => ({
        version: 7,
        kind: "pi-cache-optimizer-shard",
        instanceId,
        sessionHash: "_nosession",
        process: { pid: process.pid, ppid: process.ppid, instanceStartedAt: now },
        lifecycle: { state: "active", createdAt: now, updatedAt: now },
        day: "2026-10-07",
        globalEpoch: "global-test",
        models: {
          "policy-proxy/policy-model": {
            modelEpoch: "model-test",
            provider: "policy-proxy",
            modelId: "policy-model",
            stats: { day: "2026-10-07", totalRequests: requests, hitRequests: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, totalInputTokens: 0 },
          },
        },
      }) as any;
      const path = join(dir, `${instanceId}.json`);
      await writeStatsShardV7(path, shard(1));
      const first = await readValidStatsShardsV7(dir);
      assert.equal(first.length, 1);
      assert.equal(Object.values(first[0].models)[0]?.stats.totalRequests, 1);
      await writeStatsShardV7(path, shard(2));
      const second = await readValidStatsShardsV7(dir);
      assert.equal(Object.values(second[0].models)[0]?.stats.totalRequests, 2);
      await rm(path);
      assert.deepEqual(await readValidStatsShardsV7(dir), []);
      assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".tmp")), []);
    } finally {
      clearStatsShardReadCache();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("forced long on short-only models matches what reaches the wire (PR #35 follow-up, H1 end to end)", () => {
  // For each model, build pi-ai's real payload under PI_CACHE_RETENTION=long (onPayload capture), pass it through
  // the extension's real before_provider_request hook, and compare "any long-retention signal on the wire" with the
  // short-only retention decision. Benign mismatches documented in src/long-retention.ts are not listed here.
  const PROXY = "https://proxy.example/v1";
  const wireModel = (overrides: Record<string, unknown>) => ({
    name: String(overrides.id), reasoning: false, input: ["text"], cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1 },
    contextWindow: 128_000, maxTokens: 8192, compat: {}, promptCache: { short: 300 }, ...overrides,
  });
  const CASES: Array<[string, Record<string, unknown>]> = [
    ["completions proxy, default compat", wireModel({ provider: "my-proxy", id: "gpt-x", api: "openai-completions", baseUrl: PROXY })],
    ["completions proxy, supportsLongCacheRetention:true", wireModel({ provider: "my-proxy", id: "gpt-x", api: "openai-completions", baseUrl: PROXY, compat: { supportsLongCacheRetention: true } })],
    ["completions official OpenAI", wireModel({ provider: "openai", id: "gpt-4o", api: "openai-completions", baseUrl: "https://api.openai.com/v1" })],
    ["completions, models.json false + runtime true", wireModel({ provider: "mj-proxy", id: "gpt-mj", api: "openai-completions", baseUrl: PROXY, compat: { supportsLongCacheRetention: true } })],
    ["completions openrouter anthropic/*", wireModel({ provider: "openrouter", id: "anthropic/claude-sonnet-4", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1" })],
    ["completions proxy, cacheControlFormat:anthropic", wireModel({ provider: "my-proxy", id: "c", api: "openai-completions", baseUrl: PROXY, compat: { cacheControlFormat: "anthropic" } })],
    ["completions openrouter by baseUrl only", wireModel({ provider: "my-or", id: "anthropic/claude", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1" })],
    ["responses proxy, default compat", wireModel({ provider: "my-proxy", id: "gpt-x", api: "openai-responses", baseUrl: PROXY })],
    ["responses proxy, explicit cache mode", wireModel({ provider: "my-proxy", id: "gpt-x", api: "openai-responses", baseUrl: PROXY, compat: { supportsExplicitPromptCacheMode: true } })],
    ["responses official OpenAI (sk- key)", wireModel({ provider: "openai", id: "gpt-5", api: "openai-responses", baseUrl: "https://api.openai.com/v1" })],
    ["anthropic-messages, default compat", wireModel({ provider: "anthropic", id: "claude-sonnet-4-5", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" })],
    ["anthropic-messages, supportsLongCacheRetention:false", wireModel({ provider: "anthropic", id: "claude-sonnet-4-5", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", compat: { supportsLongCacheRetention: false } })],
    ["bedrock Claude, supportsLongCacheRetention:false", wireModel({ provider: "amazon-bedrock", id: "us.anthropic.claude-sonnet-4-5-20250929-v1:0", api: "bedrock-converse-stream", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com", compat: { supportsLongCacheRetention: false } })],
    ["pi-messages, supportsLongCacheRetention:false", wireModel({ provider: "radius", id: "r1", api: "pi-messages", baseUrl: "https://radius.example", compat: { supportsLongCacheRetention: false } })],
    ["mistral-conversations", wireModel({ provider: "mistral", id: "mistral-large", api: "mistral-conversations", baseUrl: "https://api.mistral.ai" })],
    ["google-interactions", wireModel({ provider: "google-ai-ultra", id: "gemini-4-neon", api: "google-interactions", baseUrl: "https://generativelanguage.googleapis.com" })],
  ];

  async function capturePayload(m: Record<string, unknown>): Promise<unknown> {
    const mod = await import(`@earendil-works/pi-ai/api/${String(m.api)}`) as { stream: (...args: unknown[]) => AsyncIterable<unknown> };
    let payload: unknown;
    const stream = mod.stream(m, { systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] },
      // google-interactions needs an Authorization header before it builds the payload.
      { apiKey: "sk-test", headers: m.api === "google-interactions" ? { Authorization: "Bearer test" } : undefined, sessionId: "sess-1", signal: new AbortController().signal, onPayload: (p: unknown) => { payload = p; throw new Error("stop"); } });
    try { for await (const _ of stream) { /* drain until onPayload stops it */ } } catch { /* expected */ }
    return payload;
  }

  function longSignals(payload: unknown): string[] {
    const record = payload as Record<string, unknown>;
    const text = JSON.stringify(payload);
    const out: string[] = [];
    if (typeof record.prompt_cache_retention === "string") out.push(`prompt_cache_retention=${record.prompt_cache_retention}`);
    if (/"ttl":"30m"/.test(text)) out.push("ttl 30m");
    if (/"ttl":"1h"/.test(text)) out.push("ttl 1h");
    if ((record.options as Record<string, unknown> | undefined)?.cacheRetention === "long") out.push("radius long");
    return out;
  }

  async function freshHook(agentDir: string): Promise<Handler> {
    const jiti = createJiti(join(process.cwd(), "tests", "request-policy.test.ts"), { interopDefault: false, moduleCache: false });
    const fresh = await jiti.import<typeof import("../index.ts")>(join(process.cwd(), "index.ts"));
    fresh.__internals_for_tests.setRuntimeOptimizerEnabled(true);
    const handlers = new Map<string, Handler>();
    fresh.default({ on(name: string, handler: Handler) { handlers.set(name, handler); }, registerCommand() {} } as any);
    void agentDir;
    return handlers.get("before_provider_request")!;
  }

  function piAiAtLeast19(): boolean {
    const require = createRequire(join(process.cwd(), "package.json"));
    let piAiPackage: string;
    try { piAiPackage = require.resolve("@earendil-works/pi-ai/package.json"); } catch { piAiPackage = join(process.cwd(), "node_modules", "@earendil-works", "pi-ai", "package.json"); }
    try {
      const [major, minor] = (JSON.parse(readFileSync(piAiPackage, "utf8")) as { version: string }).version.split(".").map(Number);
      return major > 1 || (major === 1 && minor >= 9);
    } catch { return false; }
  }

  test("prompt_cache_key on a short-only Completions proxy: forced long (v2.10.12) vs not forced (2.10.13)", async (t) => {
    if (!piAiAtLeast19()) return t.skip("pins pi-ai 1.9 payloads");
    const tempAgentDir = await mkdtemp(join(tmpdir(), "pi-cache-key-switch-"));
    const names = ["PI_CACHE_RETENTION", "PI_CACHE_OPTIMIZER_NO_OPENAI_CACHE_KEY", "PI_CACHE_OPTIMIZER_OPENAI_CACHE_KEY"];
    const savedEnv = Object.fromEntries(names.map((k) => [k, process.env[k]]));
    const keyOnWire = async (hook: Handler, m: Record<string, unknown>, retention: "long" | undefined) => {
      if (retention) process.env.PI_CACHE_RETENTION = retention; else delete process.env.PI_CACHE_RETENTION;
      const payload = await capturePayload(m);
      const wire = (hook({ payload }, context(m as unknown as PiModel)) ?? payload) as Record<string, unknown>;
      return wire.prompt_cache_key;
    };
    try {
      for (const k of names) delete process.env[k];
      process.env.PI_CODING_AGENT_DIR = tempAgentDir;
      const proxy = wireModel({ provider: "my-proxy", id: "gpt-x", api: "openai-completions", baseUrl: PROXY });
      const hook = await freshHook(tempAgentDir);
      const fallback = derivePromptCacheKey("policy-session");
      // Forced long: Pi sends its own key (the raw session id); without long the extension's fallback key is injected.
      assert.equal(await keyOnWire(hook, proxy, "long"), "sess-1");
      assert.equal(await keyOnWire(hook, proxy, undefined), fallback);

      // promptCacheKeyMode "enabled": Pi's key on both sides, nothing changes.
      const enabled = { ...proxy, compat: { promptCacheKeyMode: "enabled" } };
      assert.equal(await keyOnWire(hook, enabled, "long"), "sess-1");
      assert.equal(await keyOnWire(hook, enabled, undefined), "sess-1");

      // Fallback turned off: the key is dropped, not replaced.
      process.env.PI_CACHE_OPTIMIZER_NO_OPENAI_CACHE_KEY = "1";
      assert.equal(await keyOnWire(hook, proxy, undefined), undefined);
      delete process.env.PI_CACHE_OPTIMIZER_NO_OPENAI_CACHE_KEY;

      // Omit list: no key on either side.
      await writeFile(join(tempAgentDir, "pi-cache-optimizer-config.json"), JSON.stringify({ version: 2, footerMode: "total", promptCacheKey: { omit: ["my-proxy/gpt-x"] } }));
      const omitHook = await freshHook(tempAgentDir);
      assert.equal(await keyOnWire(omitHook, proxy, "long"), undefined);
      assert.equal(await keyOnWire(omitHook, proxy, undefined), undefined);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await rm(tempAgentDir, { recursive: true, force: true });
    }
  });

  test("any long-retention signal on the wire <=> the short-only decision forces long", async (t) => {
    const require = createRequire(join(process.cwd(), "package.json"));
    let version = "0.0.0";
    let piAiPackage: string;
    try { piAiPackage = require.resolve("@earendil-works/pi-ai/package.json"); } catch { piAiPackage = join(process.cwd(), "node_modules", "@earendil-works", "pi-ai", "package.json"); }
    try { version = (JSON.parse(readFileSync(piAiPackage, "utf8")) as { version: string }).version; } catch { /* not installed */ }
    const [major, minor] = version.split(".").map(Number);
    if (!(major > 1 || (major === 1 && minor >= 9))) return t.skip(`pi-ai ${version} predates the 1.9 behaviour this table pins`);

    const tempAgentDir = await mkdtemp(join(tmpdir(), "pi-cache-h1-e2e-"));
    const savedEnv = Object.fromEntries(["PI_CACHE_RETENTION", "AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"].map((k) => [k, process.env[k]]));
    try {
      process.env.PI_CODING_AGENT_DIR = tempAgentDir;
      await writeFile(join(tempAgentDir, "models.json"), JSON.stringify({
        providers: { "mj-proxy": { compat: {}, models: [{ id: "gpt-mj", compat: { supportsLongCacheRetention: false } }] } },
      }));
      Object.assign(process.env, { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "x", AWS_SECRET_ACCESS_KEY: "y" });
      const jiti = createJiti(join(process.cwd(), "tests", "request-policy.test.ts"), { interopDefault: false, moduleCache: false });
      const fresh = await jiti.import<typeof import("../index.ts")>(join(process.cwd(), "index.ts"));
      const sync = await jiti.import<typeof import("../src/retention-sync.ts")>(join(process.cwd(), "src", "retention-sync.ts"));
      fresh.__internals_for_tests.setRuntimeOptimizerEnabled(true);
      const handlers = new Map<string, Handler>();
      fresh.default({ on(name: string, handler: Handler) { handlers.set(name, handler); }, registerCommand() {} } as any);
      const hook = handlers.get("before_provider_request")!;
      const rows: string[] = [];
      for (const [label, m] of CASES) {
        // The optimizer's own long: forced, with no user-set baseline.
        process.env.PI_CACHE_RETENTION = "long";
        const payload = await capturePayload(m);
        const decision = sync.decideCacheRetentionForModel(m as any, undefined, true);
        assert.ok(payload, `${label}: pi-ai built no payload`);
        const wire = hook({ payload }, context(m as unknown as PiModel)) ?? payload;
        const signals = longSignals(wire);
        rows.push(`${label}: wire=[${signals.join(", ")}] decision=${decision.reason}`);
        assert.equal(signals.length > 0, decision.forceLong, rows.at(-1));
      }
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await rm(tempAgentDir, { recursive: true, force: true });
    }
  });
});
