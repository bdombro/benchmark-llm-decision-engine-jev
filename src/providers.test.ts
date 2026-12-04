import { afterEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { LLM_PROMPT, TRIAL2_DECISION_POLICY, TRIAL3_PHISHING_POLICY, TRIAL3_SCAM_POLICY } from "./prompt";
import {
  createProviders,
  GeminiDecisionProvider,
  GeminiFlashLiteProvider,
  JevProvider,
  OpenAIDecisionsProvider,
  parseProviderAllowlist,
  readProviderConfiguration,
  requiredEnvVarsForProviders,
} from "./providers";
import { BASELINE_ID, PROVIDER_IDS, type Fixture } from "./types";

const fixture: Fixture = {
  id: "fixture-1",
  split: "calibration",
  label: "legitimate",
  labelBasis: "synthetic test",
  source: "test",
  family: "test",
  sender: "Test <test@example.test>",
  subject: "Hello",
  body: "Synthetic benign body.",
  recipientCount: 2,
  images: [],
  difficulty: "hard_negative",
};
const directory = import.meta.dir;
const baseOptions = { timeoutMs: 1000, price: zeroPrice() } as const;

afterEach(() => {
  delete process.env.GEMINI_API_KEY;
  delete process.env.JEV_API_KEY;
  delete process.env.OPENAI_API_KEY;
});

describe("provider REST contracts", () => {
  test.each([
    ["jev", JevProvider],
    ["openai-decisions", OpenAIDecisionsProvider],
    ["gemini-decision", GeminiDecisionProvider],
  ] as const)("Trial 2 %s uses one exact combined question", async (id, ProviderClass) => {
    let body: Record<string, any> | undefined;
    const provider = new ProviderClass(
      {
        ...baseOptions,
        variant: "trial2",
        fetch: async (_url, init) => {
          body = JSON.parse(String(init?.body));
          return id === "openai-decisions"
            ? Response.json({ model: "gpt-6-luna", answers: [{ type: "predicate", name: "phishing", probability: 0.4 }], usage: { input_tokens: 1, output_tokens: 0 } })
            : id === "gemini-decision"
              ? Response.json({ answers: { phishing: { type: "noul", noul: 0.4 } }, usage: { total_input_tokens: 1, total_output_tokens: 0, total_tokens: 1 } })
              : Response.json({ model: "jev-1.14.0", answers: { phishing: { type: "noul", noul: 0.4 } }, usage: { input_tokens: 1, output_tokens: 0 } });
        },
      },
      "synthetic-key",
    );
    await provider.classify(fixture, directory, "trial2");
    const questions = id === "openai-decisions" ? body?.questions : Object.values(body?.questions ?? {});
    expect(questions).toHaveLength(1);
    const question: any = id === "openai-decisions" ? questions[0] : questions[0];
    expect(question.instructions).toBe(TRIAL2_DECISION_POLICY);
  });

  test.each([
    ["jev", JevProvider],
    ["openai-decisions", OpenAIDecisionsProvider],
    ["gemini-decision", GeminiDecisionProvider],
  ] as const)("Trial 3 %s returns max and preserves both scores", async (id, ProviderClass) => {
    let body: Record<string, any> | undefined;
    const provider = new ProviderClass(
      {
        ...baseOptions,
        variant: "trial3",
        fetch: async (_url, init) => {
          body = JSON.parse(String(init?.body));
          if (id === "openai-decisions") {
            return Response.json({
              model: "gpt-6-luna",
              answers: [
                { type: "predicate", name: "phishing", probability: 0.36 },
                { type: "predicate", name: "scam", probability: 0.82 },
              ],
              usage: { input_tokens: 1, output_tokens: 0 },
            });
          }
          const answers = {
            phishing: { type: "noul", noul: 0.36 },
            scam: { type: "noul", noul: 0.82 },
          };
          return id === "gemini-decision"
            ? Response.json({ answers, usage: { total_input_tokens: 1, total_output_tokens: 0, total_tokens: 1 } })
            : Response.json({ model: "jev-1.14.0", answers, usage: { input_tokens: 1, output_tokens: 0 } });
        },
      },
      "synthetic-key",
    );
    const row = await provider.classify(fixture, directory, "trial3");
    expect(row.score).toBe(0.82);
    expect(row.metadata.subScores).toEqual({ phishing: 0.36, scam: 0.82 });
    const questions = id === "openai-decisions" ? body?.questions : Object.values(body?.questions ?? {});
    expect(questions).toHaveLength(2);
    const byName = new Map(
      (id === "openai-decisions" ? body?.questions : [
        { name: "phishing", ...body?.questions.phishing },
        { name: "scam", ...body?.questions.scam },
      ]).map((question: any) => [question.name, question.instructions]),
    );
    expect(byName.get("phishing")).toBe(TRIAL3_PHISHING_POLICY);
    expect(byName.get("scam")).toBe(TRIAL3_SCAM_POLICY);
  });

  test("variant runs refuse to instantiate Flash-Lite", () => {
    const configuration = readProviderConfiguration({
      GEMINI_API_KEY: "synthetic",
      JEV_API_KEY: "synthetic",
      OPENAI_API_KEY: "synthetic",
    });
    expect(() =>
      createProviders(
        { timeoutMs: baseOptions.timeoutMs, fetch: globalThis.fetch },
        configuration,
        [...PROVIDER_IDS],
        "trial2",
      ),
    ).toThrow(`Refusing to include ${BASELINE_ID}`);
  });

  test("Flash-Lite uses Gemini Developer API generateContent, x-goog-api-key, the LLM prompt, and thinking-inclusive cost", async () => {
    let capturedUrl = "";
    let captured: RequestInit | undefined;
    const provider = new GeminiFlashLiteProvider(
      {
        ...baseOptions,
        fetch: async (url, init) => {
          capturedUrl = String(url);
          captured = init;
          return Response.json({
            modelVersion: "gemini-3.5-flash-lite",
            candidates: [
              {
                content: {
                  parts: [
                    { thought: true, text: '{"phishing_risk":99}' },
                    { text: '{"phishing_risk":12,"signals":[],"explanation":"Benign."}' },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 100,
              candidatesTokenCount: 10,
              thoughtsTokenCount: 20,
              totalTokenCount: 130,
              promptTokensDetails: [{ modality: "TEXT", tokenCount: 100 }],
            },
          });
        },
      },
      "synthetic-gemini-key",
    );
    const row = await provider.classify(fixture, directory, "run-1");
    const expectedEndpoint =
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";
    expect(provider.id).toBe(BASELINE_ID);
    expect(provider.requestedModel).toBe("gemini-3.5-flash-lite");
    expect(provider.transport).toBe(expectedEndpoint);
    expect(capturedUrl).toBe(expectedEndpoint);
    expect(row.status).toBe("ok");
    expect(row.score).toBe(12);
    expect(row.usage?.reasoningTokens).toBe(20);
    expect(row.cost.usd).toBeCloseTo((100 * 0.3 + (10 + 20) * 2.5) / 1_000_000, 10);

    const headers = new Headers(captured?.headers);
    expect(headers.get("x-goog-api-key")).toBe("synthetic-gemini-key");
    expect(headers.has("authorization")).toBe(false);

    const body = JSON.parse(String(captured?.body));
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.responseSchema).not.toHaveProperty("$schema");
    expect(body.generationConfig.responseSchema.required).toEqual(["phishing_risk", "signals", "explanation"]);
    expect(body.systemInstruction.parts[0].text).toBe(LLM_PROMPT);
    const providerVisibleText = JSON.stringify(body.contents);
    expect(providerVisibleText).not.toContain("hard_negative");
    expect(providerVisibleText).not.toContain("legitimate");
  });

  test("Jev uses pinned native model and a Noul decision", async () => {
    const provider = new JevProvider(
      { ...baseOptions, fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.model).toBe("jev-1.14.0");
        expect(body.questions.phishing.type).toBe("noul");
        return Response.json({
          model: "jev-1.14.0",
          answers: { phishing: { type: "noul", noul: 0.21 } },
          usage: { input_tokens: 30, output_tokens: 2 },
        });
      } },
      "synthetic-key",
    );
    const row = await provider.classify(fixture, directory, "run-1");
    expect(row.status).toBe("ok");
    expect(row.score).toBe(0.21);
    expect(row.cost.usd).toBeCloseTo(30 * 0.042 / 1_000_000);
  });

  test("OpenAI uses /v1/decisions with a predicate, not Responses", async () => {
    const provider = new OpenAIDecisionsProvider(
      { ...baseOptions, fetch: async (url, init) => {
        expect(String(url)).toEndWith("/v1/decisions");
        const body = JSON.parse(String(init?.body));
        expect(body.model).toBe("gpt-6-luna");
        expect(body.questions[0].type).toBe("predicate");
        return Response.json({
          model: "gpt-6-luna",
          answers: [{ type: "predicate", name: "phishing", probability: 0.31 }],
          usage: { input_tokens: 40, output_tokens: 5, total_tokens: 45 },
        });
      } },
      "synthetic-key",
    );
    const row = await provider.classify(fixture, directory, "run-1");
    expect(row.status).toBe("ok");
    expect(row.score).toBe(0.31);
    expect(row.cost.usd).toBeCloseTo(40 * 0.1 / 1_000_000, 10);
  });

  test("Gemini uses the Decision 1 Developer endpoint with x-goog-api-key", async () => {
    const provider = new GeminiDecisionProvider(
      { ...baseOptions, fetch: async (url, init) => {
        expect(String(url)).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
        const headers = new Headers(init?.headers);
        expect(headers.get("x-goog-api-key")).toBe("synthetic-key");
        expect(headers.has("authorization")).toBe(false);
        const body = JSON.parse(String(init?.body));
        expect(body.model).toBe("gemini-decision-1");
        expect(body.questions.phishing.type).toBe("noul");
        return Response.json({
          answers: { phishing: { type: "noul", noul: 0.09, confidence: 0.91 } },
          usage: {
            total_input_tokens: 22,
            total_output_tokens: 0,
            total_tokens: 22,
            input_tokens_by_modality: [{ modality: "text", tokens: 22 }],
          },
        });
      } },
      "synthetic-key",
    );
    const row = await provider.classify(fixture, directory, "run-1");
    expect(row.status).toBe("ok");
    expect(row.score).toBe(0.09);
    expect(row.cost.usd).toBeCloseTo(22 * 0.1 / 1_000_000, 10);
  });

  test("three API keys configure all four providers without ADC", async () => {
    let calls = 0;
    const config = readProviderConfiguration({
      JEV_API_KEY: "jev-key",
      OPENAI_API_KEY: "openai-key",
    });
    const providers = createProviders(
      {
        timeoutMs: 1000,
        fetch: async () => {
          calls += 1;
          return new Response("unexpected", { status: 500 });
        },
      },
      config,
    );
    expect(providers.map((provider) => provider.id)).toEqual([
      BASELINE_ID,
      "jev",
      "openai-decisions",
      "gemini-decision",
    ]);
    const flashLiteRow = await providers[0]!.classify(fixture, directory, "run-1");
    const geminiDecisionRow = await providers[3]!.classify(fixture, directory, "run-1");
    expect(flashLiteRow.status).toBe("configuration");
    expect(geminiDecisionRow.status).toBe("configuration");
    expect(calls).toBe(0);
  });

  test("failures are saved and never converted to benign scores", async () => {
    const provider = new JevProvider(
      { ...baseOptions, fetch: async () => new Response("synthetic failure", { status: 503 }) },
      "synthetic-key",
    );
    const row = await provider.classify(fixture, directory, "run-1");
    expect(row.status).toBe("http");
    expect(row.score).toBeNull();
    expect(row.cost.kind).toBe("unavailable");
  });

  test.each([
    { phishing_risk: 101, signals: [], explanation: "test" },
    { phishing_risk: 10.1, signals: [], explanation: "test" },
    { phishing_risk: 71, signals: [1], explanation: "test" },
    { phishing_risk: 70, signals: [] },
  ])("rejects malformed Flash-Lite decisions: %o", async (result) => {
    const provider = new GeminiFlashLiteProvider(
      {
        ...baseOptions,
        fetch: async () =>
          Response.json({
            candidates: [{ content: { parts: [{ text: JSON.stringify(result) }] } }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
          }),
      },
      "synthetic-gemini-key",
    );
    const row = await provider.classify(fixture, directory, "run-1");
    expect([row.status, row.score]).toEqual(["response", null]);
  });

  test("missing credentials become configuration failures without a network call", async () => {
    let calls = 0;
    const provider = new JevProvider(
      { ...baseOptions, fetch: async () => {
        calls += 1;
        return new Response();
      } },
      null,
    );
    const row = await provider.classify(fixture, directory, "run-1");
    expect(row.status).toBe("configuration");
    expect(calls).toBe(0);
  });

  test("timeout aborts an overdue Flash-Lite request and records timeout status", async () => {
    let aborted = false;
    const provider = new GeminiFlashLiteProvider(
      {
        ...baseOptions,
        timeoutMs: 10,
        fetch: async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          }),
      },
      "synthetic-gemini-key",
    );
    const row = await provider.classify(fixture, directory, "run-1");
    expect(aborted).toBe(true);
    expect(row.status).toBe("timeout");
    expect(row.score).toBeNull();
    expect(row.cost.kind).toBe("unavailable");
  });

  test("parseProviderAllowlist defaults to all four and validates exact provider IDs", () => {
    expect(parseProviderAllowlist(undefined)).toEqual([...PROVIDER_IDS]);
    expect(parseProviderAllowlist("jev")).toEqual(["jev"]);
    expect(parseProviderAllowlist("openai-decisions, jev")).toEqual(["jev", "openai-decisions"]);
    expect(() => parseProviderAllowlist("")).toThrow("Invalid --providers");
    expect(() => parseProviderAllowlist("jev,")).toThrow("Invalid --providers");
    expect(() => parseProviderAllowlist("unknown-provider")).toThrow('Invalid provider ID "unknown-provider"');
  });

  test("requiredEnvVarsForProviders and createProviders scope keys to selected providers", () => {
    expect(requiredEnvVarsForProviders(["jev"])).toEqual(["JEV_API_KEY"]);
    expect(requiredEnvVarsForProviders(["gemini-flash-lite", "gemini-decision"])).toEqual(["GEMINI_API_KEY"]);
    expect(requiredEnvVarsForProviders(PROVIDER_IDS)).toEqual(["GEMINI_API_KEY", "JEV_API_KEY", "OPENAI_API_KEY"]);

    const selected = createProviders(
      { timeoutMs: 1000, fetch: async () => new Response() },
      readProviderConfiguration({ JEV_API_KEY: "jev-only-key" }),
      ["jev"],
    );
    expect(selected).toHaveLength(1);
    expect(selected[0]?.id).toBe("jev");
  });

  test("CLI run requires only keys for --providers selection and rejects unknown provider IDs", () => {
    const benchmarkDir = resolve(import.meta.dir, "..");
    const missingJevOnly = Bun.spawnSync(
      ["bun", "--no-env-file", "src/cli.ts", "run", "--fixtures", "src/fixture-smoke.json", "--providers", "jev"],
      { cwd: benchmarkDir, env: { ...process.env, JEV_API_KEY: "", OPENAI_API_KEY: "", GEMINI_API_KEY: "" } },
    );
    expect(missingJevOnly.exitCode).toBe(1);
    const jevErr = missingJevOnly.stderr.toString();
    expect(jevErr).toContain("missing JEV_API_KEY");
    expect(jevErr).not.toContain("OPENAI_API_KEY");
    expect(jevErr).not.toContain("GEMINI_API_KEY");

    const invalidProvider = Bun.spawnSync(
      ["bun", "--no-env-file", "src/cli.ts", "run", "--fixtures", "src/fixture-smoke.json", "--providers", "bogus"],
      { cwd: benchmarkDir, env: { ...process.env, JEV_API_KEY: "test" } },
    );
    expect(invalidProvider.exitCode).toBe(1);
    expect(invalidProvider.stderr.toString()).toContain('Invalid provider ID "bogus"');
  });
});

function zeroPrice() {
  return { inputUsdPerMillion: 0, outputUsdPerMillion: 0, asOf: "2026-12-03", source: "test", note: "test" };
}
