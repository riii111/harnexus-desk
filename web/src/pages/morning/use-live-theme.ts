import { useEffect } from "react";

export function useLiveTheme(theme: string) {
  useEffect(() => {
    document.getElementById("live-root")!.dataset.theme = theme;
  }, [theme]);
}
