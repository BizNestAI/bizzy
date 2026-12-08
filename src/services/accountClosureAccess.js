import { supabase } from './supabaseAdmin.js';

export async function assertAccountOpen(userId, db = supabase) {
  const { data, error } = await db.from('account_closures').select('user_id').eq('user_id', userId).maybeSingle();
  if (error) throw error; // Fail closed, including when the migration is missing.
  if (data) throw Object.assign(new Error('account_closed'), { status: 403 });
}

export async function assertBusinessOpen(businessId, db = supabase) {
  const { data, error } = await db.from('business_profiles').select('account_closed_at').eq('id', businessId).maybeSingle();
  if (error) throw error;
  if (!data || data.account_closed_at) throw Object.assign(new Error('account_closed'), { status: 403 });
}
