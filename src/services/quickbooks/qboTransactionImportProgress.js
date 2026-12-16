import { qboEnvName } from '../../utils/qboEnv.js';

export const TRANSACTION_IMPORT_JOB = 'transaction_history_import';
const ACTIVE = new Set(['queued', 'running']);
const STALE_MS = 2 * 60 * 60 * 1000;
const stamp = value => Date.parse(value || '') || 0;

// Reuse the durable backfill job ledger; no additional migration is needed.
export async function trackTransactionImport({ db, businessId, total, run, now = () => new Date() }) {
  const started = now().toISOString();
  const cutoff = new Date(now().getTime() - STALE_MS).toISOString();
  const expired = await db.from('qbo_backfill_jobs').update({ status: 'failed', last_error: 'transaction_history_import_interrupted', finished_at: started })
    .eq('business_id', businessId).eq('qbo_env', qboEnvName).eq('job_type', TRANSACTION_IMPORT_JOB)
    .in('status', ['queued', 'running']).lt('started_at', cutoff)
    .or(`result_details->0->>updated_at.is.null,result_details->0->>updated_at.lt.${cutoff}`);
  if (expired.error) throw expired.error;
  let detail = { stage: 'transactions', completed: 0, total, tax_year: now().getUTCFullYear() };
  const created = await db.from('qbo_backfill_jobs').insert({ business_id: businessId, qbo_env: qboEnvName,
    job_type: TRANSACTION_IMPORT_JOB, source: 'shared_transaction_history', status: 'running',
    months_total: 1, months_done: 0, started_at: started, result_details: [detail] }).select('id').single();
  // The existing active-job unique index prevents two imports for one scope.
  if (created.error?.code === '23505') return { inProgress: true, status: 'running' };
  if (created.error) throw created.error;
  const update = async patch => {
    const saved = await db.from('qbo_backfill_jobs').update(patch).eq('id', created.data.id)
      .eq('business_id', businessId).eq('qbo_env', qboEnvName).eq('status', 'running');
    if (saved.error) throw saved.error;
  };
  const progress = async patch => {
    detail = { ...detail, ...patch, updated_at: now().toISOString() };
    await update({ result_details: [detail] });
  };
  try {
    const result = await run(progress);
    await update({ status: 'completed', months_done: 1, finished_at: now().toISOString(),
      result_details: [{ ...detail, stage: 'complete', completed: total, updated_at: now().toISOString() }] });
    return result;
  } catch (error) {
    await update({ status: 'failed', finished_at: now().toISOString(), last_error: 'transaction_history_import_failed' });
    throw error;
  }
}

export function transactionImportView({ jobs = [], realmId = null, area = 'jobs', taxYear, now = new Date() }) {
  const idle = { active: false, status: 'idle', stage: 'complete', completed: 0, total: null, revision: null };
  if (area === 'tax' && Number(taxYear) !== now.getUTCFullYear()) return idle;
  const ordered = [...jobs].sort((a, b) => stamp(b.started_at || b.created_at) - stamp(a.started_at || a.created_at));
  const history = ordered.find(job => job.job_type === TRANSACTION_IMPORT_JOB &&
    (!job.result_details?.[0]?.realm_id || String(job.result_details[0].realm_id) === String(realmId)));
  const financial = ordered.find(job => job.job_type === 'health_snapshot_backfill' && ACTIVE.has(job.status));
  const job = financial && (!history || stamp(financial.started_at) > stamp(history.started_at)) ? financial : history || financial;
  if (!job) return idle;
  const detail = job.result_details?.[0] || {};
  const isFinancial = job.job_type === 'health_snapshot_backfill';
  const heartbeat = stamp(detail.updated_at || job.started_at || job.created_at);
  const stale = ACTIVE.has(job.status) && (!heartbeat || now.getTime() - heartbeat > STALE_MS);
  const active = ACTIVE.has(job.status) && !stale;
  const status = stale ? 'interrupted' : ['failed','partial','canceled','cancelled'].includes(job.status) ? 'failed' : active ? 'running' : 'complete';
  return { active, status, stage: isFinancial ? 'financial_reports' : detail.stage || 'transactions',
    initialImport: !ordered.some(row => row.job_type === TRANSACTION_IMPORT_JOB && row.status === 'completed' &&
      (!row.result_details?.[0]?.realm_id || String(row.result_details[0].realm_id) === String(realmId))),
    completed: isFinancial ? Number(job.months_done || 0) : Number(detail.completed || 0),
    total: isFinancial ? Number(job.months_total || 0) || null : Number(detail.total || 0) || null,
    revision: `${job.id}:${job.finished_at || job.status}`, startedAt: job.started_at || job.created_at || null };
}

// Read-only: unlike the legacy backfill/status endpoint this never starts a job.
export async function getTransactionImportProgress({ db, businessId, area = 'jobs', taxYear, now = new Date() }) {
  if (db.store) {
    const connection = (db.store.quickbooks_tokens || []).find(row => row.business_id === businessId && row.qbo_env === qboEnvName);
    return transactionImportView({ jobs: connection ? (db.store.qbo_backfill_jobs || []).filter(row => row.business_id === businessId && row.qbo_env === qboEnvName) : [],
      realmId: connection?.realm_id, area, taxYear, now });
  }
  const [connection, jobs] = await Promise.all([
    db.from('quickbooks_tokens').select('realm_id').eq('business_id', businessId).eq('qbo_env', qboEnvName).maybeSingle(),
    db.from('qbo_backfill_jobs').select('id,job_type,status,result_details,months_done,months_total,started_at,created_at,finished_at')
      .eq('business_id', businessId).eq('qbo_env', qboEnvName)
      .in('job_type', ['health_snapshot_backfill', TRANSACTION_IMPORT_JOB]).order('started_at', { ascending: false }).limit(10),
  ]);
  if (connection.error) throw connection.error;
  if (jobs.error) throw jobs.error;
  return transactionImportView({ jobs: connection.data ? jobs.data || [] : [], realmId: connection.data?.realm_id, area, taxYear, now });
}
