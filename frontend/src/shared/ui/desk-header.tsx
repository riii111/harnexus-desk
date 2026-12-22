import { Moon, Sun } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "./button";

export function useTheme() {
  const [dark, setDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);

  return { name: dark ? "dark" : "light", toggle: () => setDark((value) => !value) };
}

export function DeskHeader({
  title,
  icon,
  theme,
  children,
}: {
  title: string;
  icon: ReactNode;
  theme: ReturnType<typeof useTheme>;
  children?: ReactNode;
}) {
  return (
    <header className="flex items-center gap-3">
      <div className="logo">{icon}</div>
      <h1>{title}</h1>
      <div className="ml-auto flex items-center gap-2">
        {children}
        <Button variant="ghost" size="icon" aria-label="配色を切り替える" onClick={theme.toggle}>
          {theme.name === "dark" ? <Sun /> : <Moon />}
        </Button>
      </div>
    </header>
  );
}
