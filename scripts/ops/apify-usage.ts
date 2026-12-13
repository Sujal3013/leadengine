// This month's Apify spend against the account's monthly limit.
//   node scripts/ops/apify-usage.ts
// Exit code 2 when the limit is reached and 1 when it cannot be read, so scripts/ops/daily.sh
// skips the paid runs instead of letting every query fail (3 Nov 2026: $20.28 of $19).
try { process.loadEnvFile('.env'); } catch { /* env vars only */ }
let r: any;
try {
  r = await fetch('https://api.apify.com/v2/users/me/limits', { headers: { authorization: `Bearer ${process.env.APIFY_TOKEN}` }, signal: AbortSignal.timeout(30_000) }).then((x) => x.json());
} catch (e: any) {
  r = { error: { message: String(e?.message ?? e) } };
}
const used = Number(r?.data?.current?.monthlyUsageUsd);
const max = Number(r?.data?.limits?.maxMonthlyUsageUsd);
if (!Number.isFinite(used) || !Number.isFinite(max)) {
  console.log(`apify: usage could not be read (${String(r?.error?.message ?? JSON.stringify(r)).slice(0, 160)})`);
  process.exitCode = 1;
} else {
  // Less than a few cents left is as good as nothing: a run would fail on its first search
  // ($4.998 of $5 read as "not reached" on 12 Dec 2026). The cycle's end says when it resets.
  const reached = max - used < Number(process.env.APIFY_MIN_LEFT_USD ?? 0.05);
  const resets = String(r?.data?.monthlyUsageCycle?.endAt ?? '').slice(0, 10);
  console.log(`apify: $${used.toFixed(2)} used of $${max} this month, $${Math.max(0, max - used).toFixed(2)} left${reached ? ` (LIMIT REACHED: runs will not start${resets ? `; resets after ${resets}` : ''})` : ''}`);
  if (reached) process.exitCode = 2;
}
