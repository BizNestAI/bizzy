import { Router } from 'express';
import { supabase } from '../../../services/supabaseAdmin.js';
import { requireAuth } from '../../gpt/middlewares/requireAuth.js';
import { ensureBusinessId } from './_bookkeepingRouteUtils.js';
import { getBookkeepingStartDate } from '../../../services/bookkeeping/bookkeepingScope.js';

export function validBookkeepingDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function createStartDateHandler({ db = supabase } = {}) {
  return async (req, res) => {
    const businessId = ensureBusinessId(req, res);
    if (!businessId) return;
    res.set('Cache-Control', 'no-store');
    try {
      if (req.method === 'GET') return res.json({ ok: true, bookkeeping_start_date: await getBookkeepingStartDate(db, businessId) });
      const date = req.body?.bookkeeping_start_date;
      if (!validBookkeepingDate(date)) return res.status(400).json({ ok: false, error: 'invalid_bookkeeping_start_date' });
      const { data, error } = await db.from('business_profiles').update({ bookkeeping_start_date: date })
        .eq('id', businessId).select('bookkeeping_start_date').single();
      if (error) throw error;
      return res.json({ ok: true, ...data });
    } catch {
      return res.status(503).json({ ok: false, error: 'bookkeeping_start_date_unavailable' });
    }
  };
}
const router = Router();
router.get('/start-date', requireAuth, createStartDateHandler());
router.put('/start-date', requireAuth, createStartDateHandler());
export default router;
