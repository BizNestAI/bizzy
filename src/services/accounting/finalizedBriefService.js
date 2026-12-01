import { getMonthlyHealthSummary } from './healthMonthlySnapshotService.js';

export async function readFinalizedBriefAuthority({ db, businessId, month }) {
  const { data: stamp, error } = await db.from('financial_monthly_review_stamps').select('*')
    .eq('business_id', businessId).eq('review_month', month).maybeSingle();
  if (error) throw error;
  if (!stamp || !['completed', 'closed', 'finalized'].includes(stamp.status)) return null;
  const { data: close, error: closeError } = await db.from('accounting_period_closes').select('*')
    .eq('business_id', businessId).eq('period_month', month).eq('is_active', true).maybeSingle();
  if (closeError) throw closeError;
  if (!close?.approved_snapshot_id) return null;
  return { stamp, close, key: `${stamp.id}:${stamp.completed_at}:${close.approved_snapshot_id}` };
}

export async function approvedBriefSummary({ db, businessId, month, authority }) {
  const { data: snapshot, error } = await db.from('monthly_review_qbo_pnl_snapshots').select('*')
    .eq('business_id', businessId).eq('id', authority.close.approved_snapshot_id).maybeSingle();
  if (error) throw error;
  const [year, monthNumber] = month.split('-').map(Number);
  if (!snapshot || snapshot.accounting_method !== 'Cash' || Number(snapshot.review_year) !== year || Number(snapshot.review_month) !== monthNumber) {
    throw new Error('monthly_brief_approved_snapshot_required');
  }
  // The close's approved snapshot remains authoritative even after a later import.
  return getMonthlyHealthSummary({ db, businessId, year, month: monthNumber,
    snapshot: { ...snapshot, status: 'current', is_current: true } });
}
