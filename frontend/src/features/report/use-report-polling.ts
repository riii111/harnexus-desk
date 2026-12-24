import { useEffect } from "react";

export function useReportPolling(load: () => Promise<number>) {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let running = false;
    const refresh = async () => {
      if (running || stopped || document.visibilityState !== "visible") return;
      clearTimeout(timer);
      running = true;
      const delay = await load();
      running = false;
      if (!stopped) {
        timer = setTimeout(() => {
          timer = undefined;
          void refresh();
        }, delay);
      }
    };
    const onVisibility = () => {
      if (!timer) void refresh();
    };
    void refresh();
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [load]);
}
