import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createHiggsfieldClient } from "@higgsfield/client/v2";

export const BASE_URL = "https://api.higgsfield.ai";
const TERMINAL = new Set(["completed", "failed", "nsfw", "canceled"]);
const SUBMIT_ATTEMPTS = 3;
const MAX_RETRY_WAIT_S = 30;

export interface Credentials { apiKey: string; apiSecret: string }
export interface RequestState { status: string; request_id: string; error?: string; expires_at?: string; [key: string]: unknown }
export interface SubmitOptions { idempotencyKey?: string; signal?: AbortSignal; webhookUrl?: string; expiresAfter?: number }

export class ApiError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfter?: number) {
    super(message);
    this.name = "ApiError";
  }
}

export function readCredentials(env: NodeJS.ProcessEnv = process.env): Credentials {
  const found = findCredentials(env);
  const clean = { apiKey: found.apiKey.trim(), apiSecret: found.apiSecret.trim() };
  // fetch quotes a malformed header, secret included, in its error message.
  if (!/^[\x21-\x7e]+$/.test(clean.apiKey + clean.apiSecret)) throw new ApiError("The Higgsfield API key or secret contains invalid characters.");
  return clean;
}

function findCredentials(env: NodeJS.ProcessEnv): Credentials {
  const combined = env.HF_CREDENTIALS || env.HF_KEY;
  if (combined) {
    const [apiKey, apiSecret, ...rest] = combined.split(":");
    if (!apiKey || !apiSecret || rest.length) throw new ApiError("HF_CREDENTIALS must look like KEY_ID:KEY_SECRET.");
    return { apiKey, apiSecret };
  }
  if (env.HF_API_KEY_ID && env.HF_API_KEY_SECRET) return { apiKey: env.HF_API_KEY_ID, apiSecret: env.HF_API_KEY_SECRET };
  if (env.HF_API_KEY && env.HF_API_SECRET) return { apiKey: env.HF_API_KEY, apiSecret: env.HF_API_SECRET };
  throw new ApiError(
    "No Higgsfield API credentials. Set HF_API_KEY_ID and HF_API_KEY_SECRET (or HF_CREDENTIALS=KEY_ID:KEY_SECRET). Create a key at https://console.higgsfield.ai.",
  );
}

/** Model IDs become URL paths on an authenticated host, so nothing but plain path segments may pass. */
export function assertModelId(id: string): void {
  if (!/^[a-z0-9][\w.-]*(\/[a-z0-9][\w.-]*)*$/i.test(id) || id.includes("..")) throw new ApiError(`"${id}" is not a valid model ID.`);
}

function describe(status: number, detail: unknown, correlationId?: string | null, retryAfter?: number): string {
  const text = detail === undefined || detail === "" ? "" : typeof detail === "string" ? detail : JSON.stringify(detail);
  const hint =
    status === 401 ? "Check the API key and secret."
    : status === 403 ? "The API balance is too low, or the key is disabled or expired (https://console.higgsfield.ai)."
    : status === 404 ? "The model or request does not exist for this account."
    : "";
  return [`Higgsfield API returned ${status}.`, text, hint, retryAfter && `Wait ${retryAfter} seconds before retrying.`, correlationId && `Correlation ID: ${correlationId}`].filter(Boolean).join(" ");
}

const retryAfterOf = (detail: unknown): number | undefined => {
  const seconds = (detail as { retry_after_seconds?: unknown } | undefined)?.retry_after_seconds;
  return typeof seconds === "number" ? seconds : undefined;
};

export class HiggsfieldApi {
  constructor(private readonly credentials: () => Credentials = readCredentials, readonly baseUrl = BASE_URL) {}

  /** Calls for everything the SDK's v2 client does not cover. */
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const { apiKey, apiSecret } = this.credentials();
    let response: Response;
    try {
      response = await fetch(this.baseUrl + path, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: { Authorization: `Key ${apiKey}:${apiSecret}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new ApiError(`Could not reach the Higgsfield API: ${(error as Error).message}`);
    }
    const text = await response.text();
    let data: any;
    try { data = text ? JSON.parse(text) : undefined; } catch { data = undefined; }
    if (!response.ok) {
      const retryAfter = Number(response.headers.get("retry-after")) || retryAfterOf(data?.detail);
      throw new ApiError(describe(response.status, data?.detail, response.headers.get("x-correlation-id"), retryAfter), response.status, retryAfter);
    }
    return data as T;
  }

  /**
   * Submits through the official SDK. Its own retries are off: they also repeat rejected requests and carry no
   * idempotency key, which could bill twice. Every attempt here reuses one key, so a retry can never create a second job.
   */
  async submit(model: string, input: Record<string, unknown>, options: SubmitOptions = {}): Promise<RequestState & { idempotency_key: string }> {
    assertModelId(model);
    const key = options.idempotencyKey ?? randomUUID();
    const client = createHiggsfieldClient({
      ...this.credentials(),
      baseURL: this.baseUrl,
      maxRetries: 0,
      timeout: 60_000,
      headers: { "Idempotency-Key": key, ...(options.expiresAfter && { "Hf-Expires-After": String(options.expiresAfter) }) },
    });
    let maybeAccepted = false;
    for (let attempt = 1; ; attempt++) {
      if (options.signal?.aborted) throw new ApiError("Canceled by the client.");
      try {
        const accepted = await client.subscribe(model, {
          input,
          withPolling: false,
          ...(options.webhookUrl && { webhook: { url: options.webhookUrl, secret: "" } }),
        });
        if (!accepted?.request_id) throw new ApiError(`Higgsfield accepted the call but returned no request_id. Idempotency key: ${key}`);
        return { ...accepted, idempotency_key: key };
      } catch (error) {
        if (error instanceof ApiError) throw error;
        const { name, statusCode, responseData, message } = error as { name: string; statusCode?: number; responseData?: any; message: string };
        // The SDK's AuthenticationError is the one HTTP error that carries no status.
        const status = name === "AuthenticationError" ? 401 : statusCode;
        const detail = responseData?.detail;
        const disabled = detail === "model_disabled";
        const ambiguous = !disabled && (status === undefined || status >= 500);
        // Sticky: a clear rejection says nothing about an earlier attempt whose response was lost.
        maybeAccepted ||= ambiguous;
        const wait = retryAfterOf(detail) ?? 2 ** (attempt - 1);
        if (attempt < SUBMIT_ATTEMPTS && (ambiguous || status === 429) && wait <= MAX_RETRY_WAIT_S) {
          await sleep(wait * 1000);
          continue;
        }
        const summary = status === undefined ? `Could not submit the request: ${message}` : describe(status, detail ?? (status === 401 || status === 403 ? "" : message), undefined, retryAfterOf(detail));
        throw new ApiError(
          maybeAccepted ? `${summary} It may still have been accepted. To retry without paying twice, repeat the same call and add idempotency_key "${key}".` : summary,
          status, wait,
        );
      }
    }
  }

  status(id: string) { return this.call<RequestState>("GET", `/requests/${encodeURIComponent(id)}/status`); }
  cancel(id: string) { return this.call<void>("POST", `/requests/${encodeURIComponent(id)}/cancel`); }
  deleteData(id: string) { return this.call<unknown>("DELETE", `/requests/${encodeURIComponent(id)}`); }
  estimate(model: string, input: unknown) { assertModelId(model); return this.call<{ usd?: string }>("POST", `/estimate/${model}`, input); }

  /** Polls until the request ends or the time is up, and returns the last known state either way. */
  async waitFor(id: string, seconds: number, onPoll?: (state: RequestState) => void, signal?: AbortSignal): Promise<RequestState> {
    this.credentials(); // Missing credentials are not a passing network problem.
    const deadline = Date.now() + seconds * 1000;
    let delay = 2000;
    let last: RequestState | undefined;
    for (;;) {
      try {
        last = await this.status(id);
        if (TERMINAL.has(last.status)) return last;
        onPoll?.(last);
      } catch (error) {
        const status = (error as ApiError).status;
        const transient = status === undefined || status >= 500 || status === 429;
        if (!transient || ((signal?.aborted || Date.now() >= deadline) && !last)) throw error;
      }
      const left = signal?.aborted ? 0 : deadline - Date.now();
      if (left <= 0) { if (last) return last; continue; }
      await sleep(Math.min(delay, left));
      delay = Math.min(delay * 1.5, 10_000);
    }
  }
}
