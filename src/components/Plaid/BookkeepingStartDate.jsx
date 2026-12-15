import React, { useEffect, useState } from 'react';
import { CalendarDays, Check, Loader2 } from 'lucide-react';
import { apiUrl, safeFetch } from '../../utils/safeFetch';
import { invalidateModuleSnapshots } from '../../services/modules/moduleSessionCache.js';

export default function BookkeepingStartDate({ businessId, readOnly = false }) {
  const [state, setState] = useState({ businessId: null, date: '', loaded: false });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const ready = state.loaded && state.businessId === businessId;
  useEffect(() => {
    let cancelled = false;
    setEditing(false);
    setMessage('');
    if (!businessId) return;
    safeFetch(apiUrl('/api/bookkeeping/start-date'), { headers: { 'x-business-id': businessId }, cache: 'no-store' })
      .then(result => { if (!cancelled) setState({ businessId, date: result.bookkeeping_start_date || '', loaded: true }); })
      .catch(() => { if (!cancelled) setMessage('Could not load start date. Reopen Integrations to retry.'); });
    return () => { cancelled = true; };
  }, [businessId]);
  const save = async () => {
    if (readOnly || !draft || busy || !ready) return;
    if (state.date && draft < state.date && !window.confirm('Moving the start date earlier brings older transactions into Books Review. Continue?')) return;
    setBusy(true);
    setMessage('');
    try {
      const result = await safeFetch(apiUrl('/api/bookkeeping/start-date'), {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-business-id': businessId },
        body: JSON.stringify({ bookkeeping_start_date: draft }),
      });
      invalidateModuleSnapshots('financials', businessId);
      setState({ businessId, date: result.bookkeeping_start_date, loaded: true });
      setEditing(false);
      setMessage('Start date saved.');
    } catch { setMessage('Could not save start date. Please try again.'); }
    finally { setBusy(false); }
  };
  return <div data-admin-bookkeeping-start-date className="mt-4 rounded-xl border border-white/10 bg-white/[0.025] px-3 py-2.5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-2 text-xs">
        <CalendarDays size={15} className="text-emerald-300" />
        <span className="text-white/65">Manage transactions from</span>
        <span className="font-medium text-white/90">{ready ? state.date ? new Date(`${state.date}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : 'All available history' : 'Loading…'}</span>
      </div>
      {editing ? <form className="flex flex-wrap items-center gap-2" onSubmit={event => { event.preventDefault(); void save(); }}>
        <input aria-label="Bookkeeping start date" type="date" required value={draft} onChange={event => setDraft(event.target.value)} disabled={busy || readOnly} className="rounded-lg border border-white/15 bg-[#111713] px-2 py-1.5 text-xs text-white [color-scheme:dark]" />
        <button type="submit" disabled={busy || readOnly || !draft} className="inline-flex items-center gap-1 rounded-lg bg-emerald-400/15 px-3 py-1.5 text-xs font-medium text-emerald-200 disabled:opacity-50">{busy ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}Save</button>
        <button type="button" disabled={busy} onClick={() => setEditing(false)} className="text-xs text-white/55">Cancel</button>
      </form> : <button type="button" disabled={readOnly || !ready} onClick={() => { setDraft(state.date); setMessage(''); setEditing(true); }} className="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-white/85 hover:bg-white/5 disabled:opacity-40">{state.date ? 'Change date' : 'Set start date'}</button>}
    </div>
    <p className="mt-1.5 text-[11px] leading-relaxed text-white/45">Applies to all linked accounts. Earlier transactions stay out of active bookkeeping; QuickBooks reporting history is unaffected.</p>
    {message && <p role="status" className="mt-1 text-[11px] text-white/70">{message}</p>}
  </div>;
}
