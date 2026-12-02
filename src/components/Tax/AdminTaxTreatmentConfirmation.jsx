import React, { useEffect, useState } from 'react';
import { safeFetch } from '../../utils/safeFetch.js';

export default function AdminTaxTreatmentConfirmation({ transactionId, taxYear, onClose, onSaved }) {
  const [preview, setPreview] = useState(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [revision, setRevision] = useState(0);
  const path = `/api/tax/classifications/${encodeURIComponent(transactionId)}`;
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setPreview(null); setError('');
    safeFetch(`${path}/admin-confirm-preview?year=${taxYear}`, { cache: 'no-store', signal: controller.signal })
      .then(payload => { if (!controller.signal.aborted) setPreview(payload.data); })
      .catch(err => { if (!controller.signal.aborted) setError(err.message || 'Could not load the current treatment.'); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [path, taxYear, revision]);
  const confirm = async () => {
    if (saving || saved || !preview) return;
    setSaving(true); setError('');
    try {
      await safeFetch(`${path}/admin-confirm`, { method: 'POST', body: { year: taxYear, expectedUpdatedAt: preview.expectedUpdatedAt, reason } });
      setSaved(true);
      try { await onSaved(); } catch { setError('Treatment saved. Reload transactions to see the updated status.'); }
    } catch (err) {
      setPreview(null);
      setError(`${err.message || 'Could not verify the save.'} Reload the preview to check the current treatment before trying again.`);
    } finally { setSaving(false); }
  };
  return <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/75 p-4" role="dialog" aria-modal="true" aria-label="Confirm tax treatment">
    <div className="w-full max-w-lg rounded-2xl border border-white/15 bg-[#101412] p-5 text-sm text-white/75">
      <h3 className="text-lg font-semibold text-white">Confirm tax treatment</h3>
      {loading ? <p className="mt-3" role="status">Loading current treatment…</p> : null}
      {preview ? <><p className="mt-3">{preview.taxCategory.replaceAll('_', ' ')} · {preview.deductiblePercent}% deductible · Estimated deduction {Number(preview.deductibleAmount).toLocaleString(undefined, { style: 'currency', currency: 'USD' })}</p>
        <p className="mt-2 text-xs text-white/50">Confirms this transaction’s current tax treatment and moves it to Reviewed. Your staff identity and reason are recorded.</p>
        <label className="mt-4 block">Audit reason<textarea value={reason} maxLength={1000} disabled={saving || saved} onChange={event => setReason(event.target.value)} className="mt-1 min-h-20 w-full rounded-lg border border-white/10 bg-black/25 p-2 text-white" /></label></> : null}
      {saved ? <p role="status" className="mt-3 text-emerald-100">Tax treatment confirmed.</p> : null}
      {error ? <p role="alert" className="mt-3 text-amber-100">{error}</p> : null}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" disabled={saving} onClick={onClose} className="rounded-xl border border-white/15 px-3 py-2">{saved ? 'Close' : 'Cancel'}</button>
        {!loading && !preview && !saved ? <button type="button" onClick={() => setRevision(value => value + 1)} className="rounded-xl border border-white/15 px-3 py-2">Reload preview</button> : null}
        {preview && !saved ? <button type="button" disabled={saving || reason.trim().length < 8} onClick={confirm} className="rounded-xl bg-emerald-300 px-3 py-2 font-semibold text-black disabled:opacity-40">{saving ? 'Confirming…' : 'Confirm tax treatment'}</button> : null}
      </div>
    </div>
  </div>;
}
