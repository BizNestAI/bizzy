import React, { useRef, useState } from 'react';
import MileageMethodDialog from './MileageMethodDialog.jsx';
import TaxProfileSelectField from './Setup/TaxProfileSelectField.jsx';
import { formatTaxCurrency as money } from './taxCurrency.js';

// Only unresolved identities supplied by the workspace can enter this workflow.
export function unassignedGasIds(context) {
  if (Array.isArray(context?.assignmentTransactionIds)) return [...new Set(context.assignmentTransactionIds)];
  const assigned = new Set(Object.values(context?.byVehicle || {}).flatMap(v => v.transactionIds || []));
  const total = new Set(context?.total?.transactionIds || []);
  return [...new Set(context?.requiresSeparateConfirmation?.transactionIds || [])].filter(id => total.has(id) && !assigned.has(id));
}

export default function GasPurchaseAssignment({ context, vehicles, vehicleId, readOnly, onPreview, onApply }) {
  const ids = unassignedGasIds(context);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(ids);
  const [target, setTarget] = useState(vehicleId);
  const [rows, setRows] = useState([]);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const key = useRef(null);
  const vehicle = vehicles.find(v => v.id === target);
  const eligible = vehicles.filter(v => v.election && !v.election.finalized);
  const selection = selected.filter(id => ids.includes(id));
  const loadPreview = async () => {
    setBusy(true); setError(''); setPreview(null);
    try {
      const next = await onPreview({ action: 'assign', vehicleId: target, transactionIds: selection, reason: 'Assigned gas purchases to the selected vehicle.' });
      if (!rows.length) setRows(next.rows || []);
      setPreview(next); key.current = `vehicle-command-${globalThis.crypto.randomUUID()}`;
    } catch (e) { setError(e.message || 'Could not preview these purchases.'); }
    finally { setBusy(false); }
  };
  const save = async () => {
    setBusy(true); setError('');
    try {
      await onApply({ previewId: preview.previewId, idempotencyKey: key.current });
      setUncertain(false); setOpen(false); setPreview(null); setSaved(true);
    } catch (e) {
      const unknown = e.outcomeUnknown === true || !e.status || e.status >= 500 || [408, 429].includes(e.status);
      setUncertain(unknown);
      if (!unknown) setPreview(null);
      setError(unknown ? 'We couldn’t confirm the save. Retry the same confirmation to check its result.' : e.message || 'Refresh and preview again.');
    } finally { setBusy(false); }
  };
  if (!ids.length && !open) return saved ? <p role="status" className="mt-2 text-emerald-100">Gas purchases assigned.</p> : null;
  return <div className="mt-3">
    <button type="button" disabled={readOnly} className="rounded text-emerald-100 underline underline-offset-4 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-emerald-300" onClick={() => { setSelected(ids); setRows([]); setPreview(null); setError(''); setOpen(true); }}>Assign gas purchases</button>
    {saved ? <p role="status">Gas purchases assigned.</p> : null}
    {open ? <MileageMethodDialog title="Assign gas purchases" locked={busy || uncertain} onClose={() => setOpen(false)} footer={<div className="flex justify-end gap-2">
      <button type="button" disabled={busy || uncertain} onClick={() => setOpen(false)} className="rounded-full border border-white/20 px-4 py-2 disabled:opacity-40">Cancel</button>
      {preview ? <button type="button" disabled={busy || readOnly} onClick={save} className="rounded-full bg-emerald-200 px-4 py-2 font-semibold text-black disabled:opacity-40">{busy ? 'Saving…' : uncertain ? 'Retry confirmation' : 'Confirm assignment'}</button> : <button type="button" disabled={busy || readOnly || !selection.length || !eligible.some(v => v.id === target)} onClick={loadPreview} className="rounded-full bg-emerald-200 px-4 py-2 font-semibold text-black disabled:opacity-40">{busy ? 'Loading…' : 'Preview assignment'}</button>}
    </div>}>
      <p className="mb-4 text-white/65">Confirm which vehicle these purchases belong to. Only the selected purchases will change.</p>
      <TaxProfileSelectField menuZIndex={200100} label="Vehicle" value={target} disabled={busy || uncertain} onChange={value => { setTarget(value); setPreview(null); }} options={eligible.map(v => ({value:v.id,label:v.displayName}))} />
      <p className="mt-3 text-white/65">{vehicle?.election?.method === 'standard_mileage' ? 'Using standard mileage. These purchases receive no separate gas deduction; your saved mileage stays unchanged.' : `Using actual expenses at ${vehicle?.election?.businessUsePercent ?? vehicle?.election?.business_use_percent ?? 'the saved'}% business use.`}</p>
      <div className="mt-4 flex justify-between border-b border-white/10 pb-2"><span>{selection.length} of {ids.length} purchases selected</span>{rows.length ? <button disabled={busy || uncertain} type="button" onClick={() => { setSelected(selection.length === ids.length ? [] : ids); setPreview(null); }} className="text-emerald-100 underline">{selection.length === ids.length ? 'Clear all' : 'Select all'}</button> : null}</div>
      {rows.length ? <div className="mt-2 max-h-64 overflow-y-auto">{rows.map(row => <label key={row.transactionId} className="flex items-center gap-3 border-b border-white/5 py-3"><input type="checkbox" disabled={busy || uncertain} checked={selection.includes(row.transactionId)} onChange={event => {setSelected(current => event.target.checked ? [...new Set([...current,row.transactionId])] : current.filter(id => id !== row.transactionId));setPreview(null);}} /><span className="flex-1">{row.date?.slice(0,10)} · {row.accountName}</span><span className="tabular-nums">{money(Math.abs(row.signedAmount))}</span></label>)}</div> : <p className="mt-3 text-white/60">Preview to view the purchases and adjust your selection.</p>}
      {preview ? <p role="status" className="mt-4 text-emerald-100">{preview.affectedCount} purchases will be assigned. Separate expense deduction: {money(preview.afterDeduction)}.</p> : null}
      {error ? <p role="alert" className="mt-3 text-amber-100">{error}</p> : null}
    </MileageMethodDialog> : null}
  </div>;
}
