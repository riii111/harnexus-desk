import { useLayoutEffect, useRef } from "react";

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
