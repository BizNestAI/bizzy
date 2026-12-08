import { Router } from 'express';
import { supabase } from '../services/supabaseAdmin.js';
import { requireAuth } from './gpt/middlewares/requireAuth.js';
import { createRateLimiter } from './_shared/rateLimit.js';
import { requestAccountClosure, processAccountClosure } from '../services/accountClosureService.js';
import { accountClosureProviders } from '../services/accountClosureProviders.js';
import { verifyAccountClosurePassword } from '../services/accountClosurePassword.js';

const router = Router();
router.post('/delete', requireAuth, createRateLimiter({ max: 5, windowMs: 15 * 60_000 }), async (req, res) => {
  if (req.get('x-bizzi-admin-view') || req.tenantContext?.mode === 'admin_view' || req.auth?.tenantMode === 'admin_view' || !req.auth?.userId) {
    return res.status(403).json({ error: 'Account deletion requires your own customer session.' });
  }
  try {
    const result = await requestAccountClosure({ userId: req.auth.userId,
      password: req.body?.password, confirmation: req.body?.confirmation, db: supabase,
      verifyPassword: verifyAccountClosurePassword,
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
