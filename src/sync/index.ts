/**
 * What the rest of the app sees of GitHub sync. Cheap to import: the engine,
 * the API client and sign-in are loaded only once sync is switched on.
 */
import type { State } from '../types';
import type { Engine } from './engine';
import type { GitHub } from './github';
import { BRANCH_PREFIX, loadConfig, noteDeleted, saveConfig, type SyncConfig } from './local';

export type { SyncConfig };

export interface SyncStatus {
  phase: 'off' | 'idle' | 'syncing' | 'error';
  /** When the last sync finished successfully. */
  at?: number;
  branch?: string;
  error?: string;
}

/** Wait this long after a change before pushing, so a burst of edits is one commit. */
const PUSH_DELAY_MS = 20_000;
/** How often to look for changes from other devices while the app is open. */
const POLL_MS = 5 * 60_000;

export interface SignInPrompt {
  code: string;
  url: string;
}

export class Sync {
  private config: SyncConfig | null = loadConfig();
  private engine: Engine | null = null;
  private gh: GitHub | null = null;
  private current: SyncStatus = { phase: this.config ? 'idle' : 'off' };
  private timer: number | undefined;
  private running = false;
  private again = false;
  private dirty = false;
  private listener: ((s: SyncStatus) => void) | null = null;
  private signInCancelled = false;

  constructor(
    private readonly state: State,
    /** State was changed by a sync: save it and redraw. */
    private readonly onPulled: () => void,
  ) {}

  getConfig(): SyncConfig | null {
    return this.config;
  }
  status(): SyncStatus {
    return this.current;
  }
  onStatus(fn: ((s: SyncStatus) => void) | null): void {
    this.listener = fn;
  }
  private setStatus(s: SyncStatus): void {
    this.current = s;
    this.listener?.(s);
  }

  /** Begin syncing if it is set up. Call once, after the first paint. */
  start(): void {
    if (!this.config) return;
    void this.run();
    setInterval(() => {
      if (document.visibilityState === 'visible') void this.run();
    }, POLL_MS);
    document.addEventListener('visibilitychange', () => {
      // Leaving the app: push now rather than hope the timer fires. Coming back: look for news.
      if (document.visibilityState === 'visible' || this.dirty) void this.run();
    });
    window.addEventListener('online', () => void this.run());
  }

  /** The user changed something. */
  changed(): void {
    if (!this.config) return;
    this.dirty = true;
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.run(), PUSH_DELAY_MS);
  }

  /** The user deleted a task or schedule: remove it from the repository too. */
  deleted(id: string): void {
    noteDeleted(id);
  }

  syncNow(): Promise<void> {
    return this.run();
  }

  private async client(config: SyncConfig): Promise<GitHub> {
    const { GitHub } = await import('./github');
    return new GitHub(config.repo, async () => {
      const c = this.config ?? config;
      if (c.tokenExpiresAt && Date.now() > c.tokenExpiresAt - 60_000) {
        const { refresh } = await import('./auth');
        const fresh = await refresh(c);
        if (fresh && this.config) {
          const { refreshToken: _r, tokenExpiresAt: _e, ...rest } = this.config;
          this.config = { ...rest, ...fresh };
          saveConfig(this.config);
          return fresh.token;
        }
      }
      return c.token;
    });
  }

  private async run(): Promise<void> {
    const config = this.config;
    if (!config) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    window.clearTimeout(this.timer);
    this.dirty = false;
    this.setStatus({ ...this.current, phase: 'syncing' });
    try {
      if (!this.engine) {
        const { Engine } = await import('./engine');
        this.gh = await this.client(config);
        this.engine = new Engine({ state: this.state, gh: this.gh, repo: config.repo, folder: config.folder, base: config.base, kv: localStorage, onPulled: this.onPulled });
      }
      const result = await this.engine.sync();
      if (this.config === config) this.setStatus({ phase: 'idle', at: Date.now(), branch: result.branch });
    } catch (e) {
      const status = (e as { status?: number }).status;
      const error = status === 401 ? 'GitHub no longer accepts this sign-in. Disconnect and connect again.' : e instanceof Error ? e.message : String(e);
      if (this.config === config) this.setStatus({ ...this.current, phase: 'error', error });
      this.dirty = true; // retried on the next poll, change or return to the app
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        void this.run();
      }
    }
  }

  /** Check the repository and token, then switch sync on. Throws with a message to show. */
  async connect(repo: string, folder: string, tokens: Pick<SyncConfig, 'token' | 'refreshToken' | 'tokenExpiresAt'>): Promise<void> {
    repo = repo
      .trim()
      .replace(/^https?:\/\/github\.com\//, '')
      .replace(/\.git$/, '')
      .replace(/\/+$/, '');
    folder = folder.trim().replace(/^\/+|\/+$/g, '');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Enter the repository as owner/name.');
    if (!tokens.token.trim()) throw new Error('Enter a token.');
    const draft: SyncConfig = { ...tokens, token: tokens.token.trim(), repo, folder, base: 'main', user: '' };
    const gh = await this.client(draft);
    let info;
    try {
      draft.user = await gh.user();
      info = await gh.repoInfo();
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 401) throw new Error('GitHub did not accept the token.');
      if (status === 404) throw new Error(`${repo} was not found, or this sign-in has no access to it.`);
      throw e;
    }
    if (!info.canPush) throw new Error(`This sign-in cannot write to ${repo}.`);
    draft.base = info.defaultBranch;
    this.config = draft;
    saveConfig(draft);
    this.engine = null;
    this.setStatus({ phase: 'idle' });
    const first = !this.started;
    this.started = true;
    if (first) this.start();
    else void this.run();
  }
  private started = loadConfig() !== null;

  async canSignIn(): Promise<boolean> {
    return (await import('./auth')).canSignIn();
  }

  /** Sign in on github.com with a one-time code, then connect. `show` receives the code to display. */
  async signIn(repo: string, folder: string, show: (prompt: SignInPrompt) => void): Promise<void> {
    const auth = await import('./auth');
    this.signInCancelled = false;
    const code = await auth.requestDeviceCode();
    show({ code: code.user_code, url: code.verification_uri });
    const tokens = await auth.waitForSignIn(code, () => this.signInCancelled);
    await this.connect(repo, folder, tokens);
  }

  cancelSignIn(): void {
    this.signInCancelled = true;
  }

  /** Stop syncing and forget the token. The repository and this device's data are left as they are. */
  disconnect(): void {
    this.config = null;
    this.engine = null;
    window.clearTimeout(this.timer);
    saveConfig(null);
    this.setStatus({ phase: 'off' });
  }

  /** Commit the close-day workflow to the repository's base branch. */
  async installWorkflow(): Promise<void> {
    const config = this.config;
    if (!config) return;
    const [{ default: template }, gh] = await Promise.all([import('./close-day.yml?raw'), this.client(config)]);
    const yml = template.replace('__TIMEZONE__', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC').replace('__BASE__', config.base);
    try {
      await gh.putFile('.github/workflows/todo-close-day.yml', yml, 'Add the Quick Todo close-day workflow', config.base);
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 403 || status === 404) throw new Error('This sign-in may not add workflows. Add the file by hand: see the README.');
      throw e;
    }
  }
}

export { BRANCH_PREFIX };
