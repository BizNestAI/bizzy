import { supabase } from '../services/supabaseAdmin.js';
import { processAccountClosure } from '../services/accountClosureService.js';
import { accountClosureProviders } from '../services/accountClosureProviders.js';

export function startAccountClosureWorker() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const { data, error } = await supabase.from('account_closures').select('user_id').eq('state', 'closing').limit(25);
      if (error) throw error;
      for (const row of data || []) await processAccountClosure(row.user_id, { db: supabase, providers: accountClosureProviders });
    } catch { console.error('[account-closure] cleanup retry required'); }
    finally { running = false; }
  };
  const timer = setInterval(tick, 60_000);
  timer.unref();
  void tick();
  return timer;
}
