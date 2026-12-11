// The preferred daily window must not prevent catch-up after a recent initial
// import, a restart, or downtime. No status mutation or provider I/O here.
export function isPlaidSyncDue({ lastSyncAt, timezone, now = new Date(), syncHour = 5, staleHours = 20, catchUpHours = 24 } = {}) {
  const clock = new Date(now);
  const last = lastSyncAt ? Date.parse(lastSyncAt) : NaN;
  const elapsedHours = Number.isFinite(last) ? (clock.getTime() - last) / 3600000 : Infinity;
  if (elapsedHours < staleHours) return false;
  if (elapsedHours >= catchUpHours) return true;
  let hour = clock.getHours();
  if (timezone) {
    try {
      hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: timezone }).formatToParts(clock).find(p => p.type === 'hour')?.value);
    } catch { /* Preserve the server-time fallback for invalid stored zones. */ }
  }
  return hour === syncHour;
}
