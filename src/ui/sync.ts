import type { Sync, SyncStatus } from '../sync';
import { formatTime, h, toast } from './dom';

/** Sign-in in progress: the one-time code to show, kept across re-renders of the settings page. */
let prompt: { code: string; url: string } | null = null;
let busy = false;
/** What was typed into the connect form, so a failed attempt does not wipe it. */
const draft = { repo: '', folder: 'todo', token: '' };

function statusText(s: SyncStatus): string {
  if (s.phase === 'syncing') return 'Syncing…';
  if (s.phase === 'error') return s.error ?? 'Sync failed';
  if (s.at) return `Synced ${formatTime(s.at)}${s.branch ? ` · branch ${s.branch}` : ''}${s.warning ? `. ${s.warning}` : ''}`;
  return 'Not synced yet';
}

export function renderSync(sync: Sync, rerender: () => void): HTMLElement {
  const config = sync.getConfig();
  const card = h('div', { class: 'card' });

  if (config) {
    const status = h('small', {});
    const show = (s: SyncStatus) => {
      status.textContent = statusText(s);
      status.classList.toggle('err', s.phase === 'error' || (s.phase === 'idle' && !!s.warning));
    };
    show(sync.status());
    sync.onStatus(show);
    const act = (label: string, run: () => Promise<void>, done: string) =>
      h(
        'button',
        {
          class: 'btn ghost',
          type: 'button',
          onclick: (e) => {
            const btn = e.currentTarget as HTMLButtonElement;
            btn.disabled = true;
            run()
              .then(() => done && toast(done))
              .catch((err: unknown) => toast(err instanceof Error ? err.message : String(err), 4000))
              .finally(() => (btn.disabled = false));
          },
        },
        label,
      );
    card.append(
      h('div', { class: 'row-setting' }, h('div', { class: 'lbl' }, `${config.repo}${config.folder ? ` / ${config.folder}` : ''}`, status), act('Sync now', () => sync.syncNow(), '')),
      ...(config.isPublic
        ? [h('div', { class: 'row-setting' }, h('div', { class: 'lbl' }, 'This repository is public', h('small', { class: 'err' }, 'Anyone on the internet can read your todo list there. Make the repository private on GitHub unless that is what you want.')))]
        : []),
      h(
        'div',
        { class: 'row-setting' },
        h('div', { class: 'lbl' }, 'Close-day workflow', h('small', {}, `Adds a GitHub Actions workflow to ${config.repo} that squashes each finished day into ${config.base}, even when the app is closed.`)),
        act('Add', () => sync.installWorkflow(), 'Workflow added'),
      ),
      h(
        'div',
        { class: 'row-setting' },
        h('div', { class: 'lbl' }, `Signed in as ${config.user}`, h('small', {}, 'Disconnecting leaves the repository and this device’s list as they are.')),
        h(
          'button',
          {
            class: 'btn danger',
            type: 'button',
            onclick: () => {
              sync.disconnect();
              rerender();
            },
          },
          'Disconnect',
        ),
      ),
    );
    return card;
  }

  sync.onStatus(null);
  // After a disconnect, offer the same repository again: reconnecting is how a token is replaced.
  const last = sync.lastConfig();
  if (last && !draft.repo) Object.assign(draft, { repo: last.repo, folder: last.folder });
  if (prompt) {
    const { code, url } = prompt;
    card.append(
      h(
        'div',
        { class: 'field' },
        h('label', {}, 'Enter this code on GitHub'),
        h('div', { class: 'sync-code' }, code),
        h('p', { class: 'hint', style: 'margin:0' }, 'Open the page below, enter the code and approve. This screen continues by itself.'),
      ),
      h(
        'div',
        { class: 'btn-row' },
        h(
          'button',
          {
            class: 'btn ghost',
            type: 'button',
            onclick: () => {
              sync.cancelSignIn();
              prompt = null;
              rerender();
            },
          },
          'Cancel',
        ),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => void navigator.clipboard?.writeText(code).then(() => toast('Code copied')) }, 'Copy code'),
        h('a', { class: 'btn', href: url, target: '_blank', rel: 'noopener' }, 'Open GitHub'),
      ),
    );
    return card;
  }

  const repo = h('input', { type: 'text', placeholder: 'owner/repository', value: draft.repo, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' }) as HTMLInputElement;
  const folder = h('input', { type: 'text', placeholder: 'todo', value: draft.folder, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' }) as HTMLInputElement;
  const token = h('input', { type: 'password', placeholder: 'github_pat_…', value: draft.token, autocomplete: 'off' }) as HTMLInputElement;
  const error = h('p', { class: 'hint err', style: 'padding:0 12px;margin:0' });
  const remember = () => Object.assign(draft, { repo: repo.value, folder: folder.value, token: token.value });
  const attempt = (run: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    remember();
    error.textContent = '';
    run()
      .then(() => {
        draft.token = '';
        toast('Connected');
      })
      .catch((e: unknown) => {
        error.textContent = e instanceof Error ? e.message : String(e);
      })
      .finally(() => {
        busy = false;
        prompt = null;
        // Keep the message on screen if this form is still the one showing.
        if (sync.getConfig() || !error.isConnected) rerender();
      });
  };
  const signIn = h(
    'button',
    {
      class: 'btn',
      type: 'button',
      hidden: true,
      onclick: () =>
        attempt(() =>
          sync.signIn(repo.value, folder.value, (p) => {
            prompt = p;
            rerender();
          }),
        ),
    },
    'Sign in with GitHub',
  );
  void sync.canSignIn().then((yes) => (signIn.hidden = !yes));
  const form = h('form', { autocomplete: 'off' });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    attempt(() => sync.connect(repo.value, folder.value, { token: token.value }));
  });
  form.append(
    h('p', { class: 'hint', style: 'padding:12px 12px 0;margin:0' }, 'Keep the list in a GitHub repository as markdown: one file per day, plus config.md for scheduled tasks and settings.'),
    h('div', { class: 'field' }, h('label', {}, 'Repository'), repo),
    h('div', { class: 'field' }, h('label', {}, 'Folder in the repository'), folder),
    h('div', { class: 'field' }, h('label', {}, 'Personal access token'), token, h('div', { class: 'hint' }, 'A fine-grained token for that repository with Contents and Pull requests set to read and write.')),
    error,
    h('div', { class: 'btn-row' }, signIn, h('button', { class: 'btn ghost', type: 'submit' }, 'Connect with token')),
  );
  card.append(form);
  return card;
}
