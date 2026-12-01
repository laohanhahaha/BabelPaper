/**
 * One model turn per call: streamed text and, optionally, native tool calls.
 *
 * Drivers never retry on their own; the harness is the single retry owner
 * and accounts every attempt.
 */

import type { ErrorCode, ModelReasoningEffort } from '@babelpaper/core';
import type { AssistantMessage, Message, Tool } from '@earendil-works/pi-ai';

export interface ModelCall {
  system: string;
  user: string;
  images?: Array<{ data: string; mimeType: string }>;
  /** A bounded tool conversation; absent for the existing translation path. */
  messages?: Message[];
  tools?: Tool[];
  maxOutputTokens: number;
  reasoningEffort?: ModelReasoningEffort;
  /** Per-request deadline, also bounded by the model profile's configured ceiling. */
  timeoutMs?: number;
  signal: AbortSignal;
  onText(delta: string): void;
}

export interface ModelError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
}

export interface ModelCallResult {
  stopReason: 'stop' | 'length' | 'error' | 'aborted';
  error?: ModelError;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  responseId?: string;
  assistant?: AssistantMessage;
}

export interface ModelDriver {
  readonly provider: string;
  readonly model: string;
  call(request: ModelCall): Promise<ModelCallResult>;
}

/** Maps a provider failure to an error code and retry decision. */
export function classifyError(message: string, status?: number): ModelError {
  const text = message.toLowerCase();
  const is = (re: RegExp) => re.test(text);
  if (status === 401 || status === 403 || is(/api[ _-]?key|authenticat|unauthori[sz]ed|permission|forbidden|not configured/)) {
    return { code: 'auth', message, retryable: false };
  }
  if (status === 402 || is(/insufficient[_ ]quota|quota|billing|credit balance|balance/)) {
    return { code: 'quota', message, retryable: false };
  }
  if (status === 429 || is(/rate.?limit|too many requests|overloaded/)) {
    return { code: 'rate_limit', message, retryable: true };
  }
  if (is(/content.?filter|safety|refus|content policy|blocked/)) {
    return { code: 'content_filter', message, retryable: false };
  }
  if ((status !== undefined && status >= 500) || is(/fetch failed|econn|etimedout|enotfound|socket|network|timed? ?out|terminated|net::err_|http2.*protocol.*error/)) {
    return { code: 'network', message, retryable: true };
  }
  if (status !== undefined && status >= 400) return { code: 'internal', message, retryable: false };
  return { code: 'internal', message, retryable: true };
}

/** Parses a Retry-After header (seconds or HTTP date). */
export function parseRetryAfter(value: string | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** No usable model right now (no key, bad endpoint); the document pauses until settings change. */
export class ModelUnavailableError extends Error {
  constructor(
    readonly code: 'auth' | 'quota' | 'internal',
    message: string,
  ) {
    super(message);
  }
}
