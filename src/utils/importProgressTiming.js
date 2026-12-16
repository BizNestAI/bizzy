const timestamp = value => Date.parse(value || '') || 0;
export function importProgressTiming(progress, samples = [], now = Date.now()) {
  const started = timestamp(progress?.startedAt);
  const elapsedMinutes = started && now >= started ? Math.floor((now - started) / 60000) : null;
  const result = { elapsedMinutes, estimate: null, delayed: false };
  if (!progress?.active) return result;
  const updated = timestamp(progress.updatedAt);
  result.delayed = Boolean((updated && now - updated > 5 * 60000) || progress.attempt > 1);
  if (progress.stage !== 'tax_classification' || progress.queued || result.delayed || progress.failedCount > 0) return result;
  const recent = samples.filter(row => row.at >= now - 5 * 60000);
  const first = recent[0], last = recent.at(-1);
  if (!first || !last || last.at - first.at < 30000 || last.completed <= first.completed || last.completed >= progress.total) return result;
  const minutes = (progress.total - last.completed) * (last.at - first.at) / (last.completed - first.completed) / 60000;
  if (!Number.isFinite(minutes) || minutes <= 0) return result;
  // A range based on observed progress, not a guaranteed completion deadline.
  const lower = Math.max(1, Math.floor(minutes * 0.7));
  const upper = Math.max(lower + 1, Math.ceil(minutes * 1.5));
  result.estimate = `${lower}–${upper} minutes`;
  return result;
}
export function recordImportProgress(previous, progress, now = Date.now()) {
  const key = `${progress?.jobId || ''}:${progress?.startedAt || ''}:${progress?.stage || ''}:${progress?.attempt || 0}:${progress?.total || ''}`;
  const same = previous?.key === key;
  let samples = same ? previous.samples.filter(row => row.at >= now - 5 * 60000) : [];
  const completed = Number(progress?.completed);
  if (samples.length && completed < samples.at(-1).completed) samples = [];
  if (progress?.active && progress.unit === 'transactions' && Number.isFinite(completed)
      && (!samples.length || completed !== samples.at(-1).completed)) samples = [...samples, { at: now, completed }];
  return { key, samples };
}
