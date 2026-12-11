/**
 * 회귀: **OpenAI 어댑터 — 도구 미지원 거부를 조용히 덮지 않는다** (2026-12-11).
 *
 * 사고(합성 로컬 서버로 재현, `docs/decisions/2026-12-11-openai-tools-unsupported-honesty.md`):
 *  ① 도구 있는 첫 요청이 400 «does not support tools» 면 도구 없이 다시 물어 답했는데, 사용자는 도구가 안 쓰였다는 걸 몰랐다.
 *  ② `Read` 가 성공한 뒤 후속 요청이 같은 400 이면 **원 질문을 도구 없이 다시 물어** 읽은 결과를 버린 답을 정상 성공으로 냈다
 *     (재실행 guard 는 되돌릴 수 없는 도구만 세서 읽기 전용 도구 뒤엔 열려 있었다).
 * 지키는 것: ①은 호환(도구 없이 답) + 안내 정확히 한 번(모델 기록엔 없음 · 내부 호출 반환값엔 없음) · ②는 부분 실패 + 다음 후보로도,
 *  명시한 다음 프로파일로도 원 질문을 다시 안 돌림 · 글만 흘린 뒤의 거부도 «진행» · 되돌릴 수 없는 도구가 시작된 턴은 기존 차단 사유 그대로.
 *  대조군: 일반 400 은 다음 후보로 · 도구 없는 턴은 재시도 없음 · 정상 도구 경로는 안내 없음.
 *  (대시보드에서 꼬리 안내가 실시간에도 보이는지는 `runtime-notice-shown-once`.)
 *
 * 등급: **동작** — 자식 프로세스(`_openai-tools-rejected-child.ts`)에서 퍼사드 → 어댑터 → 실제 SDK 루프. 시나리오 하나 = 프로세스 하나.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "_openai-tools-rejected-child.ts");
type J = Record<string, unknown>;

const child = async (scenario: string): Promise<J> => {
  const r = await spawnWithin(60_000, `openai-tools-rejected(${scenario})`, ["--import", "tsx", CHILD, scenario], {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  if (r.timedOut) return { outcome: "timeout" };
  const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  try {
    return line === undefined ? { outcome: "no-output", err: r.err.slice(-300) } : (JSON.parse(line) as J);
  } catch {
    return { outcome: "bad-json", line };
  }
};
const show = (o: unknown): string => JSON.stringify(o).slice(0, 400);
const tools = (o: J | undefined): number[] => ((o?.requests as Array<{ tools: number }> | undefined) ?? []).map((r) => r.tools);

export const check: RegressionCheck = {
  name: "openai-tools-rejected-is-honest",
  guards:
    "OpenAI 호환 모델이 도구를 거부할 때 — 첫 거부엔 도구 없이 답하고도 사용자에게 알리지 않았고, Read 성공 뒤 후속 요청 거부엔 원 질문을 도구 없이 다시 물어 읽은 결과를 버린 답을 정상 성공으로 냈다",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = [];
    const names = [
      "first-reject", "first-reject-internal", "first-reject-route", "reject-after-read", "reject-after-read-structural", "reject-after-text", "reject-mid-text",
      "reject-after-write", "hard-400", "tools-none", "normal-tools",
    ];
    const r: Record<string, J> = {};
    for (const [n, v] of await Promise.all(names.map(async (s) => [s, await child(s)] as const))) r[n] = v;

    const first = r["first-reject"];
    out.push(assert(
      "★첫 요청 거부 — 도구 없이 다시 물어 답한다(호환) · 안내는 본문에 **정확히 한 번** · 저장된 대화 기록엔 안내가 없다",
      first?.outcome === "returned" && first.text !== undefined && String(first.text).startsWith("도구없이\n\n") &&
        first.noticeCount === 1 && first.toolsDropped === true &&
        JSON.stringify(tools(first)) === "[" + [tools(first)[0], 0].join(",") + "]" && (tools(first)[0] ?? 0) > 0 &&
        JSON.stringify(first.events) === '["llm.turn_done"]' &&
        first.historyHasNotice === false && (first.history as Array<{ content: string }> | undefined)?.some((t) => t.content === "도구없이") === true,
      show(first)));

    const read = r["reject-after-read"];
    out.push(assert(
      "★★Read 성공 뒤 후속 요청 거부 — 성공으로 덮지 않고 부분 실패로 끝난다 · 원 질문 재실행 0(같은 후보도 다음 후보도) · 안내는 표시에 한 번",
      read?.outcome === "threw" && String(read.message).includes("does not support tools") &&
        read.rejectedIsExpected === true && read.rejectedShownCount === 1 &&
        tools(read).length === 2 && tools(read).every((n) => n > 0) &&
        (read.toolEnds as string[] | undefined)?.includes("Read") === true &&
        JSON.stringify(read.events) === '["llm.turn_error"]' &&
        (read.history as unknown[] | undefined)?.length === 0,
      show(read)));

    const text = r["reject-after-text"];
    out.push(assert(
      "★글이 나간 뒤 거부 — 보인 글은 부분 보고로 남고, 같은 글을 다시 내지 않는다(재실행 0)",
      text?.outcome === "threw" && text.partial === "먼저 읽어 보겠습니다" && text.rejectedIsExpected === true && tools(text).length === 2,
      show(text)));

    const viaRoute = r["first-reject-route"];
    out.push(assert(
      "★채널 턴의 라우터(`route`)를 지나도 — 본문 끝 안내 1회 + 안내 글자(`runtimeNotice`)가 그대로 넘어간다(기록 화면이 본문과 가르는 재료)",
      viaRoute?.outcome === "returned" && String(viaRoute.text).startsWith("도구없이\n\n") && viaRoute.noticeCount === 1 &&
        typeof viaRoute.runtimeNotice === "string" && String(viaRoute.text).endsWith(`\n\n${viaRoute.runtimeNotice}`) &&
        first?.runtimeNotice !== null && String(first?.text).endsWith(`\n\n${String(first?.runtimeNotice)}`),
      show(viaRoute)));

    const internal = r["first-reject-internal"];
    out.push(assert(
      "내부 호출(internal)의 첫 거부 — 도구 없이 답하되 반환 본문은 모델 답 그대로(안내 0)",
      internal?.outcome === "returned" && internal.text === "도구없이" && internal.noticeCount === 0 && internal.toolsDropped === true &&
        JSON.stringify(tools(internal)) === "[" + [tools(internal)[0], 0].join(",") + "]",
      show(internal)));

    const midText = r["reject-mid-text"];
    out.push(assert(
      "★도구 없이 글만 흘린 뒤 거부 — 글만으로도 진행이다: 보인 글은 부분 보고 · 같은 후보 no-tools 재시도 0 · 다음 후보 0",
      midText?.outcome === "threw" && midText.partial === "먼저 생각해 보면" && midText.rejectedIsExpected === true &&
        midText.rejectedShownCount === 1 && JSON.stringify(midText.events) === '["llm.turn_error"]' && tools(midText).length === 1,
      show(midText)));

    const structural = r["reject-after-read-structural"];
    out.push(assert(
      "★★Read 뒤 거부가 «구조적 실패»(404+model)로도 읽혀도 — 프로파일 두 개를 명시한 체인의 다음 프로파일로 원 질문을 다시 돌리지 않는다",
      structural?.outcome === "threw" && structural.rejectedIsExpected === true && tools(structural).length === 2 &&
        JSON.stringify(structural.events) === '["llm.turn_error"]',
      show(structural)));

    const write = r["reject-after-write"];
    out.push(assert(
      "★되돌릴 수 없는 도구(Write) 뒤 거부 — 기존 재실행 차단 사유(«'Write' had already started running»)를 그대로 쓴다 · 재실행 0",
      write?.outcome === "threw" && write.written === true && String(write.replay).includes("'Write' had already started running") &&
        write.rejectedIsExpected === false && tools(write).length === 2,
      show(write)));

    const hard = r["hard-400"];
    out.push(assert(
      "대조군 — 도구 미지원이 아닌 일반 400 은 종전대로 다음 후보가 답한다(안내 없음)",
      hard?.outcome === "returned" && hard.text === "둘째후보" && hard.noticeCount === 0 && tools(hard).length === 2 &&
        JSON.stringify(hard.events) === '["llm.turn_error","llm.turn_done"]',
      show(hard)));

    const none = r["tools-none"];
    out.push(assert(
      "대조군 — 도구 없는 턴(toolPolicy none)은 도구 없이 재시도하지 않는다(부분 실패 표식도 없음)",
      none?.outcome === "threw" && tools(none)[0] === 0 && none.replay === null,
      show(none)));

    const normal = r["normal-tools"];
    out.push(assert(
      "대조군 — 정상 도구 경로(Read → 답)는 안내 없이 그대로",
      normal?.outcome === "returned" && normal.text === "읽었습니다" && normal.noticeCount === 0 && normal.toolsDropped === false &&
        tools(normal).length === 2 && tools(normal).every((n) => n > 0),
      show(normal)));
    return out;
  },
};
