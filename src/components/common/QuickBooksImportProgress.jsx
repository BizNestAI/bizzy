import { useEffect, useState } from 'react';
import { importProgressTiming, recordImportProgress } from '../../utils/importProgressTiming.js';
import { RefreshCcw, AlertTriangle } from 'lucide-react';

const stages = {
  financial_reports: ['Preparing your QuickBooks history', 'Your financial history is importing. Your posted transactions will load automatically next.'],
  transactions: ['Importing QuickBooks transactions', 'Bringing in your posted transaction history. This page will update automatically when it is ready.'],
  job_suggestions: ['Preparing your jobs', 'Finding invoice-based job suggestions and finishing your transaction history.'],
  tax_preparation: ['Preparing your deductions', 'Your expenses are imported. Tax classification is being prepared.'],
  tax_overview: ['Preparing your deductions overview', 'Classification is complete. We are finishing your deductions overview.'],
  tax_classification: ['Classifying your expenses', 'Applying tax categories and preparing your deductions overview. This page will update automatically.'],
};

export default function QuickBooksImportProgress({ progress, compact = false, hasSavedOverview = false, onRetry, retryLabel = 'Check again' }) {
  const [now, setNow] = useState(Date.now);
  const [history, setHistory] = useState(null);
  useEffect(() => {
    const at = Date.now();
    setNow(at);
    setHistory(previous => recordImportProgress(previous, progress, at));
  }, [progress]);
  useEffect(() => {
    if (!progress?.active) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [progress?.active]);
  const currentKey = recordImportProgress(null, progress, now).key;
  const timing = importProgressTiming(progress, history?.key === currentKey ? history.samples : [], now);
  if (!progress || (!progress.active && !['failed', 'interrupted', 'unavailable'].includes(progress.status))) return null;
  const failed = !progress.active;
  const failureDescription = progress.errorCode === 'tax_overview_missing'
    ? 'Classification has finished. Your deductions overview still needs to be prepared from the saved transactions.'
    : progress.stage === 'tax_classification'
    ? 'Your transactions are saved, but expense classification did not finish. Your saved deductions are retained.'
    : progress.errorCode === 'tax_profile_required'
    ? 'Your transactions were imported. Complete your business tax profile before classification can begin.'
    : progress.stage === 'classification_handoff'
      ? 'Your transaction history was saved, but expense classification could not start. Use Refresh / import QuickBooks to retry.'
      : progress.errorCode === '57014'
        ? 'A database query timed out while preparing your history. Saved data is retained. Use Refresh / import QuickBooks to retry.'
        : 'The import did not finish. Your saved data is still available. Use Refresh / import QuickBooks to retry.';
  const [title, description] = failed
    ? [progress.stage === 'tax_overview' ? 'Your deductions overview is not ready yet' : progress.stage === 'tax_classification' ? 'Expense classification needs attention' : 'QuickBooks import needs attention', progress.status === 'unavailable' ? 'We could not check import progress. Your saved data is still available.' : failureDescription]
    : stages[progress.stage] || stages.transactions;
  const routineUpdate = !failed && hasSavedOverview && ['tax_classification', 'tax_overview', 'tax_preparation'].includes(progress.stage);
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
          <h3 className="text-base font-semibold text-white">{routineUpdate ? 'Updating your deductions' : title}</h3>
          <p className="mt-1 text-sm leading-relaxed text-white/55">{routineUpdate ? 'Updating tax calculations for transaction changes. Your saved deductions and answers remain available.' : description}</p>
          {progress.active && !routineUpdate && hasCount ? (
            <div className="mt-4">
              <div role="progressbar" aria-label={progress.unit === 'transactions' ? 'Expense classification progress' : 'QuickBooks import steps'} aria-valuemin={0} aria-valuemax={Number(progress.total)} aria-valuenow={completed} className="h-1.5 overflow-hidden rounded-full bg-white/10">
                <div className="h-full rounded-full bg-emerald-300/75 transition-[width] duration-500 motion-reduce:transition-none" style={{ width: `${100 * completed / Number(progress.total)}%` }} />
              </div>
              <p className="mt-2 text-xs text-white/40">{completed.toLocaleString()} of {Number(progress.total).toLocaleString()} {progress.unit === 'transactions' ? 'transactions processed' : 'import steps completed'}</p>
            </div>
          ) : null}
          {progress.active && !routineUpdate ? <div className="mt-4 space-y-2 text-sm leading-relaxed text-white/60">
            {timing.elapsedMinutes !== null ? <p>{timing.elapsedMinutes < 1 ? 'Started just now' : `${timing.elapsedMinutes} minutes elapsed`}</p> : null}
            <p>{timing.delayed
              ? 'Processing is taking longer than expected. A reliable time estimate is not available yet.'
              : timing.estimate ? `Estimated classification time remaining: ${timing.estimate}. This estimate updates as processing continues.`
                : progress.stage === 'tax_overview' ? 'Finishing the overview. A time estimate is not available for this final step.'
                  : 'Large histories can take tens of minutes. We’ll estimate the remaining time once enough progress is available.'}</p>
            <p className="text-emerald-100/75">You can leave this page or close the tab. Processing continues in the background.</p>
          </div> : null}
          {failed && onRetry ? <button type="button" onClick={onRetry} className="mt-3 rounded-full border border-white/15 px-3 py-1 text-xs text-white/80 hover:bg-white/10">{retryLabel}</button> : null}
        </div>
      </div>
    </section>
  );
}
