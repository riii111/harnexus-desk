import { useState } from "react";

function content(value: unknown) {
  return JSON.stringify(value, (key, item) =>
    ["updatedAt", "revision", "unread"].includes(key) ? undefined : item,
  );
}

export function useDisplayedVersion<T>(key: string | null, latest: T | undefined) {
  const [saved, setSaved] = useState<{ key: string | null; value: T | undefined }>({
    key,
    value: latest,
  });
  if (saved.key !== key || (!saved.value && latest)) setSaved({ key, value: latest });
  const current = saved.key === key ? (saved.value ?? latest) : latest;

  return {
    current,
    changed: !!current && (!latest || content(current) !== content(latest)),
    showLatest: () => {
      if (key && latest) setSaved({ key, value: latest });
    },
  };
}
