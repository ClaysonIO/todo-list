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

import { lastNightlyBoundary, localDateKey, setIdGuard, sweep, uid } from '../store';
import type { State } from '../types';
import { ApiError, blobSha, type GitHub, type TreeChange } from './github';
import { BRANCH_PREFIX, META_KEY, forgetDeleted, loadDeleted, type KeyValue } from './local';
import { CONFIG_FILE, adoptIds, dayStart, fileDay, parseFile, updateFile } from './markdown';
import { applyRecord, planPull, planPush, recordsIn, removeRecord, stateRecords, tidy, type Rec, type Recs } from './records';

/** Day files older than this are only read when this device holds something that belongs in them. */
export const HISTORY_DAYS = 90;

/** The day a moment belongs to: it changes at 1:00 am, not midnight. */
export function workDay(now: number): string {
  return localDateKey(lastNightlyBoundary(now));
}

interface Meta {
  /** repo|folder|base this bookkeeping is for. */
  key: string;
  /** Commit both sides agreed on at the last sync, and its root tree. */
  head: string | null;
  root: string | null;
  /** Base-branch commit last looked at, and the sha of the sync folder in it. */
  baseHead: string | null;
  baseFolder: string | null;
  /** Blob sha of each file in the sync folder at `head`. */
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
}

class Moved extends Error {}

interface Folder {
  /** Root tree of the commit. */
  root: string;
  /** Tree sha of the sync folder, null when it does not exist. */
  sha: string | null;
  /** Day files and config.md: name -> blob sha. */
  files: Map<string, string>;
}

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
      if (m && m.key === key && m.files && m.records) return m;
    } catch {
      /* start over */
    }
    return { key, head: null, root: null, baseHead: null, baseFolder: null, files: {}, records: {} };
  }

  private saveMeta(): void {
    try {
      this.d.kv.setItem(META_KEY, JSON.stringify(this.meta));
    } catch {
      /* quota: the next sync just re-reads more */
    }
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
    const today = workDay(this.now());
    let dayBranches = (await gh.branches(BRANCH_PREFIX)).filter((b) => /^\d{4}-\d\d-\d\d$/.test(b.name.slice(BRANCH_PREFIX.length)));
    dayBranches.sort((a, b) => a.name.localeCompare(b.name));

    // Days that are over: squash each into the base branch.
    for (const b of dayBranches.filter((b) => b.name.slice(BRANCH_PREFIX.length) < today)) await this.closeDay(b.name, b.sha);
    dayBranches = dayBranches.filter((b) => b.name.slice(BRANCH_PREFIX.length) >= today);

    const baseHead = await gh.branch(base);
    if (!baseHead) throw new ApiError(404, `Branch ${base} not found`);
    const branch = `${BRANCH_PREFIX}${today}`;
    // A branch dated after today comes from a device in a later time zone: work there rather than fork the day.
    const current = dayBranches.find((b) => b.name === branch) ?? dayBranches[dayBranches.length - 1];
    if (!current) {
      this.seenFolder = undefined;
      const r = await this.exchange(baseHead, branch, false);
      this.meta.baseHead = baseHead;
      if (this.seenFolder !== undefined) this.meta.baseFolder = this.seenFolder;
      this.saveMeta();
      return { branch, ...r };
    }

    // Pick up edits made straight on the base branch (say, from Obsidian) during the day.
    let head = current.sha;
    let conflict = false;
    let baseFolder = this.meta.baseFolder;
    if (baseHead !== this.meta.baseHead) {
      baseFolder = (await this.folderAt(baseHead)).sha;
      if (baseFolder !== this.meta.baseFolder) {
        const merged = await gh.merge(current.name, baseHead, `Merge ${base} into ${current.name}`);
        if (merged === 'conflict') conflict = true;
        else if (merged !== 'nothing') head = merged.sha;
      }
    }
    const r = await this.exchange(head, current.name, true);
    if (conflict) r.pulled += await this.mergeBase(current.name, baseHead);
    this.meta.baseHead = baseHead;
    this.meta.baseFolder = baseFolder;
    this.saveMeta();
    return { branch: current.name, ...r };
  }

  /**
   * Pull from and push to the commit `head`. With `exists` false, `head` is
   * the base branch and the first push creates `branch` from it.
   */
  private async exchange(head: string, branch: string, exists: boolean): Promise<{ pulled: number; pushed: number }> {
    const { gh, state } = this.d;
    const meta = this.meta;
    const now = this.now();
    const deleted = loadDeleted(this.d.kv);
    const gone = new Set(deleted);
    const base = this.baseRecords();
    const remote: Recs = new Map(base);
    const texts = new Map<string, string>();
    const shas: Record<string, string> = { ...meta.files };
    let root = meta.root;

    if (head !== meta.head || !root) {
      const folder = await this.folderAt(head);
      root = folder.root;
      this.seenFolder = folder.sha;
      const cutoff = now - HISTORY_DAYS * 86_400_000;
      const mine = new Set([...stateRecords(state).values()].map((r) => r.file));
      for (const id of gone) if (base.has(id)) mine.add(base.get(id)!.file);
      const wanted = (name: string) => {
        const day = fileDay(name);
        return !day || dayStart(day) >= cutoff || mine.has(name);
      };
      const changed = [...folder.files].filter(([name, sha]) => sha !== meta.files[name] && wanted(name));
      const fetched = await Promise.all(changed.map(async ([name, sha]) => [name, sha, await gh.blob(sha)] as const));
      for (const [name, sha, raw] of fetched) {
        const text = adoptIds(name, raw, () => uid(state));
        texts.set(name, text);
        shas[name] = sha;
        for (const [id, r] of remote) if (r.file === name) remote.delete(id);
        for (const [id, line] of parseFile(name, text)) remote.set(id, { file: name, line });
      }
      for (const name of Object.keys(meta.files)) {
        if (folder.files.has(name)) continue;
        delete shas[name];
        for (const [id, r] of remote) if (r.file === name) remote.delete(id);
      }
    }

    // Everything from here to the push is synchronous, so state cannot change underneath it.
    const plan = planPull(stateRecords(state), remote, base, gone);
    for (const id of plan.drop) removeRecord(state, id);
    for (const [id, rec] of plan.take) applyRecord(state, id, rec, now);
    const pulled = plan.take.length + plan.drop.length;
    if (pulled) {
      sweep(state, now);
      tidy(state);
      this.d.onPulled();
    }
    const push = planPush(stateRecords(state), remote, gone);

    const changes: TreeChange[] = [];
    for (const name of push.dirty) {
      const before = texts.get(name) ?? (shas[name] ? await gh.blob(shas[name]!) : '');
      const after = updateFile(name, before, recordsIn(push.next, name));
      if (after === '') {
        if (shas[name]) changes.push({ path: this.path(name), content: null });
        delete shas[name];
      } else {
        const sha = await blobSha(after);
        if (sha !== shas[name]) changes.push({ path: this.path(name), content: after });
        shas[name] = sha;
      }
    }
    if (changes.length) {
      const tree = await gh.createTree(root, changes);
      const commit = await gh.createCommit(`Todo: ${push.changes} change${push.changes === 1 ? '' : 's'}`, tree, [head]);
      if (!(exists ? await gh.moveBranch(branch, commit) : await gh.createBranch(branch, commit))) throw new Moved();
      head = commit;
      root = tree;
    }

    meta.head = head;
    meta.root = root;
    meta.files = shas;
    meta.records = this.prune(push.next, now);
    this.saveMeta();
    forgetDeleted(deleted, this.d.kv);
    return { pulled, pushed: changes.length ? push.changes : 0 };
  }

  /** Forget old records this device no longer holds, so the bookkeeping does not grow for ever. */
  private prune(recs: Recs, now: number): Record<string, [string, string]> {
    const mine = stateRecords(this.d.state);
    const cutoff = now - HISTORY_DAYS * 86_400_000;
    const out: Record<string, [string, string]> = {};
    for (const [id, r] of recs) {
      const day = fileDay(r.file);
      if (day && dayStart(day) < cutoff && !mine.has(id)) continue;
      out[id] = [r.file, r.line];
    }
    return out;
  }

  /** Squash a finished day's branch into the base branch through its pull request. */
  private async closeDay(branch: string, head: string): Promise<void> {
    const { gh, base } = this.d;
    const day = branch.slice(BRANCH_PREFIX.length);
    const cmp = await gh.compare(base, branch);
    if (cmp.ahead === 0 || cmp.files === 0) {
      await gh.deleteBranch(branch);
      return;
    }
    const title = `Todo ${day}`;
    const pull = (await gh.openPull(branch, base)) ?? (await gh.createPull(branch, base, title, `Everything that changed on the todo list on ${day}, squashed into one commit.`));
    for (let attempt = 0; attempt < 4; attempt++) {
      if (await gh.squash(pull, title)) {
        await gh.deleteBranch(branch);
        return;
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
    throw new Error(`Could not merge ${branch}. Open its pull request on GitHub.`);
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
    const [theirs, mine, ancestor] = await Promise.all([this.folderAt(baseHead), this.folderAt(head), gh.compare(this.d.base, branch).then((c) => this.folderAt(c.mergeBase))]);
    const differing = [...new Set([...theirs.files.keys(), ...mine.files.keys()])].filter((n) => theirs.files.get(n) !== mine.files.get(n));
    // Files this device has read at their current version are merged record by record.
    const names = differing.filter((n) => mine.files.get(n) === meta.files[n]);
    const theirText = new Map<string, string>();
    const remote: Recs = new Map();
    const base: Recs = new Map();
    await Promise.all(
      names.map(async (name) => {
        const t = theirs.files.get(name);
        const a = ancestor.files.get(name);
        const text = t ? adoptIds(name, await gh.blob(t), () => uid(state)) : '';
        theirText.set(name, text);
        for (const [id, line] of parseFile(name, text)) remote.set(id, { file: name, line });
        if (a) for (const [id, line] of parseFile(name, await gh.blob(a))) base.set(id, { file: name, line });
      }),
    );

    const plan = planPull(stateRecords(state), remote, base, new Set());
    for (const id of plan.drop) removeRecord(state, id);
    for (const [id, rec] of plan.take) applyRecord(state, id, rec, now);
    if (plan.take.length + plan.drop.length) {
      sweep(state, now);
      tidy(state);
      this.d.onPulled();
    }

    // Start from the base branch's records, minus what the day branch deleted, then lay ours over them.
    const ours = this.baseRecords();
    const next: Recs = new Map();
    for (const [id, r] of remote) if (ours.has(id) || !base.has(id)) next.set(id, r);
    const inScope = new Set(names);
    for (const [id, l] of stateRecords(state)) {
      const file = ours.get(id)?.file ?? remote.get(id)?.file ?? l.file;
      if (inScope.has(file)) next.set(id, { file, line: l.line });
    }
    // Held by the day branch but no longer on this device (history trimmed): keep the branch's line.
    for (const [id, r] of ours) if (inScope.has(r.file) && !next.has(id) && !plan.drop.includes(id)) next.set(id, r);

    // Old files it never read keep the day branch's version whole.
    const changes: TreeChange[] = differing
      .filter((n) => !names.includes(n))
      .map((n) => (mine.files.has(n) ? { path: this.path(n), content: null, sha: mine.files.get(n)! } : { path: this.path(n), content: null }));
    const shas = { ...meta.files };
    for (const name of names) {
      const after = updateFile(name, theirText.get(name)!, recordsIn(next, name));
      if (after === '') {
        if (theirs.files.has(name)) changes.push({ path: this.path(name), content: null });
        delete shas[name];
      } else {
        const sha = await blobSha(after);
        if (sha !== theirs.files.get(name)) changes.push({ path: this.path(name), content: after });
        shas[name] = sha;
      }
    }
    const tree = changes.length ? await gh.createTree(theirs.root, changes) : theirs.root;
    const commit = await gh.createCommit(`Merge ${this.d.base} into ${branch}`, tree, [head, baseHead]);
    if (!(await gh.moveBranch(branch, commit))) throw new Moved();

    const records = this.baseRecords();
    for (const [id, r] of records) if (inScope.has(r.file)) records.delete(id);
    for (const [id, r] of next) records.set(id, r);
    meta.head = commit;
    meta.root = tree;
    meta.files = shas;
    meta.records = this.prune(records, now);
    this.saveMeta();
    return plan.take.length + plan.drop.length;
  }
}

export type { Rec };
