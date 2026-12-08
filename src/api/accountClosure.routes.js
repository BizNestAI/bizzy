/* global process */
import { Router } from 'express';
import { createClient } from '@supabase/supabase-js';
import { supabase } from '../services/supabaseAdmin.js';
import { requireAuth } from './gpt/middlewares/requireAuth.js';
import { createRateLimiter } from './_shared/rateLimit.js';
import { requestAccountClosure, processAccountClosure } from '../services/accountClosureService.js';
import { accountClosureProviders } from '../services/accountClosureProviders.js';

const router = Router();
router.post('/delete', requireAuth, createRateLimiter({ max: 5, windowMs: 15 * 60_000 }), async (req, res) => {
  if (req.get('x-bizzi-admin-view') || req.tenantContext?.mode === 'admin_view' || req.auth?.tenantMode === 'admin_view' || !req.auth?.userId) {
    return res.status(403).json({ error: 'Account deletion requires your own customer session.' });
  }
  try {
    const result = await requestAccountClosure({ userId: req.auth.userId,
      password: req.body?.password, confirmation: req.body?.confirmation, db: supabase,
      verifyPassword: async (email, password, userId) => {
        const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
        if (!anonKey) throw new Error('password_verification_unavailable');
        const client = createClient(process.env.SUPABASE_URL, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
        const { data, error } = await client.auth.signInWithPassword({ email, password });
        if (error || data.user?.id !== userId) return false;
        // The password check must not leave another refreshable session behind.
        await client.auth.signOut({ scope: 'local' });
        return true;
      },
    });
    res.status(202).json(result);
    // Do not keep the browser waiting for external providers. A durable worker
    // takes over if this process exits before completion.
    void processAccountClosure(req.auth.userId, { db: supabase, providers: accountClosureProviders })
      .catch(() => console.error('[account-closure] cleanup retry required'));
  } catch (error) {
    return res.status(error.status || 503).json({ error: error.status ? error.message : 'Account deletion could not start. Please try again.' });
  }
});
export default router;
