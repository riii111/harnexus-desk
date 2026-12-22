import { useEffect, useEffectEvent } from "react";

export function useKeyDown(target: Document | Window, handler: (event: KeyboardEvent) => void) {
  const onKeyDown = useEffectEvent(handler);

  useEffect(() => {
    const listener = (event: Event) => onKeyDown(event as KeyboardEvent);
    target.addEventListener("keydown", listener);

    return () => target.removeEventListener("keydown", listener);
  }, [target]);
}
