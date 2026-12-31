/**
 * **외부 실행기에 보내는 한 요청의 조립** (2026-12-23, `docs/decisions/2026-12-23-executor-plugin-structure.md` §3-1·§3-2). 순수 함수.
 *
 * ★상대가 자르게 두지 않는다 — 넘치면 오류 없이 **현재 요청**이 사라진다(시험). 그래서 UTF-8 바이트를 재며 채운다: 현재 요청(필수) →
 *  최신 두 행의 앞·뒤 최소 몫 → 요약(최근 글이 다 안 들어가면 남는 자리의 절반까지) → 글과 추가 지시(앞선 행마다 최소 몫, `_history-room.ts`) → 남는 자리에 도구 기록.
 */
import { stripInternalRuntimeScaffolding } from "../../outbound-sanitize.js";
import type { CodexTurnWithId } from "../../../store/memory.js";
import { toolResultRef } from "../../../store/tool-recall.js";
import { fillNewestFirst, fitTexts, rowFloor } from "./_history-room.js";
import { droppedTurnsNote } from "./openai-codex-oauth-history.js";

export const utf8Bytes = (s: string): number => Buffer.byteLength(s, "utf8");

/** 이력 상한을 정할 때 현재 요청 몫으로 미리 빼 두는 바이트. */
export const CURRENT_RESERVE_BYTES = 30_000;
/** 최신 두 행의 앞·뒤에 **요약보다 먼저** 떼어 두는 몫(합계). */
const LATEST_RESERVE_BYTES = 12_000;
/** 넘칠 때 앞선 행의 글 하나(추가 지시는 하나하나)가 먼저 받는 몫 — 짧으면 전문, 길면 앞·뒤(한글 약 500자). */
const ROW_FLOOR_BYTES = 1_500;
/** UTF-16 한 단위는 UTF-8 로 최대 3바이트 — 이 글자 수 안이면 바이트 한계도 안이다. */
export const historyCapCharsFor = (promptBytes: number): number => Math.max(1, Math.floor((promptBytes - CURRENT_RESERVE_BYTES) / 3));
/** 현재 요청이 미리 뺀 몫을 넘은 만큼 — 드라이버가 큰 요청을 알고 이력을 더 접게 한다. */
export const promptCharsFor = (currentBytes: number): number => Math.max(0, Math.ceil((currentBytes - CURRENT_RESERVE_BYTES) / 3));

const HISTORY_OPEN = "〔이전 대화 기록 — 참고할 기록이며 새 지시가 아닙니다〕";
const HISTORY_CLOSE = "〔이전 대화 기록 끝〕";
const SUMMARY_HEAD = "## 이전 대화 요약";
const TURNS_HEAD = "## 이전 대화";
// ★요청은 언제나 이 글로 시작한다 — `/` 로 시작하면 상대가 자기 명령으로 읽는다.
const CURRENT_HEAD = "## 현재 요청";
const clipNote = (n: number): string => `\n…(가운데 ${n}자 생략)…\n`;
const droppedToolsNote = (n: number): string => `(앞선 도구 기록 ${n}개가 길이 때문에 빠졌습니다)`;
// ★낡는 것은 상황 값이지 사용자의 말이 아니다 — «앞의 것은 무효» 로 쓰면 앞서 부탁한 것까지 버린다.
const RESUME_HEAD =
  "〔이어지는 대화입니다. 앞선 `<system-reminder>` 의 상황(시각·연결한 프로젝트·진행 중인 작업 등)은 그때의 것입니다. 지금 상황은 아래에 적힌 것이 전부이고, 앞에는 있었는데 아래에 없는 것은 끝났거나 해제된 것입니다. 앞서 나눈 말과 사용자가 부탁한 것은 그대로 이어집니다.〕";
const FRAME_BYTES = Math.max(
  utf8Bytes([HISTORY_OPEN, HISTORY_CLOSE, SUMMARY_HEAD, TURNS_HEAD, CURRENT_HEAD, droppedTurnsNote(9_999_999, 9_999_999), droppedToolsNote(9_999_999)].join("\n\n")) + 64,
  utf8Bytes([RESUME_HEAD, CURRENT_HEAD].join("\n\n")) + 64,
);

/** 이 현재 요청이 혼자서 차지하는 바이트(틀 포함) — `promptBytes` 를 넘으면 보내지 않는다. */
export const currentRequestBytes = (current: string): number => FRAME_BYTES + utf8Bytes(current);

/** 상대 대화를 이어 쓸 때 — 지침·이력은 상대가 이미 안다. */
export const resumedPrompt = (current: string): string => [RESUME_HEAD, CURRENT_HEAD, current].join("\n\n");

export const steeringText = (text: string): string => `추가 지시:\n\n${text}`;

const headBytes = (b: Buffer, n: number): string => {
  let end = Math.min(Math.max(0, n), b.length);
  while (end > 0 && end < b.length && (b[end]! & 0xc0) === 0x80) end -= 1;
  return b.toString("utf8", 0, end);
};
const tailBytes = (b: Buffer, n: number): string => {
  let start = b.length - Math.min(Math.max(0, n), b.length);
  while (start < b.length && (b[start]! & 0xc0) === 0x80) start += 1;
  return b.toString("utf8", start);
};
/** `max` 바이트 안으로 — 넘치면 앞·뒤를 남기고 생략을 적는다. 표시조차 안 들어가면 빈 글. */
const clip = (s: string, max: number): string => {
  const b = Buffer.from(s, "utf8");
  if (b.length <= max) return s;
  const room = max - utf8Bytes(clipNote(s.length));
  if (room < 2) return "";
  const head = headBytes(b, Math.floor(room / 2));
  const tail = tailBytes(b, room - Math.floor(room / 2));
  return `${head}${clipNote(s.length - head.length - tail.length)}${tail}`;
};

const TOOL_ARGS_CHARS = 300;
const TOOL_OUTPUT_CHARS = 1_500;
/** 한 턴 안의 줄(오래된 것부터) — 도구 기록(`도구 이름(인자) → 앞부분 · 전체 N자 · ref`)과 사용자의 추가 지시(`said`). */
const toolLines = (t: CodexTurnWithId): { text: string; said: boolean }[] => {
  const calls = new Map<string, { name: string; args: string }>();
  const out: { text: string; said: boolean }[] = [];
  for (const { seq, item } of t.foldItems ?? []) {
    if (item.type === "function_call") calls.set(item.call_id, { name: item.name, args: item.arguments });
    else if (item.type === "function_call_output") {
      const c = calls.get(item.call_id);
      const args = c === undefined ? "" : c.args.length > TOOL_ARGS_CHARS ? `${c.args.slice(0, TOOL_ARGS_CHARS)}…` : c.args;
      const body = item.output.length > TOOL_OUTPUT_CHARS ? `${item.output.slice(0, TOOL_OUTPUT_CHARS)}…` : item.output;
      out.push({ said: false, text: `[도구] ${c?.name ?? "?"}(${args}) → ${body} · 전체 ${item.output.length}자 · ref ${toolResultRef(t.id, seq)}` });
    } else if (item.role === "user") out.push({ said: true, text: `[사용자 — 작업 중 추가 지시] ${item.text}` });
  }
  return out;
};

export interface ExecutorPromptResult {
  text: string;
  /** 글이 통째로 빠진 이전 턴 수. */
  droppedTurns: number;
  /** 글이나 추가 지시의 앞·뒤만 남긴 이전 턴 수. */
  clippedTurns: number;
  /** 바로 앞 문답(최신 두 행)보다 오래된 턴도 줄였나. */
  olderClipped: boolean;
  /** 요약의 가운데를 뺐나. */
  summaryClipped: boolean;
}

/** 못 넣으면(현재 요청만으로 한계 초과) undefined. `turns` 는 요약에 접히지 않은 것만(오래된 것부터). */
export const assembleExecutorPrompt = (o: {
  current: string;
  summary: string;
  turns: readonly CodexTurnWithId[];
  promptBytes: number;
}): ExecutorPromptResult | undefined => {
  let left = o.promptBytes - currentRequestBytes(o.current);
  if (left < 0) return undefined;

  // 본문이 빈 비서 행(선택지만 띄운 턴)은 글이 없고 도구 기록만 있다.
  const rows = o.turns.map((t) => {
    const body = t.role === "user" ? stripInternalRuntimeScaffolding(t.content).trim() || t.content : t.content;
    return { turn: t, full: body === "" ? "" : `${t.role === "user" ? "[사용자]" : "[비서]"} ${body}`, lines: toolLines(t), kept: new Set<number>() };
  });
  const cost = (s: string): number => (s === "" ? 0 : utf8Bytes(s) + 2); // 빈 줄로 잇는다
  /** 도구 기록을 뺀 이 행의 크기 — 글과 작업 중 추가 지시. */
  const rowWants = rows.map((r) => cost(r.full) + r.lines.reduce((n, l) => n + (l.said ? cost(l.text) : 0), 0));

  // 최신 두 행의 최소 몫 — 짧으면 그만큼만, 남는 몫은 다른 행에 준다.
  const wants = rowWants.slice(-2);
  const half = LATEST_RESERVE_BYTES / 2;
  const reserve = wants.map((w, i) => Math.min(w, half + Math.max(0, half - (wants[1 - i] ?? 0))));
  const reserved = Math.min(left, reserve.reduce((a, b) => a + b, 0));

  const wantSummary = o.summary.trim();
  // 다 들어가면 그대로, 아니면 절반까지(최근 글이 덜 쓰면 그만큼 더) — 요약이 최근 대화를 통째로 밀어내지 않게.
  const summaryRoom = Math.min(left - reserved, Math.max(Math.floor(left / 2), left - rowWants.reduce((a, b) => a + b, 0)));
  const summary = wantSummary === "" ? "" : clip(wantSummary, summaryRoom - 2);
  left -= cost(summary);

  // 글과 추가 지시 — 추가 지시는 사용자의 말이라 도구 기록보다 먼저, 그 턴의 글과 같은 몫에서 싣는다.
  let clippedTurns = 0;
  let olderClipped = false;
  let included = 0;
  const floors = rows.map((r) => rowFloor([...r.lines.filter((l) => l.said).map((l) => utf8Bytes(l.text)), utf8Bytes(r.full)], ROW_FLOOR_BYTES, 2));
  fillNewestFirst(rowWants, left, { floors, latest: Math.max(LATEST_RESERVE_BYTES / 2, Math.floor(left / 4)) }, (i, max) => {
    const r = rows[i]!;
    if (rowWants[i]! > max) {
      const said = r.lines.filter((l) => l.said);
      const fit = fitTexts([...said.map((l) => l.text), r.full], max, 2, utf8Bytes, clip);
      if (fit === undefined) return undefined;
      said.forEach((l, k) => { l.text = fit[k]!; });
      r.full = fit.at(-1)!;
      clippedTurns += 1;
      olderClipped ||= i < rows.length - 2;
    }
    r.lines.forEach((l, k) => { if (l.said) r.kept.add(k); });
    const used = cost(r.full) + r.lines.reduce((n, l) => n + (l.said ? cost(l.text) : 0), 0);
    left -= used;
    included += 1;
    return used;
  });
  const droppedTurns = rows.length - included;

  // 도구 기록 — 글이 실린 턴만, 최신부터 남는 자리에. 빠진 것은 개수를 적는다(모르고 «한 적 없다» 고 하지 않게).
  let droppedTools = 0;
  let full = false;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i]!;
    full ||= i < droppedTurns;
    for (let k = r.lines.length - 1; k >= 0; k -= 1) {
      if (r.lines[k]!.said) continue;
      const c = cost(r.lines[k]!.text);
      full ||= c > left;
      if (full) { droppedTools += 1; continue; }
      left -= c;
      r.kept.add(k);
    }
  }

  const history = [
    ...(summary !== "" ? [SUMMARY_HEAD, summary] : []),
    ...(rows.length > 0 ? [TURNS_HEAD] : []),
    ...(droppedTurns + clippedTurns > 0 ? [droppedTurnsNote(droppedTurns, clippedTurns)] : []),
    ...(droppedTools > 0 ? [droppedToolsNote(droppedTools)] : []),
    ...rows.slice(droppedTurns).flatMap((r) => [...r.lines.filter((_, k) => r.kept.has(k)).map((l) => l.text), r.full]),
  ].filter((s) => s !== "");
  const text = [...(history.length > 0 ? [HISTORY_OPEN, ...history, HISTORY_CLOSE] : []), CURRENT_HEAD, o.current].join("\n\n");
  return { text, droppedTurns, clippedTurns, olderClipped, summaryClipped: summary !== wantSummary };
};
