import { APIError, type Board, type Whiteboard, type BoardEvent, type Entry, type EntryViewHeader, type Permission } from './api';
import { issueOf, type Lane, type TaskRef } from './tasks';

export type View = 'tasks' | 'entries' | 'activity' | 'files' | 'access' | 'schemas' | 'runs';

export function defaultBoardView(board: Board): View {
  return board.permissions.includes('read') && (board.taskView === 'typed' || board.taskView === 'legacy') ? 'tasks' : 'entries';
}
type TaskFilter = 'open' | 'result';
export type ActivityFocus = { entryId: string; operation?: BoardEvent['operation'] };
export type ViewAction =
  | { type: 'view'; view: View; task?: TaskRef }
  | { type: 'issue'; issue: string }
  | { type: 'pattern'; pattern: string; where?: string }
  | { type: 'filter'; filter: TaskFilter }
  | { type: 'page'; direction: 'previous' | 'next' }
  | { type: 'latest-activity' }
  | { type: 'focus'; focus: ActivityFocus };

interface Selection {
  view: View;
  issue: string;
  task?: TaskRef;
  filter: TaskFilter;
  pattern: string;
  where?: string;
  pages: readonly string[];
  focus?: ActivityFocus;
}

interface ViewData {
  issues: string[];
  entries: Entry[];
  entryView?: EntryViewHeader;
  events: BoardEvent[];
  cards: { ref: TaskRef; entry: Entry; lane: Lane; attribution: string; takenAt?: string }[];
  nextCursor?: string;
  focused?: BoardEvent;
  activityHead?: string;
}

type BoardReader = Pick<Whiteboard, 'details' | 'browse' | 'history' | 'overview' | 'tasks'>;
type HistoryPage = Awaited<ReturnType<BoardReader['history']>>;

function activityHead(page: HistoryPage) {
  return page.events.map(event => event.id).join(',');
}

export class BoardView {
  private selection: Selection;
  private loaded?: { scope: number; data: ViewData };
  private scope = 0;
  private request?: AbortController;
  private access: Board;
  private issueOptions: string[] = [];
  private activityHead?: string;
  private activityPending = false;

  constructor(private readonly reader: BoardReader, board: Board) {
    this.access = board;
    this.selection = {
      view: defaultBoardView(board),
      issue: '', pattern: '{}', filter: 'open', pages: [],
    };
  }

  get current(): Readonly<Selection> { return this.selection; }
  get board(): Readonly<Board> { return this.access; }
  get issues(): readonly string[] { return this.issueOptions; }
  get loading() { return Boolean(this.request); }
  get hasNewActivity() { return this.activityPending; }
  get data(): Readonly<ViewData> | undefined {
    return this.loaded?.scope === this.scope ? this.loaded.data : undefined;
  }

  get focusedRecord(): BoardEvent | undefined {
    const { focus } = this.selection;
    const event = this.data?.focused;
    if (event && focus && event.entry.id === focus.entryId && (!focus.operation || event.operation === focus.operation)) return event;
  }

  get activity(): readonly BoardEvent[] {
    const events = this.data?.events ?? [];
    const focus = this.focusedRecord;
    return focus && !events.some(event => event.id === focus.id) ? [focus, ...events] : events;
  }

  can(permission: Permission) {
    return this.board.permissions.includes(permission) && (permission === 'read' || permission === 'manage' || !this.board.archived);
  }

  select(action: ViewAction): boolean {
    const current = this.selection;
    switch (action.type) {
      case 'filter':
        if (current.filter === action.filter) return false;
        this.selection = { ...current, filter: action.filter, pages: [] };
        break;
      case 'view':
        this.selection = {
          ...current, view: action.view, task: action.task, pages: [], focus: undefined,
          pattern: action.task ? '{}' : current.pattern,
          where: action.task ? undefined : current.where,
        };
        break;
      case 'issue': {
        const task = current.task && (!action.issue || current.task.issue === action.issue) ? current.task : undefined;
        this.selection = { ...current, issue: action.issue, task, pages: [], focus: undefined };
        break;
      }
      case 'pattern':
        this.selection = { ...current, pattern: action.pattern, where: action.where, pages: [], focus: undefined };
        if (action.pattern === current.pattern && action.where === current.where && !current.pages.length) return true;
        break;
      case 'page': {
        const next = this.data?.nextCursor;
        if (action.direction === 'next' && !next) return false;
        if (action.direction === 'previous' && !current.pages.length) return false;
        const pages = action.direction === 'next' && next ? [...current.pages, next] : current.pages.slice(0, -1);
        this.selection = { ...current, pages, focus: undefined };
        break;
      }
      case 'latest-activity':
        if (!current.pages.length) return true;
        this.selection = { ...current, pages: [] };
        break;
      case 'focus':
        this.selection = {
          ...current, view: 'activity', task: undefined, focus: action.focus,
          pages: current.view === 'activity' ? current.pages : [],
        };
        if (current.view === 'activity') return true;
        break;
    }
    this.scope++;
    return true;
  }

  dismissFocus() {
    if (this.selection.focus) this.selection = { ...this.selection, focus: undefined };
  }

  cancel() {
    this.request?.abort();
    this.request = undefined;
  }

  async checkActivity(signal: AbortSignal, canApply: () => boolean): Promise<boolean> {
    const selection = this.selection;
    if (selection.view !== 'activity' || !this.data || this.loading || this.activityHead === undefined) return false;
    const displayed = this.loaded;
    const stillCurrent = () => !signal.aborted && this.selection === selection && this.loaded === displayed && !this.loading;
    const canUpdate = () => !selection.pages.length && !this.activityPending && canApply();

    const page = await this.reader.history({ summary: true, signal });
    if (!stillCurrent() || activityHead(page) === this.activityHead) return false;
    if (canUpdate()) {
      const data = await this.load(selection, signal, page);
      if (!stillCurrent()) return false;
      if (canUpdate()) {
        this.apply(this.scope, data);
        return true;
      }
    }
    this.activityPending = true;
    return false;
  }

  async refresh(changed: () => void) {
    this.cancel();
    const request = new AbortController();
    this.request = request;
    const { signal } = request;
    const scope = this.scope;
    const selection = this.selection;
    changed();
    try {
      const board = this.reader.details({ signal }).then(access => {
        if (signal.aborted) return;
        const archived = this.board.archived;
        this.access = access;
        if (archived !== access.archived) changed();
      });
      const readsEntries = selection.view === 'tasks' || selection.view === 'entries' || selection.view === 'activity';
      const data = readsEntries && this.can('read') ? this.load(selection, signal) : undefined;
      const [access, result] = await Promise.allSettled([board, data]);
      if (signal.aborted) return;
      if (result.status === 'rejected' && result.reason instanceof APIError && result.reason.status === 401) {
        throw result.reason;
      }
      if (access.status === 'rejected') throw access.reason;
      if (result.status === 'rejected') throw result.reason;
      if (result.value) this.apply(scope, result.value);
    } finally {
      if (this.request === request) {
        this.request = undefined;
        changed();
      }
    }
  }

  private apply(scope: number, data: ViewData) {
    this.loaded = { scope, data };
    this.issueOptions = data.issues;
    if (data.activityHead !== undefined) {
      this.activityHead = data.activityHead;
      this.activityPending = false;
    }
  }

  private async load(selection: Readonly<Selection>, signal: AbortSignal, firstPage?: HistoryPage): Promise<ViewData> {
    const { view, pages, focus, issue, task, pattern, where } = selection;
    const cursor = pages.at(-1);
    const issueJSON = (key: string) => key.startsWith('s:') ? JSON.stringify(key.slice(2)) : key.slice(2);
    const issueFilter = task ? issueJSON(task.issue) || '""' : issue ? issueJSON(issue) : undefined;
    const records = { cursor, summary: true, issue: issueFilter, task: task && JSON.stringify(task.id), signal };
    const scoped = Boolean(records.issue || records.task);
    const [overview, live, history, focused, tasks, head] = await Promise.all([
      defaultBoardView(this.board) === 'tasks' ? this.reader.overview({ issuesOnly: true, signal }) : undefined,
      view === 'entries' ? this.reader.browse(pattern, { ...records, view: true, where }) : undefined,
      view === 'activity' ? (!scoped && firstPage) || this.reader.history(records) : undefined,
      focus ? this.reader.history({ entryId: focus.entryId, summary: true, signal }) : undefined,
      view === 'tasks' ? this.reader.tasks({ cursor, issue: issue ? issueJSON(issue) : undefined, filter: selection.filter, signal }) : undefined,
      view === 'activity' && scoped && !cursor ? firstPage ?? this.reader.history({ summary: true, signal }) : undefined,
    ]);
    const entryEvents = focused?.events ?? [];
    return {
      issues: (overview?.issues ?? []).map(value => issueOf({ issue: value })),
      entries: live?.entries ?? [],
      entryView: live?.view,
      events: history?.events ?? [],
      cards: tasks?.cards.flatMap(({ entry, lane, actor, takenAt }) => {
        const { task } = entry.payload;
        if (typeof task !== 'string' || !task.trim()) return [];
        const actions = { available: 'Posted by ', taken: 'Taken by ', result: 'Result by ' };
        return [{ ref: { id: task, issue: issueOf(entry.payload) }, entry, lane, attribution: actions[lane] + actor, takenAt }];
      }) ?? [],
      nextCursor: tasks?.nextCursor ?? live?.nextCursor ?? history?.nextCursor,
      activityHead: history && !cursor ? activityHead(head ?? history) : undefined,
      focused: focus?.operation
        ? entryEvents.find(event => event.operation === focus.operation)
        : entryEvents.find(event => event.operation === 'take') ?? entryEvents[0],
    };
  }
}
