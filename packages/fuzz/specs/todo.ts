import { always, eventually, next, now } from '@antithesishq/bombadil';
import { extract, type Action } from '@antithesishq/bombadil/browser';
import { lastAction } from '@antithesishq/bombadil/browser/defaults/actions';
import { exploreWithin } from './lib/explore.ts';

export { noConsoleErrors, noHttpErrorCodes, noUncaughtExceptions, noUnhandledPromiseRejections } from '@antithesishq/bombadil/browser/defaults/properties';

export const explore = exploreWithin((pathname) => pathname.startsWith('/todo'));

type Filter = 'all' | 'active' | 'done';

const textOf = (root: Element | null, selector: string) => root?.querySelector(selector)?.textContent?.trim() ?? '';

const todo = extract(({ document, window }) => {
  const root = document.querySelector('.todo-app');
  const left = textOf(root, 'header > span').match(/^(\d+) left$/);
  // The server renders "Loading…" in place of the count, so a match means the island has hydrated.
  if (!root || !left) {
    return null;
  }
  const input = root.querySelector<HTMLInputElement>('[aria-label="New todo"]');
  const stored = JSON.parse(window.localStorage.getItem('mochi-todo') ?? '[]') as { text: string; done: boolean }[];
  return {
    left: Number(left[1]),
    total: Number(textOf(root, '.border-t > span').match(/\d+/)?.[0] ?? 0),
    filter: (textOf(root, 'button.border-b.border-stone-900') || 'all') as Filter,
    rows: [...root.querySelectorAll('ul > li button[aria-pressed]')].map((button) => button.getAttribute('aria-pressed') === 'true'),
    draft: input?.value.trim() ?? '',
    draftFocused: input !== null && document.activeElement === input,
    stored: stored.map(({ text, done }) => ({ text, done })),
  };
});

export const countsAgree = always(() => {
  const t = todo.current;
  if (!t) {
    return true;
  }
  const done = t.total - t.left;
  const shown = { all: t.total, active: t.left, done }[t.filter];
  const doneRows = t.rows.filter(Boolean).length;
  return t.rows.length === shown && doneRows === (t.filter === 'active' ? 0 : done);
});

export const storageMatchesScreen = always(() => {
  const t = todo.current;
  return !t || (t.stored.length === t.total && t.stored.filter((item) => !item.done).length === t.left);
});

const submits = (action: Action | null, draftFocused: boolean) =>
  action !== null &&
  typeof action === 'object' &&
  (('Click' in action && action.Click.fingerprint.accessibleName === 'Add todo') || ('PressKey' in action && action.PressKey.code === 13 && draftFocused));

export const addedTaskComesFirst = always(() => {
  const draft = todo.current?.draft ?? '';
  const draftFocused = todo.current?.draftFocused ?? false;
  return now(() => draft !== '')
    .and(next(() => submits(lastAction.current, draftFocused)))
    .implies(next(eventually(() => todo.current?.stored[0]?.text === draft).within(5, 'seconds')));
});

export const tasksSurviveReload = always(() => {
  const before = todo.current?.total;
  return now(() => before !== undefined)
    .and(next(() => lastAction.current === 'Reload'))
    .implies(next(eventually(() => todo.current?.total === before).within(10, 'seconds')));
});
