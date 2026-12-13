export { numberText } from './exact-json.mjs';

export type Permission = 'post' | 'read' | 'take' | 'manage';
export type TaskView = 'off' | 'typed' | 'legacy';
export type Payload = Record<string, unknown>;
/** JSON object text, or a value to serialize. Pass text to keep numbers exactly as typed. */
export type JSONObject = string | Payload;

export interface OutboundSubscription {
  id: string;
  url: string;
  pattern: Payload;
}

export interface Board {
  id: string;
  name: string;
  actor: string;
  permissions: Permission[];
  archived: boolean;
  localFiles?: boolean;
  taskView?: TaskView;
  strict?: boolean;
  workflow?: string;
}

export type WorkflowStep = 'draft' | 'review';
export type RunStage = WorkflowStep | 'approval' | 'approved';
export type RunStatus = 'queued' | 'running' | 'blocked' | 'approval' | 'approved';
export interface WorkflowDefinition {
  id: string;
  name: string;
  steps: { id: WorkflowStep; label: string; output: string; next: RunStage }[];
  decisions: { action: RunDecisionAction['action']; from: RunStage; to: RunStage; inputs: RunDecisionAction['inputs'] }[];
  terminalStates: RunStage[];
  schema: Payload;
  outputSchema: Payload;
}
export interface RunSummary {
  id: string;
  title: string;
  stage: RunStage;
  status: RunStatus;
  created: number;
}
export interface RunDecision {
  action: 'approve' | 'request-changes' | 'retry';
  actor: string;
  at: number;
  reason?: string;
  text?: string;
}
export interface RunAttempt {
  id: string;
  step: WorkflowStep;
  actor: string;
  started: number;
  leaseEnds: number;
  ended?: number;
  output?: string;
  decision?: RunDecision;
  retry?: RunDecision;
}
export interface RunDecisionAction {
  action: 'approve' | 'request-changes';
  attempt: string;
  inputs: { name: 'reason' | 'text'; required: boolean }[];
}
export interface WorkflowRun extends RunSummary {
  decisionActions: RunDecisionAction[];
  retryAction?: { action: 'retry'; attempt: string; inputs: [] };
  retryable: boolean;
  asOf: number;
  actor: string;
  text: string;
  remaining: number;
  active?: string;
  draft?: string;
  review?: string;
  changes?: string;
  attempts: RunAttempt[];
}
export interface RunClaim {
  attempt: string;
  text: string;
  changes?: string;
  leaseEnds: number;
  renewMs: number;
}

export interface Entry {
  id: string;
  payload: Payload;
  postedAt: string;
  expiresAt?: string;
  expired?: boolean;
  presentation?: { title?: string; cells?: string[]; group?: string[]; groupKey?: string };
}

export interface BoardEvent {
  id: string;
  operation: 'post' | 'take';
  actor: string;
  at: string;
  entry: Entry;
  repostedFrom?: string;
  latestRepost?: string;
}

export interface Overview {
  issues: unknown[];
}

export interface EntryViewHeader { name: string; columns: string[] }
export interface EntryPage { entries: Entry[]; nextCursor?: string; view?: EntryViewHeader }
export interface EventPage { events: BoardEvent[]; nextCursor?: string }
export interface BoardSchema { id: string; definition: Payload }
export interface SchemaPage { schemas: BoardSchema[]; builtInSchemas?: BoardSchema[]; nextCursor?: string }

/** Stores Idempotency-Keys for requests whose outcome is still unknown. */
export interface KeyStore {
  get(operation: string): string | null | undefined;
  set(operation: string, key: string): void;
  delete(operation: string): void;
}

export interface Options {
  /** Defaults to memory. Persist keys to retry safely across restarts. */
  keys?: KeyStore;
  fetch?: typeof fetch;
  /** Per request, added to any waitMs. Defaults to 15 seconds. */
  timeoutMs?: number;
}

export interface MutationOptions {
  /** Idempotency-Key to use instead of the stored or generated one. */
  key?: string;
  /** Separates identical requests made for different reasons. */
  action?: string;
  signal?: AbortSignal;
}

export class APIError extends Error {
  constructor(status: number, code: string | undefined, message: string);
  readonly status: number;
  readonly code: string | undefined;
}

export function jsonObject(input: string): string;

export function createBoard(
  server: string,
  token: string,
  details: { slug: string; name: string; actor: string },
  options?: Options & { signal?: AbortSignal },
): Promise<{ id: string; tokenId: string; token: string }>;

export class Whiteboard {
  /** Board API URL, such as https://whiteboard.example.com/api/boards/demo, or a path in a browser. */
  constructor(url: string, token: string, options?: Options);
  readonly url: string;
  details(options?: { signal?: AbortSignal }): Promise<Board>;
  post(payload: JSONObject, options?: MutationOptions & { expiresAt?: string; retry?: boolean }): Promise<Entry>;
  /** Resolves null when nothing matches within waitMs. */
  take(target: { entryId: string } | (({ pattern: JSONObject; where?: JSONObject } | { pattern?: JSONObject; where: JSONObject }) & { waitMs?: number }), options?: MutationOptions): Promise<Entry | null>;
  repost(entryId: string, options?: MutationOptions): Promise<Entry>;
  /** Resolves null when nothing matches within waitMs. */
  read(pattern?: JSONObject, options?: { where?: JSONObject; waitMs?: number; signal?: AbortSignal }): Promise<Entry | null>;
  browse(pattern?: JSONObject, options?: { where?: JSONObject; cursor?: string; summary?: boolean; view?: boolean; issue?: string; task?: string; signal?: AbortSignal }): Promise<EntryPage>;
  history(options?: { cursor?: string; entryId?: string; summary?: boolean; issue?: string; task?: string; signal?: AbortSignal }): Promise<EventPage>;
  /** Includes entries already taken. */
  entry(id: string, options?: { signal?: AbortSignal }): Promise<Entry>;
  overview(options?: { signal?: AbortSignal }): Promise<Overview>;
  tasks(options?: { cursor?: string; filter?: 'open' | 'result'; issue?: string; signal?: AbortSignal }): Promise<{
    cards: { entry: Entry; lane: 'available' | 'taken' | 'result'; actor: string; takenAt?: string }[];
    nextCursor?: string;
  }>;
  listSubscriptions(options?: { signal?: AbortSignal }): Promise<OutboundSubscription[]>;
  createSubscription(url: string, pattern?: JSONObject, options?: { signal?: AbortSignal }): Promise<OutboundSubscription & { secret: string }>;
  deleteSubscription(id: string, options?: { signal?: AbortSignal }): Promise<null>;
  rotateSubscription(id: string, options?: { signal?: AbortSignal }): Promise<{ secret: string }>;
  listSchemas(options?: { cursor?: string; signal?: AbortSignal }): Promise<SchemaPage>;
  setStrict(strict: boolean, options?: { signal?: AbortSignal }): Promise<null>;
  entryView(options?: { signal?: AbortSignal }): Promise<Payload | null>;
  setEntryView(view: JSONObject | null, options?: { signal?: AbortSignal }): Promise<null>;
  registerSchema(id: string, definition: JSONObject, options?: { signal?: AbortSignal }): Promise<BoardSchema>;
  workflow(options?: { signal?: AbortSignal }): Promise<WorkflowDefinition>;
  listRuns(options?: { before?: string; signal?: AbortSignal }): Promise<{ runs: RunSummary[]; next?: string }>;
  startRun(input: { id: string; title: string; text: string }, options?: { signal?: AbortSignal }): Promise<{ id: string }>;
  run(id: string, options?: { signal?: AbortSignal }): Promise<WorkflowRun>;
  nextRun(step: WorkflowStep, options?: { signal?: AbortSignal }): Promise<{ id: string } | null>;
  runAction(id: string, action: 'claim', input: { attempt: string; step: WorkflowStep }, options?: { signal?: AbortSignal }): Promise<RunClaim>;
  runAction(id: string, action: 'renew' | 'retry', input: { attempt: string }, options?: { signal?: AbortSignal }): Promise<null>;
  runAction(id: string, action: 'complete', input: { attempt: string; output: string }, options?: { signal?: AbortSignal }): Promise<null>;
  runAction(id: string, action: 'decision', input: { attempt: string; action: 'approve' | 'request-changes'; reason?: string; text?: string }, options?: { signal?: AbortSignal }): Promise<null>;
  setTaskView(mode: TaskView, options?: { signal?: AbortSignal }): Promise<null>;
}
