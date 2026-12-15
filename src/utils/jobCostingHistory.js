/** Inclusive accounting-date window, shared by the import and history selector. */
export function historyStartDate(days = 365, now = new Date()) {
  if (![90, 180, 365].includes(Number(days))) throw new Error('invalid_job_costing_history_window');
  const date = new Date(now);
  date.setUTCDate(date.getUTCDate() - Number(days) + 1);
  return date.toISOString().slice(0, 10);
}
