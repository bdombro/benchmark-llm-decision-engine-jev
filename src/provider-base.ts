import { readFile, realpath } from "node:fs/promises";
import { resolve, relative, sep, extname } from "node:path";
import { performance } from "node:perf_hooks";
import { emailText } from "./prompt";
import {
  BASELINE_ID,
  Provider,
  type DecisionCost,
  type FailureKind,
  type Fixture,
  type PriceMetadata,
  type PromptVariant,
  type ProviderDecision,
  type ProviderId,
  type ProviderUsage,
  type ResultRow,
} from "./types";

/** A network function injectable by focused tests without changing the runtime transport. */
export type FetchFunction = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Runtime dependencies owned by the base class and shared by all four contenders. */
export interface ProviderBaseOptions {
  /** Timeout in milliseconds for one end-to-end provider attempt. */
  timeoutMs: number;
  /** Fetch implementation; production uses global `fetch`, tests use synthetic responses. */
  fetch: FetchFunction;
  /** Dated public token rate used after usage is parsed. */
  price: PriceMetadata;
  /** Prompt/request variant (defaults to `trial1`). */
  variant?: PromptVariant;
}

/** One sanitized local image after reading its bytes for an eligible request. */
export interface LoadedImage {
  /** Original fixture-relative path retained for non-content diagnostics. */
  path: string;
  /** Provider-supported MIME type. */
  mimeType: string;
  /** Raw bytes read once from the local snapshot. */
  bytes: Uint8Array;
}

/** Provider-visible state assembled by the common base from sanitized fixture fields. */
export interface PreparedInput {
  /** Email metadata and body framing shared by every contender. */
  text: string;
  /** Local image snapshots, at most ten. */
  images: LoadedImage[];
}

/** A provider failure with a stable report category and sanitized message. */
export class ProviderAttemptError extends Error {
  /** Stable classification for coverage and headline exclusion. */
  readonly kind: FailureKind;

  /**
   * @param kind Stable failure classification.
   * @param message Sanitized failure detail that never includes request content.
   * @param options Standard error cause retained for local diagnosis.
   */
  constructor(kind: FailureKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProviderAttemptError";
    this.kind = kind;
  }
}

const EMPTY_USAGE: ProviderUsage = {
  inputTokens: null,
  outputTokens: null,
  reasoningTokens: null,
  totalTokens: null,
  inputTokensByModality: {},
};

const snapshotTypes: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".bmp": "image/bmp", ".webp": "image/webp",
};

/**
 * Shared one-attempt lifecycle for all contenders: prepare evidence, call once, parse, estimate, and persist failures.
 * Subclasses own only their official request and response formats.
 */
export abstract class AbstractProvider extends Provider {
  /** Stable provider identifier stored in each row. */
  public abstract override readonly id: ProviderId;
  /** Exact pinned model sent in provider requests. */
  public abstract override readonly requestedModel: string;
  /** Official endpoint or supported transport description. */
  public abstract override readonly transport: string;

  /** Timeout applied to the single provider request. */
  protected readonly timeoutMs: number;
  /** Network transport shared by request execution and synthetic tests. */
  protected readonly fetchImpl: FetchFunction;
  /** Dated price metadata used for the saved estimate. */
  protected readonly price: PriceMetadata;
  /** Prompt/request variant for this provider instance. */
  protected readonly variant: PromptVariant;
  /** Monotonic elapsed-time source used for comparable latency. */
  protected readonly now: () => number;

  /**
   * @param options Shared timeout, transport, and pricing dependencies.
   * @param now Injectable monotonic clock; tests can assert elapsed timing deterministically.
   */
  protected constructor(options: ProviderBaseOptions, now: () => number = () => performance.now()) {
    super();
    this.timeoutMs = options.timeoutMs;
    this.fetchImpl = options.fetch;
    this.price = options.price;
    this.variant = options.variant ?? "trial1";
    this.now = now;
  }

  /**
   * Sends one provider request for one fixture and returns a native typed decision.
   * Implementations must neither retry nor fetch URLs contained in fixture content.
   * @param input Prepared provider-visible sanitized text and local images.
   * @param signal Abort signal owned by the base timeout.
   * @returns Native score, model, usage, and harmless response metadata.
   */
  protected abstract decide(input: PreparedInput, signal: AbortSignal): Promise<ProviderDecision>;

  /**
   * Makes one attempt and converts every outcome into the reusable row schema.
   * @param fixture Sanitized labeled fixture; label and provenance are excluded from `PreparedInput`.
   * @param fixtureDirectory Base directory for resolving local snapshots.
   * @param runId Identifier shared by the current run.
   * @returns Exactly one success or failure row for this provider/fixture pair.
   */
  public override async classify(fixture: Fixture, fixtureDirectory: string, runId: string): Promise<ResultRow> {
    const startedAt = new Date().toISOString();
    const start = this.now();
    const controller = new AbortController();
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      controller.abort();
      deadline.reject(new ProviderAttemptError("timeout", `Provider attempt exceeded ${this.timeoutMs} ms.`));
    }, this.timeoutMs);

    try {
      const decision = await Promise.race([
        this.prepareInput(fixture, fixtureDirectory).then((prepared) => this.decide(prepared, controller.signal)),
        deadline.promise,
      ]);
      this.assertDecision(decision);
      return {
        key: `${fixture.id}/${this.id}`,
        runId,
        startedAt,
        fixtureId: fixture.id,
        split: fixture.split,
        label: fixture.label,
        difficulty: fixture.difficulty ?? null,
        provider: this.id,
        model: decision.model,
        status: "ok",
        score: decision.score,
        categories: decision.categories,
        elapsedMs: this.elapsed(start),
        usage: decision.usage,
        cost: this.estimateCost(decision.usage),
        error: null,
        metadata: decision.metadata,
      };
    } catch (cause) {
      const error = this.classifyError(cause);
      return {
        key: `${fixture.id}/${this.id}`,
        runId,
        startedAt,
        fixtureId: fixture.id,
        split: fixture.split,
        label: fixture.label,
        difficulty: fixture.difficulty ?? null,
        provider: this.id,
        model: this.requestedModel,
        status: error.kind,
        score: null,
        categories: [],
        elapsedMs: this.elapsed(start),
        usage: null,
        cost: this.unavailableCost(error.message),
        error: error.message,
        metadata: {},
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Reads provider-visible evidence while rejecting URLs, absolute paths, and path traversal.
   * @param fixture Sanitized fixture.
   * @param fixtureDirectory Directory containing the fixture manifest.
   * @returns Email text plus local image bytes; at most ten images.
   */
  protected async prepareInput(fixture: Fixture, fixtureDirectory: string): Promise<PreparedInput> {
    if (fixture.images.length > 10) {
      throw new ProviderAttemptError("response", "Fixture has more than the 10-image limit.");
    }
    const base = await realpath(fixtureDirectory);
    const images = await Promise.all(
      fixture.images.map(async (image) => {
        if (
          image.path.startsWith("/") ||
          image.path.startsWith("~") ||
          image.path.includes("://") ||
          image.path.split(/[\\/]/).includes("..")
        ) {
          throw new ProviderAttemptError(
            "unsupported_image",
            `Fixture image path must be a local relative path: ${image.path}`,
          );
        }
        const path = await realpath(resolve(base, image.path));
        const pathRelativeToBase = relative(base, path);
        if (pathRelativeToBase.startsWith(`..${sep}`) || pathRelativeToBase === "..") {
          throw new ProviderAttemptError("unsupported_image", `Fixture image escapes its fixture directory: ${image.path}`);
        }
        if (snapshotTypes[extname(path).toLowerCase()] !== image.mimeType) {
          throw new ProviderAttemptError("unsupported_image", "Snapshot extension must match a supported image MIME type.");
        }
        return {
          path: image.path,
          mimeType: image.mimeType,
          bytes: new Uint8Array(await readFile(path)),
        };
      }),
    );
    return { text: emailText(fixture), images };
  }

  /**
   * Executes one JSON HTTP exchange without retries.
   * @param endpoint Official provider endpoint.
   * @param init Headers and body for the request.
   * @param signal Timeout signal owned by `classify`.
   * @returns Parsed JSON after checking the HTTP status.
   */
  protected async requestJson(
    endpoint: string,
    init: Omit<RequestInit, "signal">,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    const response = await this.fetchImpl(endpoint, { ...init, signal, redirect: "error" });
    if (!response.ok) {
      const requestId = response.headers.get("x-request-id") ?? response.headers.get("x-goog-request-id");
      throw new ProviderAttemptError(
        "http",
        `${response.status} ${response.statusText || "provider error"}${
          requestId ? ` (request ${requestId.slice(0, 200)})` : ""
        }`,
      );
    }
    const parsed: unknown = await response.json();
    if (!isRecord(parsed)) {
      throw new ProviderAttemptError("response", "Provider returned a non-object JSON response.");
    }
    return parsed;
  }

  /**
   * Returns a standard no-cost unknown-use result, used when an API omits optional counters.
   * @returns Usage fields with all unknown counts set to null.
   */
  protected emptyUsage(): ProviderUsage {
    return { ...EMPTY_USAGE, inputTokensByModality: {} };
  }

  private assertDecision(decision: ProviderDecision): void {
    const baseline = this.id === BASELINE_ID;
    if (!Number.isFinite(decision.score) || decision.score < 0 || decision.score > (baseline ? 100 : 1) ||
        (baseline && !Number.isInteger(decision.score))) {
      throw new ProviderAttemptError("response", "Provider score is outside the expected native scale.");
    }
  }

  private estimateCost(usage: ProviderUsage): DecisionCost {
    if (usage.inputTokens === null || usage.outputTokens === null) {
      return this.unavailableCost("Provider response omitted token counts required for a public-rate estimate.");
    }
    const output = usage.outputTokens + (this.id === BASELINE_ID ? usage.reasoningTokens ?? 0 : 0);
    const usd =
      (usage.inputTokens * this.price.inputUsdPerMillion) / 1_000_000 +
      (output * this.price.outputUsdPerMillion) / 1_000_000;
    return { kind: "estimated", usd, price: this.price, reason: null };
  }

  private unavailableCost(reason: string): DecisionCost {
    return { kind: "unavailable", usd: null, price: this.price, reason };
  }

  private classifyError(cause: unknown): ProviderAttemptError {
    if (cause instanceof ProviderAttemptError) return cause;
    if (cause instanceof DOMException && cause.name === "AbortError") {
      return new ProviderAttemptError("timeout", `Provider attempt exceeded ${this.timeoutMs} ms.`);
    }
    // SDK and parser errors can quote credentials or email content. Keep those out of saved rows.
    return new ProviderAttemptError("response", "Could not authenticate, read input, or parse a provider response.");
  }

  private elapsed(start: number): number {
    return Math.max(0, Math.round((this.now() - start) * 100) / 100);
  }
}

/**
 * Type guard for provider JSON objects.
 * @param value Unknown parsed JSON.
 * @returns Whether the value is a non-array object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Requires a finite numeric field from a provider response.
 * @param value Parsed field.
 * @param path Provider response path used in the error.
 * @returns The finite number.
 */
export function requireNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ProviderAttemptError("response", `Provider response is missing numeric ${path}.`);
  }
  return value;
}

/**
 * Requires an object field from a provider response.
 * @param value Parsed field.
 * @param path Provider response path used in the error.
 * @returns The object narrowed to a record.
 */
export function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ProviderAttemptError("response", `Provider response is missing object ${path}.`);
  }
  return value;
}

/** Date the provider prices in this benchmark were verified. */
export const PRICE_DATE = "2026-12-03";

/**
 * Builds placeholder pricing metadata when a concrete subclass supplies its own rate table.
 * @param source Official provider pricing URL.
 * @returns Zeroed placeholder rate metadata.
 */
export function placeholderPrice(source: string): PriceMetadata {
  return { inputUsdPerMillion: 0, outputUsdPerMillion: 0, asOf: PRICE_DATE, source, note: "" };
}

/**
 * Encodes local snapshot bytes for JSON transport.
 * @param bytes Sanitized image bytes.
 * @returns Base64 representation.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/**
 * Ensures a fixture image matches one of the provider's documented MIME types.
 * @param image Loaded local image snapshot.
 * @param accepted Provider-supported MIME types.
 */
export function assertMime(image: LoadedImage, accepted: readonly string[]): void {
  if (!accepted.includes(image.mimeType)) {
    throw new ProviderAttemptError(
      "unsupported_image",
      `${image.mimeType} is not supported for ${image.path}`,
    );
  }
}
