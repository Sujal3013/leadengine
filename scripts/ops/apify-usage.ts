// This month's Apify spend against the account's monthly limit.
//   node scripts/ops/apify-usage.ts
// Exit code 2 when the limit is reached and 1 when it cannot be read, so scripts/ops/daily.sh
// skips the paid runs instead of letting every query fail (3 Nov 2026: $20.28 of $19).
import { readApifyUsage } from '../../src/shared/apify-usage.ts';

try { process.loadEnvFile('.env'); } catch { /* env vars only */ }
const u = await readApifyUsage(process.env.APIFY_TOKEN);
if (!u.ok) {
  console.log(`apify: usage could not be read (${u.error})`);
  process.exitCode = 1;
} else {
  console.log(`apify: $${u.used.toFixed(2)} used of $${u.max} this month, $${u.left.toFixed(2)} left${u.reached ? ` (LIMIT REACHED: runs will not start${u.resets ? `; resets after ${u.resets}` : ''})` : ''}`);
  if (u.reached) process.exitCode = 2;
}
