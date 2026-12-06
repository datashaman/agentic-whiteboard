import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({ entryPoints: ['src/board-view.ts'], bundle: true, format: 'esm', write: false });
const { BoardView } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));
const board = { id: 'demo', name: 'Demo', actor: 'Writer', permissions: ['read', 'post', 'take'], archived: false, taskView: 'legacy' };
const entry = (id, issue) => ({ id, payload: { issue }, postedAt: '2026-11-22T08:00:00Z' });
const event = (id, record, operation = 'post') => ({ id, entry: record, operation, actor: 'Writer', at: record.postedAt });
const silent = () => {};

function deferred() {
  let resolve, reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function viewWith(reader) {
  return new BoardView({
    details: async () => board,
    overview: async options => {
      assert.equal(options.issuesOnly, true);
      return { issues: ['alpha', 'beta'], events: [] };
    },
    tasks: async () => ({ cards: [] }),
    history: async () => ({ events: [] }),
    browse: async () => ({ entries: [] }),
    ...reader,
  }, board);
}

test('Refresh keeps the selected Activity page and focused record until navigation', async () => {
  const recent = event('10', entry('7', 'alpha'));
  const older = event('6', entry('3', 'alpha'));
  const focused = event('2', entry('1', 'beta'), 'take');
  const requests = [];
  const view = viewWith({ history: async ({ cursor, entryId: id, issue }) => {
    requests.push([cursor, id, issue]);
    if (id) return { events: [focused] };
    if (cursor === recent.id) return { events: [older] };
    return { events: [recent], nextCursor: recent.id };
  } });

  view.select({ type: 'issue', issue: 's:alpha' });
  view.select({ type: 'view', view: 'activity' });
  await view.refresh(silent);
  view.select({ type: 'page', direction: 'next' });
  view.select({ type: 'focus', focus: { entryId: '1', operation: 'take' } });
  await view.refresh(silent);
  await view.refresh(silent);
  assert.deepEqual(requests.slice(-2), [[recent.id, undefined, JSON.stringify('alpha')], [undefined, '1', undefined]]);
  assert.deepEqual(view.data.events, [older]);
  assert.equal(view.focusedRecord, focused);
  assert.deepEqual(view.activity, [focused, older]);

  view.select({ type: 'page', direction: 'previous' });
  await view.refresh(silent);
  assert.deepEqual(view.data.events, [recent]);
  assert.equal(view.focusedRecord, undefined);
});

test('Entry links prefer the Take and event links keep their exact operation', async () => {
  const posted = event('1', entry('1', 'alpha'));
  const taken = event('2', posted.entry, 'take');
  let events = [posted];
  const view = viewWith({ history: async ({ entryId: id }) => ({ events: id === '1' ? events : [] }) });

  view.select({ type: 'focus', focus: { entryId: '1' } });
  await view.refresh(silent);
  assert.equal(view.focusedRecord, posted);

  view.select({ type: 'focus', focus: { entryId: '1', operation: 'take' } });
  await view.refresh(silent);
  assert.equal(view.focusedRecord, undefined);

  events = [taken, posted];
  view.select({ type: 'focus', focus: { entryId: '1' } });
  await view.refresh(silent);
  assert.equal(view.focusedRecord, taken);

  view.select({ type: 'focus', focus: { entryId: '1', operation: 'post' } });
  await view.refresh(silent);
  assert.equal(view.focusedRecord, posted);
});

test('Activity checks stay quiet until History changes and defer if reading starts during the update', async () => {
  const recent = event('2', entry('2', 'alpha'));
  const late = event('1', entry('1', 'alpha'));
  const overviewStarted = deferred();
  const overview = deferred();
  let events = [recent];
  let reads = 0;
  const view = viewWith({
    history: async () => ({ events }),
    overview: async () => {
      reads++;
      if (reads === 2) {
        overviewStarted.resolve();
        return overview.promise;
      }
      return { issues: ['alpha'], events: [] };
    },
  });
  const { signal } = new AbortController();
  let idle = true;
  const canApply = () => idle;
  view.select({ type: 'view', view: 'activity' });
  await view.refresh(silent);
  assert.equal(await view.checkActivity(signal, canApply), false);
  assert.equal(reads, 1);

  events = [recent, late];
  const pending = view.checkActivity(signal, canApply);
  await overviewStarted.promise;
  idle = false;
  overview.resolve({ issues: ['alpha'], events: [] });
  assert.equal(await pending, false);
  assert.equal(view.hasNewActivity, true);
  assert.deepEqual(view.activity, [recent]);

  view.select({ type: 'latest-activity' });
  await view.refresh(silent);
  assert.equal(view.hasNewActivity, false);
  assert.deepEqual(view.activity, [recent, late]);
});

test('a page failure retains matching results and applies archive status as soon as it arrives', async () => {
  const good = entry('2', 'alpha');
  const failedPage = deferred();
  const archiveSeen = deferred();
  let archived = false;
  const view = viewWith({
    details: async () => ({ ...board, archived }),
    browse: async (_pattern, { issue }) => {
      assert.equal(issue, JSON.stringify('alpha'));
      if (!archived) return { entries: [good] };
      return failedPage.promise;
    },
  });
  view.select({ type: 'view', view: 'entries' });
  view.select({ type: 'issue', issue: 's:alpha' });
  await view.refresh(silent);
  archived = true;
  const refreshing = assert.rejects(view.refresh(() => {
    if (view.board.archived && view.loading) archiveSeen.resolve();
  }), /page failed/);
  await archiveSeen.promise;
  assert.equal(view.can('post'), false);
  assert.deepEqual(view.data.entries, [good]);
  failedPage.reject(new Error('page failed'));
  await refreshing;
  assert.deepEqual(view.data.entries, [good]);

  view.select({ type: 'issue', issue: 's:beta' });
  assert.equal(view.data, undefined);
});

test('a late response for a superseded view never replaces the active view', async () => {
  const late = deferred();
  const fresh = event('1', entry('1', 'alpha'));
  const view = viewWith({
    browse: async () => late.promise,
    history: async () => ({ events: [fresh] }),
  });
  view.select({ type: 'view', view: 'entries' });
  const previous = view.refresh(silent);
  view.select({ type: 'view', view: 'activity' });
  await view.refresh(silent);
  late.resolve({ entries: [entry('2', 'beta')] });
  await previous;
  assert.deepEqual(view.data.events, [fresh]);
  assert.deepEqual(view.data.entries, []);
});
