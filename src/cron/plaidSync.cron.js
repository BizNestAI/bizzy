/* global process */
import { supabase } from "../services/supabaseAdmin.js";
import { isPlaidItemEligibleForScheduledSync, runPlaidSyncForItemForBusiness } from "../services/plaid/plaidSyncService.js";
import { runReconciliationOnceForBusiness } from "./reconciliation.cron.js";
import { isPlaidSyncDue } from "../services/plaid/plaidSyncSchedule.js";
import { filterEntitledBusinessIds } from "../services/billing/entitledBusinesses.js";

const CRON_DISABLED = String(process.env.DISABLE_PLAID_SYNC_CRON || "").toLowerCase() === "true";
const CRON_INTERVAL_MINUTES = Number(process.env.PLAID_SYNC_CRON_INTERVAL_MINUTES || 15);
const SYNC_HOUR = Number(process.env.PLAID_SYNC_HOUR_LOCAL || 5);
const STALE_HOURS = Number(process.env.PLAID_SYNC_STALE_HOURS || 20);
const MAX_ITEMS_PER_TICK = Number(process.env.PLAID_SYNC_MAX_ITEMS || 25);

function shouldSyncNow(timezone, lastSyncAt) {
  return isPlaidSyncDue({ timezone, lastSyncAt, syncHour: SYNC_HOUR, staleHours: STALE_HOURS });
}

export function startPlaidDailySyncCron() {
  if (CRON_DISABLED) {
    console.info("[plaid-sync-cron] disabled via env");
    return;
  }
  const intervalMs = Math.max(1, CRON_INTERVAL_MINUTES) * 60 * 1000;
  console.info("[plaid-sync-cron] started, interval mins:", CRON_INTERVAL_MINUTES, "hour:", SYNC_HOUR);
  let running = false;
  const runTick = async () => {
    if (running) return;
    running = true;
    try { await tick(); }
    catch (err) { console.error("[plaid-sync-cron] tick failed", err?.message || err); }
    finally { running = false; }
  };
  // Recover overdue work immediately after a restart, then use normal polling.
  void runTick();
  setInterval(runTick, intervalMs);
}

async function tick() {
  const { data: items, error } = await supabase
    .from("plaid_items")
    .select("id,business_id,plaid_item_id,status,last_sync_at,metadata,is_active")
    .eq("is_active", true)
    .in("status", ["connected", "active"]);
  if (error) {
    console.error("[plaid-sync-cron] failed to fetch items", error?.message || error);
    return;
  }
  if (!items || !items.length) return;

  const entitledBusinessIds = new Set(await filterEntitledBusinessIds(items.map((item) => item.business_id)));

  let processed = 0;
  for (const item of items) {
    if (!isPlaidItemEligibleForScheduledSync(item)) continue;
    if (!entitledBusinessIds.has(item.business_id)) continue;
    if (processed >= MAX_ITEMS_PER_TICK) break;
    const tz = item.metadata?.timezone || item.metadata?.profile?.timezone || null;
    if (!shouldSyncNow(tz, item.last_sync_at)) continue;
    processed += 1;
    try {
      const res = await runPlaidSyncForItemForBusiness(item.business_id, item.plaid_item_id, { force: false });
      runReconciliationOnceForBusiness(item.business_id, {
        force: true,
        preferQboBalance: false,
      }).catch(() => {});
      if (process.env.NODE_ENV !== "production") {
        console.info("[plaid-sync-cron] synced business", item.business_id, res);
      }
      await new Promise((r) => setTimeout(r, 250));
    } catch (err) {
      console.warn("[plaid-sync-cron] sync failed", item.business_id, err?.message || err);
    }
  }
}
