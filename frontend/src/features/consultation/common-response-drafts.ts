type Snapshot = { questions?: { id: string; text: string }[] };
type Response = { kind: string; questionId?: string; option?: string; text?: string };
type Input = { target: string; revision: string; snapshot: Snapshot; response: Response };
export type FailedDraft = Input & { id: string };
type Queue = { version: number; signature: string; result?: boolean; promise: Promise<boolean> };

const queues = new Map<string, Queue>();
const failures = new Map<string, FailedDraft>();
const eventName = "desk-response-drafts";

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
  const slot = JSON.stringify([input.target, input.response.kind, input.response.questionId || ""]);
  const signature = JSON.stringify(input);
  const previous = queues.get(slot);
  if (
    previous &&
    previous.signature === signature &&
    previous.result !== false &&
    initialVersion <= previous.version
  ) {
    return previous.promise;
  }
  const entry: Queue = {
    version: Math.max(previous?.version ?? 0, initialVersion),
    signature,
    promise: Promise.resolve(false),
  };
  entry.promise = (previous?.promise ?? Promise.resolve(false)).then(async () => {
    entry.version = Math.max(previous?.version ?? 0, initialVersion);
    try {
      const result = await post<{ version: number }>("response-draft", {
        ...input,
        expectedVersion: entry.version,
      });
      entry.version = result.version;
      failures.delete(slot);
      entry.result = true;

      return true;
    } catch {
      try {
        await post("response-archive", input);
        failures.delete(slot);
      } catch {
        failures.set(slot, { ...input, id: slot });
      }
      entry.result = false;
      window.dispatchEvent(new Event(eventName));

      return false;
    }
  });
  queues.set(slot, entry);

  return entry.promise;
}
