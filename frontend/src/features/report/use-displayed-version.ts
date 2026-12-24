import { useState } from "react";

function content(value: unknown) {
  return JSON.stringify(value, (key, item) =>
    ["updatedAt", "observedAt", "revision", "unread"].includes(key) ? undefined : item,
  );
}

export function useDisplayedVersion<T>(key: string | null, latest: T | undefined) {
  const [saved, setSaved] = useState<{ key: string | null; value: T | undefined }>({
    key,
    value: latest,
  });
  const sameContent = saved.value && latest && content(saved.value) === content(latest);
  if (
    saved.key !== key ||
    (!saved.value && latest) ||
    (sameContent && JSON.stringify(saved.value) !== JSON.stringify(latest))
  ) {
    setSaved({ key, value: latest });
  }
  const current = saved.key === key && !sameContent ? saved.value : latest;

  return {
    current,
    changed: !!current && (!latest || content(current) !== content(latest)),
    showLatest: () => {
      if (key && latest) setSaved({ key, value: latest });
    },
  };
}
