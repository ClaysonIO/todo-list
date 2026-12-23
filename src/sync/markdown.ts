/**
 * The markdown the repository holds. Pure text in, text out.
 *
 * Day file (`2026-12-23.md`), one line per task, Obsidian Tasks style with
 * a time added to each date:
 *
 *   - [ ] Buy milk 🆔 1f0c9a2b77de ➕ 2026-12-23 08:02 📅 2026-12-24 08:02
 *   - [x] Call the bank 🆔 9d2e41c0aa31 ➕ 2026-12-23 09:10 📅 2026-12-24 09:10 ✅ 2026-12-23 14:30
 *   - [-] Water plants 🆔 77aa01bc23ef ➕ 2026-12-22 07:00 ❌ 2026-12-23 07:00
 *   - [ ] Renew passport 🆔 c41b8e0d5f6a ⏳ 2026-12-30
 *
 * 🆔 id · ➕ created · 📅 due (when the timer runs out) · ✅ checked ·
 * ❌ timed out unchecked · ⏳ planned for that day, not on the list yet.
 * Times are local and to the minute. Every other line in a file is left
 * exactly as it is, so the files can hold notes of their own.
 */

import { cronError } from '../cron';
import { localDateKey } from '../store';

export const CONFIG_FILE = 'config.md';
export const TTL_ID = '@ttlHours';
const DAY_FILE = /^(\d{4}-\d\d-\d\d)\.md$/;

export function dayFile(ts: number): string {
  return `${localDateKey(ts)}.md`;
}

/** The YYYY-MM-DD a day file is for, or null for any other file. */
export function fileDay(name: string): string | null {
  return DAY_FILE.exec(name)?.[1] ?? null;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function formatStamp(ts: number): string {
  const d = new Date(ts);
  return `${localDateKey(ts)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Local midnight of a YYYY-MM-DD day. */
export function dayStart(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y!, m! - 1, d!).getTime();
}

/** Parse `YYYY-MM-DD` or `YYYY-MM-DD HH:mm` as local time. A bare date means `hour`:00. */
export function parseStamp(text: string, hour = 0): number | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d))?$/.exec(text);
  if (!m) return null;
  const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), m[4] ? Number(m[4]) : hour, m[5] ? Number(m[5]) : 0).getTime();
  return Number.isNaN(ts) ? null : ts;
}

export type TaskStatus = 'open' | 'done' | 'missed';

export interface TaskLine {
  id?: string;
  status: TaskStatus;
  text: string;
  created?: number;
  due?: number;
  done?: number;
  missed?: number;
  /** Local midnight of the day a planned task joins the list. */
  planned?: number;
  /** A bare ✅ date (no time), as Obsidian writes when a box is ticked there. */
  doneDateOnly?: boolean;
}

const CHECKBOX = /^[-*] \[(.)\] (.*)$/;
const TAIL = /\s*(?:(🆔)\uFE0F?\s*([A-Za-z0-9_-]+)|(➕|📅|✅|❌|⏳)\uFE0F?\s*(\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d)?))\s*$/u;

function statusOf(mark: string): TaskStatus | null {
  if (mark === ' ' || mark === '/') return 'open';
  if (mark === 'x' || mark === 'X') return 'done';
  if (mark === '-') return 'missed';
  return null;
}

/** A top-level checkbox line as a task; null for anything else (indented, other statuses, no text). */
export function parseTask(line: string): TaskLine | null {
  const box = CHECKBOX.exec(line);
  if (!box) return null;
  const status = statusOf(box[1]!);
  if (!status) return null;
  const task: TaskLine = { status, text: '' };
  let rest = box[2]!;
  for (let m = TAIL.exec(rest); m; m = TAIL.exec(rest)) {
    rest = rest.slice(0, m.index);
    if (m[1]) {
      task.id ??= m[2]!;
      continue;
    }
    const value = m[4]!;
    const ts = parseStamp(value, m[3] === '✅' ? 12 : 0);
    if (ts === null) continue;
    if (m[3] === '➕') task.created ??= ts;
    else if (m[3] === '📅') task.due ??= ts;
    else if (m[3] === '❌') task.missed ??= ts;
    else if (m[3] === '⏳') task.planned ??= parseStamp(value.slice(0, 10))!;
    else if (task.done === undefined) {
      task.done = ts;
      task.doneDateOnly = value.length === 10;
    }
  }
  task.text = rest.trim();
  return task.text ? task : null;
}

export function taskId(line: string): string | null {
  return parseTask(line)?.id ?? null;
}

function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

export function renderTask(t: TaskLine & { id: string }): string {
  const mark = t.status === 'done' ? 'x' : t.status === 'missed' ? '-' : ' ';
  let line = `- [${mark}] ${oneLine(t.text)} 🆔 ${t.id}`;
  if (t.planned !== undefined) line += ` ⏳ ${localDateKey(t.planned)}`;
  if (t.created !== undefined) line += ` ➕ ${formatStamp(t.created)}`;
  if (t.due !== undefined) line += ` 📅 ${formatStamp(t.due)}`;
  if (t.status === 'done' && t.done !== undefined) line += ` ✅ ${formatStamp(t.done)}`;
  if (t.status === 'missed' && t.missed !== undefined) line += ` ❌ ${formatStamp(t.missed)}`;
  return line;
}

// ---------------------------------------------------------------------------
// config.md: `ttlHours` in the front matter, one checkbox line per schedule
//   - [x] Take out the bins 🔁 0 9 * * 1 🆔 5b1e0c44a9d2
// ---------------------------------------------------------------------------

export interface ScheduleLine {
  id?: string;
  text: string;
  cron: string;
  enabled: boolean;
}

const SCHEDULE = /^[-*] \[(.)\] (.+?)\s+🔁\uFE0F?\s*(.+?)(?:\s+🆔\uFE0F?\s*([A-Za-z0-9_-]+))?\s*$/u;

/** A schedule line with a valid cron; null for anything else. */
export function parseSchedule(line: string): ScheduleLine | null {
  const m = SCHEDULE.exec(line);
  if (!m || cronError(m[3]!)) return null;
  const line_: ScheduleLine = { text: m[2]!.trim(), cron: m[3]!.trim(), enabled: m[1] !== ' ' };
  if (m[4]) line_.id = m[4];
  return line_.text ? line_ : null;
}

export function scheduleId(line: string): string | null {
  return parseSchedule(line)?.id ?? null;
}

export function renderSchedule(s: ScheduleLine & { id: string }): string {
  return `- [${s.enabled ? 'x' : ' '}] ${oneLine(s.text)} 🔁 ${s.cron} 🆔 ${s.id}`;
}

export function renderTtl(hours: number): string {
  return `ttlHours: ${hours}`;
}

const CONFIG_TEMPLATE = `# Quick Todo configuration

\`ttlHours\` above is how long a new item stays on the list. Each line under
"Scheduled tasks" is a recurring task: a ticked box means it is switched on,
and the text after 🔁 is a 5-field cron expression in local time.

## Scheduled tasks
`;

function splitLines(text: string): string[] {
  return text === '' ? [] : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
}

/** Index of the closing `---` of the front matter, or -1 when there is none. */
function frontMatterEnd(lines: string[]): number {
  if (lines[0]?.trim() !== '---') return -1;
  for (let i = 1; i < lines.length; i++) if (lines[i]!.trim() === '---') return i;
  return -1;
}

// ---------------------------------------------------------------------------
// Reading and rewriting whole files
// ---------------------------------------------------------------------------

/** Every record in a file, id -> its line as written. Records without an id are skipped: run adoptIds first. */
export function parseFile(name: string, text: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = splitLines(text);
  if (name === CONFIG_FILE) {
    const end = frontMatterEnd(lines);
    for (let i = 1; i < end; i++) {
      const m = /^ttlHours:\s*(\d+)\s*$/.exec(lines[i]!);
      if (m) out.set(TTL_ID, renderTtl(Number(m[1])));
    }
    for (const line of lines) {
      const id = scheduleId(line);
      if (id && !out.has(id)) out.set(id, line);
    }
    return out;
  }
  for (const line of lines) {
    const id = taskId(line);
    if (id && !out.has(id)) out.set(id, line);
  }
  return out;
}

/** Give every task or schedule line written by hand (no 🆔) an id, so it can be tracked. */
export function adoptIds(name: string, text: string, newId: () => string): string {
  const parse = name === CONFIG_FILE ? parseSchedule : parseTask;
  let changed = false;
  const lines = splitLines(text).map((line) => {
    const rec = parse(line);
    if (!rec || rec.id) return line;
    changed = true;
    return `${line.trimEnd()} 🆔 ${newId()}`;
  });
  return changed ? lines.join('\n') + '\n' : text;
}

/**
 * Rewrite a file so its records are exactly `want` (id -> line). Lines that
 * are not records stay untouched and in place; a record keeps its position,
 * a record missing from `want` is removed, and new ones go after the last
 * record (or at the end). Returns '' when nothing is left.
 */
export function updateFile(name: string, text: string, want: Map<string, string>): string {
  const records = new Map(want);
  let lines = splitLines(text);
  if (name === CONFIG_FILE) {
    if (!lines.length) lines = splitLines(CONFIG_TEMPLATE);
    const ttl = records.get(TTL_ID);
    records.delete(TTL_ID);
    if (ttl !== undefined) {
      const end = frontMatterEnd(lines);
      if (end < 0) lines.unshift('---', ttl, '---');
      else {
        const at = lines.findIndex((l, i) => i > 0 && i < end && /^ttlHours:/.test(l));
        if (at >= 0) lines[at] = ttl;
        else lines.splice(end, 0, ttl);
      }
    }
  }
  const idOf = name === CONFIG_FILE ? scheduleId : taskId;
  const out: string[] = [];
  const used = new Set<string>();
  let last = -1;
  for (const line of lines) {
    const id = idOf(line);
    if (id === null) {
      out.push(line);
      continue;
    }
    const wanted = records.get(id);
    if (wanted === undefined || used.has(id)) continue;
    used.add(id);
    out.push(wanted);
    last = out.length - 1;
  }
  const fresh = [...records].filter(([id]) => !used.has(id)).map(([, line]) => line);
  if (fresh.length) {
    if (last >= 0) out.splice(last + 1, 0, ...fresh);
    else {
      if (out.length && out[out.length - 1]!.trim() !== '') out.push('');
      out.push(...fresh);
    }
  }
  while (out.length && out[out.length - 1]!.trim() === '') out.pop();
  return out.length ? out.join('\n') + '\n' : '';
}
