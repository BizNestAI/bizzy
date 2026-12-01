import { cents, money, completedWindow, MODEL_VERSION } from './operatingForecastModel.js';
export function accuracyWindow(now, timezone, months = 6) {
  const count = Math.max(3, Math.min(12, Math.trunc(Number(months)) || 6));
  const calendarMonths = completedWindow(now, timezone).slice(-count);
  return { timezone, start: calendarMonths[0], end: calendarMonths.at(-1), months: calendarMonths };
}
export function operatingAccuracyRows(forecasts, actuals, {
  timezone,
  now = new Date(),
  months = 6
}) {
  const window = accuracyWindow(now, timezone, months);
  const actualByMonth = new Map(actuals.map(a => [`${a.review_year}-${String(a.review_month).padStart(2, '0')}-01`, a]));
  const eligible = forecasts.filter(f => {
    if (!f.run?.generated_at || f.month < window.start || f.month > window.end) return false;
    return isPreMonthForecast(f, timezone);
  }).sort((a, b) => a.month.localeCompare(b.month) || b.run.generated_at.localeCompare(a.run.generated_at) || String(b.run.id).localeCompare(String(a.run.id)));
  const seen = new Set();
  return eligible.flatMap(f => {
    const a = actualByMonth.get(f.month);
    if (!a || seen.has(f.month)) return [];
    seen.add(f.month);
    const revenue = cents(a.revenue),
      costs = cents(a.cogs) + cents(a.expenses);
    const fr = cents(f.baseline_revenue),
      fc = cents(f.baseline_expenses);
    return [{
      month: f.month,
      month_label: new Date(`${f.month}T00:00:00Z`).toLocaleDateString('en-US', {
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC'
      }),
      forecastRevenue: money(fr),
      forecastExpenses: money(fc),
      forecastProfit: money(fr - fc),
      actualRevenue: money(revenue),
      actualExpenses: money(costs),
      actualProfit: money(revenue - costs),
      source: 'qbo_cash_health_snapshots'
    }];
  });
}

function isPreMonthForecast(f, timezone) {
  if (!f.run?.generated_at) return false;
  const date = new Date(f.run.generated_at);
  if (!Number.isFinite(date.getTime())) return false;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit'
  }).formatToParts(date);
  const localMonth = `${parts.find(p => p.type === 'year').value}-${parts.find(p => p.type === 'month').value}-01`;
  return localMonth < f.month;
}
// Availability hint only: never creates a comparison or relaxes scoring eligibility.
export function firstExpectedComparisonMonth(forecasts, { timezone, start }) {
  return forecasts.filter(f => {
    if (!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(f.month) || f.month < start
      || f.run?.status !== 'completed' || f.run?.model_version !== MODEL_VERSION
      || f.run?.accounting_method !== 'Cash' || !isPreMonthForecast(f, timezone)) return false;
    try { cents(f.baseline_revenue); cents(f.baseline_expenses); return true; }
    catch { return false; }
  }).map(f => f.month).sort()[0] || null;
}
