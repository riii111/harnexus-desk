import { useEffect } from "react";

export function useReportPolling(load: () => Promise<void>) {
  useEffect(() => {
    void load();
    const timer = setInterval(load, 2000);

    return () => clearInterval(timer);
  }, [load]);
}
