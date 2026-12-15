/* global process */
import { supabase } from "../supabaseAdmin.js";
import { processTaxHistoryImports } from "./taxQboHistory.service.js";
let timer = null;
let inFlight = false;
// Provider imports have their own loop so a large company cannot stall Tax reviews.
export function startTaxHistoryImportWorker({ intervalMs = 60_000 } = {}) {
  if (timer || process.env.TAX_HISTORY_IMPORT_WORKER_ENABLED === "false") return timer;
  const run = async () => {
    if (inFlight) return;
    inFlight = true;
    try { await processTaxHistoryImports({ db: supabase }); }
    catch (error) { console.warn("[tax-history-worker] failed", error?.code || "import_failed"); }
    finally { inFlight = false; }
  };
  timer = setInterval(run, Math.max(5_000, intervalMs));
  timer.unref?.();
  void run();
  return timer;
}
export function stopTaxHistoryImportWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}
