import { zone } from './zone';

/**
 * When the close-day workflow should run, as a GitHub Actions cron (UTC).
 * The day ends at 1:00 am in `tz`, so it runs at twenty past each hour from
 * 1 to 4 am there: the first run does the work, the later ones retry and
 * cover the hour the clocks move by in spring and autumn. Four runs a day
 * rather than twenty-four keeps a private repository's Actions minutes low.
 */
export function closeDayCron(tz: string, now: number): string {
  const z = zone(tz);
  const [y, m, d] = z.day(now).split('-').map(Number);
  const hours = new Set<number>();
  let minute = 20;
  for (const local of [1, 2, 3, 4]) {
    const utc = new Date(z.at(y!, m!, d!, local, 20));
    hours.add(utc.getUTCHours());
    minute = utc.getUTCMinutes();
  }
  return `${minute} ${[...hours].sort((a, b) => a - b).join(',')} * * *`;
}
