export type PrGraphEntry = {
  url: string;
  title?: string;
  runChecks?: { head: string; states: string[] };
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

export type Pull = {
  url: string;
  state: string;
  head?: string;
  base?: string;
  draft?: boolean;
  merge?: string;
  ci?: string;
  ciStale?: boolean;
};
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
export type TaskIdentity = { parentThreadId: string; generation: string; taskId: string };
export type CommonQuestion = {
  id: string;
  recipient: "person" | "coordinator";
  text: string;
  kind: "decision" | "action";
  reason?: string;
  options?: { text: string; recommended?: boolean; reason?: string }[];
};
export type CommonTask = {
  identity: TaskIdentity;
  title: string;
  group: string;
  goal: string;
  progress: string;
  artifacts: string[];
  validation: string[];
  blocker: string | null;
  nextActor: "person" | "coordinator" | "worker" | "none" | "unknown";
  updatedAt: string | null;
  revision: string;
  researchResult?: { conclusion: string; evidence: string[] } | null;
  completion:
    | {
        target: "research" | "implementation" | "draft_pr" | "merge";
        claimed: string;
        verified: boolean;
        reason?: string | null;
        evidence?: JsonValue;
      }
    | {
        target: "unknown";
        claimed: string;
        verified: false;
        reason?: string | null;
        evidence?: JsonValue;
      };
  coverage?: Record<string, string>;
  questions: CommonQuestion[];
  observations?: {
    url?: string;
    review?: { status: string; verdict: string; head: string } | null;
    observation?: {
      pr?: {
        head?: string;
        state?: string;
        draft?: boolean;
        mergeState?: string;
        allChecks?: { total: number; passed: number; failed: number; pending: number };
        checks?: { required: number; passed: number; failed: number; pending: number };
        reviewDecision?: string;
        unresolvedThreads?: number;
      };
    };
  }[];
  pullRequests: PrGraphEntry[];
};
export type CommonReport = {
  version: 1;
  tasks: CommonTask[];
  coverage?: { parentTasks?: string };
};

export type Item = CommonTask & {
  key: string;
  pulls: Pull[];
  actor: string;
  target: string;
  report: string;
  technicalReport: string;
};
export type Report = {
  items: Item[];
  seen: { target: string; revision: string }[];
  prGraph: PrGraphEntry[];
  warnings: string[];
};

export function itemPrUrls(item: Item) {
  return item.pullRequests.map((pr) => pr.url);
}
