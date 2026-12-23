import { useEffect, useState, type RefObject } from "react";

import { failedDrafts, subscribeDrafts } from "./common-response-drafts";

export function useResponseLoad(load: () => Promise<void>) {
  useEffect(() => {
    void load();
  }, [load]);
}

export function useResponseClock() {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);

    return () => clearInterval(timer);
  }, []);

  return now;
}

export function useResponseTimer(
  timer: RefObject<ReturnType<typeof setTimeout> | undefined>,
  pending: RefObject<(() => void) | undefined>,
) {
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      pending.current?.();
    },
    [timer, pending],
  );
}

export function useFailedResponseDrafts(target: string, refresh: () => Promise<void>) {
  const [failures, setFailures] = useState(() => failedDrafts(target));

  useEffect(
    () =>
      subscribeDrafts(() => {
        setFailures(failedDrafts(target));
        void refresh();
      }),
    [target, refresh],
  );

  return failures;
}
