/**
 * An in-memory stand-in for the GitHub REST endpoints sync uses, with real
 * git semantics for refs, trees, merges and squash merges. Merges conflict
 * whenever both sides changed the same file, which is stricter than git.
 */
import { createHash } from 'node:crypto';

type Files = Map<string, string>; // path -> blob sha
interface Commit {
  tree: string;
  parents: string[];
  message: string;
}
interface TreeObj {
  entries: Array<{ path: string; type: 'blob' | 'tree'; sha: string }>;
}

const sha1 = (s: string | Buffer) => createHash('sha1').update(s).digest('hex');

export class FakeGitHub {
  blobs = new Map<string, string>();
  trees = new Map<string, TreeObj>();
  commits = new Map<string, Commit>();
  refs = new Map<string, string>();
  pulls: Array<{ number: number; head: string; base: string; state: 'open' | 'closed'; title: string; merged?: boolean }> = [];
  /** Every request made, as "METHOD path". */
  calls: string[] = [];
  /** Make the next n squash attempts report "not mergeable yet". */
  squashNotReady = 0;
  /** The repository forbids squash merging (or requires a review): every squash is refused. */
  squashForbidden = false;
  isPrivate = true;

  constructor(readonly repo = 'me/notes') {
    this.refs.set('main', this.commit(this.build(new Map()), [], 'init'));
  }

  // ----- object store -----
  blob(text: string): string {
    const body = Buffer.from(text, 'utf8');
    const sha = sha1(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body]));
    this.blobs.set(sha, text);
    return sha;
  }
  build(files: Files, prefix = ''): string {
    const entries: TreeObj['entries'] = [];
    const dirs = new Set<string>();
    for (const [path, sha] of files) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash < 0) entries.push({ path: rest, type: 'blob', sha });
      else dirs.add(rest.slice(0, slash));
    }
    for (const dir of dirs) entries.push({ path: dir, type: 'tree', sha: this.build(files, `${prefix}${dir}/`) });
    entries.sort((a, b) => a.path.localeCompare(b.path));
    const sha = sha1(`tree ${JSON.stringify(entries)}`);
    this.trees.set(sha, { entries });
    return sha;
  }
  flatten(tree: string, prefix = '', out: Files = new Map()): Files {
    for (const e of this.trees.get(tree)!.entries) {
      if (e.type === 'blob') out.set(prefix + e.path, e.sha);
      else this.flatten(e.sha, `${prefix}${e.path}/`, out);
    }
    return out;
  }
  commit(tree: string, parents: string[], message: string): string {
    const sha = sha1(`commit ${tree} ${parents.join(',')} ${message} ${this.commits.size}`);
    this.commits.set(sha, { tree, parents, message });
    return sha;
  }
  filesAt(commit: string): Files {
    return this.flatten(this.commits.get(commit)!.tree);
  }
  ancestors(commit: string): Set<string> {
    const seen = new Set<string>();
    const todo = [commit];
    while (todo.length) {
      const c = todo.pop()!;
      if (seen.has(c)) continue;
      seen.add(c);
      todo.push(...this.commits.get(c)!.parents);
    }
    return seen;
  }
  mergeBase(a: string, b: string): string {
    const inA = this.ancestors(a);
    const todo = [b];
    const seen = new Set<string>();
    while (todo.length) {
      const c = todo.shift()!;
      if (inA.has(c)) return c;
      if (seen.has(c)) continue;
      seen.add(c);
      todo.push(...this.commits.get(c)!.parents);
    }
    throw new Error('unrelated histories');
  }
  /** Three-way merge of whole files; null on conflict. */
  merged(ours: string, theirs: string): Files | null {
    const base = this.filesAt(this.mergeBase(ours, theirs));
    const a = this.filesAt(ours);
    const b = this.filesAt(theirs);
    const out: Files = new Map();
    for (const path of new Set([...base.keys(), ...a.keys(), ...b.keys()])) {
      const [vm, va, vb] = [base.get(path), a.get(path), b.get(path)];
      let v: string | undefined;
      if (vb === vm || va === vb) v = va;
      else if (va === vm) v = vb;
      else return null;
      if (v) out.set(path, v);
    }
    return out;
  }

  // ----- test helpers -----
  /** Text of a file on a branch, or null. */
  read(branch: string, path: string): string | null {
    const sha = this.filesAt(this.refs.get(branch)!).get(path);
    return sha ? this.blobs.get(sha)! : null;
  }
  /** Commit files straight to a branch, as another git client would. */
  write(branch: string, files: Record<string, string | null>, message = 'edit'): string {
    const head = this.refs.get(branch)!;
    const flat = this.filesAt(head);
    for (const [path, text] of Object.entries(files)) {
      if (text === null) flat.delete(path);
      else flat.set(path, this.blob(text));
    }
    const sha = this.commit(this.build(flat), [head], message);
    this.refs.set(branch, sha);
    return sha;
  }
  /** Commit messages on a branch, newest first, following first parents. */
  log(branch: string): string[] {
    const out: string[] = [];
    for (let c = this.refs.get(branch); c; c = this.commits.get(c)!.parents[0]) out.push(this.commits.get(c)!.message);
    return out;
  }

  // ----- HTTP -----
  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? 'GET';
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname).replace(`/repos/${this.repo}`, '') || '/';
    this.calls.push(`${method} ${path}`);
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, any>) : {};
    const json = (data: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(data), { status });
    const missing = () => json({ message: 'Not Found' }, 404);
    let m: RegExpExecArray | null;

    if (path === '/user') return json({ login: 'me' });
    if (path === '/') return json({ default_branch: 'main', private: this.isPrivate, allow_squash_merge: !this.squashForbidden, permissions: { push: true } });
    if ((m = /^\/git\/matching-refs\/heads\/(.*)$/.exec(path))) {
      const prefix = m[1]!;
      if (prefix.endsWith('/')) return json({ message: 'Request path could not be canonicalized.' }, 400);
      return json([...this.refs].filter(([n]) => n.startsWith(prefix)).map(([n, sha]) => ({ ref: `refs/heads/${n}`, object: { sha } })));
    }
    if ((m = /^\/git\/ref\/heads\/(.+)$/.exec(path))) {
      const sha = this.refs.get(m[1]!);
      return sha ? json({ object: { sha } }) : missing();
    }
    if (method === 'GET' && (m = /^\/git\/commits\/(.+)$/.exec(path))) {
      const c = this.commits.get(m[1]!);
      return c ? json({ sha: m[1], tree: { sha: c.tree } }) : missing();
    }
    if (method === 'GET' && (m = /^\/git\/trees\/(.+)$/.exec(path))) {
      const tree = this.trees.get(m[1]!);
      return tree ? json({ sha: m[1], tree: tree.entries }) : missing();
    }
    if ((m = /^\/git\/blobs\/(.+)$/.exec(path))) {
      const text = this.blobs.get(m[1]!);
      return text === undefined ? missing() : new Response(text, { status: 200 });
    }
    if (method === 'POST' && path === '/git/trees') {
      const flat = this.flatten(body.base_tree);
      for (const e of body.tree as Array<{ path: string; content?: string; sha?: string | null }>) {
        if (e.content !== undefined) flat.set(e.path, this.blob(e.content));
        else if (e.sha) flat.set(e.path, e.sha);
        else flat.delete(e.path);
      }
      return json({ sha: this.build(flat) }, 201);
    }
    if (method === 'POST' && path === '/git/commits') return json({ sha: this.commit(body.tree, body.parents, body.message) }, 201);
    if (method === 'POST' && path === '/git/refs') {
      const name = (body.ref as string).replace('refs/heads/', '');
      if (this.refs.has(name)) return json({ message: 'Reference already exists' }, 422);
      this.refs.set(name, body.sha);
      return json({}, 201);
    }
    if ((m = /^\/git\/refs\/heads\/(.+)$/.exec(path))) {
      const name = m[1]!;
      const head = this.refs.get(name);
      if (!head) return json({ message: 'Reference does not exist' }, 422);
      if (method === 'DELETE') {
        this.refs.delete(name);
        return json(null, 204);
      }
      if (!this.ancestors(body.sha).has(head)) return json({ message: 'Update is not a fast forward' }, 422);
      this.refs.set(name, body.sha);
      return json({});
    }
    if (method === 'POST' && path === '/merges') {
      const ours = this.refs.get(body.base)!;
      const theirs = this.refs.get(body.head) ?? body.head;
      if (this.ancestors(ours).has(theirs)) return json(null, 204);
      const files = this.merged(ours, theirs);
      if (!files) return json({ message: 'Merge conflict' }, 409);
      const sha = this.commit(this.build(files), [ours, theirs], body.commit_message);
      this.refs.set(body.base, sha);
      return json({ sha }, 201);
    }
    if ((m = /^\/compare\/(.+)\.\.\.(.+)$/.exec(path))) {
      const base = this.refs.get(m[1]!)!;
      const head = this.refs.get(m[2]!)!;
      const mb = this.mergeBase(base, head);
      const [a, b] = [this.filesAt(mb), this.filesAt(head)];
      const files = [...new Set([...a.keys(), ...b.keys()])].filter((p) => a.get(p) !== b.get(p));
      const behind = this.ancestors(base);
      return json({ ahead_by: [...this.ancestors(head)].filter((c) => !behind.has(c)).length, files, merge_base_commit: { sha: mb } });
    }
    if ((m = /^\/contents\/(.+)$/.exec(path))) {
      if (method === 'GET') {
        const sha = this.filesAt(this.refs.get(u.searchParams.get('ref')!)!).get(m[1]!);
        return sha ? json({ sha }) : missing();
      }
      this.write(body.branch, { [m[1]!]: Buffer.from(body.content, 'base64').toString('utf8') }, body.message);
      return json({}, 201);
    }
    if (path === '/pulls' && method === 'GET') {
      const head = u.searchParams.get('head')!.split(':')[1];
      const state = u.searchParams.get('state');
      return json(this.pulls.filter((p) => p.state === state && p.head === head && p.base === u.searchParams.get('base')).map((p) => ({ ...p, merged_at: p.merged ? 'then' : null })));
    }
    if (path === '/pulls' && method === 'POST') {
      const pull = { number: this.pulls.length + 1, head: body.head as string, base: body.base as string, state: 'open' as const, title: body.title as string };
      this.pulls.push(pull);
      return json(pull, 201);
    }
    if ((m = /^\/pulls\/(\d+)\/merge$/.exec(path))) {
      const pull = this.pulls[Number(m[1]) - 1]!;
      const base = this.refs.get(pull.base)!;
      const head = this.refs.get(pull.head)!;
      if (this.squashForbidden) return json({ message: 'Squash merges are not allowed on this repository.' }, 405);
      if (body.sha !== head) return json({ message: 'Head branch was modified. Review and try the merge again.' }, 409);
      if (this.squashNotReady > 0) {
        this.squashNotReady--;
        return json({ message: 'Pull Request is not mergeable' }, 405);
      }
      const files = this.merged(base, head);
      if (!files) return json({ message: 'Pull Request is not mergeable' }, 405);
      this.refs.set(pull.base, this.commit(this.build(files), [base], body.commit_title));
      pull.state = 'closed';
      pull.merged = true;
      return json({ merged: true });
    }
    throw new Error(`fake GitHub: unhandled ${method} ${path}`);
  };
}
