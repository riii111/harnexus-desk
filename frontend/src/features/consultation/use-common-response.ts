import { useEffect, useState, type RefObject } from "react";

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
