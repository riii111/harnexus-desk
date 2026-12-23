import type { SavedProposal } from "./use-reservation-state";

export function SavedConditions({ proposal }: { proposal: SavedProposal }) {
  const rows = [
    ["枠", proposal.slotId],
    ["開始時刻", proposal.startsAt],
    ["終了時刻", proposal.endsAt],
    ["期限", proposal.expiresAt],
    ["枠の総上限", String(proposal.slotLimit)],
    ["続行上限", String(proposal.continuationLimit)],
    ["到達点", proposal.target],
    ["許可する操作", proposal.grant.operations.join("、")],
    ["終了条件", proposal.stopCondition],
    ["目的", proposal.grant.purpose],
    ["範囲", proposal.grant.scope],
    ["リポジトリ", proposal.grant.repositories.join("、") || "なし"],
    ["Issue", proposal.grant.issues.join("、") || "なし"],
  ];

  return (
    <details open>
      <summary>保存済みの条件</summary>
      <dl>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
