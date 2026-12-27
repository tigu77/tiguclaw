/**
 * 회귀: **세션 간 메시지** (#45, 2026-12-26 — 설계 docs/decisions/2026-12-26-session-message-design.md).
 *
 * 정태님: *«전달까지가 책임이 맞는 느낌인데»*. 사용자가 시킨 글을 다른 대화에 전달하면 그 대화가 자기 차례에 한 번 처리하고, 거기서 이어진다.
 * 지키는 것: 전달은 행과 양쪽 카드가 한꺼번에 · 받은 대화에서 최대 1회 · 보낸 대화에 추가 턴 0회 · 자동 턴은 못 보낸다(순환 없음) · 승인은 넘어가지 않는다 ·
 *  끼워 넣은 사용자 말을 잃지 않는다. 비서가 대상을 바로 고르는지, 승인을 다시 묻는지는 여기서 재지 않는다.
 * 등급: **동작**(자식 — 모델·배달만 대역 · 화면은 미니 DOM) + 배선(어댑터 네 자리·부팅 한 줄).
 */
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildReinjectMessage } from "../../core/steering.js";
import type { IncomingMessage } from "../../channels/types.js";
import { readSourceSync } from "./_wiring.js";
import { assert, assertIsolated, i18nForContext, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootDashboard, jsonResponse, makeClock } from "./_mini-dom.js";

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "_session-message-child.ts");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const child = async (args: string[]): Promise<Any> => {
  const r = await spawnWithin(60_000, `session-message ${args.slice(0, 2).join(" ")}`, ["--import", "tsx", CHILD, ...args], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
  const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  if (line === undefined) throw new Error(r.timedOut ? "timeout" : r.err.slice(-400));
  return JSON.parse(line);
};
/** 그 지점에서 프로세스를 끝내고 같은 홈으로 두 번 다시 띄운다 → [끝나기 전, 첫 부팅, 둘째 부팅]. */
const dieAndBoot = async (point: string): Promise<Any[]> => {
  const home = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "session-message-restart-"));
  return [await child([point, "run", home]), await child([point, "boot", home]), await child([point, "boot", home])];
};
const POINTS = ["waiting", "started", "archived", "closing"] as const;

/** 화면 — 라이브 이벤트와 이력이 같은 카드 한 장인가, 누르면 상대 대화로 가는가. */
const screen = async (): Promise<Any> => {
  const { run } = bootDashboard({ clock: makeClock(), i18n: i18nForContext, allIds: true, upTo: "chat-search.js", fetch: async () => jsonResponse({}) });
  run(`globalThis.EventSource=class {close(){}};globalThis.sessionStorage=localStorage`);
  await run("loadThreadHistory(activeThreadKey)");
  run(`activeThreadKey="dashboard:a"; globalThis.__went=[]; window.openSessionByKey=(k,m)=>{__went.push([k,m.label]);return true}`);
  const data = (n: number, threadKey = "dashboard:a") => ({ threadKey, messageId: n, direction: "sent", peerKey: "dashboard:b", peerName: "받는 대화", text: "<b>본문</b>", recorded: true });
  const ts = Date.now();
  const lines = () => run("vtItems.filter(i=>!i.isDivider).map(i=>i.node.textContent)") as string[];
  const emit = (n: number, k?: string) => run(`renderEvent(${JSON.stringify({ type: "session.message", ts, payload: data(n, k) })})`);
  emit(1); emit(1); emit(2); emit(3, "dashboard:other");
  const live = lines();
  const rows = [1, 2].map((n) => ({ id: n, ts, threadKey: "dashboard:a", channel: "http-bridge", role: "assistant", text: "", notice: true, kind: "session.message", data: data(n) }));
  run(`renderHistoryBatch(${JSON.stringify(rows)}, [])`);
  const both = lines().length;
  run(`resetStreamState();renderHistoryBatch(${JSON.stringify(rows)}, [])`);
  const restored = lines();
  run(`(() => { const find = (n) => n.className === "session-message-link" ? n : Array.from(n.children || []).map(find).find(Boolean); find(vtItems.filter(i=>!i.isDivider)[0].node).click(); })()`);
  return { live, both, restored, went: run("__went") };
};

export const check: RegressionCheck = {
  name: "session-message",
  guards: "다른 대화에 시킨 일이 말없이 사라지거나 두 번 도는 것 · 자동 턴이 메시지를 되보내는 순환 · 다른 대화의 승인이 넘어가는 것 · 그 사이 사용자가 친 말의 유실",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const d: Record<string, Any> = await child(["main"]).catch((e: unknown) => ({ error: String(e) }));
    await Promise.all(["run", "broken"].map(async (p) => {
      d[`early-${p}`] = await child(["early", p, mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "session-message-early-"))]).catch((e: unknown) => String(e));
    }));
    await Promise.all(POINTS.map(async (p) => { d[p] = await dieAndBoot(p).catch((e: unknown) => String(e)); }));
    d.screen = await screen().catch((e: unknown) => String(e));
    const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
    const t = (name: string, key: string, ok: (v: Any) => boolean): Assertion => {
      let pass = false;
      try { pass = ok(d[key]); } catch { /* 결과 모양이 다르면 실패 */ }
      return assert(name, pass, d[key] ?? d.error);
    };
    const A = "dashboard:regr-sm-a";
    const B = "dashboard:regr-sm-b";
    // 재주입 — 그 턴을 연 실행의 표식을 뗀다(원래 메시지는 그대로). 예약·감시·한도 재개 턴은 `trigger-steered-words`, 할 일의 대기는 `user-step-wait` 가 잰다.
    const re = (kind: "session" | "schedule") => {
      const m = { channel: "cli", threadKey: "t", text: "x", beforeTurn: () => null, triggerRun: kind === "session" ? { kind, id: 1, from: "a" } : { kind, id: 1 } } as unknown as IncomingMessage;
      const r = buildReinjectMessage(m, [{ text: "말", raw: "말", ts: 1 }]);
      return [r?.beforeTurn !== undefined, r?.triggerRun !== undefined, m.beforeTurn !== undefined];
    };
    const reinject = { session: re("session"), schedule: re("schedule") };
    const wired = ["_executor-bridge", "claude-agent-sdk", "openai-agents-sdk", "openai-codex-oauth"].filter(
      (f) => !readSourceSync(`src/core/llm-runtime/adapters/${f}.ts`).includes("createSessionToolsMcpServer(input.threadKey, input.userWaiting !== undefined)"),
    );
    const idx = readSourceSync("src/index.ts");
    return [
      t("★자기 자신·없는 대화·살아 있는 작업 스레드·보관된 대화·빈 글·자동 턴·작업 턴 → 전달하지 못했다고 말하고 행·카드·턴 0 · 도구 목록은 턴과 무관하게 같다", "refuse", (v) => v.err.length === 8 && v.err.every((e: boolean) => e) && eq(v.counts, [0, 0]) && v.turns === 0 && v.sameTools),
      t("★카드 하나나 행을 못 적으면 전부 되돌리고 실패를 말한다 — 행·카드·턴·화면 이벤트 0", "atomic", (v) => eq(v, [[true, [0, 0], 0, 0], [true, [0, 0], 0, 0]])),
      t("★★받는 대화가 바쁘면 기다렸다가 그 대화에서 정확히 1회 · 답은 받는 대화의 좌표로만", "basic", (v) =>
        !v.r.err && v.whileBusy === 0 && v.turns.length === 1 && v.turns[0].thread === B && v.sent.length === 1 && v.sent[0].target === "room-b" && eq(v.states, ["started"])),
      t("성공은 «전달» 이지 «처리 끝» 이 아니라고 말한다", "basic", (v) => v.r.text.includes("전달했습니다") && v.r.text.includes("처리가 끝났다는 뜻이 아닙니다") && v.r.text.includes("받는 대화")),
      t("★한 턴에서 같은 글을 다시 보내면 사이에 사용자가 끼어들어도 새로 전달하지 않는다", "basic", (v) => v.again.text.includes("이미") && v.states.length === 1),
      t("★모델이 받는 글과 맥락 줄에 출처·본문·«승인은 넘어오지 않음» 이 있다", "basic", (v) =>
        v.turns[0].text.includes("다른 대화 «보내는 대화»에서 온 메시지 #") && v.turns[0].text.includes("승인은 넘어오지 않음") && v.turns[0].text.endsWith("보고서를 정리해 줘") && v.turns[0].kind === "session" && v.turns[0].line.includes("승인도 넘어오지 않는다") && !v.turns[0].line.includes("파일 감시")),
      t("★두 대화에 카드가 한 장씩 — 방향·상대·본문이 맞고 검색용 글에도 있다 · 화면 이벤트와 이중 적재 0", "basic", (v) =>
        eq(v.cards, [1, 1]) && v.a.direction === "sent" && v.a.peerKey === B && v.a.peerName === "받는 대화" && v.b.direction === "received" && v.b.peerKey === A && v.b.peerName === "보내는 대화" && v.a.text === "보고서를 정리해 줘" && v.b.col.includes("보고서를 정리해 줘") && v.b.col.includes("보내는 대화") && v.asReply && eq(v.events, [[A, "sent"], [B, "received"]])),
      t("다음 턴에 다시 시키면 새로 전달한다 · ★보낸 대화에서 추가로 도는 턴 0회", "nextTurn", (v) => v.turns === 2 && v.inA === 0),
      t("★★줄에 선 사이 받는 대화가 다른 채널로 옮겼으면 답은 옮긴 곳으로 간다", "moved", (v) => eq(v, ["room-new"])),
      t("★★받은 턴이 (진짜 라우터를 지나) 되보내려 하면 거절 · 그 턴에 끼어든 사용자의 턴은 보낼 수 있다", "loop", (v) =>
        eq(v.tried, [[B, "session", false], [B, null, true]]) && eq(v.added, [2, 4]) && v.turnsInC === 1),
      t("서로 동시에 보내도 멈추지 않고 각자 1회", "cross", (v) => eq(v, [[A, "나"], [B, "가"]])),
      t("★★받은 턴 끝에 끼워 넣은 사용자 말은 사용자의 턴으로 한 번 처리된다 · 메시지는 다시 안 돎", "steer", (v) => v.canSteer && eq(v.turns, [[B, "끼워넣기 시험", "session"], [B, "잠깐, 이것도 봐 줘", null]]) && v.states === "started"),
      assert("★재주입은 실행 표식을 떼고, 원래 메시지는 건드리지 않는다", eq(reinject, { session: [false, false, true], schedule: [false, false, true] }), reinject),
      t("받은 턴이 실패해도 다시 돌지 않고 보낸 대화에 턴을 만들지 않는다", "failed", (v) => v.turns === 1 && v.state === "started" && v.inA === 0),
      t("★줄에 선 사이 보관되면 돌지 않고 그 대화에 알린다 · 되살려도 안 돈다", "archivedInQueue", (v) => v.turns === 0 && v.state === "closed" && v.notes === 1 && v.revived === 0),
      t("★재시작했더니 받을 대화가 보관돼 있으면 돌리지 않고 닫는다", "archived", (v) => eq(v[1].turns, []) && eq(v[1].states, ["closed", "closed"])),
      t("★시작을 못 적으면 모델 0회 · 기다림으로 남기고 알린다", "startFail", (v) => v.turns === 0 && v.state === "waiting" && v.notes === 1),
      t("★★재시작: 기다리던 것은 접수 순서로 1회씩, 그다음 부팅엔 0회", "waiting", (v) => v[0].turns === 0 && eq(v[0].states, ["waiting", "waiting"]) && eq(v[1].turns, ["첫째", "둘째"]) && eq(v[2].turns, [])),
      t("★★부팅이 채널을 연 뒤 재투입하기 전에 온 메시지는 지난번에 남은 것을 앞지르지 않는다 · 각각 1회", "early-run", (v) => v.before === 0 && eq(v.turns, ["지난번 것", "새로 온 것"]) && eq(v.states, ["started", "started"])),
      t("부팅 때 읽기에 실패했으면 다음 접수가 남은 것부터 번호 순으로 1회씩 넣는다", "early-broken", (v) => v.before === 0 && eq(v.turns, ["지난번 것", "새로 온 것", "복구 뒤 것"]) && eq(v.states, ["started", "started", "started"])),
      t("★★재시작: 시작했던 것은 다시 돌리지 않는다", "started", (v) => v[0].turns === 1 && eq(v[0].states, ["started"]) && eq(v[1].turns, []) && eq(v[2].turns, [])),
      t("★★줄에 선 뒤 종료가 시작되면 돌지 않고 다음 부팅에 1회", "closing", (v) => v[0].turns === 0 && eq(v[0].states, ["waiting"]) && eq(v[1].turns, ["종료 중"]) && eq(v[2].turns, [])),
      t("★라이브 카드 = 이력 카드 · 재생·이력이 겹쳐도 한 장 · 같은 시각의 두 통은 두 장 · 다른 대화 것은 안 그린다", "screen", (v) => v.live.length === 2 && v.both === 2 && eq(v.live, v.restored) && v.live[0].includes("«받는 대화»에 보낸 메시지") && v.live[0].includes("<b>본문</b>")),
      t("★카드 머리를 누르면 상대 대화로 간다", "screen", (v) => eq(v.went, [["dashboard:b", "받는 대화"]])),
      assert("도구 서버를 만드는 네 자리가 «기다리는 사용자가 있나» 를 넘긴다", wired.length === 0, wired),
      assert("부팅이 채널 시작 뒤 재투입하고 종료 판정을 넘긴다", /await recoverInterruptedJobs\(\);[\s\S]{0,300}startSessionMessages\(\{ closing: \(\) => shuttingDown \}\)/.test(idx), idx.includes("startSessionMessages(")),
    ];
  },
};
