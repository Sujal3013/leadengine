import type { Config } from '../config.ts';

/**
 * timeout / network / rate_limit / server  -> worth retrying
 * client / auth                            -> a bug or a bad key; retrying changes nothing
 * uncertain                                -> a non-idempotent request may or may not have
 *                                             reached the provider. Retrying could pay twice
 *                                             (BetterContact says so explicitly), so we never do.
 */
export type ErrorKind = 'timeout' | 'network' | 'rate_limit' | 'server' | 'client' | 'auth' | 'uncertain';

export class SourceError extends Error {
  kind: ErrorKind;
  retryAfterMs: number | undefined;
  constructor(kind: ErrorKind, message: string, retryAfterMs?: number) {
    super(message);
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

const RETRYABLE: ReadonlySet<ErrorKind> = new Set(['timeout', 'network', 'rate_limit', 'server']);

/** Errors that should count against a provider's circuit breaker. */
export function isProviderTrouble(err: unknown): boolean {
  return err instanceof SourceError && RETRYABLE.has(err.kind);
}

/**
 * @param triesSoFar attempts already made, including the one that just failed
 */
export function decide(err: unknown, triesSoFar: number, cfg: Config): { retry: boolean; delayMs: number } {
  if (!(err instanceof SourceError) || !RETRYABLE.has(err.kind)) return { retry: false, delayMs: 0 };
  if (triesSoFar >= cfg.maxTries) return { retry: false, delayMs: 0 };
  const ladder = cfg.backoffMs[err.kind] ?? [60_000];
  const delayMs = err.retryAfterMs ?? ladder[Math.min(triesSoFar - 1, ladder.length - 1)];
  return { retry: true, delayMs };
}

// Errors where the connection never opened, so the request certainly was not sent.
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

export interface HttpInit extends RequestInit {
  timeoutMs?: number;
  /** false for calls that spend money when repeated (submitting an enrichment). */
  idempotent?: boolean;
}

/** fetch + JSON, with every failure turned into a SourceError the engine can act on. */
export async function http(
  url: string,
  init: HttpInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; body: any }> {
  const { timeoutMs = 30_000, idempotent = true, ...rest } = init;
  let res: Response;
  try {
    res = await fetchImpl(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e: any) {
    const code = e?.cause?.code ?? e?.code;
    if (NOT_SENT.has(code)) throw new SourceError('network', `${code} ${url}`);
    if (!idempotent) throw new SourceError('uncertain', `request may have been sent: ${e?.name ?? e} ${url}`);
    throw new SourceError(e?.name === 'TimeoutError' ? 'timeout' : 'network', `${e?.name ?? e} ${url}`);
  }
  const text = await res.text();
  let body: any = text;
  try { body = text ? JSON.parse(text) : null; } catch { /* keep raw text */ }

  if (res.status === 429) {
    const ra = Number(res.headers.get('retry-after'));
    throw new SourceError('rate_limit', `429 ${url}`, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined);
  }
  if (res.status >= 500) throw new SourceError('server', `${res.status} ${url}`);
  if (res.status === 401 || res.status === 403) throw new SourceError('auth', `${res.status} ${url}`);
  if (res.status >= 400) {
    const msg = typeof body === 'object' ? JSON.stringify(body).slice(0, 300) : String(body).slice(0, 300);
    throw new SourceError('client', `${res.status} ${url} ${msg}`);
  }
  return { status: res.status, body };
}
