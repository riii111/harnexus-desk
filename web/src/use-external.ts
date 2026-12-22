import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

export function useKeyDown(target: Document | Window, handler: (event: KeyboardEvent) => void) {
  const onKeyDown = useEffectEvent(handler);

  useEffect(() => {
    const listener = (event: Event) => onKeyDown(event as KeyboardEvent);
    target.addEventListener("keydown", listener);

    return () => target.removeEventListener("keydown", listener);
  }, [target]);
}

export function useLiveTheme(theme: string) {
  useEffect(() => {
    document.getElementById("live-root")!.dataset.theme = theme;
  }, [theme]);
}

export function useReportPolling(load: () => Promise<void>) {
  useEffect(() => {
    void load();
    const timer = setInterval(load, 2000);

    return () => clearInterval(timer);
  }, [load]);
}

export function useScrollPosition(positions: Map<string, number>, key: string) {
  const ref = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const el = ref.current!;
    el.scrollTop = positions.get(key) || 0;

    return () => {
      positions.set(key, el.scrollTop);
    };
  }, [positions, key]);

  return ref;
}

export function useModalDialog() {
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    ref.current?.showModal();
  }, []);

  return ref;
}
