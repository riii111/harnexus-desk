export function changeSummary(change: string): string {
  if (change.startsWith("コミット:")) return "コミットを変更";
  if (change.startsWith("CI:")) {
    const result = change.split(" → ").at(-1)?.trim();
    if (result === "CI成功" || result === "成功") return "CI成功";
    if (result === "CI失敗" || result === "失敗") return "CI失敗";

    return "CIを変更";
  }
  if (change.startsWith("質問:") || change.startsWith("質問が変更")) return "質問を変更";
  if (change.startsWith("レビュー:")) return "レビューを変更";
  if (change.startsWith("未解決:")) return "未解決の件数を変更";

  return change;
}

export function summarizeChanges(changes: string[]): string {
  return [...new Set(changes.map(changeSummary))].join("・");
}
