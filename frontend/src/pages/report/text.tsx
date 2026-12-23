import type { ReactNode } from "react";

export function External({ href, children }: { href: string; children: ReactNode }) {
  const u = URL.parse(href);
  if (!u || u.origin !== "https://github.com" || u.username || u.password) return <>{children}</>;

  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

export function Text({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const m of text.matchAll(
    /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"']+)/g,
  )) {
    const raw = m[2] || m[3].replace(/[.,;:!?）)]+$/, "");
    const url = URL.parse(raw);
    if (!url || url.origin !== "https://github.com" || url.username || url.password) continue;
    parts.push(
      text.slice(cursor, m.index),
      <External key={m.index} href={raw}>
        {m[1] || raw}
      </External>,
    );
    cursor = m.index! + (m[2] ? m[0].length : raw.length);
  }

  return (
    <>
      {parts}
      {text.slice(cursor)}
    </>
  );
}
