import { ArrowUpRight, ChevronDown, Sunset, Check, Copy } from "lucide-react";
import { useState } from "react";
import { createRoot } from "react-dom/client";

import { Button } from "./button";
import { DeskHeader, useTheme } from "./desk-header";

import "./style.css";
import "./picker.css";

type PlanItem = {
  key: string;
  group: string;
  task: string;
  kind: "research" | "implementation";
  status: "OK待ち" | "追加候補" | "未割当・追加候補" | "承認済み" | "判断待ち" | "続行見込み";
  reason: string;
  rank: number;
  progress?: string;
};

const plan: PlanItem[] = JSON.parse(document.getElementById("plan")!.textContent!);
const priorities = new Map(
  [...new Set(plan.map((row) => row.rank))].map((rank, i) => [rank, i + 1]),
);
const candidates = plan.filter((row) => row.status !== "続行見込み");
const continuing = plan.filter((row) => row.status === "続行見込み");
const approved = candidates.filter((row) => row.status === "承認済み").length;
const groups = new Map<string, PlanItem[]>();

for (const row of candidates) {
  if (!groups.has(row.group)) groups.set(row.group, []);
  groups.get(row.group)!.push(row);
}

const bulkAllowed = (row: PlanItem) => row.status === "OK待ち" || row.status === "追加候補";
const selectable = (row: PlanItem) => bulkAllowed(row) || row.status === "未割当・追加候補";

type Selection = { selected: Set<string>; toggle: (items: PlanItem[], checked: boolean) => void };

function Bulk({ rows, selected, toggle }: { rows: PlanItem[] } & Selection) {
  const targets = rows.filter(bulkAllowed);
  if (!targets.length) return null;
  const all = targets.every((r) => selected.has(r.key));
  const mixed = !all && rows.some((r) => selected.has(r.key));

  return (
    <label className="bulk">
      <input
        type="checkbox"
        checked={all}
        ref={(el) => {
          if (el) el.indeterminate = mixed;
        }}
        onChange={(e) => toggle(e.target.checked ? targets : rows, e.target.checked)}
      />
      すべて選択
    </label>
  );
}

function Candidate({ row, selected, toggle }: { row: PlanItem } & Selection) {
  const number = priorities.get(row.rank);
  const active = selectable(row);
  const [repo, issue] = row.key.slice(3).split("#");
  const title = <strong>{row.task}</strong>;

  return (
    <article className={selected.has(row.key) ? "chosen" : ""}>
      <div className="plan-meta">
        {row.key.startsWith("gh:") ? (
          <a
            target="_blank"
            rel="noopener noreferrer"
            href={"https://github.com/" + repo + "/issues/" + issue}
          >
            {repo}#{issue} <ArrowUpRight size={14} />
          </a>
        ) : (
          <span>{row.key}</span>
        )}
        <span className={"kind " + row.kind}>{row.kind === "research" ? "調査" : "実装"}</span>
        {row.status === "OK待ち" && <span className="star">⭐️おすすめ</span>}
        {!active && row.status !== "続行見込み" && <span className="status">{row.status}</span>}
        <small title={"優先順位 " + number}>P{number}</small>
      </div>
      {active ? (
        <label>
          <input
            type="checkbox"
            value={row.key}
            checked={selected.has(row.key)}
            onChange={(e) => toggle([row], e.target.checked)}
          />
          {title}
        </label>
      ) : (
        title
      )}
      <p>{row.reason}</p>
      {row.progress && <small>{row.progress}</small>}
    </article>
  );
}

function Group({ name, rows, ...selection }: { name: string; rows: PlanItem[] } & Selection) {
  const choices = rows.filter(selectable);
  const count = choices.filter((r) => selection.selected.has(r.key)).length;

  return (
    <details aria-label={name}>
      <summary>
        <ChevronDown size={18} />
        {name}
        <output>{choices.length ? count + " / " + choices.length : "選択対象なし"}</output>
      </summary>
      <Bulk rows={rows} {...selection} />
      {rows.map((row) => (
        <Candidate key={row.key} row={row} {...selection} />
      ))}
    </details>
  );
}

function Picker() {
  const theme = useTheme();
  const [selected, setSelected] = useState(new Set<string>());
  const [copy, setCopy] = useState("「選んだ」をコピー");
  const toggle = (rows: PlanItem[], checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const row of rows) {
        if (checked) next.add(row.key);
        else next.delete(row.key);
      }

      return next;
    });
    setCopy("「選んだ」をコピー");
  };
  const selection = { selected, toggle };
  const keys = Array.from(groups.values())
    .flat()
    .filter((r) => selected.has(r.key))
    .map((r) => r.key);

  return (
    <div className="planner" data-theme={theme.name}>
      <DeskHeader title="明日の予定" icon={<Sunset />} theme={theme} />
      <main>
        <div className="plan-list">
          {!!candidates.length && (
            <div className="guide">
              <Bulk rows={candidates} {...selection} />
              <span>
                「すべて選択」は追加候補も含みます。一部の候補は個別に選べます。
                <br />
                「全部OK」で始めるのはおすすめだけです。承認の取り消しはチャットで伝えてください。
              </span>
            </div>
          )}
          {[...groups].map(([name, rows]) => (
            <Group key={name} name={name} rows={rows} {...selection} />
          ))}
          {!!continuing.length && (
            <aside>
              <h2>続行見込み（承認不要）</h2>
              {continuing.map((row) => (
                <Candidate key={row.key} row={row} {...selection} />
              ))}
            </aside>
          )}
        </div>
      </main>
      <footer>
        <div className="plan-bottom">
          <div>
            <b id="count" aria-live="polite">
              今回の選択 {keys.length}件　承認済み {approved}件
            </b>
            <div id="picked">{keys.join("　")}</div>
            <span>画面を開いたまま元のチャットに「選んだ」と送ると予定が確定します。</span>
          </div>
          <Button
            disabled={!keys.length}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText("選んだ");
                setCopy("コピーしました");
              } catch {
                setCopy("手動で「選んだ」と入力");
              }
            }}
          >
            {copy === "コピーしました" ? <Check /> : <Copy />}
            {copy}
          </Button>
        </div>
      </footer>
    </div>
  );
}

createRoot(document.getElementById("picker")!).render(<Picker />);
