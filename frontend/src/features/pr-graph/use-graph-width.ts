import { useEffect, useRef, useState } from "react";

export function useGraphWidth() {
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    if (!container.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(container.current);

    return () => observer.disconnect();
  }, []);

  return { container, width };
}
