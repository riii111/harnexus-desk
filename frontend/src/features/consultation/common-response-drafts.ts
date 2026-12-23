type Snapshot = { questions?: { id: string; text: string }[] };
type Response = { kind: string; questionId?: string; option?: string; text?: string };
type Input = { target: string; revision: string; snapshot: Snapshot; response: Response };
export type FailedDraft = Input & { id: string };
type Edit = { input: Input; savedVersion?: number; rejected?: boolean };
type Queue = {
  version: number;
  signature: string;
  edit?: Edit;
  result?: boolean;
  promise: Promise<boolean>;
};

const queues = new Map<string, Queue>();
const failures = new Map<string, FailedDraft>();
const edits = new Map<string, Edit>();
const eventName = "desk-response-drafts";

function slotOf(input: Input): string {
  return JSON.stringify([input.target, input.response.kind, input.response.questionId || ""]);
}

export function rememberDraft(input: Input) {
  edits.set(slotOf(input), { input });
}

export function rejectedDraft(input: Input): boolean {
  const edit = edits.get(slotOf(input));

  return !!edit?.rejected && JSON.stringify(edit.input) === JSON.stringify(input);
}

export function latestDraft(input: Input, persistedVersion: number): string | undefined {
  const edit = edits.get(slotOf(input));
  if (
    !edit ||
    edit.rejected ||
    edit.input.revision !== input.revision ||
    JSON.stringify(edit.input.snapshot) !== JSON.stringify(input.snapshot) ||
    (edit.savedVersion !== undefined && persistedVersion > edit.savedVersion)
  ) {
    return undefined;
  }

  return edit.input.response.option ?? edit.input.response.text;
}

export async function post<T>(path: string, input: object): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error("操作を確認できません");

  return response.json() as Promise<T>;
}

export function failedDrafts(target: string): FailedDraft[] {
  return [...failures.values()].filter((failure) => failure.target === target);
}

export function subscribeDrafts(listener: () => void): () => void {
  window.addEventListener(eventName, listener);

  return () => window.removeEventListener(eventName, listener);
}

export function saveDraft(input: Input, initialVersion: number): Promise<boolean> {
  if (rejectedDraft(input)) return Promise.resolve(false);
  const slot = slotOf(input);
  const currentEdit = edits.get(slot);
  const failureId = JSON.stringify([slot, input.revision, input.snapshot]);
  const signature = JSON.stringify(input);
  const previous = queues.get(slot);
  if (
    previous &&
    previous.signature === signature &&
    previous.edit === currentEdit &&
    (previous.result === undefined || (previous.result && initialVersion <= previous.version))
  ) {
    return previous.promise;
  }
  const entry: Queue = {
    version: Math.max(previous?.version ?? 0, initialVersion),
    signature,
    edit: currentEdit,
    promise: Promise.resolve(false),
  };
  entry.promise = (previous?.promise ?? Promise.resolve(false)).then(async () => {
    if (rejectedDraft(input)) {
      entry.result = false;

      return false;
    }
    entry.version = Math.max(previous?.version ?? 0, initialVersion);
    try {
      const result = await post<{ version: number }>("response-draft", {
        ...input,
        expectedVersion: entry.version,
      });
      entry.version = result.version;
      const edit = edits.get(slot);
      if (edit && edit === currentEdit && JSON.stringify(edit.input) === signature) {
        edit.savedVersion = result.version;
      }
      failures.delete(failureId);
      entry.result = true;

      return true;
    } catch {
      try {
        await post("response-archive", input);
        failures.delete(failureId);
      } catch {
        failures.set(failureId, { ...input, id: failureId });
      }
      const edit = edits.get(slot);
      if (!edit || edit === currentEdit) edits.set(slot, { input, rejected: true });
      entry.result = false;
      window.dispatchEvent(new Event(eventName));

      return false;
    }
  });
  queues.set(slot, entry);

  return entry.promise;
}
