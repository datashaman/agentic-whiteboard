import {
  APIError, Whiteboard, createBoard, jsonObject, sessionKeys,
  type BoardEvent, type Entry, type EntryViewHeader, type Payload, type Permission, type RunStage, type TaskView, type WorkflowRun,
} from './api';
import { BoardView, defaultBoardView, type ActivityFocus, type View, type ViewAction } from './board-view';
import { fromFields, schemaFields, toFields, type Field } from './fields';
import { issueLabel, issueOf } from './tasks';

interface Session {
  api: Whiteboard;
  token: string;
  panelLoad?: AbortController;
  view: BoardView;
  disclosure?: AbortController;
  activityCheck?: AbortController;
  activityJSON?: string;
  mutating: boolean;
  runRefresh?: number;
}

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error('Missing element: ' + id);
  return found as T;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') {
  const result = document.createElement(tag);
  result.className = className;
  result.textContent = text;
  return result;
}

function button(label: string, action: (button: HTMLButtonElement) => void, className = '') {
  const result = node('button', className, label);
  result.type = 'button';
  result.onclick = () => action(result);
  return result;
}

function message(target: HTMLElement, value = '') {
  target.textContent = value;
  target.hidden = value === '';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The whiteboard request failed.';
}

const login = element('login');
const loginForm = element<HTMLFormElement>('login-form');
const loginError = element('login-error');
const slugInput = element<HTMLInputElement>('slug');
const tokenInput = element<HTMLInputElement>('token');
const workspace = element('workspace');
const boardName = element('board-name');
const sessionBar = element('session');
const status = element('board-status');
const boardError = element('board-error');
const archivedBanner = element('board-archived');
const refreshButton = element<HTMLButtonElement>('refresh');
const browseButton = element<HTMLButtonElement>('browse');
const postButton = element<HTMLButtonElement>('open-composer');
const takeId = element<HTMLInputElement>('entry-id');
const issue = element<HTMLSelectElement>('issue');
const viewButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('nav [data-view]'));
const runList = element('run-list');
const runDetail = element('run-detail');
const runPagination = element('run-pagination');
const runStatus = element('runs-status');
const newRun = element<HTMLButtonElement>('open-run');
const newRunDialog = element<HTMLDialogElement>('new-run-dialog');
const newRunForm = element<HTMLFormElement>('new-run-form');
const changeRunDialog = element<HTMLDialogElement>('change-run-dialog');
const changeRunForm = element<HTMLFormElement>('change-run-form');
let changeTarget: { id: string; attempt: string } | undefined;
const tasks = element('tasks');
const taskFilters = Array.from(tasks.querySelectorAll<HTMLButtonElement>('[data-task-filter]'));
const lanes = Array.from(document.querySelectorAll<HTMLElement>('[data-lane]'));
const entryList = element('entry-list');
const eventList = element('event-list');
const fileList = element('file-list');
const fileStatus = element('file-status');
const fileForm = element<HTMLFormElement>('file-upload');
const artifact = element<HTMLInputElement>('artifact');
const uploadButton = element<HTMLButtonElement>('upload-artifact');
const tokenDialog = element<HTMLDialogElement>('token-dialog');
const tokenError = element('token-error');
const createToken = element<HTMLButtonElement>('create-token');
const cancelToken = element<HTMLButtonElement>('cancel-token');
const tokenForm = element<HTMLFormElement>('token-form');
const tokenList = element('token-list');
const tokenStatus = element('token-status');
const showRevokedTokens = element<HTMLInputElement>('show-revoked-tokens');
const issuedToken = element('issued-token');
const issuedTokenValue = element<HTMLInputElement>('issued-token-value');
const accessBoardURL = element<HTMLInputElement>('access-board-url');
const subscriptionDialog = element<HTMLDialogElement>('subscription-dialog');
const subscriptionForm = element<HTMLFormElement>('subscription-form');
const createSubscriptionButton = element<HTMLButtonElement>('create-subscription');
const cancelSubscription = element<HTMLButtonElement>('cancel-subscription');
const subscriptionSecret = element<HTMLInputElement>('subscription-secret');
const subscriptionSecretResult = element('subscription-secret-result');
const subscriptionError = element('subscription-error');
const subscriptionCopyStatus = element('subscription-copy-status');
const subscriptionsList = element('subscriptions-list');
const subscriptionsStatus = element('subscriptions-status');
const subscriptionsError = element('subscriptions-error');
const schemaDialog = element<HTMLDialogElement>('schema-dialog');
const entryViewDialog = element<HTMLDialogElement>('entry-view-dialog');
const entryViewForm = element<HTMLFormElement>('entry-view-form');
const entryViewDefinition = element<HTMLTextAreaElement>('entry-view-definition');
const entryViewError = element('entry-view-error');
const saveEntryView = element<HTMLButtonElement>('save-entry-view');
const cancelEntryView = element<HTMLButtonElement>('cancel-entry-view');
let entryViewLoad: AbortController | undefined;
const schemaForm = element<HTMLFormElement>('schema-form');
const schemaID = element<HTMLInputElement>('schema-id');
const schemaDefinition = element<HTMLTextAreaElement>('schema-definition');
const schemaList = element('schema-list');
const schemaStatus = element('schema-status');
const schemaPolicyForm = element<HTMLFormElement>('schema-policy-form');
const schemaStrict = element<HTMLInputElement>('schema-strict');
const schemaPolicyButton = element<HTMLButtonElement>('save-schema-policy');
const schemaPolicyStatus = element('schema-policy-status');
const schemaError = element('schema-error');
const schemaPagination = element('schema-pagination');
const moreSchemas = element<HTMLButtonElement>('more-schemas');
const registerSchema = element<HTMLButtonElement>('register-schema');
const taskViewMode = element<HTMLSelectElement>('task-view-mode');
const saveTaskView = element<HTMLButtonElement>('save-task-view');
const taskViewStatus = element('task-view-status');
const cancelSchema = element<HTMLButtonElement>('cancel-schema');
const createBoardDialog = element<HTMLDialogElement>('create-board');
const createBoardForm = element<HTMLFormElement>('create-board-form');
const createBoardFields = element<HTMLFieldSetElement>('create-board-fields');
const createBoardServer = element<HTMLInputElement>('create-board-server');
const createBoardError = element('create-board-error');
const createdBoard = element('created-board');
const createdBoardToken = element<HTMLInputElement>('created-board-token');
const createdBoardTokenId = element('created-board-token-id');
const createdBoardLink = element<HTMLAnchorElement>('created-board-link');
const createdBoardStatus = element('created-board-status');
const newActivity = element<HTMLButtonElement>('new-activity');
const activityStatus = element('activity-status');
const pattern = element<HTMLTextAreaElement>('pattern');
const where = element<HTMLTextAreaElement>('where');
const browseFilter = element<HTMLDetailsElement>('browse-filter');
const appliedPattern = element('applied-pattern');
const composer = element<HTMLDialogElement>('composer');
const postError = element('post-error');
const payloadEditor = element<HTMLTextAreaElement>('payload');
const expiryInput = element<HTMLInputElement>('expires-at');
const jsonEditor = element('json-editor');
const fieldsEditor = element<HTMLFieldSetElement>('fields-editor');
const fieldRows = element('field-rows');
const fieldSchema = element<HTMLSelectElement>('field-schema');
const editFields = element<HTMLButtonElement>('edit-fields');
const editJSON = element<HTMLButtonElement>('edit-json');
const schemaDefinitions = new Map<string, Payload>();
const takenEntry = element<HTMLDialogElement>('taken-entry');
const takenPayload = element('taken-payload');
const takenLinks = element('taken-links');
const clockFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

let active: Session | undefined;

type BoardConnection = { slug: string; token: string };
const boardConnectionKey = 'whiteboard:board-connection';

function savedConnection(): BoardConnection | undefined {
  try {
    const stored = JSON.parse(sessionStorage.getItem(boardConnectionKey) ?? 'null') as Partial<BoardConnection> | null;
    if (typeof stored?.slug === 'string' && typeof stored.token === 'string' && stored.token) {
      return { slug: stored.slug, token: stored.token };
    }
  } catch {
    // The board can still be opened manually if tab storage is unavailable.
  }
}

function saveConnection(connection?: BoardConnection) {
  try {
    if (connection) sessionStorage.setItem(boardConnectionKey, JSON.stringify(connection));
    else sessionStorage.removeItem(boardConnectionKey);
  } catch {
    // A connected session can still work in memory.
  }
}

function has(session: Session, permission: Permission) {
  return session.view.can(permission);
}

function isEntryId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n;
}

function boardHref(slug: string, focus?: ActivityFocus, view?: View, defaultView?: View) {
  const path = '/boards/' + encodeURIComponent(slug);
  if (!focus) return view && view !== defaultView ? path + '/' + view : path;
  const query = new URLSearchParams({ entry: focus.entryId });
  if (focus.operation) query.set('event', focus.operation);
  return path + '?' + query;
}

function serverOrigin(value: string) {
  try {
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const supported = url.protocol === 'https:' || (url.protocol === 'http:' && loopback);
    if (supported && url.href === url.origin + '/') return url.origin;
  } catch {
    // Use the same validation message for malformed and unsupported URLs.
  }
  throw new Error('Enter a server origin such as https://boards.example.com. Localhost may use HTTP.');
}

function recordLink(session: Session, label: string, focus: ActivityFocus) {
  const link = node('a', '', label);
  link.href = boardHref(session.view.board.id, focus);
  const item = node('li');
  item.append(link);
  return item;
}

function announce(success = '', failure = '') {
  message(status, success);
  message(boardError, failure);
}

function disconnect(reason = '') {
  active?.view.cancel();
  active?.disclosure?.abort();
  active?.activityCheck?.abort();
  active?.panelLoad?.abort();
  window.clearTimeout(active?.runRefresh);
  saveConnection();
  active = undefined;
  workspace.hidden = true;
  sessionBar.hidden = true;
  login.hidden = false;
  composer.close();
  takenEntry.close();
  entryList.replaceChildren();
  eventList.replaceChildren();
  fileList.replaceChildren();
  fileForm.reset();
  tokenDialog.close();
  tokenList.replaceChildren();
  subscriptionSecret.value = '';
  subscriptionDialog.close();
  subscriptionsList.replaceChildren();
  message(subscriptionsStatus);
  message(subscriptionsError);
  schemaDialog.close();
  entryViewDialog.close();
  newRunDialog.close();
  changeRunDialog.close();
  newRunForm.reset();
  changeRunForm.reset();
  changeTarget = undefined;
  runDetail.replaceChildren();
  runList.replaceChildren();
  runPagination.replaceChildren();
  delete runDetail.dataset.state;
  message(runStatus);
  schemaList.replaceChildren();
  schemaPagination.hidden = true;
  message(schemaStatus);
  showRevokedTokens.checked = false;
  element('token-revoked-filter').hidden = true;
  message(tokenStatus);
  message(fileStatus);
  renderActivityNotice(false);
  for (const lane of lanes) lane.querySelector('.cards')!.replaceChildren();
  resetComposer();
  takenPayload.textContent = '';
  takenLinks.replaceChildren();
  takenLinks.hidden = true;
  takeId.value = '';
  document.title = 'Agentic Whiteboard';
  announce();
  message(loginError, reason);
  tokenInput.focus();
}

function report(session: Session, error: unknown, target = boardError) {
  if (active !== session) return;
  if (error instanceof APIError && error.status === 401) {
    disconnect(error.message);
  } else {
    message(target, errorMessage(error));
    if (error instanceof APIError && (error.code === 'board_archived' || error.code === 'entry_expired')) {
      void refresh(session);
    }
  }
}

function refreshIssueOptions(session: Session) {
  const selected = session.view.current.issue;
  const values = new Set(session.view.issues);
  values.add(selected);
  values.delete('');
  issue.replaceChildren(
    new Option('All issues', ''),
    ...Array.from(values).sort((a, b) => a.slice(2).localeCompare(b.slice(2), undefined, { numeric: true }))
      .map(value => new Option(issueLabel(value), value)),
  );
  issue.value = selected;
}

function titleOf(entry: Entry): string {
  const { title, task } = entry.payload;
  if (typeof title === 'string' && title.trim()) return title;
  if (typeof task === 'string' && task.trim()) return task;
  return 'Entry ' + entry.id;
}

function tag(text: string, isIssue = false) {
  return node('span', isIssue ? 'tag issue-tag' : 'tag', text);
}

function renderTasks(session: Session) {
  const { current, data, loading } = session.view;
  const visible = current.view === 'tasks';
  const cards = data?.cards ?? [];
  tasks.dataset.filter = current.filter;
  for (const filter of taskFilters) {
    filter.setAttribute('aria-pressed', String(filter.dataset.taskFilter === current.filter));
  }
  for (const lane of lanes) {
    const container = lane.querySelector('.cards')!;
    const count = lane.querySelector('.count')!;
    container.replaceChildren();
    lane.hidden = (lane.dataset.lane === 'result') !== (current.filter === 'result');
    if (!visible || lane.hidden) continue;
    const matches = cards.filter(card => card.lane === lane.dataset.lane && (!current.issue || card.ref.issue === current.issue));
    count.textContent = String(matches.length);
    count.setAttribute('aria-label', matches.length + ' tasks on this page');
    if (!matches.length) {
      const empty = data ? 'No tasks' : loading ? 'Loading tasks…' : 'Tasks unavailable';
      container.append(node('p', 'empty', empty));
    }
    for (const card of matches) {
      const control = button('', () => {
        if (card.takenAt) {
          void focusActivity(session, { entryId: card.entry.id, operation: 'take' });
          return;
        }
        pattern.value = '{}';
        where.value = '';
        void navigate(session, { type: 'view', view: 'entries', task: card.ref });
        viewButtons.find(item => item.dataset.view === 'entries')?.focus();
      }, 'task-card');
      const title = titleOf(card.entry);
      control.setAttribute('aria-label', title);
      const keys = node('span', 'task-key');
      if (card.ref.issue) keys.append(tag(issueLabel(card.ref.issue), true));
      keys.append(tag(card.ref.id));
      const attribution = node('span', 'attribution', card.attribution);
      if (card.takenAt) attribution.append(' · ', timestamp(card.takenAt));
      control.append(keys, node('strong', '', title), attribution);
      container.append(control);
    }
  }
  tasks.querySelector('.record-pages')?.remove();
  const pages = renderPages(session);
  if (visible && pages) tasks.append(pages);
}

function timestamp(iso: string) {
  const time = node('time');
  time.dateTime = iso;
  time.title = iso;
  const date = new Date(iso);
  time.textContent = Number.isNaN(date.valueOf()) ? iso : clockFormat.format(date);
  return time;
}

function renderPayload(raw: HTMLElement, links: HTMLElement, payload: Payload) {
  const urls = new Set<string>();
  raw.textContent = JSON.stringify(payload, (_key, value: unknown) => {
    if (typeof value === 'string' && /^https?:\/\//i.test(value)) {
      try {
        const url = new URL(value);
        const localFile = url.origin === location.origin && url.pathname.startsWith('/files/');
        if (!url.username && !url.password && (url.protocol === 'https:' || localFile)) urls.add(url.href);
      } catch {
        // Malformed URLs stay visible as text.
      }
    }
    return value;
  }, 2);
  const items = document.createDocumentFragment();
  for (const url of urls) {
    const link = node('a', '', 'Open ' + url);
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const item = node('li');
    item.append(link);
    items.append(item);
  }
  links.replaceChildren(items);
  links.hidden = urls.size === 0;
}

function record(session: Session, entry: Entry, openId: string | undefined,
  action?: () => HTMLButtonElement, event?: BoardEvent, entryView?: EntryViewHeader) {
  const details = node('details', 'record');
  details.dataset.id = event?.id ?? entry.id;
  details.name = event ? 'activity-record' : 'live-record';
  const summary = node('summary');
  if (event) summary.onclick = () => {
    if (!session.view.current.focus) return;
    session.view.dismissFocus();
    history.replaceState(null, '', boardHref(session.view.board.id, undefined, 'activity'));
  };
  const label = node('span', 'summary-label');
  if (event) {
    label.append(
      node('strong', 'event-actor', event.actor),
      node('span', 'event-verb', event.operation === 'take' ? 'took' : 'posted'),
    );
  }
  const title = entryView
    ? entry.presentation?.title?.trim() || (typeof entry.payload.title === 'string' && entry.payload.title.trim()) || 'Entry ' + entry.id
    : titleOf(entry);
  label.append(node('strong', 'record-title', title));
  if (typeof entry.payload.kind === 'string') label.append(tag(entry.payload.kind));
  const expired = tag('Expired');
  expired.hidden = !entry.expired;
  label.append(expired);
  const meta = node('span', 'summary-meta');
  const issueKey = issueOf(entry.payload);
  if (issueKey) meta.append(tag(issueLabel(issueKey), true));
  meta.append(tag('ID ' + entry.id), timestamp(event?.at ?? entry.postedAt));
  summary.append(label, meta);
  if (entryView && entry.presentation?.cells?.length) {
    const cells = node('span', 'entry-view-cells');
    entryView.columns.forEach((column, index) => {
      const cell = node('span', 'entry-view-cell');
      cell.append(node('span', 'hint', column), node('span', '', entry.presentation?.cells?.[index] ?? ''));
      cells.append(cell);
    });
    summary.append(cells);
  }
  details.append(summary);

  const body = node('div', 'record-body');
  let request: AbortController | undefined;
  let full: Entry | undefined;
  function showPayload(payload: Entry) {
    expired.hidden = !payload.expired;
    const raw = node('pre');
    raw.setAttribute('aria-label', 'Entry JSON');
    const links = node('ul', 'entry-links');
    renderPayload(raw, links, payload.payload);
    links.prepend(recordLink(session, event ? 'Link to this event' : 'Link to this entry', {
      entryId: entry.id, operation: event?.operation,
    }));
    const source = payload.payload.sourceEntryId;
    if (isEntryId(source) && source !== entry.id) {
      links.prepend(recordLink(session, 'View source work (entry ' + source + ')', { entryId: source }));
    }
    links.hidden = false;
    body.replaceChildren(...(event ? [links] : [raw, links]));
    if (payload.expiresAt) {
      const deadline = node('p', 'hint', 'Available until ');
      deadline.append(timestamp(payload.expiresAt));
      body.append(deadline);
    }
    if (event?.repostedFrom) {
      const entryId = event.repostedFrom;
      body.append(button('View original take (entry ' + entryId + ')',
        () => void focusActivity(session, { entryId, operation: 'take' })));
    }
    if (event?.latestRepost) {
      const entryId = event.latestRepost;
      body.append(button('View latest repost (entry ' + entryId + ')',
        () => void focusActivity(session, { entryId, operation: 'post' })));
    }
    if (action && (event || !payload.expired)) body.append(action());
    if (event) {
      const json = node('details', 'record-json');
      json.append(node('summary', 'compact-disclosure', 'View JSON'), raw);
      json.open = session.activityJSON === event.id;
      json.ontoggle = () => {
        if (!json.isConnected) return;
        if (json.open) session.activityJSON = event.id;
        else if (session.activityJSON === event.id) session.activityJSON = undefined;
      };
      body.append(json);
    }
  }
  function syncDisclosure() {
    if (!details.open) {
      request?.abort();
      request = undefined;
      body.remove();
      return;
    }
    if (body.parentElement) return;
    details.append(body);
    if (full) {
      showPayload(full);
      return;
    }
    session.disclosure?.abort();
    const load = new AbortController();
    request = session.disclosure = load;
    const loading = node('p', '', 'Loading entry…');
    loading.setAttribute('role', 'status');
    body.replaceChildren(loading);
    void session.api.entry(entry.id, { signal: load.signal }).then(payload => {
      if (load.signal.aborted || !details.open) return;
      full = payload;
      showPayload(payload);
    }).catch(error => {
      if (load.signal.aborted) return;
      if (error instanceof APIError && error.status === 401) report(session, error);
      else loading.textContent = errorMessage(error);
    });
  }
  details.ontoggle = syncDisclosure;
  details.open = details.dataset.id === openId;
  syncDisclosure();
  return details;
}

function renderRecords(session: Session) {
  const { current, data, loading, focusedRecord } = session.view;
  const list = current.view === 'activity' ? eventList : entryList;
  const restoreFocus = list.contains(document.activeElement);
  const openId = list.querySelector<HTMLElement>('details[open]')?.dataset.id;
  session.disclosure?.abort();
  entryList.replaceChildren();
  eventList.replaceChildren();
  if ((current.view !== 'entries' && current.view !== 'activity') || !has(session, 'read')) return;

  if (!data) {
    list.append(node('p', 'empty', loading ? 'Loading entries…' : 'Entries unavailable'));
  } else if (current.view === 'activity') {
    const selected = focusedRecord?.id ?? openId;
    const events = session.view.activity;
    if (current.focus && !loading && !focusedRecord) {
      const unavailable = node('p', 'empty', 'The linked Activity record is unavailable on this board.');
      unavailable.setAttribute('role', 'status');
      list.append(unavailable);
    }
    for (const event of events) {
      const action = event.operation === 'take' && has(session, 'post')
        ? () => button('Repost', control => void repost(session, event.entry.id, control))
        : undefined;
      list.append(record(session, event.entry, selected, action, event));
    }
    if (!events.length) list.append(node('p', 'empty', 'No activity for this selection on this page.'));
  } else {
    const { entries, entryView } = data;
    const groups = new Map<string, HTMLElement>();
    if (entryView) {
      const header = node('header', 'entry-view-header');
      header.append(node('h2', '', entryView.name));
      if (entries.some(entry => entry.presentation?.groupKey)) header.append(node('p', 'hint', 'Grouped on this page'));
      list.append(header);
    }
    for (const entry of entries) {
      const action = has(session, 'take')
        ? () => button('Take', control => void take(session, entry.id, control))
        : undefined;
      const { group, groupKey } = entry.presentation ?? {};
      let container = list;
      if (entryView && groupKey && group) {
        const existing = groups.get(groupKey);
        if (existing) {
          container = existing;
        } else {
          const heading = group.join(' / ');
          container = node('section', 'entry-view-group');
          container.setAttribute('aria-label', heading);
          container.append(node('h3', '', heading));
          groups.set(groupKey, container);
          list.append(container);
        }
      }
      container.append(record(session, entry, openId, action, undefined, entryView));
    }
    if (!entries.length) list.append(node('p', 'empty', 'No live entries match this selection on this page.'));
  }

  const pages = renderPages(session);
  if (pages) list.append(pages);
  if (restoreFocus) list.querySelector<HTMLElement>('details[open] > summary')?.focus();
}

function renderPages(session: Session) {
  const { current, data, loading } = session.view;
  if (current.pages.length || data?.nextCursor) {
    const pages = node('div', 'record-pages');
    const previous = button('Previous page', () => void navigate(session, { type: 'page', direction: 'previous' }));
    previous.disabled = loading || !current.pages.length;
    const next = button('Next page', () => void navigate(session, { type: 'page', direction: 'next' }));
    next.disabled = loading || !data?.nextCursor;
    pages.append(previous, node('span', '', 'Page ' + (current.pages.length + 1)), next);
    return pages;
  }
}

function renderActivityNotice(available: boolean) {
  if (newActivity.hidden === !available) return;
  newActivity.hidden = !available;
  activityStatus.textContent = available ? 'New activity is available.' : '';
}

function canSeeRuns(session: Session) {
  return Boolean(session.view.board.workflow) && (has(session, 'read') || has(session, 'manage') || has(session, 'post'));
}

function render(session: Session) {
  const { current, board, loading } = session.view;
  const read = has(session, 'read');
  const showTasks = defaultBoardView(board) === 'tasks';
  const files = board.localFiles && (read || has(session, 'post'));
  const manage = has(session, 'manage');
  const manageView = current.view === 'access' || current.view === 'schemas';
  const runs = canSeeRuns(session);
  const canView = current.view === 'runs' ? runs : current.view === 'tasks' ? showTasks : current.view === 'files' ? files : manageView ? manage : read || has(session, 'take');
  element('open-token-dialog').hidden = board.archived;
  element('open-schema-dialog').hidden = board.archived;
  registerSchema.disabled = board.archived || session.mutating;
  element('task-view-settings').hidden = board.taskView === undefined;
  const savedMode = board.taskView ?? 'off';
  if (taskViewMode.dataset.saved !== JSON.stringify([board.id, savedMode])) {
    taskViewMode.value = savedMode;
    taskViewMode.dataset.saved = JSON.stringify([board.id, savedMode]);
  }
  const savedPolicy = JSON.stringify([board.id, board.strict === true]);
  if (schemaStrict.dataset.saved !== savedPolicy) {
    schemaStrict.checked = board.strict === true;
    schemaStrict.dataset.saved = savedPolicy;
  }
  const view = canView ? current.view : undefined;
  fileForm.hidden = !has(session, 'post');
  uploadButton.disabled = session.mutating;
  archivedBanner.hidden = !board.archived;
  if (board.archived && composer.open) {
    composer.close();
    boardName.focus();
  }
  element('view-bar').hidden = !view && !files && !manage && !runs;
  for (const item of viewButtons) {
    item.hidden = item.dataset.view === 'runs' ? !runs : item.dataset.view === 'tasks' ? !showTasks : item.dataset.view === 'access' || item.dataset.view === 'schemas' ? !manage : item.dataset.view === 'files' ? !files
      : item.dataset.view === 'entries' ? !read && !has(session, 'take') : !read;
    item.setAttribute('aria-pressed', String(item.dataset.view === view));
    element(item.dataset.view!).hidden = item.dataset.view !== view;
  }
  element('issue-filter').hidden = !showTasks || view === 'files' || view === 'runs' || manageView;
  element('post-access').hidden = Boolean(view) || !has(session, 'post');
  browseFilter.hidden = !read;
  const exact = /^\{\s*\}$/.test(current.pattern) ? '' : current.pattern;
  message(appliedPattern, [exact, current.where].filter(Boolean).join(' + '));
  appliedPattern.title = appliedPattern.textContent ?? '';
  element('take-form').hidden = read || !has(session, 'take');
  element('task-scope').hidden = !current.task;
  element('task-scope-id').textContent = current.task?.id ?? '';
  postButton.hidden = !has(session, 'post') || view === 'runs';
  newRun.hidden = !has(session, 'post');
  refreshButton.disabled = loading;
  browseButton.disabled = loading;
  newActivity.disabled = loading;
  renderActivityNotice(view === 'activity' && session.view.hasNewActivity);
  if (loading) workspace.setAttribute('aria-busy', 'true');
  else workspace.removeAttribute('aria-busy');
  refreshIssueOptions(session);
  renderTasks(session);
  renderRecords(session);
}

async function navigate(session: Session, action: ViewAction) {
  const { view: previousView } = session.view.current;
  const reload = session.view.select(action);
  const { view, focus } = session.view.current;
  const href = boardHref(session.view.board.id, focus, view, defaultBoardView(session.view.board));
  if (href !== location.pathname + location.search) {
    if (view !== previousView || action.type === 'view') history.pushState(null, '', href);
    else history.replaceState(null, '', href);
  }
  if (reload) await refresh(session);
  else if (active === session) render(session);
}

async function focusActivity(session: Session, focus: ActivityFocus) {
  await navigate(session, { type: 'focus', focus });
  if (active === session && session.view.current.focus === focus && session.view.focusedRecord) {
    eventList.querySelector<HTMLElement>('details[open] > summary')?.focus();
  }
}

function filePath(session: Session, name?: string) {
  const path = '/files/' + encodeURIComponent(session.view.board.id);
  return name === undefined ? path : path + '/' + encodeURIComponent(name);
}

async function boardRequest(session: Session, path: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers);
  headers.set('Authorization', 'Bearer ' + session.token);
  const response = await fetch(path, {
    ...options, headers,
    cache: 'no-store', redirect: 'error', credentials: 'omit',
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new APIError(response.status, error.code, error.message ?? 'The board request failed.');
  }
  return response;
}

async function downloadFile(session: Session, name: string, control: HTMLButtonElement, path = filePath(session, name)) {
  control.disabled = true;
  try {
    const response = await boardRequest(session, path);
    const blob = await response.blob();
    if (active !== session) return;
    const url = URL.createObjectURL(blob);
    const link = node('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    report(session, error);
  } finally {
    control.disabled = false;
  }
}

async function refresh(session: Session) {
  window.clearTimeout(session.runRefresh);
  session.activityCheck?.abort();
  session.panelLoad?.abort();
  const load = session.panelLoad = new AbortController();
  const filesSelected = session.view.current.view === 'files';
  const accessSelected = session.view.current.view === 'access';
  const schemasSelected = session.view.current.view === 'schemas';
  try {
    if (accessSelected) {
      message(tokenStatus, 'Loading tokens…');
      message(subscriptionsStatus, 'Loading webhooks…');
      message(subscriptionsError);
    }
    if (filesSelected) message(fileStatus, has(session, 'read') ? 'Loading files…' : 'Read access is required to list files.');
    if (schemasSelected) {
      schemaPagination.hidden = true;
      message(schemaStatus, 'Loading schemas…');
    }
    await session.view.refresh(() => {
      if (active === session) render(session);
    });
    if (load.signal.aborted) return;
    if (session.view.current.view === 'runs' && canSeeRuns(session)) {
      await loadRuns(session, load.signal);
      return;
    }
    if (accessSelected && has(session, 'manage')) {
      await Promise.all([loadTokens(session, load.signal), loadSubscriptions(session, load.signal)]);
      return;
    }
    if (schemasSelected && has(session, 'manage')) {
      await loadSchemas(session, load.signal);
      return;
    }
    if (!filesSelected || !has(session, 'read')) return;
    const response = await boardRequest(session, filePath(session), { signal: load.signal });
    const names: string[] = await response.json();
    if (load.signal.aborted) return;
    const fragment = document.createDocumentFragment();
    for (const name of names) {
      const row = node('li', 'file-row');
      const controls = node('div', 'controls');
      controls.append(
        button('Download', control => void downloadFile(session, name, control)),
        button('Copy link', async () => {
          try {
            await navigator.clipboard.writeText(new URL(filePath(session, name), location.origin).href);
            if (active === session) announce('Copied link for ' + name + '.');
          } catch (error) {
            report(session, error);
          }
        }),
      );
      controls.firstElementChild?.setAttribute('aria-label', 'Download ' + name);
      controls.lastElementChild?.setAttribute('aria-label', 'Copy link for ' + name);
      row.append(node('span', '', name), controls);
      fragment.append(row);
    }
    fileList.replaceChildren(fragment);
    message(fileStatus, names.length ? '' : 'No files uploaded yet.');
  } catch (error) {
    if (load.signal.aborted) return;
    if (error instanceof APIError && error.code === 'tasks_disabled' && active === session) {
      await navigate(session, { type: 'view', view: 'entries' });
      return;
    }
    if (session.view.current.view === 'runs') message(runStatus);
    if (filesSelected) message(fileStatus);
    if (accessSelected) message(tokenStatus);
    if (schemasSelected) message(schemaStatus);
    report(session, error);
  }
}

const runStage: Record<RunStage, string> = {
  draft: 'Revise draft', review: 'Review draft', approval: 'Awaiting approval', approved: 'Approved',
};

function runsHref(session: Session, id?: string) {
  return boardHref(session.view.board.id, undefined, 'runs') + (id ? '/' + encodeURIComponent(id) : '');
}

function runLink(label: string, href: string) {
  const link = node('a', '', label);
  link.href = href;
  return link;
}

async function loadRuns(session: Session, signal: AbortSignal) {
  const id = matchBoardPath()?.[3];
  runDetail.hidden = !id;
  element('runs-toolbar').hidden = Boolean(id);
  const read = has(session, 'read') || has(session, 'manage');
  runList.hidden = Boolean(id) || !read;
  runPagination.hidden = true;
  if (!read) {
    message(runStatus, id ? 'Read or Manage access is required to view a run.' : '');
    return;
  }
  if (!id) {
    delete runDetail.dataset.state;
    runDetail.replaceChildren();
    message(runStatus, 'Loading runs…');
    const before = new URLSearchParams(location.search).get('before') ?? undefined;
    const page = await session.api.listRuns({ before, signal });
    if (signal.aborted) return;
    runList.replaceChildren(...page.runs.map(run => {
      const row = node('li', 'file-row');
      const stage = runStage[run.stage];
      const labels = { queued: 'Queued', running: 'In progress', blocked: 'Needs attention' };
      const state = run.status === 'approval' || run.status === 'approved' ? stage : stage + ' · ' + labels[run.status];
      row.append(runLink(run.title, runsHref(session, run.id)), node('span', 'hint', state));
      return row;
    }));
    runPagination.replaceChildren();
    if (before) runPagination.append(runLink('Latest runs', runsHref(session)));
    if (page.next) runPagination.append(runLink('Older runs', runsHref(session) + '?before=' + page.next));
    runPagination.hidden = !runPagination.children.length;
    message(runStatus, page.runs.length ? '' : 'No runs yet.');
    return;
  }
  if (runDetail.dataset.id !== id) {
    runDetail.replaceChildren();
    message(runStatus, 'Loading run…');
  }
  const run = await session.api.run(id, { signal });
  if (signal.aborted) return;
  message(runStatus);
  const state = JSON.stringify([run.id, run.status, run.stage, session.view.board.archived,
    run.attempts.map(item => [item.id, item.ended, item.retry?.at, item.decision?.at]), run.decisionActions, run.retryAction]);
  if (state !== runDetail.dataset.state) {
    runDetail.dataset.state = state;
    runDetail.dataset.id = run.id;
    renderRun(session, run);
  }
  if (run.status === 'queued' || run.status === 'running') {
    session.runRefresh = window.setTimeout(() => {
      if (!signal.aborted && !document.hidden && !session.mutating) {
        void loadRuns(session, signal).catch(error => {
          if (!signal.aborted) report(session, error);
        });
      }
    }, 2000);
  }
}

function renderRun(session: Session, run: WorkflowRun) {
  const manage = has(session, 'manage') && !session.view.board.archived;
  const attempt = run.attempts.find(item => item.id === run.active);
  const draft = run.attempts.find(item => item.id === run.draft);
  const review = run.attempts.find(item => item.id === run.review);
  const stage = runStage[run.stage];
  const decisions = run.decisionActions ?? [];
  const retry = run.retryAction;
  const statusText = {
    queued: attempt ? 'An attempt expired. Waiting for another worker.' : 'Waiting for a worker.',
    running: 'In progress · ' + attempt?.actor,
    blocked: run.retryable ? 'Both attempts expired.' : 'This run reached its attempt limit.',
    approval: manage || decisions.length ? '' : 'A board manager can make the decision.',
    approved: 'Approved by ' + review?.decision?.actor,
  }[run.status];
  const summary = node('header', 'stack');
  const heading = node('h2', '', run.title);
  heading.tabIndex = -1;
  const outcome = node('div', 'sheet stack');
  outcome.append(node('h3', '', stage));
  if (statusText) outcome.append(node('p', 'hint', statusText));
  const controls = node('div', 'controls');
  for (const decision of decisions) {
    const { action, attempt, inputs } = decision;
    if (action === 'approve') {
      controls.append(button('Approve draft', control => {
        void runOperation(session, control, () => session.api.runAction(run.id, 'decision', { attempt, action }));
      }, 'primary'));
    } else if (action === 'request-changes') {
      controls.append(button('Request changes', () => {
        changeTarget = { id: run.id, attempt };
        changeRunForm.reset();
        for (const field of changeRunForm.querySelectorAll<HTMLTextAreaElement>('textarea[name]')) {
          const input = inputs.find(item => item.name === field.name);
          field.disabled = !input;
          field.required = input?.required ?? false;
          field.parentElement?.toggleAttribute('hidden', !input);
        }
        message(element('change-run-error'));
        changeRunDialog.showModal();
      }));
    }
  }
  if (retry) {
    controls.append(button('Retry step', control => {
      void runOperation(session, control, () => session.api.runAction(run.id, retry.action, { attempt: retry.attempt }));
    }, 'primary'));
  }
  if (run.status !== 'approval' && controls.children.length) outcome.append(controls);
  summary.append(runLink('All runs', runsHref(session)), heading,
    node('p', 'hint', 'Started by ' + run.actor + ' · ' + clockFormat.format(run.created)), outcome);
  const artifact = node('section', 'sheet stack');
  artifact.append(node('h3', '', draft ? 'Revised draft' : 'Original draft'),
    node('p', 'run-copy', draft?.output ?? run.text));
  if (draft) {
    artifact.append(button('Download revised draft', control => {
      void downloadFile(session, 'revised-draft.txt', control,
        session.api.url + '/runs/' + run.id + '/artifacts/' + draft.id);
    }));
  }
  if (review?.output) artifact.append(node('h3', '', 'Review feedback'), node('p', 'run-copy', review.output));
  if (run.status === 'approval' && controls.children.length) artifact.append(controls);
  const history = node('section', 'sheet stack');
  history.append(node('h3', '', 'Attempts'));
  const timeline = node('ol', 'run-attempts');
  for (const item of run.attempts) {
    const state = item.ended ? 'Completed' : item.leaseEnds <= run.asOf ? 'Lease expired' : 'In progress';
    const line = node('li');
    const details = node('details');
    const label = node('summary', '', runStage[item.step] + ' · ' + item.actor + ' · ' + state);
    details.append(label, node('p', 'hint', clockFormat.format(item.started) + ' · ' + item.id));
    if (item.output) details.append(node('p', 'run-copy', item.output));
    if (item.retry) details.append(node('p', '', 'Retried by ' + item.retry.actor + ' · ' + clockFormat.format(item.retry.at)));
    if (item.decision) {
      const decision = item.decision.action === 'approve' ? 'Approved by ' : 'Changes requested by ';
      details.append(node('p', '', decision + item.decision.actor + ' · ' + clockFormat.format(item.decision.at)));
      if (item.decision.reason) details.append(node('p', 'run-copy', item.decision.reason));
    }
    line.append(details);
    timeline.append(line);
  }
  history.append(timeline.children.length ? timeline : node('p', 'hint', 'No worker has claimed a step yet.'));
  runDetail.replaceChildren(summary, artifact, history);
}

async function runOperation(session: Session, control: HTMLButtonElement, operation: () => Promise<unknown>) {
  try {
    await mutate(session, control, async () => {
      await operation();
      await refresh(session);
      if (active === session && session.view.current.view === 'runs') runDetail.querySelector('h2')?.focus();
    });
  } catch (error) {
    report(session, error);
  }
}

newRun.onclick = () => {
  message(element('new-run-error'));
  newRunDialog.showModal();
};
element('cancel-new-run').onclick = () => newRunDialog.close();
element('cancel-change-run').onclick = () => changeRunDialog.close();

async function submitRun(session: Session, title: string, text: string) {
  const bytes = new TextEncoder().encode(JSON.stringify([session.api.url, session.token, title, text]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const key = 'whiteboard:run:' + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  const id = sessionKeys.get(key) ?? crypto.randomUUID();
  sessionKeys.set(key, id);
  const result = await session.api.startRun({ id, title, text });
  sessionKeys.delete(key);
  return result.id;
}

newRunForm.onsubmit = event => {
  event.preventDefault();
  const session = active;
  if (!session) return;
  const errorMessage = element('new-run-error');
  message(errorMessage);
  const control = element<HTMLButtonElement>('submit-run');
  void mutate(session, control, async () => {
    const id = await submitRun(session, element<HTMLInputElement>('run-title').value, element<HTMLTextAreaElement>('run-text').value);
    if (active !== session) return;
    newRunDialog.close();
    newRunForm.reset();
    if (has(session, 'read') || has(session, 'manage')) location.assign(runsHref(session, id));
    else message(runStatus, 'Run started. Save its ID ' + id + '.');
  }).catch(error => report(session, error, errorMessage));
};

changeRunForm.onsubmit = event => {
  event.preventDefault();
  const session = active;
  const target = changeTarget;
  if (!session || !target) return;
  const targetError = element('change-run-error');
  message(targetError);
  const control = element<HTMLButtonElement>('submit-change-run');
  void mutate(session, control, async () => {
    const fields = new FormData(changeRunForm);
    await session.api.runAction(target.id, 'decision', {
      attempt: target.attempt, action: 'request-changes',
      reason: fields.get('reason')?.toString(),
      text: fields.get('text')?.toString(),
    });
    if (active !== session) return;
    changeRunDialog.close();
    await refresh(session);
    runDetail.querySelector('h2')?.focus();
  }).catch(error => report(session, error, targetError));
};

async function loadSchemas(session: Session, signal: AbortSignal, cursor?: string) {
  const page = await session.api.listSchemas({ cursor, signal });
  if (signal.aborted || active !== session) return;

  const rows = page.schemas.map(schema => {
    const details = node('details', 'record');
    const summary = node('summary');
    summary.append(node('code', '', schema.id));
    const body = node('div', 'record-body');
    const definition = node('pre', '', JSON.stringify(schema.definition, null, 2));
    definition.setAttribute('aria-label', 'Schema definition for ' + schema.id);
    body.append(definition);
    details.append(summary, body);
    return details;
  });
  if (!cursor) schemaList.replaceChildren();
  schemaList.append(...rows);
  const nextCursor = page.nextCursor;
  schemaPagination.hidden = !nextCursor;
  message(schemaStatus, schemaList.children.length ? '' : 'No schemas registered yet.');
  if (cursor) rows[0]?.querySelector('summary')?.focus();

  moreSchemas.onclick = nextCursor ? async () => {
    moreSchemas.disabled = true;
    try {
      await loadSchemas(session, signal, nextCursor);
    } catch (error) {
      if (!signal.aborted) report(session, error);
    } finally {
      moreSchemas.disabled = false;
    }
  } : null;
}

element('open-schema-dialog').onclick = () => schemaDialog.showModal();
cancelSchema.onclick = () => schemaDialog.close();
schemaDialog.oncancel = event => {
  if (cancelSchema.disabled) event.preventDefault();
};
schemaDialog.onclose = () => {
  schemaForm.reset();
  message(schemaError);
};

schemaForm.onsubmit = async event => {
  event.preventDefault();
  const session = active;
  if (!session || !has(session, 'manage') || session.view.board.archived) return;
  await mutate(session, registerSchema, async () => {
    cancelSchema.disabled = true;
    message(schemaError);
    try {
      const id = schemaID.value.trim();
      const definition = jsonObject(schemaDefinition.value);
      await session.api.registerSchema(id, definition);
      if (active !== session) return;
      schemaDialog.close();
      announce('Registered ' + id + '.');
      await refresh(session);
    } catch (error) {
      report(session, error, schemaError);
    } finally {
      cancelSchema.disabled = false;
    }
  });
};

schemaPolicyForm.onsubmit = async event => {
  event.preventDefault();
  const session = active;
  if (!session || !has(session, 'manage')) return;
  await mutate(session, schemaPolicyButton, async () => {
    schemaStrict.disabled = true;
    message(schemaPolicyStatus);
    try {
      await session.api.setStrict(schemaStrict.checked);
      if (active !== session) return;
      await refresh(session);
      if (active === session) message(schemaPolicyStatus, 'Schema policy saved.');
    } catch (error) {
      report(session, error, schemaPolicyStatus);
    } finally {
      schemaStrict.disabled = false;
    }
  });
};

element('open-entry-view-dialog').onclick = async () => {
  const session = active;
  if (!session || !has(session, 'manage')) return;
  entryViewDefinition.value = '';
  entryViewDefinition.readOnly = true;
  saveEntryView.disabled = true;
  message(entryViewError);
  const load = entryViewLoad = new AbortController();
  entryViewDialog.showModal();
  try {
    const view = await session.api.entryView({ signal: load.signal });
    if (active !== session || load.signal.aborted) return;
    entryViewDefinition.value = JSON.stringify(view, null, 2);
    entryViewDefinition.readOnly = false;
    saveEntryView.disabled = false;
  } catch (error) {
    if (!load.signal.aborted) report(session, error, entryViewError);
  }
};
cancelEntryView.onclick = () => entryViewDialog.close();
entryViewDialog.onclose = () => entryViewLoad?.abort();
entryViewDialog.oncancel = event => {
  if (cancelEntryView.disabled) event.preventDefault();
};
entryViewForm.onsubmit = async event => {
  event.preventDefault();
  const session = active;
  if (!session || saveEntryView.disabled) return;
  await mutate(session, saveEntryView, async () => {
    cancelEntryView.disabled = true;
    message(entryViewError);
    try {
      const input = entryViewDefinition.value.trim();
      await session.api.setEntryView(input === 'null' ? null : jsonObject(input));
      if (active !== session) return;
      entryViewDialog.close();
      announce('Entries view saved.');
    } catch (error) {
      if (entryViewDialog.open) report(session, error, entryViewError);
    } finally {
      cancelEntryView.disabled = false;
    }
  });
};

function tokensPath(session: Session) {
  return '/api/boards/' + encodeURIComponent(session.view.board.id) + '/tokens';
}

element('copy-access-board-url').onclick = async () => {
  const session = active;
  try {
    await navigator.clipboard.writeText(accessBoardURL.value);
    if (active === session) announce('BOARD_URL copied.');
  } catch {
    if (active !== session) return;
    accessBoardURL.select();
    announce('', 'Clipboard access failed. Copy the selected BOARD_URL.');
  }
};
element('open-token-dialog').onclick = () => tokenDialog.showModal();
cancelToken.onclick = () => tokenDialog.close();
const tokenCopyStatus = element('token-copy-status');
element('copy-issued-token-value').onclick = async () => {
  message(tokenError);
  message(tokenCopyStatus);
  try {
    await navigator.clipboard.writeText(issuedTokenValue.value);
    if (tokenDialog.open) message(tokenCopyStatus, 'BOARD_TOKEN copied.');
  } catch {
    if (!tokenDialog.open) return;
    issuedTokenValue.select();
    message(tokenError, 'Clipboard access failed. Copy the selected text.');
  }
};
element('clear-issued-token-value').onclick = () => tokenDialog.close();
tokenDialog.oncancel = event => {
  if (createToken.disabled) event.preventDefault();
};
tokenDialog.onclose = () => {
  tokenForm.reset();
  tokenForm.hidden = false;
  issuedToken.hidden = true;
  issuedTokenValue.value = '';
  message(tokenCopyStatus);
  message(tokenError);
};

element('open-subscription-dialog').onclick = () => subscriptionDialog.showModal();
cancelSubscription.onclick = () => subscriptionDialog.close();
element('done-subscription').onclick = () => subscriptionDialog.close();
subscriptionDialog.oncancel = event => {
  if (createSubscriptionButton.disabled) event.preventDefault();
};
subscriptionDialog.onclose = () => {
  subscriptionForm.reset();
  subscriptionForm.hidden = false;
  subscriptionSecretResult.hidden = true;
  subscriptionSecret.value = '';
  element('subscription-dialog-title').textContent = 'Add webhook';
  message(subscriptionError);
  message(subscriptionCopyStatus);
};

element('copy-subscription-secret').onclick = async () => {
  const secret = subscriptionSecret.value;
  message(subscriptionError);
  message(subscriptionCopyStatus);
  try {
    await navigator.clipboard.writeText(secret);
    if (subscriptionDialog.open && subscriptionSecret.value === secret) message(subscriptionCopyStatus, 'Signing secret copied.');
  } catch {
    if (!subscriptionDialog.open || subscriptionSecret.value !== secret) return;
    subscriptionSecret.select();
    message(subscriptionError, 'Clipboard access failed. Copy the selected secret.');
  }
};

function showSubscriptionSecret(secret: string) {
  element('subscription-dialog-title').textContent = 'Webhook signing secret';
  subscriptionSecret.value = secret;
  subscriptionForm.hidden = true;
  subscriptionSecretResult.hidden = false;
  if (!subscriptionDialog.open) subscriptionDialog.showModal();
  element('copy-subscription-secret').focus();
}

subscriptionForm.onsubmit = event => {
  event.preventDefault();
  const session = active;
  if (!session || !has(session, 'manage')) return;
  void mutate(session, createSubscriptionButton, async () => {
    cancelSubscription.disabled = true;
    message(subscriptionError);
    try {
      const url = element<HTMLInputElement>('subscription-url').value.trim();
      const pattern = element<HTMLTextAreaElement>('subscription-pattern').value.trim();
      const created = await session.api.createSubscription(url, pattern ? jsonObject(pattern) : undefined);
      if (active !== session) return;
      showSubscriptionSecret(created.secret);
      await refresh(session);
    } catch (error) {
      report(session, error, subscriptionError);
    } finally {
      cancelSubscription.disabled = false;
    }
  });
};

async function loadSubscriptions(session: Session, signal: AbortSignal) {
  try {
    const subscriptions = await session.api.listSubscriptions({ signal });
    if (signal.aborted || active !== session) return;
    subscriptionsList.replaceChildren(...subscriptions.map(subscription => {
      const row = node('li', 'file-row');
      const details = node('div', 'stack subscription-detail');
      const pattern = Object.keys(subscription.pattern).length
        ? node('pre', 'hint', JSON.stringify(subscription.pattern))
        : node('span', 'hint', 'All new entries');
      details.append(node('strong', '', subscription.url), pattern, node('span', 'hint', 'ID ' + subscription.id));
      const controls = node('div', 'controls');
      const rotate = button('Rotate secret', control => {
        if (!window.confirm('Rotate this signing secret? Update the receiver with the new value to keep accepting deliveries.')) return;
        void mutate(session, control, async () => {
          message(subscriptionsError);
          try {
            const { secret } = await session.api.rotateSubscription(subscription.id);
            if (active === session) showSubscriptionSecret(secret);
          } catch (error) {
            report(session, error, subscriptionsError);
          }
        });
      });
      const remove = button('Delete webhook', control => {
        if (!window.confirm('Delete this webhook and cancel its pending deliveries?')) return;
        void mutate(session, control, async () => {
          message(subscriptionsError);
          try {
            await session.api.deleteSubscription(subscription.id);
            if (active !== session) return;
            await refresh(session);
            if (active === session) announce('Webhook deleted.');
          } catch (error) {
            report(session, error, subscriptionsError);
          }
        });
      });
      rotate.setAttribute('aria-label', 'Rotate secret for ' + subscription.url);
      remove.setAttribute('aria-label', 'Delete webhook for ' + subscription.url);
      controls.append(rotate, remove);
      row.append(details, controls);
      return row;
    }));
    subscriptionsList.hidden = subscriptions.length === 0;
    message(subscriptionsStatus, subscriptions.length ? '' : 'No outbound webhooks.');
  } catch (error) {
    if (signal.aborted || active !== session) return;
    message(subscriptionsStatus);
    report(session, error, subscriptionsError);
  }
}

function filterTokens() {
  const revoked = tokenList.querySelectorAll<HTMLElement>('[data-revoked]');
  element('token-revoked-filter').hidden = revoked.length === 0;
  for (const row of revoked) row.hidden = !showRevokedTokens.checked;
  const visible = tokenList.children.length - (showRevokedTokens.checked ? 0 : revoked.length);
  tokenList.hidden = visible === 0;
  message(tokenStatus, visible ? '' : 'No active tokens.');
}

showRevokedTokens.onchange = filterTokens;

async function loadTokens(session: Session, signal: AbortSignal) {
  const response = await boardRequest(session, tokensPath(session), { signal });
  const tokens: { id: string; name: string; permissions: Permission[]; current?: boolean; revoked: boolean; lastActivity?: string }[] =
    await response.json();
  if (signal.aborted) return;
  const rows = tokens.map(token => {
    const row = node('li', 'file-row');
    if (token.revoked) row.dataset.revoked = '';
    const details = node('div', 'stack');
    const state = token.revoked ? 'Revoked' : token.lastActivity
      ? 'Last activity ' + clockFormat.format(new Date(token.lastActivity)) : 'No activity yet';
    details.append(node('strong', '', token.name),
      node('span', 'hint', 'ID ' + token.id + ' · ' + token.permissions.join(', ') + ' · ' + state + (token.current ? ' · Current token' : '')));
    row.append(details);
    if (!token.revoked && !token.current) {
      const revoke = button('Revoke access', control => {
        void mutate(session, control, async () => {
          try {
            await boardRequest(session, tokensPath(session) + '/' + token.id, { method: 'DELETE' });
            if (active !== session) return;
            announce('Revoked access for ' + token.name + '.');
            await refresh(session);
          } catch (error) {
            report(session, error);
          }
        });
      });
      revoke.setAttribute('aria-label', 'Revoke token ' + token.id + ' for ' + token.name);
      row.append(revoke);
    }
    return row;
  });
  tokenList.replaceChildren(...rows);
  filterTokens();
}

tokenForm.onsubmit = async event => {
  event.preventDefault();
  const session = active;
  if (!session || !has(session, 'manage') || session.view.board.archived) return;
  await mutate(session, createToken, async () => {
    cancelToken.disabled = true;
    message(tokenError);
    try {
      const name = element<HTMLInputElement>('token-name').value.trim();
      const permissions = new FormData(tokenForm).getAll('permission');
      const response = await boardRequest(session, tokensPath(session), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, permissions }),
      });
      const { token } = await response.json();
      if (active !== session) return;
      tokenForm.reset();
      issuedTokenValue.value = token;
      tokenForm.hidden = true;
      issuedToken.hidden = false;
      issuedTokenValue.focus();
      await refresh(session);
    } catch (error) {
      report(session, error, tokenError);
    } finally {
      cancelToken.disabled = false;
    }
  });
};

fileForm.onsubmit = async event => {
  event.preventDefault();
  const session = active;
  const file = artifact.files?.[0];
  if (!session || !file || !has(session, 'post')) return;
  await mutate(session, uploadButton, async () => {
    try {
      await boardRequest(session, filePath(session, file.name), { method: 'PUT', body: file });
      if (active !== session) return;
      fileForm.reset();
      announce('Uploaded ' + file.name + '.');
      await refresh(session);
    } catch (error) {
      report(session, error);
    }
  });
};

async function checkActivity(session: Session) {
  const { view } = session;
  if (document.hidden || view.current.view !== 'activity' || !has(session, 'read') || session.activityCheck) return;
  const check = new AbortController();
  session.activityCheck = check;
  const signal = AbortSignal.any([check.signal, AbortSignal.timeout(10_000)]);
  try {
    const updated = await view.checkActivity(signal, () =>
      !document.hidden && !session.mutating && !createBoardDialog.open && !composer.open && !takenEntry.open &&
      !eventList.querySelector('details[open]') && !eventList.contains(document.activeElement));
    if (active !== session || signal.aborted) return;
    if (updated) render(session);
    else if (view.current.view === 'activity') renderActivityNotice(view.hasNewActivity);
  } catch (error) {
    if (!signal.aborted && error instanceof APIError && error.status === 401) report(session, error);
  } finally {
    session.activityCheck = undefined;
  }
}

async function mutate(session: Session, control: HTMLButtonElement, action: () => Promise<void>) {
  if (session.mutating) return;
  session.mutating = true;
  control.disabled = true;
  announce();
  try {
    await action();
  } finally {
    session.mutating = false;
    control.disabled = false;
  }
}

async function take(session: Session, entryId: string, control: HTMLButtonElement) {
  await mutate(session, control, async () => {
    let entry: Entry;
    try {
      entry = (await session.api.take({ entryId }))!;
    } catch (error) {
      if (active !== session) return;
      if (error instanceof APIError && error.code === 'already_taken' && has(session, 'read')) {
        await focusActivity(session, { entryId, operation: 'take' });
        if (active !== session) return;
        const event = session.view.focusedRecord;
        announce(event ? 'Entry ' + entryId + ' was already taken by ' + event.actor + '.' : error.message);
      } else {
        report(session, error);
      }
      return;
    }
    if (active !== session) return;
    element('taken-entry-id').textContent = 'ID ' + entry.id;
    renderPayload(takenPayload, takenLinks, entry.payload);
    takenEntry.showModal();
    announce('Took entry ' + entry.id + '.');
    await refresh(session);
  });
}

async function repost(session: Session, entryId: string, control: HTMLButtonElement) {
  await mutate(session, control, async () => {
    try {
      const entry = await session.api.repost(entryId);
      if (active !== session) return;
      announce('Reposted entry ' + entryId + ' as entry ' + entry.id + '.');
      if (session.view.current.view === 'activity') await focusActivity(session, { entryId: entry.id, operation: 'post' });
      else await refresh(session);
    } catch (error) {
      report(session, error);
    }
  });
}

function matchBoardPath() {
  return /^\/boards\/([^/]+)(?:\/(tasks|entries|activity|files|access|agents|schemas|runs)(?:\/([a-f0-9-]+))?)?\/?$/.exec(location.pathname);
}

const boardPath = matchBoardPath()?.[1];
let urlBoardSlug: string | undefined;
try {
  if (boardPath) slugInput.value = urlBoardSlug = decodeURIComponent(boardPath);
} catch {
  message(loginError, 'Enter a valid board slug.');
}

function selectFromURL(session: Session, query: URLSearchParams, pathView?: string): { error?: string; focus?: ActivityFocus } {
  const read = has(session, 'read');
  let view = defaultBoardView(session.view.board);
  const requested = pathView ?? query.get('view');
  if (((requested === 'access' || requested === 'agents' || requested === 'schemas') && has(session, 'manage')) || requested === 'entries' || (requested === 'activity' && read) ||
      (requested === 'files' && session.view.board.localFiles && (read || has(session, 'post'))) ||
      (requested === 'runs' && canSeeRuns(session))) {
    view = requested === 'agents' ? 'access' : requested;
  }
  session.view.select({ type: 'view', view });

  if (!query.has('entry') && !query.has('event')) return {};
  const entryId = query.get('entry');
  const operation = query.get('event');
  if (!isEntryId(entryId) || (operation !== null && operation !== 'post' && operation !== 'take')) {
    return { error: 'This Activity link is invalid.' };
  }
  const focus: ActivityFocus = { entryId, operation: operation ?? undefined };
  if (!read) return { focus, error: 'Read access is required to open this Activity link.' };
  session.view.select({ type: 'focus', focus });
  return { focus };
}

window.addEventListener('popstate', () => {
  const session = active;
  if (!session) return;
  const path = matchBoardPath();
  newRunDialog.close();
  changeRunDialog.close();
  if (path?.[1] !== encodeURIComponent(session.view.board.id)) {
    location.reload();
    return;
  }
  announce('', selectFromURL(session, new URLSearchParams(location.search), path[2]).error);
  void refresh(session);
});

async function connect({ slug, token }: BoardConnection, moveFocus = false) {
  const submit = loginForm.querySelector<HTMLButtonElement>('button')!;
  if (submit.disabled) return;
  submit.disabled = true;
  message(loginError);
  try {
    const api = new Whiteboard('/api/boards/' + encodeURIComponent(slug), token, { keys: sessionKeys });
    const board = await api.details();
    const session: Session = { api, token: token.trim(), view: new BoardView(api, board), mutating: false };
    const sameBoard = urlBoardSlug === board.id;
    const query = new URLSearchParams(sameBoard ? location.search : '');
    const { error: linkError, focus } = selectFromURL(session, query, sameBoard ? matchBoardPath()?.[2] : undefined);
    const keepRunURL = sameBoard && matchBoardPath()?.[2] === 'runs' && session.view.current.view === 'runs';
    if (!keepRunURL) history.replaceState(null, '', boardHref(board.id, focus, session.view.current.view, defaultBoardView(board)));
    urlBoardSlug = board.id;
    saveConnection({ slug: board.id, token });
    tokenInput.value = '';
    boardName.textContent = board.name;
    accessBoardURL.value = new URL(api.url, location.origin).href;
    document.title = board.name + ' · Agentic Whiteboard';
    element('board-path').textContent = '/boards/' + board.id;
    const actor = element('actor');
    actor.textContent = actor.title = board.actor;
    pattern.value = session.view.current.pattern;
    where.value = session.view.current.where ?? '';
    browseFilter.open = false;
    active = session;
    login.hidden = true;
    workspace.hidden = false;
    sessionBar.hidden = false;
    if (moveFocus) boardName.focus();
    announce('', linkError);
    if (focus && has(session, 'read')) void focusActivity(session, focus);
    else void refresh(session);
  } catch (error) {
    if (error instanceof APIError && error.status === 401) {
      const saved = savedConnection();
      if (saved?.slug === slug && saved.token === token) saveConnection();
    }
    message(loginError, errorMessage(error));
  } finally {
    submit.disabled = false;
  }
}

loginForm.onsubmit = event => {
  event.preventDefault();
  const slug = slugInput.value.trim();
  const token = tokenInput.value.trim();
  if (!slug || slug.includes('/') || slug === '.' || slug === '..' || !token) {
    message(loginError, 'Enter a board slug and its access token.');
    return;
  }
  void connect({ slug, token }, true);
};

const remembered = savedConnection();
if (boardPath && remembered?.slug === slugInput.value) void connect(remembered);

createBoardServer.defaultValue = location.origin;
for (const control of document.querySelectorAll<HTMLButtonElement>('[data-create-board]')) {
  control.onclick = () => createBoardDialog.showModal();
}
element('cancel-create-board').onclick = () => createBoardDialog.close();
element('done-create-board').onclick = () => createBoardDialog.close();
createBoardDialog.oncancel = event => {
  if (createBoardFields.disabled) event.preventDefault();
};
createBoardDialog.onclose = () => {
  const server = createBoardServer.value;
  createBoardForm.reset();
  createBoardServer.value = server;
  createBoardForm.hidden = false;
  createdBoard.hidden = true;
  createdBoardToken.value = '';
  createdBoardTokenId.textContent = '';
  createdBoardLink.removeAttribute('href');
  createdBoardStatus.textContent = '';
  message(createBoardError);
};
createBoardForm.onsubmit = async event => {
  event.preventDefault();
  if (createBoardFields.disabled) return;
  const data = new FormData(createBoardForm);
  const field = (name: string) => String(data.get(name) ?? '').trim();
  const details = { slug: field('slug'), name: field('name'), actor: field('actor') };
  createBoardFields.disabled = true;
  message(createBoardError);
  try {
    if (!isSecureContext) throw new Error('Open this interface over HTTPS to create a whiteboard.');
    const origin = serverOrigin(field('server'));
    const created = await createBoard(origin, field('token'), details, { keys: sessionKeys });
    createBoardForm.reset();
    createBoardServer.value = origin;
    createdBoardToken.value = created.token;
    createdBoardTokenId.textContent = 'Token ID ' + created.tokenId;
    createdBoardLink.href = origin + boardHref(created.id);
    createdBoardLink.textContent = 'Open whiteboard on ' + new URL(origin).host;
    createBoardForm.hidden = true;
    createdBoard.hidden = false;
    element('create-board-title').focus();
  } catch (error) {
    message(createBoardError, errorMessage(error));
  } finally {
    createBoardFields.disabled = false;
  }
};
element('copy-created-token').onclick = async () => {
  try {
    await navigator.clipboard.writeText(createdBoardToken.value);
    createdBoardStatus.textContent = 'Token copied.';
  } catch {
    createdBoardToken.focus();
    createdBoardToken.select();
    createdBoardStatus.textContent = 'Copy the selected token.';
  }
};

element('disconnect').onclick = () => disconnect();
window.setInterval(() => {
  if (active) void checkActivity(active);
}, 5_000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && active?.view.current.view === 'runs' && !active.mutating) void refresh(active);
  if (!active) return;
  if (document.hidden) active.activityCheck?.abort();
  else void checkActivity(active);
});
newActivity.onclick = async () => {
  if (!active) return;
  const session = active;
  await navigate(session, { type: 'latest-activity' });
  if (active !== session || session.view.current.view !== 'activity' || document.activeElement !== document.body) return;
  if (!newActivity.hidden) {
    newActivity.focus();
    return;
  }
  const record = eventList.querySelector<HTMLElement>('details[open] > summary')
    ?? eventList.querySelector<HTMLElement>('details > summary');
  (record ?? refreshButton).focus();
};
refreshButton.onclick = () => {
  if (!active) return;
  announce();
  void refresh(active);
};
for (const item of viewButtons) {
  item.onclick = () => {
    if (!active) return;
    announce();
    void navigate(active, { type: 'view', view: item.dataset.view as View });
  };
}
saveTaskView.onclick = () => {
  const session = active;
  if (!session) return;
  message(taskViewStatus);
  void mutate(session, saveTaskView, async () => {
    await session.api.setTaskView(taskViewMode.value as TaskView);
    await refresh(session);
    if (active === session) message(taskViewStatus, 'Tasks view saved.');
  }).catch(error => {
    if (active === session) message(taskViewStatus, error instanceof Error ? error.message : 'Could not save Tasks view.');
  });
};
for (const filter of taskFilters) {
  filter.onclick = () => {
    if (!active) return;
    const value = filter.dataset.taskFilter === 'result' ? 'result' : 'open';
    void navigate(active, { type: 'filter', filter: value });
  };
}
issue.onchange = () => {
  if (active) void navigate(active, { type: 'issue', issue: issue.value });
};
element('clear-task').onclick = () => {
  if (active) {
    announce();
    void navigate(active, { type: 'view', view: 'entries' });
    browseFilter.querySelector('summary')?.focus();
  }
};
element<HTMLFormElement>('browse-form').onsubmit = event => {
  event.preventDefault();
  if (!active || !has(active, 'read')) return;
  announce();
  try {
    void navigate(active, { type: 'pattern', pattern: jsonObject(pattern.value || '{}'), where: where.value.trim() ? jsonObject(where.value) : undefined });
  } catch (error) {
    report(active, error);
  }
};
element<HTMLFormElement>('take-form').onsubmit = event => {
  event.preventDefault();
  const id = takeId.value.trim();
  if (active && id && event.submitter instanceof HTMLButtonElement) {
    void take(active, id, event.submitter);
  }
};
function fieldRow(field: Field) {
  const row = node('div', 'field-row');
  const key = node('input');
  key.value = field.key;
  key.setAttribute('aria-label', 'Field name');
  const value = node('input');
  value.value = field.value;
  value.setAttribute('aria-label', 'Value');
  for (const input of [key, value]) {
    input.spellcheck = false;
    input.autocomplete = 'off';
  }
  const type = node('select');
  type.setAttribute('aria-label', 'Value type');
  type.append(new Option('Text', 'text'), new Option('JSON', 'json'));
  type.value = field.json ? 'json' : 'text';
  const remove = button('Remove', () => {
    row.remove();
    if (!fieldRows.children.length) renderFields([]);
    element('add-field').focus();
  });
  remove.setAttribute('aria-label', 'Remove field');
  row.append(key, value, type, remove);
  return row;
}

function renderFields(fields: Field[]) {
  fieldRows.replaceChildren(...(fields.length ? fields : [{ key: '', value: '', json: false }]).map(fieldRow));
}

function readFields(): Field[] {
  return [...fieldRows.children].map(row => {
    const [key, value] = row.querySelectorAll('input');
    return { key: key!.value, value: value!.value, json: row.querySelector('select')!.value === 'json' };
  });
}

function showEditor(json: boolean) {
  jsonEditor.hidden = !json;
  fieldsEditor.hidden = json;
  editJSON.setAttribute('aria-pressed', String(json));
  editFields.setAttribute('aria-pressed', String(!json));
}

function resetComposer() {
  payloadEditor.value = '{}';
  expiryInput.value = '';
  fieldSchema.value = '';
  renderFields([]);
}

function composerText() {
  return fieldsEditor.hidden ? payloadEditor.value : fromFields(readFields());
}

async function loadComposerSchemas(session: Session) {
  // shortcut: lists only the first page of schemas, page through listSchemas when boards register more than 50.
  const page = await session.api.listSchemas();
  if (active !== session) return;
  schemaDefinitions.clear();
  const options = [new Option('None', '')];
  for (const schema of [...page.schemas, ...(page.builtInSchemas ?? [])]) {
    schemaDefinitions.set(schema.id, schema.definition);
    options.push(new Option(schema.id, schema.id));
  }
  const selected = fieldSchema.value;
  fieldSchema.replaceChildren(...options);
  fieldSchema.value = schemaDefinitions.has(selected) ? selected : '';
}

editFields.onclick = () => {
  if (!fieldsEditor.hidden) return;
  try {
    renderFields(toFields(payloadEditor.value));
    message(postError);
    showEditor(false);
  } catch (error) {
    message(postError, errorMessage(error));
  }
};
editJSON.onclick = () => {
  if (!jsonEditor.hidden) return;
  try {
    payloadEditor.value = fromFields(readFields());
    message(postError);
    showEditor(true);
  } catch (error) {
    message(postError, errorMessage(error));
  }
};
element('add-field').onclick = () => {
  const row = fieldRow({ key: '', value: '', json: false });
  fieldRows.append(row);
  row.querySelector('input')!.focus();
};
fieldSchema.onchange = () => {
  const definition = schemaDefinitions.get(fieldSchema.value);
  if (definition) renderFields(schemaFields(fieldSchema.value, definition, readFields()));
};
renderFields([]);

postButton.onclick = () => {
  message(postError);
  composer.showModal();
  const session = active;
  if (session) void loadComposerSchemas(session).catch(error => report(session, error, postError));
};
element('cancel-post').onclick = () => composer.close();
composer.oncancel = event => {
  if (active?.mutating) event.preventDefault();
};
element<HTMLFormElement>('post-form').onsubmit = async event => {
  event.preventDefault();
  const session = active;
  if (!session || !has(session, 'post') || !(event.submitter instanceof HTMLButtonElement)) return;
  const cancel = element<HTMLButtonElement>('cancel-post');
  await mutate(session, event.submitter, async () => {
    cancel.disabled = true;
    payloadEditor.readOnly = true;
    fieldsEditor.disabled = true;
    expiryInput.readOnly = true;
    message(postError);
    try {
      const expiresAt = expiryInput.value ? new Date(expiryInput.value).toISOString() : undefined;
      const entry = await session.api.post(jsonObject(composerText()), { expiresAt, action: 'post' });
      if (active !== session) return;
      resetComposer();
      composer.close();
      announce('Posted entry ' + entry.id + (entry.expired ? '. Its deadline has passed.' : '.'));
      await refresh(session);
    } catch (error) {
      report(session, error, postError);
    } finally {
      cancel.disabled = false;
      payloadEditor.readOnly = false;
      fieldsEditor.disabled = false;
      expiryInput.readOnly = false;
    }
  });
};
