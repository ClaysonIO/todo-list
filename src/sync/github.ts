/** The slice of the GitHub REST API that sync needs. */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface TreeEntry {
  path: string;
  type: string;
  sha: string;
}

export interface TreeChange {
  path: string;
  /** New text; null deletes the file. */
  content: string | null;
  /** Instead of `content`: point the path at a blob that already exists. */
  sha?: string;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const API = 'https://api.github.com';

export class GitHub {
  constructor(
    private readonly repo: string,
    private readonly token: () => Promise<string>,
    private readonly fetchFn: FetchLike = (url, init) => fetch(url, init),
  ) {}

  private async send(method: string, path: string, body?: unknown, accept = 'application/vnd.github+json'): Promise<Response> {
    const init: RequestInit = {
      method,
      // GitHub lets browsers cache GETs for a minute; a stale branch head would break sync.
      cache: 'no-store',
      headers: {
        Accept: accept,
        Authorization: `Bearer ${await this.token()}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    let res: Response;
    try {
      res = await this.fetchFn(path.startsWith('/') ? `${API}${path}` : `${API}/repos/${this.repo}/${path}`, init);
    } catch {
      throw new ApiError(0, 'No connection to GitHub');
    }
    return res;
  }

  private async fail(res: Response): Promise<never> {
    let message = `GitHub error ${res.status}`;
    try {
      const data = (await res.json()) as { message?: string };
      if (data.message) message = `${data.message} (${res.status})`;
    } catch {
      /* no body */
    }
    throw new ApiError(res.status, message);
  }

  /** JSON response, or null when the status is one of `allow`. */
  private async json<T>(method: string, path: string, body?: unknown, allow: number[] = []): Promise<T | null> {
    const res = await this.send(method, path, body);
    if (allow.includes(res.status)) return null;
    if (!res.ok) return this.fail(res);
    return res.status === 204 ? null : ((await res.json()) as T);
  }

  async user(): Promise<string> {
    return (await this.json<{ login: string }>('GET', '/user'))!.login;
  }

  async repoInfo(): Promise<{ defaultBranch: string; canPush: boolean; isPrivate: boolean; allowsSquash: boolean }> {
    const r = (await this.json<{ default_branch: string; private?: boolean; allow_squash_merge?: boolean; permissions?: { push?: boolean } }>('GET', `/repos/${this.repo}`))!;
    // allow_squash_merge is only shown to people who can push; absent means unknown, not off.
    return { defaultBranch: r.default_branch, canPush: r.permissions?.push !== false, isPrivate: r.private !== false, allowsSquash: r.allow_squash_merge !== false };
  }

  /** Branches whose name starts with `prefix`. */
  async branches(prefix: string): Promise<Array<{ name: string; sha: string }>> {
    const refs = (await this.json<Array<{ ref: string; object: { sha: string } }>>('GET', `git/matching-refs/heads/${prefix.replace(/\/$/, '')}?per_page=100`))!;
    return refs.map((r) => ({ name: r.ref.replace(/^refs\/heads\//, ''), sha: r.object.sha })).filter((b) => b.name.startsWith(prefix));
  }

  async branch(name: string): Promise<string | null> {
    const ref = await this.json<{ object: { sha: string } }>('GET', `git/ref/heads/${name}`, undefined, [404]);
    return ref?.object.sha ?? null;
  }

  /** Sha of a commit's root tree. */
  async commitTree(commit: string): Promise<string> {
    return (await this.json<{ tree: { sha: string } }>('GET', `git/commits/${commit}`))!.tree.sha;
  }

  async tree(sha: string): Promise<{ sha: string; entries: TreeEntry[] }> {
    const t = (await this.json<{ tree: TreeEntry[] }>('GET', `git/trees/${sha}`))!;
    return { sha, entries: t.tree };
  }

  async blob(sha: string): Promise<string> {
    const res = await this.send('GET', `git/blobs/${sha}`, undefined, 'application/vnd.github.raw+json');
    if (!res.ok) return this.fail(res);
    return res.text();
  }

  async createTree(baseTree: string, changes: TreeChange[]): Promise<string> {
    const tree = changes.map((c) => (c.sha ? { path: c.path, mode: '100644', type: 'blob', sha: c.sha } : c.content === null ? { path: c.path, mode: '100644', type: 'blob', sha: null } : { path: c.path, mode: '100644', type: 'blob', content: c.content }));
    return (await this.json<{ sha: string }>('POST', 'git/trees', { base_tree: baseTree, tree }))!.sha;
  }

  async createCommit(message: string, tree: string, parents: string[]): Promise<string> {
    return (await this.json<{ sha: string }>('POST', 'git/commits', { message, tree, parents }))!.sha;
  }

  /** Fast-forward a branch. False when it moved under us. */
  async moveBranch(name: string, sha: string): Promise<boolean> {
    const res = await this.send('PATCH', `git/refs/heads/${name}`, { sha, force: false });
    if (res.status === 422 || res.status === 409) return false;
    if (!res.ok) return this.fail(res);
    return true;
  }

  /** False when the branch already exists. */
  async createBranch(name: string, sha: string): Promise<boolean> {
    const res = await this.send('POST', 'git/refs', { ref: `refs/heads/${name}`, sha });
    if (res.status === 422) return false;
    if (!res.ok) return this.fail(res);
    return true;
  }

  async deleteBranch(name: string): Promise<void> {
    await this.json('DELETE', `git/refs/heads/${name}`, undefined, [404, 422]);
  }

  /** Merge `head` into branch `into` on the server. */
  async merge(into: string, head: string, message: string): Promise<{ sha: string } | 'nothing' | 'conflict'> {
    const res = await this.send('POST', 'merges', { base: into, head, commit_message: message });
    if (res.status === 204) return 'nothing';
    if (res.status === 409) return 'conflict';
    if (!res.ok) return this.fail(res);
    return { sha: ((await res.json()) as { sha: string }).sha };
  }

  async compare(base: string, head: string): Promise<{ ahead: number; files: number; mergeBase: string }> {
    const c = (await this.json<{ ahead_by: number; files?: unknown[]; merge_base_commit: { sha: string } }>('GET', `compare/${base}...${head}`))!;
    return { ahead: c.ahead_by, files: c.files?.length ?? 0, mergeBase: c.merge_base_commit.sha };
  }

  async openPull(head: string, base: string): Promise<number | null> {
    const owner = this.repo.split('/')[0];
    const list = (await this.json<Array<{ number: number }>>('GET', `pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}&base=${encodeURIComponent(base)}`))!;
    return list[0]?.number ?? null;
  }

  /** Whether a pull request from `head` into `base` was merged. */
  async wasMerged(head: string, base: string): Promise<boolean> {
    const owner = this.repo.split('/')[0];
    const list = (await this.json<Array<{ merged_at: string | null }>>('GET', `pulls?state=closed&per_page=20&head=${encodeURIComponent(`${owner}:${head}`)}&base=${encodeURIComponent(base)}`))!;
    return list.some((p) => p.merged_at !== null);
  }

  async createPull(head: string, base: string, title: string, body: string): Promise<number> {
    return (await this.json<{ number: number }>('POST', 'pulls', { head, base, title, body }))!.number;
  }

  /**
   * Squash-merge a pull request, but only if its branch is still at `sha`,
   * so a commit pushed a moment ago is never left out. False when GitHub
   * will not merge it (yet): conflicts, still checking, the branch moved,
   * or a rule of the repository forbids it.
   */
  async squash(pull: number, title: string, sha: string): Promise<boolean> {
    const res = await this.send('PUT', `pulls/${pull}/merge`, { merge_method: 'squash', commit_title: title, commit_message: '', sha });
    if (res.status === 405 || res.status === 409 || res.status === 422) return false;
    if (!res.ok) return this.fail(res);
    return true;
  }

  /** Create or replace one file with a commit straight onto `branch`. */
  async putFile(path: string, content: string, message: string, branch: string): Promise<void> {
    const existing = await this.json<{ sha: string }>('GET', `contents/${path}?ref=${encodeURIComponent(branch)}`, undefined, [404]);
    const bytes = new TextEncoder().encode(content);
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    await this.json('PUT', `contents/${path}`, { message, content: btoa(binary), branch, ...(existing ? { sha: existing.sha } : {}) });
  }
}

/** The sha git gives a blob with this text, so a pushed file's sha is known without asking. */
export async function blobSha(text: string): Promise<string> {
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  const digest = await crypto.subtle.digest('SHA-1', all);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
