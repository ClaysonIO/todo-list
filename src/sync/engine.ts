/**
 * Keeps this device and the repository in step.
 *
 * Work for a day is committed to a branch `todo/YYYY-MM-DD` cut from the
 * base branch. The day runs from 1:00 am to 1:00 am, the moment checked
 * items are cleared from the list. Once a day is over its branch is squashed
 * into the base branch through one pull request: by the repository's
 * close-day workflow, or by the first device that syncs afterwards,
 * whichever gets there first. So the base branch gains one commit per day.
 */

import { setIdGuard, sweep } from '../store';
import type { State } from '../types';
import { ApiError, blobSha, type GitHub, type TreeChange } from './github';
import { BRANCH_PREFIX, META_KEY, forgetAll, forgetDeleted, forgetTouched, loadDeleted, loadTouched, type KeyValue } from './local';
import { CONFIG_FILE, adoptIds, configZone, dayStart, fileDay, parseFile, updateFile } from './markdown';
import { applyRecord, planPull, planPush, recordsIn, removeRecord, settleRuns, stateRecords, tidy, type Recs } from './records';
import { deviceZoneName, isZoneName, zone, type Zone } from './zone';

/** Day files older than this are only read when this device holds something that belongs in them. */
export const HISTORY_DAYS = 90;
const DAY_MS = 86_400_000;

/** The day a moment belongs to: it changes at 1:00 am, not midnight. */
export function workDay(now: number, z: Zone = zone(deviceZoneName())): string {
  return z.day(now - 3_600_000);
}

interface Meta {
  /** repo|folder|base this bookkeeping is for. */
  key: string;
  /** Time zone the repository's files are written in (config.md). */
  zone: string | null;
  /** Commit both sides agreed on at the last sync, its root tree, and the day branch it was on (null: the base branch). */
  head: string | null;
  root: string | null;
  branch: string | null;
  /** Base-branch commit last looked at, and the sha of the sync folder in it. */
  baseHead: string | null;
  baseFolder: string | null;
  /** Blob sha of every file in the sync folder at `head`. */
  all: Record<string, string>;
  /** Blob sha of each of those files as this device last read it. Old files it has no use for are not read. */
  files: Record<string, string>;
  /** id -> [file, line] at `head`. */
  records: Record<string, [string, string]>;
}

export interface EngineDeps {
  state: State;
  gh: GitHub;
  repo: string;
  folder: string;
  base: string;
  kv: KeyValue;
  /** Called after records from the repository were written into state. */
  onPulled(): void;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

export interface SyncResult {
  branch: string;
  pulled: number;
  pushed: number;
  /** Something that needs the user's attention although the sync itself went through. */
  warning?: string;
}

/** Another device pushed while this one was syncing. */
class Moved extends Error {
  constructor(branch: string) {
    super(`${branch} changed during the sync. It will be tried again.`);
  }
}

interface Folder {
  /** Root tree of the commit. */
  root: string;
  /** Tree sha of the sync folder, null when it does not exist. */
  sha: string | null;
  /** Day files and config.md: name -> blob sha. */
  files: Map<string, string>;
}

const dayOf = (branch: string) => branch.slice(BRANCH_PREFIX.length);

export class Engine {
  private meta: Meta;
  /** Sha of the sync folder in the commit exchange() last read. */
  private seenFolder: string | null | undefined;
  private readonly now: () => number;
  private readonly wait: (ms: number) => Promise<void>;

  constructor(private readonly d: EngineDeps) {
    this.now = d.now ?? Date.now;
    this.wait = d.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.meta = this.loadMeta();
    // New ids must not repeat one the repository already uses.
    setIdGuard((id) => id in this.meta.records);
  }

  private loadMeta(): Meta {
    const key = `${this.d.repo}|${this.d.folder}|${this.d.base}`;
    try {
      const m = JSON.parse(this.d.kv.getItem(META_KEY) ?? 'null') as Meta | null;
      if (m && m.key === key && m.files && m.records && m.all) return m;
    } catch {
      /* start over */
    }
    // A different repository: what was pending for the old one means nothing here.
    forgetAll(this.d.kv);
    return { key, zone: null, head: null, root: null, branch: null, baseHead: null, baseFolder: null, all: {}, files: {}, records: {} };
  }

  private saveMeta(): void {
    try {
      this.d.kv.setItem(META_KEY, JSON.stringify(this.meta));
    } catch {
      /* quota: the next sync just re-reads more */
    }
  }

  /** The zone the repository's files are written in; this device's own until config.md says otherwise. */
  zone(): Zone {
    return zone(this.meta.zone ?? deviceZoneName());
  }

  private path(name: string): string {
    return this.d.folder ? `${this.d.folder}/${name}` : name;
  }

  private baseRecords(): Recs {
    const out: Recs = new Map();
    for (const [id, [file, line]] of Object.entries(this.meta.records)) out.set(id, { file, line });
    return out;
  }

  private async folderAt(commit: string): Promise<Folder> {
    const root = await this.d.gh.commitTree(commit);
    let tree = await this.d.gh.tree(root);
    for (const part of this.d.folder.split('/').filter(Boolean)) {
      const next = tree.entries.find((e) => e.path === part && e.type === 'tree');
      if (!next) return { root, sha: null, files: new Map() };
      tree = await this.d.gh.tree(next.sha);
    }
    const files = new Map<string, string>();
    for (const e of tree.entries) if (e.type === 'blob' && (e.path === CONFIG_FILE || fileDay(e.path))) files.set(e.path, e.sha);
    return { root, sha: tree.sha, files };
  }

  /**
   * Tasks typed by hand are picked up from config.md and from day files for
   * yesterday onwards. Older files are left alone, so pointing sync at a
   * folder of existing daily notes does not turn years of checkboxes into tasks.
   */
  private adopts(name: string, now: number): boolean {
    const day = fileDay(name);
    return !day || day >= this.zone().day(now - DAY_MS);
  }

  /** One full sync. Retries once when another device pushed in the middle of it. */
  async sync(): Promise<SyncResult> {
    try {
      return await this.attempt();
    } catch (e) {
      if (!(e instanceof Moved)) throw e;
      return this.attempt();
    }
  }

  private async attempt(): Promise<SyncResult> {
    const { gh, base } = this.d;
    const z = this.zone();
    const now = this.now();
    const today = workDay(now, z);
    const warnings: string[] = [];
    let dayBranches = (await gh.branches(BRANCH_PREFIX)).filter((b) => /^\d{4}-\d\d-\d\d$/.test(dayOf(b.name)));
    dayBranches.sort((a, b) => a.name.localeCompare(b.name));
    // A branch dated beyond tomorrow can only come from a device with a wrong clock. Do not follow it there.
    const latest = z.day(now + DAY_MS);
    if (dayBranches.some((b) => dayOf(b.name) > latest)) warnings.push(`Ignoring a branch dated in the future (${dayBranches[dayBranches.length - 1]!.name}). Check the clock of the device that made it.`);
    dayBranches = dayBranches.filter((b) => dayOf(b.name) <= latest);
    const existing = new Set(dayBranches.map((b) => b.name));

    // Days that are over: squash each into the base branch.
    const closed = new Set<string>();
    let stuck: { name: string; sha: string } | undefined;
    for (const b of dayBranches.filter((b) => dayOf(b.name) < today)) {
      const problem = await this.closeDay(b.name);
      if (problem === null) {
        closed.add(b.name);
        continue;
      }
      // Carry on working on that branch, so nothing is lost and today's changes still sync.
      warnings.push(problem);
      stuck = { name: b.name, sha: (await gh.branch(b.name)) ?? b.sha };
      break;
    }
    dayBranches = dayBranches.filter((b) => dayOf(b.name) >= today);

    const baseHead = await gh.branch(base);
    if (!baseHead) throw new ApiError(404, `Branch ${base} was not found. If the repository is empty, add a first commit to it.`);
    const branch = `${BRANCH_PREFIX}${today}`;
    const current = stuck ?? dayBranches.find((b) => b.name === branch) ?? dayBranches[dayBranches.length - 1];

    // The branch this device last synced to is gone. Squashed into the base branch is the normal end of
    // a day. Deleted without that means the repository lost work: this device then puts it back.
    const last = this.meta.branch;
    let keepLocal = false;
    if (last && last !== current?.name && !existing.has(last) && !closed.has(last) && !(await gh.wasMerged(last, base))) {
      keepLocal = true;
      warnings.push(`${last} was deleted before it was merged. This device has restored what it held.`);
    }

    const done = (name: string, r: { pulled: number; pushed: number }): SyncResult => ({ branch: name, ...r, ...(warnings.length ? { warning: warnings.join(' ') } : {}) });
    if (!current) {
      this.seenFolder = undefined;
      const r = await this.exchange(baseHead, branch, false, keepLocal);
      this.meta.baseHead = baseHead;
      if (this.seenFolder !== undefined) this.meta.baseFolder = this.seenFolder;
      this.saveMeta();
      return done(branch, r);
    }

    // Pick up edits made straight on the base branch (say, from Obsidian) during the day.
    let head = current.sha;
    let conflict = false;
    let baseFolder = this.meta.baseFolder;
    if (baseHead !== this.meta.baseHead) {
      baseFolder = (await this.folderAt(baseHead)).sha;
      if (baseFolder !== this.meta.baseFolder) {
        try {
          const merged = await gh.merge(current.name, baseHead, `Merge ${base} into ${current.name}`);
          if (merged === 'conflict') conflict = true;
          else if (merged !== 'nothing') head = merged.sha;
        } catch (e) {
          if (!(e instanceof ApiError) || e.status === 0 || e.status === 401) throw e;
          // For example: the base branch gained a workflow file and this sign-in may not write workflows.
          warnings.push(`Could not bring changes from ${base} into ${current.name}: ${e.message}`);
          baseFolder = this.meta.baseFolder;
        }
      }
    }
    const r = await this.exchange(head, current.name, true, keepLocal);
    if (conflict) r.pulled += await this.mergeBase(current.name, baseHead);
    this.meta.baseHead = baseHead;
    this.meta.baseFolder = baseFolder;
    this.saveMeta();
    return done(current.name, r);
  }

  /** Text of a file as it should be read for rewriting: with the ids its records are known by. */
  private async textFor(name: string, sha: string | undefined, want: Recs): Promise<string> {
    if (!sha) return '';
    const raw = await this.d.gh.blob(sha);
    // Same ids as when the file was first read (they are derived from the text), but only for lines that are ours.
    return adoptIds(
      name,
      raw,
      this.zone(),
      (id) => want.get(id)?.file === name,
      (id) => want.has(id) && want.get(id)!.file !== name,
    ).text;
  }

  /**
   * Pull from and push to the commit `head`. With `exists` false, `head` is
   * the base branch and the first push creates `branch` from it.
   */
  private async exchange(head: string, branch: string, exists: boolean, keepLocal = false): Promise<{ pulled: number; pushed: number }> {
    const { gh, state, kv } = this.d;
    const meta = this.meta;
    const now = this.now();
    const base = this.baseRecords();
    let all = meta.all;
    let root = meta.root;
    if (head !== meta.head || !root) {
      const folder = await this.folderAt(head);
      root = folder.root;
      all = Object.fromEntries(folder.files);
      this.seenFolder = folder.sha;
    }

    // Read every file that changed since this device last read it, if it has a use for it.
    const cutoff = now - HISTORY_DAYS * DAY_MS;
    const mine = new Set([...stateRecords(state, this.zone()).values()].map((r) => r.file));
    for (const id of loadDeleted(kv)) if (base.has(id)) mine.add(base.get(id)!.file);
    const wanted = (name: string) => {
      const day = fileDay(name);
      return !day || dayStart(day, this.zone()) >= cutoff || mine.has(name);
    };
    const changed = Object.keys(all)
      .filter((name) => all[name] !== meta.files[name] && wanted(name))
      .sort();
    const fetched = new Map(await Promise.all(changed.map(async (name) => [name, await gh.blob(all[name]!)] as const)));

    // The zone the files are written in comes first: every date depends on it.
    const named = fetched.has(CONFIG_FILE) ? configZone(fetched.get(CONFIG_FILE)!) : null;
    if (named && isZoneName(named)) meta.zone = named;
    meta.zone ??= deviceZoneName();
    const z = this.zone();

    const remote: Recs = new Map(base);
    const shas: Record<string, string> = {};
    for (const [name, sha] of Object.entries(meta.files)) if (all[name]) shas[name] = sha;
    const reread = new Set(changed);
    for (const [id, r] of remote) if (reread.has(r.file) || !all[r.file]) remote.delete(id);
    const texts = new Map<string, string>();
    const adopted = new Set<string>();
    for (const name of changed) {
      const a = adoptIds(
        name,
        fetched.get(name)!,
        z,
        () => this.adopts(name, now),
        (id) => remote.has(id) && remote.get(id)!.file !== name,
      );
      if (a.changed) adopted.add(name);
      texts.set(name, a.text);
      shas[name] = all[name]!;
      for (const [id, line] of parseFile(name, a.text, z)) remote.set(id, { file: name, line });
    }

    // From here to the push nothing awaits, so the user cannot change state in the middle of the merge.
    const deleted = loadDeleted(kv);
    const gone = new Set(deleted);
    const touched = loadTouched(kv);
    const plan = planPull(stateRecords(state, z), remote, base, { deleted: gone, edited: (id) => touched.has(id), keepLocal });
    for (const id of plan.drop) removeRecord(state, id);
    for (const [id, rec] of plan.take) applyRecord(state, id, rec, now, z);
    const pulled = plan.take.length + plan.drop.length + settleRuns(state, remote, base, (id) => touched.has(id) || keepLocal, z);
    if (pulled) {
      sweep(state, now);
      tidy(state);
      this.d.onPulled();
    }
    const push = planPush(stateRecords(state, z), remote, gone);
    // A hand-written line that was given an id must be written back with it, even if nothing else changed.
    for (const name of adopted) push.dirty.add(name);

    // Record what was just taken before pushing. If the push fails, the next sync then knows
    // this device already has it, and does not mistake its own pending change for an old one.
    meta.head = head;
    meta.root = root;
    meta.branch = exists ? branch : null;
    meta.all = all;
    meta.files = shas;
    meta.records = this.prune(remote, now);
    this.saveMeta();

    const changes: TreeChange[] = [];
    const after = { ...shas };
    const allAfter = { ...all };
    for (const name of push.dirty) {
      const before = texts.get(name) ?? (await this.textFor(name, all[name], push.next));
      const text = updateFile(name, before, recordsIn(push.next, name), z);
      if (text === '') {
        if (all[name]) changes.push({ path: this.path(name), content: null });
        delete after[name];
        delete allAfter[name];
      } else {
        const sha = await blobSha(text);
        if (sha !== all[name]) changes.push({ path: this.path(name), content: text });
        after[name] = allAfter[name] = sha;
      }
    }
    if (changes.length) {
      const tree = await gh.createTree(root, changes);
      const commit = await gh.createCommit(`Todo: ${push.changes} change${push.changes === 1 ? '' : 's'}`, tree, [head]);
      if (!(exists ? await gh.moveBranch(branch, commit) : await gh.createBranch(branch, commit))) throw new Moved(branch);
      meta.head = commit;
      meta.root = tree;
      meta.branch = branch;
    }
    meta.all = allAfter;
    meta.files = after;
    meta.records = this.prune(push.next, now);
    this.saveMeta();
    forgetDeleted(deleted, kv);
    forgetTouched(touched, kv);
    return { pulled, pushed: changes.length ? push.changes : 0 };
  }

  /** Forget old records this device no longer holds, so the bookkeeping does not grow for ever. */
  private prune(recs: Recs, now: number): Record<string, [string, string]> {
    const z = this.zone();
    const mine = stateRecords(this.d.state, z);
    const cutoff = now - HISTORY_DAYS * DAY_MS;
    const out: Record<string, [string, string]> = {};
    for (const [id, r] of recs) {
      const day = fileDay(r.file);
      if (day && dayStart(day, z) < cutoff && !mine.has(id)) continue;
      out[id] = [r.file, r.line];
    }
    return out;
  }

  /**
   * Squash a finished day's branch into the base branch through its pull
   * request. Returns null when the branch is merged and gone, otherwise why
   * it could not be: the caller keeps working on the branch.
   */
  private async closeDay(branch: string): Promise<string | null> {
    const { gh, base } = this.d;
    const day = dayOf(branch);
    const title = `Todo ${day}`;
    try {
      const cmp = await gh.compare(base, branch);
      if (cmp.ahead === 0 || cmp.files === 0) {
        await gh.deleteBranch(branch);
        return null;
      }
      const pull = (await gh.openPull(branch, base)) ?? (await gh.createPull(branch, base, title, `Everything that changed on the todo list on ${day}, squashed into one commit.`));
      for (let attempt = 0; attempt < 4; attempt++) {
        const head = await gh.branch(branch);
        if (!head) return null; // merged and removed by the workflow or another device meanwhile
        if (await gh.squash(pull, title, head)) {
          // Only remove the branch if nothing was pushed to it after the squash.
          if ((await gh.branch(branch)) === head) await gh.deleteBranch(branch);
          return null;
        }
        if (attempt === 0) {
          // Either GitHub is still working out whether it can merge, or the base branch changed the same lines.
          const baseHead = (await gh.branch(base))!;
          if ((await gh.merge(branch, baseHead, `Merge ${base} into ${branch}`)) === 'conflict') {
            await this.exchange(head, branch, true);
            await this.mergeBase(branch, baseHead);
          }
        }
        await this.wait(1500);
      }
      return `GitHub would not merge ${branch} into ${base}. Check that the repository allows squash merging and that its pull request needs no review or checks. Syncing continues on ${branch}.`;
    } catch (e) {
      if (e instanceof Moved || !(e instanceof ApiError) || e.status === 0 || e.status === 401) throw e;
      return `Could not merge ${branch} into ${base}: ${e.message}. Syncing continues on ${branch}.`;
    }
  }

  /**
   * The base branch and `branch` changed the same files in ways GitHub
   * cannot merge. Merge them record by record against their common
   * ancestor and commit the result to `branch` as a merge commit. Call
   * straight after exchange() with that branch. Returns records taken.
   */
  private async mergeBase(branch: string, baseHead: string): Promise<number> {
    const { gh, state } = this.d;
    const meta = this.meta;
    const head = meta.head!;
    const now = this.now();
    const z = this.zone();
    const [theirs, mine, ancestor] = await Promise.all([this.folderAt(baseHead), this.folderAt(head), gh.compare(this.d.base, branch).then((c) => this.folderAt(c.mergeBase))]);
    const differing = [...new Set([...theirs.files.keys(), ...mine.files.keys()])].filter((n) => theirs.files.get(n) !== mine.files.get(n)).sort();
    // Files this device has read at their current version are merged record by record.
    const names = differing.filter((n) => mine.files.get(n) === meta.files[n]);
    const inScope = new Set(names);
    const ours = this.baseRecords();
    const theirText = new Map<string, string>();
    const remote: Recs = new Map();
    const base: Recs = new Map();
    const raw = new Map(
      await Promise.all(
        names.map(async (name) => {
          const t = theirs.files.get(name);
          const a = ancestor.files.get(name);
          return [name, { theirs: t ? await gh.blob(t) : '', ancestor: a ? await gh.blob(a) : '' }] as const;
        }),
      ),
    );
    for (const name of names) {
      const text = adoptIds(
        name,
        raw.get(name)!.theirs,
        z,
        () => this.adopts(name, now),
        (id) => (remote.has(id) && remote.get(id)!.file !== name) || (ours.has(id) && ours.get(id)!.file !== name && !inScope.has(ours.get(id)!.file)),
      ).text;
      theirText.set(name, text);
      for (const [id, line] of parseFile(name, text, z)) remote.set(id, { file: name, line });
      for (const [id, line] of parseFile(name, raw.get(name)!.ancestor, z)) base.set(id, { file: name, line });
    }

    // On this side, "edited" means the day branch differs from the common ancestor.
    const plan = planPull(stateRecords(state, z), remote, base, { deleted: new Set(), edited: (_id, l, b) => l !== b });
    for (const id of plan.drop) removeRecord(state, id);
    for (const [id, rec] of plan.take) applyRecord(state, id, rec, now, z);
    if (plan.take.length + plan.drop.length) {
      sweep(state, now);
      tidy(state);
      this.d.onPulled();
    }

    // Start from the base branch's records, minus what the day branch deleted, then lay ours over them.
    const next: Recs = new Map();
    for (const [id, r] of remote) if (ours.has(id) || !base.has(id)) next.set(id, r);
    for (const [id, l] of stateRecords(state, z)) {
      const file = ours.get(id)?.file ?? remote.get(id)?.file ?? l.file;
      if (inScope.has(file)) next.set(id, { file, line: l.line });
    }
    // Held by the day branch but no longer on this device (history trimmed): keep the branch's line.
    for (const [id, r] of ours) if (inScope.has(r.file) && !next.has(id) && !plan.drop.includes(id)) next.set(id, r);

    // Old files this device never read keep the day branch's version whole.
    const changes: TreeChange[] = differing
      .filter((n) => !inScope.has(n))
      .map((n) => (mine.files.has(n) ? { path: this.path(n), content: null, sha: mine.files.get(n)! } : { path: this.path(n), content: null }));
    const shas = { ...meta.files };
    const all = Object.fromEntries(mine.files);
    for (const name of names) {
      const after = updateFile(name, theirText.get(name)!, recordsIn(next, name), z);
      if (after === '') {
        if (theirs.files.has(name)) changes.push({ path: this.path(name), content: null });
        delete shas[name];
        delete all[name];
      } else {
        const sha = await blobSha(after);
        if (sha !== theirs.files.get(name)) changes.push({ path: this.path(name), content: after });
        shas[name] = all[name] = sha;
      }
    }
    const tree = changes.length ? await gh.createTree(theirs.root, changes) : theirs.root;
    const commit = await gh.createCommit(`Merge ${this.d.base} into ${branch}`, tree, [head, baseHead]);
    if (!(await gh.moveBranch(branch, commit))) throw new Moved(branch);

    const records = this.baseRecords();
    for (const [id, r] of records) if (inScope.has(r.file)) records.delete(id);
    for (const [id, r] of next) records.set(id, r);
    meta.head = commit;
    meta.root = tree;
    meta.branch = branch;
    meta.all = all;
    meta.files = shas;
    meta.records = this.prune(records, now);
    this.saveMeta();
    return plan.take.length + plan.drop.length;
  }
}
