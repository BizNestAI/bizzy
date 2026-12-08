import React, { useId, useState } from 'react';
import { safeFetch } from '../../utils/safeFetch.js';
import { logout } from '../../services/authService.js';

export default function DeleteAccount() {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const confirmationHelpId = useId();
  const requirementsId = useId();
  const confirmationMismatch = confirmation.length > 0 && confirmation !== 'DELETE';
  const requirements = !password
    ? 'Enter your current password and type the word DELETE below to enable account deletion.'
    : confirmation !== 'DELETE'
      ? 'Type the word DELETE in the confirmation field to enable account deletion.'
      : '';
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (!password || confirmation !== 'DELETE') {
      setError(requirements);
      return;
    }
    setBusy(true); setError('');
    try {
      await safeFetch('/api/account/delete', { method: 'POST', body: { password, confirmation } });
      setPassword('');
      // Cleanup can continue server-side, including after all sessions are revoked.
      try { await logout(); } finally { window.location.replace('/login?account_deleted=1'); }
    } catch (err) {
      setError(err?.body?.error || 'Account deletion could not start. Check your password and try again.');
      setBusy(false);
    }
  }
  return <div className="mt-5 border-t border-white/[0.07] pt-4">
    <h3 className="text-sm font-semibold text-white/85">Delete account</h3>
    <p className="mt-1 text-xs text-white/60">Close your Bizzi account and remove login access.</p>
    {!open ? <button type="button" className="mt-3 rounded-xl border border-red-400/30 px-4 py-2 text-sm text-red-200" onClick={() => setOpen(true)}>Delete account</button> :
      <form onSubmit={submit} className="mt-4 space-y-4" aria-label="Delete account confirmation">
        <p className="text-sm text-white/70">This permanently removes your login access and signs you out of all devices. Your owned businesses will leave Monthly Review, syncing and scheduled posting will stop, subscriptions will be canceled immediately, and Plaid and QuickBooks will disconnect. Transactions already posted in QuickBooks stay intact.</p>
        <p className="text-sm text-white/70">Historical app data will be retained for now. Registering again with this email creates a fresh account and does not restore your old data. If a provider is temporarily unavailable, disconnection and cancellation will continue automatically.</p>
        <label className="block text-sm text-white/80">Current password
          <input type="password" autoComplete="current-password" required value={password} disabled={busy} onChange={e => setPassword(e.target.value)} className="mt-2 block w-full rounded-xl border border-white/20 bg-transparent p-3" />
        </label>
        <label className="block text-sm text-white/80">To confirm, type the word <strong>DELETE</strong>
          <input type="text" name="account_deletion_confirmation" autoComplete="off" spellCheck={false} placeholder="DELETE" required pattern="DELETE" aria-describedby={confirmationHelpId} aria-invalid={confirmationMismatch} value={confirmation} disabled={busy} onChange={e => { setConfirmation(e.target.value); setError(''); }} className={`mt-2 block w-full rounded-xl border bg-transparent p-3 ${confirmationMismatch ? 'border-red-400/60' : 'border-white/20'}`} />
        </label>
        <p id={confirmationHelpId} className={`text-sm ${confirmationMismatch ? 'text-red-200' : 'text-white/60'}`}>
          {confirmationMismatch ? 'The confirmation must be exactly DELETE in capital letters. Enter your password only in the Current password field.' : 'Enter DELETE in capital letters here. This field is not a second password entry.'}
        </p>
        {error && <p role="alert" className="text-sm text-red-200">{error}</p>}
        <p id={requirementsId} role="status" aria-live="polite" className="text-sm text-white/60">{busy ? 'Closing your account…' : requirements}</p>
        <div className="flex gap-3">
          <button type="submit" aria-describedby={requirementsId} disabled={busy || confirmation !== 'DELETE' || !password} className="rounded-xl border border-red-400/40 bg-red-500/10 px-4 py-2 text-sm text-red-200 disabled:cursor-not-allowed disabled:opacity-50">{busy ? 'Closing account…' : 'Permanently delete account'}</button>
          <button type="button" disabled={busy} onClick={() => { setOpen(false); setPassword(''); setConfirmation(''); setError(''); }} className="text-sm text-white/70">Cancel</button>
        </div>
      </form>}
  </div>;
}
