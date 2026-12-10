import { completedWindow } from './operatingForecastModel.js';

// Use the same reporting calendar as forecast generation.
export function qboConnectionHistoryWindow({ now = new Date(), timezone }) {
  const months = completedWindow(now, timezone);
  const anchor = months.at(-1);
  return { months: 12, startYear: Number(anchor.slice(0, 4)), startMonth: Number(anchor.slice(5, 7)) };
}
