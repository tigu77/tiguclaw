/**
 * 회귀: **Codex 고정 지침의 자리** (2026-12-28) — `gpt-6.3-astra` 만 지침 원문을 `input` 맨 앞의 `developer` 메시지로 옮긴다.
 *
 * 계약: docs/decisions/2026-12-28-codex-instructions-placement.md §1. 옮긴 글이 **빠지거나 두 번 실리거나 저장되면** 지침 없는 턴,
 * 두 배 입력, 이력 오염이 된다. 본문을 다시 만드는 자리가 여섯이라 한 곳만 놓쳐도 그렇게 된다.
 *
 * 등급: **실행** — 기존 codex 자식(압력·접기·마무리 끊김·턴 간 기억)을 대상 모델로 그대로 돌려 도착한 본문을 센다. 네트워크 0.
 */
import { fileURLToPath } from "node:url";
import * as P from "../../core/llm-runtime/adapters/_codex-pressure.js";
import { placeInstructions } from "../../core/llm-runtime/adapters/_codex-instructions-placement.js";
import type { CodexSseResult, ResponseInputItem } from "../../core/llm-runtime/adapters/openai-codex-oauth-history.js";
import { assert, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

const LEAD = "gpt-6.3-astra";
const NOTE = "Follow the developer instructions below.";
type Row = { model: string; field: string; developers: number; first: boolean; copies: number; chars: number; sha: string; tools: number };
type Metric = { i: number; wantI: number; n: number; wantN: number; items: number; wantItems: number; chars: number; instr: string; instrWant: string };
type Result = {
  roles: Array<{ role: string; plainHasLead: boolean; chars: number; field: string; same: boolean; restSame: boolean; toolsSame: boolean; keySame: boolean }>;
  distinct: number; neutral: Array<{ asked: string; field: string; lead: boolean; developers: number }>; metrics: Record<string, Metric[]>;
  routed: boolean[]; stored: string[]; turnItems: number; summary: Array<{ developers: number; app: boolean }>; budget: Array<{ items: number; chars: number }>;
};
const file = (name: string): string => fileURLToPath(new URL(`./${name}`, import.meta.url));
const tagged = <T>(out: string, tag: string): T | undefined => {
  const line = out.split("\n").filter((l) => l.startsWith(`${tag} `)).at(-1);
  return line === undefined ? undefined : (JSON.parse(line.slice(tag.length + 1)) as T);
};

export const check: RegressionCheck = {
  name: "codex-instructions-placement",
  guards: "옮긴 고정 지침이 다시 만든 요청에서 빠지거나 겹치는 것 · 중립 호출·다른 모델에 새는 것 · 대화 기록과 요약에 저장되는 것 · 압력 실측 판정과 계측이 어긋나는 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    // ① 본문을 다시 만드는 경로마다 — 경로가 실제로 돌았는지는 요청 수와 자식 표식으로 함께 본다
    const paths: Array<{ what: string; argv: string[]; ran: (out: string, rows: Row[]) => boolean }> = [
      // 실측 판정이 이어지면 큰 추론이 있어도 압축하지 않는다 — 앞 메시지 때문에 어긋나면 여기서 압축이 돈다.
      { what: "실측 압력이 이어짐", argv: ["_codex-pressure-child.ts", "matched"], ran: (o, r) => r.length === 3 && o.includes('"error":""') && !o.includes("[codex-compact]") },
      { what: "도구 결과 압축", argv: ["_codex-pressure-child.ts", "missing"], ran: (o, r) => r.length === 3 && o.includes("[codex-compact] text=2 gate=legacy") },
      { what: "일시 오류 재전송", argv: ["_codex-pressure-child.ts", "transient"], ran: (o, r) => r.length === 4 && o.includes('"sameTransientBody":true') },
      { what: "한도 구조", argv: ["_codex-pressure-child.ts", "overflow"], ran: (o, r) => r.length === 4 && o.includes('"rescueReduced":true') },
      // 이 자식은 대화 여러 개를 돌린다 — 첫 대화가 두 번째 요청에서 이력을 줄여(`kept` = 그 사이 빠진 질문 수) 끝까지 답했는지 본다.
      { what: "턴 도중 이력 줄이기", argv: ["_adapter-failure-child.ts", "input-cap-tools"], ran: (o, r) => r.length >= 10 && /"name":"한 번","outcome":"returned",[^{}]*"trims":[1-9]\d*,"kept":[1-9]/.test(o) },
      { what: "접기와 마무리", argv: ["_codex-fold-child.ts", "empty"], ran: (_o, r) => r.length >= 2 && r.at(-1)!.tools === 0 },
      { what: "접기 거절 뒤 펼치기", argv: ["_codex-fold-child.ts", "reject400-later"], ran: (_o, r) => r.length === 4 },
      { what: "마무리 끊김 뒤 이어 쓰기", argv: ["_codex-flush-cut-child.ts"], ran: (o, r) => r.length === 4 && o.includes('"retryHasPartial":true') },
      { what: "턴 사이 이력", argv: ["_codex-cross-turn-memory-child.ts"], ran: (o, r) => r.length === 6 && o.includes('"t2HasT1":true') },
    ];
    const runs = await Promise.all(paths.map((p) => spawnWithin(90_000, `placement ${p.what}`,
      ["--import", "tsx", file("_codex-lead-capture.ts"), ...p.argv], { env: { ...process.env, REGR_CODEX_MODEL: LEAD } })));
    paths.forEach((p, i) => {
      const rows = tagged<Row[]>(runs[i]!.out, "LEAD_ROWS") ?? [];
      const ok = rows.length > 0 && rows.every((r) => r.model === LEAD && r.field === NOTE && r.developers === 1 && r.first && r.copies === 1 && r.chars > 5_000) && new Set(rows.map((r) => r.sha)).size === 1;
      out.push(assert(`① ${p.what} — 모든 요청에서 첫 요청과 같은 지침 원문이 맨 앞에 정확히 한 번`, ok && p.ran(runs[i]!.out, rows), { rows, err: runs[i]!.err.slice(-300) }));
    });

    // ② 역할·중립·저장·계측
    const child = await spawnWithin(90_000, "placement", ["--import", "tsx", file("_codex-instructions-placement-child.ts")]);
    const r = tagged<Result>(child.out, "PLACEMENT");
    if (r === undefined) return [...out, assert("② 자식이 결과를 냈다", false, { out: child.out.slice(-300), err: child.err.slice(-600) })];
    out.push(assert("② 역할 셋과 실제 진입점으로 부른 보조 호출 둘 — 옮긴 글이 비대상 모델의 `instructions` 와 같고 나머지 본문·도구·캐시 키가 그대로다. 비대상에는 앞 메시지가 없다",
      r.roles.length === 5 && r.distinct >= 2 && r.roles.every((x) => x.same && x.chars > 5_000 && x.field === NOTE && !x.plainHasLead && x.restSame && x.toolsSame && x.keySame), { distinct: r.distinct, roles: r.roles }));
    out.push(assert("② 중립 호출(빈 문자열 포함)에는 앱 지침도 연결 문구도 없다",
      r.neutral.length === 2 && r.neutral.every((x) => x.field === x.asked && !x.lead && x.developers === 0), r.neutral));
    out.push(assert("② router 로 돈 두 턴이 모두 옮겨 보내면서도 저장된 어느 표에도 지침·`developer` 가 없다",
      r.routed.length === 3 && r.routed.every(Boolean) && r.turnItems > 0 && r.stored.length === 0, { routed: r.routed, turnItems: r.turnItems, stored: r.stored }));
    out.push(assert("② 요약 호출에도 앱 지침이 없다", r.summary.length > 0 && r.summary.every((x) => x.developers === 0 && !x.app), r.summary));
    for (const [model, rows] of Object.entries(r.metrics)) {
      out.push(assert(`③ ${model} 계측 — 지침 크기·대화 크기·구성이 실제 본문과 같고 지문은 지침이 바뀐 턴에만 바뀐다`,
        rows.length === 3 && rows.every((m) => m.i === m.wantI && m.n === m.wantN && m.items === m.wantItems && m.chars === m.wantN && m.instr.startsWith(m.instrWant)) &&
          rows[0]!.instr === rows[1]!.instr && rows[1]!.instr !== rows[2]!.instr, rows));
    }

    const [plainBudget, leadBudget] = r.budget;
    out.push(assert("③ 이력 예산 — 옮긴 요청은 늘어난 틀만큼 짧은 이력 한두 건을 덜 싣고 상한을 넘지 않는다",
      leadBudget !== undefined && plainBudget !== undefined && plainBudget.items > 50 && plainBudget.items < 1_400 && [1, 2].includes(plainBudget.items - leadBudget.items) && leadBudget.chars <= 210_000, r.budget));

    // ④ 압력 — 앞 메시지만 달라도 실측을 물려받지 않는다
    const lead = placeInstructions("합성 지침", { model: LEAD, neutral: false }).lead;
    const user: ResponseInputItem = { type: "message", role: "user", content: [{ type: "input_text", text: "합성" }] };
    const call: ResponseInputItem = { type: "function_call", id: "fc", call_id: "call", name: "Read", arguments: "{}" };
    const tail: ResponseInputItem = { type: "function_call_output", call_id: "call", output: "결과" };
    const invocation = Symbol("placement");
    const snap = (input: readonly unknown[], attempt: number) => P.pressureSnapshot(JSON.stringify({ model: LEAD, instructions: NOTE, input, tools: [] }), invocation, attempt);
    const result = { text: "", toolCalls: [{ callId: "call", name: "Read", partialJson: "{}", id: "fc" }], replayOutput: [call], replayUnchanged: true, responseId: "r", lastEvent: "response.completed", eventCounts: { "response.completed": 1 },
      terminalUsage: { responseId: "r", model: LEAD, inputTokens: 100, outputTokens: 20, totalTokens: 120 } } as unknown as CodexSseResult;
    const anchor = P.committedPressureAnchor(snap([...lead, user], 1), result, "true", [...lead, user, call]);
    const other = placeInstructions("합성 지점", { model: LEAD, neutral: false }).lead;
    const at = (input: readonly unknown[]) => P.matchedPressureChars(anchor, snap(input, 2));
    out.push(assert("④ 압력 — 같은 앞 메시지면 실측이 이어지고, 빼거나 바꾸면 이어지지 않는다",
      anchor !== undefined && at([...lead, user, call, tail]) !== undefined && at([user, call, tail]) === undefined && at([...other, user, call, tail]) === undefined &&
        P.committedPressureAnchor(snap([...lead, user], 1), result, "true", [user, call]) === undefined,
      { anchored: anchor !== undefined, same: at([...lead, user, call, tail]), removed: at([user, call, tail]), changed: at([...other, user, call, tail]) }));
    return out;
  },
};
