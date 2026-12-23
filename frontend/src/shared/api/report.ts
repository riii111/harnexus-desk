export type PrGraphEntry = {
  url: string;
  title?: string;
  titleStale?: boolean;
  error?: string;
  stale?: boolean;
  dependsOn?: string[];
  stage?: { head: string; label: string };
  branches?: {
    baseRepository: string;
    headRepository: string;
    baseName: string;
    headName: string;
    title?: string;
  };
  snapshot?: {
    state?: string;
    head?: string;
    base?: string;
    draft?: boolean;
    merge?: string;
    ci?: string;
    ciStale?: boolean;
    ciState?: string;
    unresolvedThreads?: number | null;
    reviewDecision?: string | null;
  };
};

export type Worker = {
  thread?: string;
  turnId?: string;
  report?: string;
  status?: string;
  sendable?: boolean;
  reason?: string;
};
export type Pull = {
  url: string;
  state: string;
  head?: string;
  base?: string;
  draft?: boolean;
  merge?: string;
  ci?: string;
  ciStale?: boolean;
  ciState?: string;
  checked?: string;
  ciChecked?: string;
};
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
export type Observation = {
  worker?: Worker;
  pr?: Pull;
  workerError?: string;
  workerChecked?: string;
  prError?: string;
  reviewError?: string;
  reviewChecked?: string;
  review?: { status: string; stage: string };
  completion?: string;
  completionReason?: string;
  testEvidence?: string;
  handoff?: { state: string; reason?: string };
  draftPhase?: string;
  prUrl?: string;
  prRequired?: boolean;
  unassignedAction?: string;
  question?: string | null;
  questionKind?: string;
};
export type Item = {
  key: string;
  group: string;
  title: string;
  error?: string;
  observation?: Observation;
  workerThread?: string;
  workerTurn?: string;
  question?: string;
  questionKind?: string;
  questionReason?: string;
  dependencies?: string[];
  summary?: string;
  checked?: string;
  reportRecordedAt?: string;
  common?: {
    parentThreadId: string;
    generation: string;
    taskId: string;
    revision: string;
    target: string;
    nextActor: string;
    pullRequests: string[];
    pulls: Pull[];
    verified: boolean;
    reason?: string | null;
    evidence?: JsonValue;
    researchResult?: { conclusion: string; evidence: string[] } | null;
  };
};
export type Choice = { choice?: string; other?: string };
export type Option = { text: string; kind?: string; recommended?: boolean; reason?: string };
export type Question = {
  id: string;
  item: string;
  worker: string;
  turn: string;
  state: string;
  pending?: boolean;
  answer?: { body?: string; hold?: boolean; request?: string };
  draft?: Choice;
  data: {
    recipient: string;
    text: string;
    kind: string;
    reason?: string;
    notify?: boolean;
    options?: Option[];
  };
};
export type RequestRow = {
  id: string;
  item: string;
  worker: string;
  turn?: string;
  baseline?: string;
  wire_format?: string;
  body: string;
  answer?: string;
  created: number;
  state: string;
  decision?: string;
  resolution?: string;
  decisionKind?: string;
  pr?: string;
  head?: string;
  base?: string;
};
export type Report = {
  readOnly?: boolean;
  responsesEnabled?: boolean;
  warnings?: string[];
  legacy?: {
    records: {
      thread: string;
      source_table: string;
      source_key: string;
      target: string;
      kind: string;
      data: Record<string, unknown>;
    }[];
    rejected: number;
    seen: { target: string; revision: string }[];
  };
  items: Item[];
  excluded: string[];
  hideDone?: boolean;
  refreshing: boolean;
  prGraph?: PrGraphEntry[];
  team: { id: string; state: string; body: string; answer?: string; targets: string }[];
  teamSelected?: string[];
  drafts: Record<string, { body: string; mode: string; worker?: string | null }>;
  consultations: RequestRow[];
  questions?: Question[];
  dismissedQuestions?: Record<
    string,
    string | { question: string; worker: string | null; turn: string | null }
  >;
};

export function itemPrUrls(item: Item): string[] {
  if (item.common) return item.common.pullRequests;
  const url = item.observation?.pr?.url || item.observation?.prUrl;

  return url ? [url] : [];
}

export function identity(q: Question) {
  return { item: q.item, worker: q.worker, turn: q.turn, questionId: q.id };
}

export function displayed(item: Item) {
  const p = item.observation?.pr;

  return {
    worker: item.observation?.worker?.thread || null,
    pr: p?.url || null,
    base: p?.base || null,
    head: p?.head || null,
  };
}
