/* global process */
import { createClient } from '@supabase/supabase-js';

// Server-only: never sign in on the shared admin client, since doing so replaces
// its authorization with the customer's session.
export async function verifyAccountClosurePassword(email, password, userId, {
  env = process.env, clientFactory = createClient,
} = {}) {
  const url = env.SUPABASE_URL || env.VITE_SUPABASE_URL;
  const key = env.SUPABASE_ANON_KEY || env.VITE_SUPABASE_ANON_KEY
    || env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error('password_verification_unavailable');
  const client = clientFactory(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) return false;
  const matches = data.user?.id === userId;
  // Revoke the temporary verification session, including identity mismatch.
  const { error: signOutError } = await client.auth.signOut({ scope: 'local' });
  if (signOutError) throw new Error('password_verification_cleanup_failed');
  return matches;
}
