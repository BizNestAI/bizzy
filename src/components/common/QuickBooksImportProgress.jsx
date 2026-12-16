import { RefreshCcw, AlertTriangle } from 'lucide-react';

const stages = {
  financial_reports: ['Preparing your QuickBooks history', 'Your financial history is importing. Your posted transactions will load automatically next.'],
  transactions: ['Importing QuickBooks transactions', 'Bringing in your posted transaction history. This page will update automatically when it is ready.'],
  job_suggestions: ['Preparing your jobs', 'Finding invoice-based job suggestions and finishing your transaction history.'],
  tax_preparation: ['Preparing your deductions', 'Your expenses are imported. Tax classification is being prepared.'],
  tax_classification: ['Classifying your expenses', 'Applying tax categories and preparing your deductions overview. This page will update automatically.'],
};

export default function QuickBooksImportProgress({ progress, compact = false, onRetry, retryLabel = 'Check again' }) {
  if (!progress || (!progress.active && !['failed', 'interrupted', 'unavailable'].includes(progress.status))) return null;
  const failed = !progress.active;
  const failureDescription = progress.stage === 'tax_classification'
    ? 'Your history was imported, but expense classification did not finish. Your saved deductions are retained. Use Refresh / import QuickBooks to retry.'
    : progress.errorCode === 'tax_profile_required'
    ? 'Your transactions were imported. Complete your business tax profile before classification can begin.'
    : progress.stage === 'classification_handoff'
      ? 'Your transaction history was saved, but expense classification could not start. Use Refresh / import QuickBooks to retry.'
      : progress.errorCode === '57014'
        ? 'A database query timed out while preparing your history. Saved data is retained. Use Refresh / import QuickBooks to retry.'
        : 'The import did not finish. Your saved data is still available. Use Refresh / import QuickBooks to retry.';
  const [title, description] = failed
    ? ['QuickBooks import needs attention', progress.status === 'unavailable' ? 'We could not check import progress. Your saved data is still available.' : failureDescription]
    : stages[progress.stage] || stages.transactions;
  const hasCount = Number(progress.total) > 0 && Number.isFinite(Number(progress.completed));
  const completed = Math.max(0, Math.min(Number(progress.completed) || 0, Number(progress.total) || 0));
  return (
    <section role="status" aria-live="polite" aria-busy={progress.active ? 'true' : 'false'}
      className={`rounded-[24px] border ${failed ? 'border-amber-300/20 bg-amber-300/[0.06]' : 'border-emerald-300/15 bg-emerald-300/[0.04]'} ${compact ? 'p-4' : 'px-6 py-10 sm:py-14'}`}>
      <div className={`flex gap-4 ${compact ? 'items-center' : 'mx-auto max-w-lg items-start'}`}>
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-emerald-200/15 bg-emerald-300/10 text-emerald-200">
          {failed ? <AlertTriangle className="h-5 w-5" aria-hidden="true" /> : <RefreshCcw className="h-5 w-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-semibold text-white">{title}</h3>
          <p className="mt-1 text-sm leading-relaxed text-white/55">{description}</p>
          {progress.active && hasCount ? (
            <div className="mt-4">
              <div role="progressbar" aria-label="QuickBooks import steps" aria-valuemin={0} aria-valuemax={Number(progress.total)} aria-valuenow={completed} className="h-1.5 overflow-hidden rounded-full bg-white/10">
                <div className="h-full rounded-full bg-emerald-300/75 transition-[width] duration-500 motion-reduce:transition-none" style={{ width: `${100 * completed / Number(progress.total)}%` }} />
              </div>
              <p className="mt-2 text-xs text-white/40">{completed} of {Number(progress.total)} import steps completed</p>
            </div>
          ) : null}
          {failed && onRetry ? <button type="button" onClick={onRetry} className="mt-3 rounded-full border border-white/15 px-3 py-1 text-xs text-white/80 hover:bg-white/10">{retryLabel}</button> : null}
        </div>
      </div>
    </section>
  );
}
