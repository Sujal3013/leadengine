// This month's Apify spend against the account's monthly limit (scripts/ops/apify-usage.ts, and
// the run summary, scripts/ops/run-summary.ts).

export type ApifyUsage =
  | { ok: true; used: number; max: number; left: number; reached: boolean; resets: string }
  | { ok: false; error: string };

/**
 * Less than `minLeft` dollars left counts as reached: a run would fail on its first search
 * ($4.998 of $5 read as "not reached" on 12 Dec 2026). `resets` is the cycle's end (YYYY-MM-DD).
 */
export async function readApifyUsage(token: string | undefined, minLeft = Number(process.env.APIFY_MIN_LEFT_USD ?? 0.05), fetchImpl: typeof fetch = fetch): Promise<ApifyUsage> {
  let r: any;
  try {
    r = await fetchImpl('https://api.apify.com/v2/users/me/limits', { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) }).then((x) => x.json());
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) };
  }
  const used = Number(r?.data?.current?.monthlyUsageUsd);
  const max = Number(r?.data?.limits?.maxMonthlyUsageUsd);
  if (!Number.isFinite(used) || !Number.isFinite(max)) return { ok: false, error: String(r?.error?.message ?? JSON.stringify(r)).slice(0, 160) };
  return { ok: true, used, max, left: Math.max(0, max - used), reached: max - used < minLeft, resets: String(r?.data?.monthlyUsageCycle?.endAt ?? '').slice(0, 10) };
}
