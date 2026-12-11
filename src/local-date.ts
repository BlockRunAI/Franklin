/** Calendar date (YYYY-MM-DD) in the user's time zone; toISOString() is UTC. */
export function localDate(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

/**
 * The system prompt's date: the local day, its zone, and the UTC day.
 * Tool output (market close times, API timestamps) carries bare UTC dates, so
 * the model needs both to read "ends 2027-01-01" correctly on a local evening.
 */
export function promptDate(now: Date = new Date()): string {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time';
  return `${localDate(now)} (${timeZone}; UTC date ${now.toISOString().slice(0, 10)})`;
}
