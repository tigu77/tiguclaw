/**
 * 회귀: 매니저 완료 턴은 **보고만 하지 않는다** — 맡긴 임무를 같이 싣고, 덜 됐으면 이어서 끝내라고 말한다 (2026-10-02).
 *
 * 사고: 새벽 위키 루틴의 매니저가 날짜 오판으로 검증·커밋을 멈추고 done 으로 끝났다. 메인은 «중단 판단은 잘못됐다» 고
 * 정확히 짚고도 보고만 하고 끝냈다 — 완료 문구가 «사용자에게 보고하세요» 뿐이었고, 맡긴 임무가 없어 «다 했나» 를 잴
 * 재료도 없었다. 정태님: *"문제가 생겨서 멈췄으면 다시 수정하고 반영해서 임무를 완수하면 되는데 왜 그걸 안 했지"*.
 *
 * 같은 날 적대 검토가 그 변경이 키운 결함을 짚었다 — 여기서 함께 잰다:
 *  P-1 완료 턴이 실패해 보낸 **오류 안내**가 «전달됨» 으로 세져 raw 안전망이 꺼졌다(결과 소실).
 *  P-2 작업자가 끝난 **뒤** 온 사용자 지시가 완료 턴에 안 실리고 그 턴 **뒤에** 통지됐다(«커밋 마» 를 모른 채 커밋).
 *  P-5 먼저 끝난 매니저의 하위 결과가 메인으로 올 때 «맡긴 임무» 가 누구의 지시인지 안 밝혔다.
 *  P-6 맡긴 임무를 크기 제한 없이 실었다.
 *
 * 등급: `onWorkerComplete` 를 스텁 핸들러·스텁 채널로 **실제로 돌려** 메인이 받는 글과 안전망 발화를 본다.
 *  모델이 그 글로 실제로 이어 가는지는 회귀 밖이다(라이브 모델 — 커밋 메시지의 실측).
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerChannelOutbound } from "../../core/channel-outbound.js";
import { replyCommand } from "../../core/entry/reply-command.js";
import { __resetJobsForTest, getSteerChannel, markCancelled, markDone, onWorkerComplete, registerJob, registerWorkerHandler, setSteerChannel, steerJob } from "../../core/worker-jobs.js";
import { createSteeringChannel, type SteeringInput } from "../../core/steering.js";
import type { IncomingMessage } from "../../channels/types.js";
import { RESULT_JUDGMENT_GUIDANCE, RESULT_JUDGMENT_LINE } from "../../core/result-judgment.js";
import { createSpawnAgentMcpServer } from "../../core/llm-runtime/capabilities/agent-registry.js";
import { packJoinResponse } from "../../core/llm-runtime/capabilities/join-response.js";
import { srvEn } from "./_srv-text.js";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

const CH = "regr-judge";
const TASK = "회귀-임무-원문: 위키를 정리하고 검증한 뒤 커밋·푸시까지 하라";
const RESULT = "회귀-결과: 날짜 충돌로 커밋·푸시는 하지 않았다";

type Run = { prompt: string; raws: string[] };

/** 잡 하나를 끝까지 — 스텁 핸들러가 `onTurn` 대로 답한다. raws = 채널로 나간 raw 통지(안전망). */
const drive = async (opts: {
  task?: string;
  late?: string[];
  onTurn: (msg: IncomingMessage) => Promise<void>;
  threadKey?: string;
  before?: () => void;
  error?: string;
  cancel?: boolean;
  /** 진행 중 지시 — 실제 `steerJob` 으로 넣는다(`absent` = 채널을 걸기 전에 넣어 부재로 끝나는 것). `lateSummoner` = 끝날 때 못 읽은 소환자 지시. */
  steers?: Array<Partial<SteeringInput> & { raw: string; absent?: boolean; fromThread?: string }>;
  lateSummoner?: string[];
  /** 끝난 뒤(채널 닫힘·잡 끝) 넣는 지시 — `closed` 로 끝나야 하고 완료 알림에 실리면 안 된다. */
  closedSteer?: string;
}): Promise<Run & { closedOutcome?: string }> => {
  __resetJobsForTest();
  const raws: string[] = [];
  // 메인의 답장도 같은 채널로 나간다 — 안전망 통지만 센다(답장 표식은 거른다).
  registerChannelOutbound(CH, { deliver: async (_t, text) => { if (text !== "회귀-답장") raws.push(text); }, defaultOutboundTarget: async () => "regr-target" });
  let prompt = "";
  registerWorkerHandler(async (msg) => {
    prompt = msg.text;
    await opts.onTurn(msg);
  });
  opts.before?.();
  const jobId = registerJob({ label: "회귀 위키 정리", task: opts.task ?? TASK, threadKey: opts.threadKey ?? `${CH}:1`, channel: CH, channelUserId: "regr-user" });
  if (opts.cancel === true) markCancelled(jobId, "사용자 요청");
  const sent: SteeringInput[] = [];
  let ts = Date.UTC(2026, 11, 13, 5, 0, 0);
  for (const s of (opts.steers ?? []).filter((x) => x.absent === true)) steerJob(jobId, { text: s.raw, ts: (ts += 60_000), ...s } as SteeringInput);
  if ((opts.steers ?? []).some((x) => x.absent !== true)) setSteerChannel(jobId, createSteeringChannel());
  for (const s of (opts.steers ?? []).filter((x) => x.absent !== true)) {
    const { fromThread, ...rest } = s;
    const m = { text: s.raw, ts: (ts += 60_000), ...rest } as SteeringInput;
    sent.push(m);
    steerJob(jobId, m, fromThread !== undefined ? { fromThread } : undefined);
  }
  let closedOutcome: string | undefined;
  if (opts.closedSteer !== undefined) {
    markDone(jobId, RESULT); // 잡이 끝났고
    getSteerChannel(jobId)?.close(); // 그 턴의 채널도 닫혔다 — 이제 넣는 지시는 `closed`
    closedOutcome = steerJob(jobId, { text: opts.closedSteer, raw: opts.closedSteer, ts: (ts += 60_000) } as SteeringInput);
  }
  const lateSummoner = sent.filter((m) => (opts.lateSummoner ?? []).includes(m.raw));
  await onWorkerComplete(jobId, opts.error !== undefined ? { error: opts.error } : { result: RESULT }, opts.late ?? [], lateSummoner);
  return { prompt, raws, ...(closedOutcome !== undefined ? { closedOutcome } : {}) };
};

export const check: RegressionCheck = {
  name: "completion-turn-judges-mission",
  guards: "매니저가 덜 끝내고 done 으로 끝나면 메인이 원인을 짚고도 보고만 하고 멈추던 것 · 그 완료 턴이 실패하면 결과가 사라지던 것 · 늦게 온 지시를 모른 채 이어 하던 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const ok = await drive({ onTurn: async (m) => { await m.reply("회귀-답장"); } });
    const head = ok.prompt.split("\n")[0] ?? "";
    out.push(
      assert("★완료 턴에 맡긴 임무 원문과 결과가 같이 실린다(«다 했나» 를 잴 재료)", ok.prompt.includes(TASK) && ok.prompt.includes(RESULT), ok.prompt.slice(0, 300)),
      assert("★머리말이 «보고하세요» 로 결론을 정해 두지 않는다", head.startsWith("〔백그라운드 작업 완료 알림") && !head.includes("보고하세요"), head),
      assert(
        "기본은 보고 · 덜 됐거나 멈췄으면 보고로 끝내지 말고 원인 확인 후 이어서 끝냄(길면 다시 맡기고 짧게) · 결정 필요하면 물음 · 같은 이유 반복이면 접근 변경",
        ok.prompt.includes("다 하지 못했거나 중간에 멈췄다면 보고로 끝내지 마세요") && ok.prompt.includes("멈춘 원인을 확인") &&
          ok.prompt.includes("길면 다시 맡긴 뒤") && ok.prompt.includes("결정·승인이 필요한 차이") && ok.prompt.includes("같은 이유로 또 멈췄으면"),
        ok.prompt.slice(-700),
      ),
      // 문구 계약만 확인한다. 실제 회사 사건의 원인이나 모델 행동 개선 증거가 아니다.
      assert(
        "★재위임의 한 줄 안내가 이미 약속한 전달 가능한 산출물을 막지 않는다(상시 중간보고 의무 아님)",
        ok.prompt.includes("사용자에게 이미 약속했고 지금 전달할 수 있는 산출물이 있으면 함께 전달하세요") &&
          ok.prompt.includes("그 밖에는 이 턴은 무엇을 왜 다시 하는지만 한 줄 알리고 끝내세요"),
        ok.prompt.slice(-2000),
      ),
      assert("메인이 답하면 raw 안전망은 안 뜬다", ok.raws.length === 0, ok.raws),
    );

    // 2026-11-08 — 작업자의 승인대기를 사용자 승인 필요로 곧장 승격하지 않는다.
    // 실제 완료 알림에 새 분기가 실리는지만 확인한다 — 모델의 재판단·행동 개선 증거는 아니다.
    out.push(
      assert(
        "★승인대기 재판단: 원 요청·최신 지시·기존 승인·실제 제한을 기준으로 삼는다",
        ok.prompt.includes("작업자가 승인 필요로 멈췄더라도 원 요청·최신 사용자 지시·기존 승인·실제 제한에 비춰 판단하세요"),
        ok.prompt.slice(-950),
      ),
      assert(
        "★출처 보존: 작업자 판단·비서가 고른 방법·미확인 가정을 사용자 승인·필수 조건으로 올리지 않는다",
        ok.prompt.includes("작업자의 판단이나 비서·작업자가 선택한 방법·미확인 가정을 사용자 승인·필수 조건으로 취급하지 마세요"),
        ok.prompt.slice(-950),
      ),
      assert(
        "★승인 범위 안이면 계속 · 실제 차이만 질문 · 고정 조건·실제 제한 존중 · 옛 OR 제거 · 기본 보고 보존",
        ok.prompt.includes("이미 승인된 범위에서 해결할 수 있으면 계속하고") &&
          ok.prompt.includes("파괴적·비가역 행위, 새 권한·외부 영향·임무 범위 밖·사용자가 고정한 조건의 변경") &&
          ok.prompt.includes("실제로 있을 때만 그 차이와 근거를 밝혀 물어보세요") &&
          ok.prompt.includes("실제 시스템·도구 제한을 우회하지 마세요") &&
          !ok.prompt.includes("이거나 작업자가 그 확인을 받으려고 멈췄으면") &&
          ok.prompt.includes("위 결과를 사용자에게 자연스럽게 보고하세요. 단, 결과가 맡긴 임무를 다 하지 못했거나 중간에 멈췄다면"),
        ok.prompt.slice(-950),
      ),
    );

    // 2026-11-05 — «다 하지 못함» 을 작업자 분류가 아니라 필수 조건·결과 근거로 판정하는 기준(`result-judgment.ts`)이
    //  수령 자리마다 실린다. ★문구 효과는 여기서 못 잰다 — 전후 행동 평가는 결정 기록
    //  `docs/decisions/2026-11-05-delegated-completion-judgment.md`. 여기는 «실렸나» 와 «자리» 만.
    const tail = ok.prompt.slice(ok.prompt.indexOf("〔/알림〕"));
    out.push(
      assert(
        "★★판정 기준 상수가 비어 있지 않다 — 비면 아래 «실린다» 단언이 includes(\"\") 로 공짜 통과한다",
        RESULT_JUDGMENT_GUIDANCE.trim().length > 150,
        RESULT_JUDGMENT_GUIDANCE.trim().length,
      ),
      assert(
        "★완료 알림: 판정 기준이 «보고로 끝내지 마세요» 뒤·갈래 앞(알림 블록 밖 지시부)에 실린다 · 재위임 때 못 푼 필수 조건 유지·중복 발주 금지",
        ok.prompt.indexOf("〔/알림〕") > 0 &&
          tail.indexOf("보고로 끝내지 마세요") >= 0 &&
          tail.indexOf(RESULT_JUDGMENT_GUIDANCE) > tail.indexOf("보고로 끝내지 마세요") &&
          tail.indexOf(RESULT_JUDGMENT_GUIDANCE) < tail.indexOf("- 멈춘 원인을 확인") &&
          tail.includes("다시 맡길 때 아직 못 푼 필수 조건을 빼지 말고") &&
          tail.includes("같은 일로 이미 도는 작업이 있으면 새로 맡기지 마세요"),
        tail.slice(0, 400),
      ),
    );
    // 합류(wait_for_worker) 응답 — 같은 결과를 도구 응답으로 받는 자리. 결과 본문이 있을 때만 싣고, 첫 줄(압축 뒤 남는 복구 안내)은 그대로다.
    const joined = packJoinResponse([{ jobId: "j-1", label: "회귀", status: "✅ 완료", body: RESULT }]);
    const runningOnly = packJoinResponse([{ jobId: "j-2", label: "회귀", status: "⏳ 아직 진행 중", body: "" }]);
    out.push(
      assert(
        "★합류 응답: 결과 본문을 받으면 같은 판정 기준이 실리고(첫 줄 복구 안내 유지), 진행 중만이면 안 실린다",
        joined.includes(RESULT_JUDGMENT_GUIDANCE) &&
          (joined.split("\n")[0] ?? "").includes("read_worker_result") &&
          !(joined.split("\n")[0] ?? "").includes(RESULT_JUDGMENT_GUIDANCE) &&
          !runningOnly.includes(RESULT_JUDGMENT_GUIDANCE),
        { joinedHead: joined.split("\n").slice(0, 2), runningOnly },
      ),
    );
    // 원문 재조회(read_worker_result) — 합류 응답이 잘리거나 압축되면 본문은 여기서 다시 받는다. 그때 합류 응답의 기준 줄은
    //  이미 치워졌으므로 이 응답도 같은 줄을 싣는다(GPT 구현 검토 R1 #1). 실제 도구 핸들러로 — 첫 쪽·다음 쪽 둘 다, 본문은 «──» 뒤 그대로.
    __resetJobsForTest();
    const longResult = `회귀-재조회-${"나".repeat(9_000)}-끝`;
    const readJob = registerJob({ kind: "agent", label: "회귀 재조회", task: TASK, threadKey: `${CH}:read`, channel: CH, channelUserId: "regr-user" } as never);
    markDone(readJob, longResult);
    type ToolReg = { handler: (a: unknown, e: unknown) => Promise<{ content: Array<{ type: string; text?: string }> }> };
    const tools = (createSpawnAgentMcpServer({ text: "x", threadKey: `${CH}:read`, channel: CH } as never) as unknown as {
      instance: { _registeredTools: Record<string, ToolReg> };
    }).instance._registeredTools;
    const readText = async (a: unknown): Promise<string> =>
      ((await tools["read_worker_result"]!.handler(a, {})).content.map((c) => c.text ?? "").join("\n"));
    const first = await readText({ job_id: readJob });
    const next = await readText({ job_id: readJob, offset: 8_000 });
    const listOnly = await readText({});
    const bodyOf = (t: string): string => t.slice(t.indexOf("\n──\n") + 4);
    out.push(
      assert(
        "★원문 재조회: 본문을 돌려주는 쪽마다(첫 쪽·다음 쪽) 같은 기준 줄이 «──» 앞에 실리고, 본문 구간은 그대로 · 목록 응답엔 안 실린다",
        first.indexOf(RESULT_JUDGMENT_LINE) >= 0 && first.indexOf(RESULT_JUDGMENT_LINE) < first.indexOf("\n──\n") &&
          next.indexOf(RESULT_JUDGMENT_LINE) >= 0 && next.indexOf(RESULT_JUDGMENT_LINE) < next.indexOf("\n──\n") &&
          bodyOf(first) === longResult.slice(0, 8_000) && bodyOf(next) === longResult.slice(8_000) &&
          !listOnly.includes(RESULT_JUDGMENT_GUIDANCE),
        { firstHead: first.slice(0, first.indexOf("\n──\n")).slice(0, 300), nextLen: bodyOf(next).length, listOnly: listOnly.slice(0, 200) },
      ),
    );

    // P-1 — 완료 턴이 실패해 오류 안내만 보냈다(진입점 catch 와 같은 길: replyCommand + turnFailed)
    const failed = await drive({ onTurn: async (m) => { await replyCommand(m, "⚠️ 회귀-오류", { turnFailed: true }); } });
    out.push(assert(
      "★완료 턴이 실패해 보낸 오류 안내는 «전달» 이 아니다 — raw 안전망이 결과를 대신 보낸다",
      failed.raws.some((t) => t.includes(RESULT)),
      failed.raws,
    ));

    // P-1 배선 — 진입점 catch 가 그 표식을 단다(데몬을 띄워야 실행되는 자리라 자리 판정)
    const entry = await readFile(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../index.ts"), "utf8");
    // 완료 턴이 결과를 못 전한 채 끝나는 진입점 응답 셋 — 오류·작업 카드 중지(🛑)·훅 차단 — 이 전부 실패 표식을 단다
    const failReplies = [
      // 오류 안내는 한도 재개 줄을 붙인 한 글(`failText`)로 나간다(2026-10-23) — 그 글이 `formatRegionAError` 와 안전 표시 소비자를 거친 것도 같이 본다.
      (/const failText = withResumeNote\(formatRegionAError\(detail, errName\)/.test(entry) && /const shownFailure = presentFailure\(e, failText\);/.test(entry)
        ? entry.match(/replyCommand\(msg, shownFailure[^;]*;/)?.[0]
        : entry.match(/replyCommand\(msg, formatRegionAError\(detail(?:, errName)?\)[^;]*;/)?.[0]) ?? "(오류 응답 없음)",
      entry.match(/replyCommand\(msg, STOPPED_NOTICE[^;]*;/)?.[0] ?? "(🛑 응답 없음)",
      entry.match(/replyCommand\(msg, translate\("srv\.turn\.hookBlocked"[^;]*;/)?.[0] ?? "(훅 차단 응답 없음)",
    ];
    out.push(assert("진입점의 오류·🛑 중지·훅 차단 응답이 실패 표식(turnFailed)을 단다", failReplies.every((r) => r.includes("{ turnFailed: true }")), failReplies));
    // ★중지 안내는 세 자리가 상수 하나를 쓴다(2026-10-05) — 그 상수가 비면 취소해도 사용자에게 아무 말이 안 간다(적대 검토 G3: 빈 문자열이 초록이었다).
    // 문구는 카탈로그에 있다(2026-10-06 서버 문구 키화) — 상수가 그 키를 부르는지 + 영어 값이 «무엇을 멈췄나» 를 말하는지.
    const stopped = /const STOPPED_NOTICE = \(\): string => translate\("srv\.turn\.stopped"\)/.test(entry) && /^🛑 .{10,}/.test(srvEn("srv.turn.stopped"))
      ? srvEn("srv.turn.stopped")
      : undefined;
    out.push(assert("🛑 중지 안내 상수가 비어 있지 않은 문장이다(«무엇을 멈췄나» 를 말한다)", stopped !== undefined && /stopped/i.test(stopped), stopped ?? "(상수 없음·빈 값)"));

    // P-2 — 작업자가 끝난 뒤 온 지시
    const late = await drive({ late: ["회귀-늦은-지시: 커밋은 하지 마"], onTurn: async (m) => { await m.reply("회귀-답장"); } });
    out.push(
      assert("★늦게 온 지시가 완료 턴에 실린다(«먼저 따르라») · 메인이 답하면 «반영 안 됨» 통지는 따로 안 간다", late.prompt.includes("회귀-늦은-지시") && late.prompt.includes("먼저 따르세요") && late.raws.length === 0, { raws: late.raws, tail: late.prompt.slice(-200) }),
    );
    // ★진행 중 받은 추가 지시 (2026-12-13 — #6261: 조건부 추가 검증 지시가 «맡긴 임무» 에 없어 메인이 «임무 완료» 로 판단).
    {
      const only = await drive({ onTurn: async (m) => { await m.reply("회귀-답장"); } });
      let sup = "";
      // 소환자 잡은 drive 의 초기화 뒤(before)에 등록된다 — `from` 은 drive 가 펼칠 때 읽는다(getter)
      const withSteers = await drive({
        before: () => { sup = registerJob({ label: "회귀 소환자 매니저", task: "x", threadKey: `${CH}:sup`, channel: CH, channelUserId: "regr-user" }); },
        steers: [
          { raw: "회귀-부재-지시(접수 안 됨)", absent: true },
          { raw: "회귀-추가1: 불명인 경우만 격리된 최소 표적 A/B 도 하라", fromThread: `${CH}:1` },
          { raw: "회귀-다른대화-지시: 다른 세션이 보낸 말", fromThread: "dashboard:regr-other-session" },
          { raw: "회귀-자식-결과(작업 쪽 글)", source: "job" },
          { raw: "회귀-작업자-알림", source: "job", noticeOf: { jobId: "c1", noticeId: "n1" } },
          { raw: "회귀-추가2: 범위 축소 — A/B 는 하지 말고 정적 대조만", get from(): string { return sup; } },
          { raw: "회귀-늦은-추가3: 커밋은 하지 마" },
          { raw: "회귀-반송될-소환자지시", get from(): string { return sup; } },
        ],
        late: ["회귀-늦은-추가3: 커밋은 하지 마"],
        lateSummoner: ["회귀-반송될-소환자지시"],
        closedSteer: "회귀-닫힌뒤-지시(접수 안 됨)",
        onTurn: async (m) => { await m.reply("회귀-답장"); },
      });
      const p = withSteers.prompt;
      const i1 = p.indexOf("회귀-추가1");
      const i2 = p.indexOf("회귀-추가2");
      const iTask = p.indexOf("맡긴 임무:");
      const iRes = p.indexOf("결과:\n");
      out.push(
        assert(
          "★진행 중 받은 추가 지시: 원래 임무만이면 블록 없음 · 접수된 지시만 받은 순서·출처(이 대화/소환자 작업 이름)로 «맡긴 임무» 와 «결과» 사이에 · «뒤 지시 우선(변경·철회·축소)» · «접수 기록일 뿐 반영 아님» · «사용자 승인 아님» · 다른 세션이 보낸 지시는 «다른 대화» · 부재·닫힘(closed)·자식 결과·작업자 알림 제외",
          !only.prompt.includes("진행 중 받은 추가 지시") && only.prompt.includes(TASK) &&
            iTask >= 0 && iTask < i1 && i1 < i2 && i2 < iRes && p.includes("[이 대화 · ") && p.includes("[소환자 작업 '회귀 소환자 매니저' · ") &&
            p.includes("뒤의 지시가 앞의 지시와 위 «맡긴 임무» 보다 우선한다(변경·철회·범위 축소 포함)") && p.includes("접수된 기록일 뿐 반영했다는 뜻은 아니다") &&
            p.includes("사용자 승인이 아니며 승인 범위를 넓히지 않는다") &&
            /\[다른 대화 · \d\d:\d\d\] 회귀-다른대화-지시/.test(p) && /\[이 대화 · \d\d:\d\d\] 회귀-추가1/.test(p) &&
            withSteers.closedOutcome === "closed" && !p.includes("회귀-닫힌뒤-지시") &&
            !p.includes("회귀-부재-지시") && !p.includes("회귀-자식-결과") && !p.includes("회귀-작업자-알림"),
          p.slice(Math.max(0, iTask), iRes + 40),
        ),
        assert(
          "★끝날 때 못 읽은 지시는 추가 지시에서 빠진다 — 늦은 사용자 지시는 «반영하지 못했다» 블록에만 한 번 · 소환자 반송분은 안 실림",
          p.split("회귀-늦은-추가3").length - 1 === 1 && p.indexOf("회귀-늦은-추가3") > p.indexOf("〔작업자가 끝난 뒤 도착한 사용자 지시") && !p.includes("회귀-반송될-소환자지시"),
          p.slice(-500),
        ),
      );
      // 길이 제한 — 오래된 것부터 접고 최신 제한은 남는다(한 건이 길면 앞·끝)
      const many = Array.from({ length: 12 }, (_v, i) => ({ raw: `회귀-옛-지시${String(i)} ${"다".repeat(500)}` }));
      const longOne = { raw: `회귀-최종-제한-앞: ${"라".repeat(3_000)} 회귀-최종-제한-끝: 커밋·푸시 금지` };
      const capped = await drive({ steers: [...many, longOne], onTurn: async (m) => { await m.reply("회귀-답장"); } });
      // 최신 지시의 **가운데** 철회 — 블록 예산 안이면 통째로 남는다 · 예산을 넘으면 생략 자리에 «변경·철회가 있을 수 있다 · 원문 확인 전 진행 금지»
      const midOne = { raw: `회귀-인용: ${"마".repeat(700)} 회귀-가운데-철회: 위 실행안은 취소한다 ${"바".repeat(700)} 회귀-부록끝` };
      const mid = await drive({ steers: [{ raw: "회귀-앞선-지시" }, midOne], onTurn: async (m) => { await m.reply("회귀-답장"); } });
      const hugeOne = { raw: `회귀-거대-앞 ${"사".repeat(3_000)} 회귀-거대-가운데-철회 ${"아".repeat(3_000)} 회귀-거대-끝` };
      const huge = await drive({ steers: [hugeOne], onTurn: async (m) => { await m.reply("회귀-답장"); } });
      // 소환자 이름이 아주 길어도 블록 상한(이름 줄임)
      let supLong = "";
      const longLabel = await drive({
        before: () => { supLong = registerJob({ label: `회귀-긴이름-${"자".repeat(5_000)}`, task: "x", threadKey: `${CH}:sup2`, channel: CH, channelUserId: "regr-user" }); },
        steers: [{ raw: "회귀-짧은-소환자지시", get from(): string { return supLong; } }],
        onTurn: async (m) => { await m.reply("회귀-답장"); },
      });
      const blockOf = (pp: string): string => pp.slice(pp.indexOf("진행 중 받은 추가 지시"), pp.indexOf("결과:\n"));
      const dropped = await drive({
        steers: [{ raw: "회귀-배포-철회: 배포는 취소하고 검증만" }, ...Array.from({ length: 12 }, (_v, i) => ({ raw: `회귀-검증항목-${String(i)} ${"차".repeat(400)}` }))],
        onTurn: async (m) => { await m.reply("회귀-답장"); },
      });
      out.push(assert(
        "★한 지시의 가운데 철회: 블록 예산 안이면 그대로 남음 · 넘으면 생략 자리에 «변경·철회가 있을 수 있다 · 원문 확인 전 진행 금지» 경고 · 소환자 이름이 아주 길어도 줄여 블록 상한 안",
        blockOf(mid.prompt).includes("회귀-가운데-철회: 위 실행안은 취소한다") && !blockOf(mid.prompt).includes("자 생략") &&
          blockOf(huge.prompt).includes("생략된 부분에 변경·철회가 있을 수 있다") && blockOf(huge.prompt).includes("회귀-거대-앞") && blockOf(huge.prompt).includes("회귀-거대-끝") &&
          blockOf(huge.prompt).length < 3_400 && blockOf(longLabel.prompt).includes("회귀-짧은-소환자지시") && blockOf(longLabel.prompt).length < 3_400 &&
          // 통째로 접힌 앞 지시(유효한 철회일 수 있다)에도 같은 경고 — 남긴 지시는 하나도 안 잘린 경우(GPT 통합 검토 C-1)
          !blockOf(dropped.prompt).includes("회귀-배포-철회") &&
          // 같은 «앞선 N건 생략» 줄에 변경·철회 가능성 + 원문 확인 조건 + 진행 금지가 함께 있다(재검토 — 진행 금지만 빠져도 잡게)
          /…\(앞선 \d+건 생략 — 생략된 지시에 변경·철회가 있을 수 있다\. 원문\(보낸 대화·작업의 지시 호출\)을 확인하기 전에는 그것과 어긋날 수 있는 작업을 진행하지 마세요\)…/.test(blockOf(dropped.prompt)) &&
          !blockOf(dropped.prompt).includes("가운데") && blockOf(dropped.prompt).includes("회귀-검증항목-11"),
        { mid: blockOf(mid.prompt).length, huge: blockOf(huge.prompt).slice(0, 160), hugeLen: blockOf(huge.prompt).length, longLen: blockOf(longLabel.prompt).length },
      ));
      const cp = capped.prompt;
      const block = cp.slice(cp.indexOf("진행 중 받은 추가 지시"), cp.indexOf("결과:\n"));
      out.push(
        assert(
          "★길이 제한 속 최신 제한 보존: 오래된 지시부터 «앞선 N건 생략» · 최신 지시는 앞·끝(«커밋·푸시 금지») 남음 · 블록 크기 상한",
          block.includes("회귀-최종-제한-앞") && block.includes("회귀-최종-제한-끝: 커밋·푸시 금지") && /앞선 \d+건 생략/.test(block) &&
            !block.includes("회귀-옛-지시0 ") && block.length < 3_400,
          { len: block.length, head: block.slice(0, 200) },
        ),
      );
    }
    const lateSilent = await drive({ late: ["회귀-늦은-지시2"], onTurn: async () => {} });
    out.push(assert("완료 턴이 침묵하면 raw 안전망이 결과와 함께 늦은 지시도 «반영 안 됨» 으로 **한 번** 알린다", lateSilent.raws.length === 1 && lateSilent.raws[0]!.includes(RESULT) && lateSilent.raws[0]!.includes("회귀-늦은-지시2"), lateSilent.raws));
    // 메인 완료 턴으로 안 가는 길(실패 직행) — 늦은 지시는 여기서 따로 통지된다(종전엔 레지스트리 두 곳이 각자 했다)
    const lateFailed = await drive({ error: "회귀-오류", late: ["회귀-늦은-지시3"], onTurn: async (m) => { await m.reply("회귀-답장"); } });
    out.push(assert("★실패로 끝나 메인 턴이 안 열리면 늦은 지시를 «반영 안 됨» 으로 따로 알린다(빠뜨리지도 겹치지도 않게)", lateFailed.raws.filter((t) => t.includes("회귀-늦은-지시3")).length === 1 && lateFailed.prompt === "", lateFailed.raws));

    // P-5 — 먼저 끝난 매니저의 하위 작업 결과가 메인으로 환원
    let parentId = "";
    const child = await drive({
      before: () => {
        parentId = registerJob({ label: "회귀-부모-매니저", task: "상위 임무", threadKey: `${CH}:1`, channel: CH, channelUserId: "regr-user" });
        markDone(parentId, "부모 보고");
      },
      get threadKey() { return `worker:${parentId}`; },
      onTurn: async (m) => { await m.reply("회귀-답장"); },
    });
    out.push(assert("★먼저 끝난 매니저의 하위 결과면 «누가 맡긴 하위 작업인지» 밝힌다", child.prompt.includes("매니저 '회귀-부모-매니저' 가 맡긴 하위 작업"), child.prompt.slice(0, 300)));

    // P-6 — 맡긴 임무는 앞·끝을 남기고 바운드
    const longTask = `머리-${"가".repeat(9_000)}-꼬리-커밋·푸시`;
    const big = await drive({ task: longTask, onTurn: async (m) => { await m.reply("회귀-답장"); } });
    out.push(assert("긴 임무는 앞(목표)·끝(후처리)을 남기고 가운데를 접는다", big.prompt.includes("머리-") && big.prompt.includes("-꼬리-커밋·푸시") && big.prompt.includes("자 생략") && big.prompt.length < longTask.length, big.prompt.length));
    const edge = await drive({ task: "가".repeat(4_000), onTurn: async (m) => { await m.reply("회귀-답장"); } });
    out.push(assert("정확히 4,000자 임무는 접지 않는다(경계)", edge.prompt.includes("가".repeat(4_000)) && !edge.prompt.includes("자 생략"), edge.prompt.length));
    // 취소로 끝났는데 늦은 지시가 왔다 — 취소 턴에도 실리고, «새로 시작하지 마라» 가 그 지시와 부딪치지 않는다
    const cancelLate = await drive({ cancel: true, error: "aborted", late: ["회귀-늦은-지시4: 대신 B 를 해 줘"], onTurn: async (m) => { await m.reply("회귀-답장"); } });
    // 알림 안의 글(비서·작업자가 쓴 것)은 답할 언어의 기준이 아니다 — 완료·취소 둘 다, 알림 블록 **밖**(지시부)에(2026-10-11 윈도우 돌쇠: 위임 지시의
    //  일본어가 알림으로 되돌아와 다음 답 전체가 일본어였다).
    const langNote = (p: string): boolean => {
      const after = p.slice(p.indexOf("〔/알림〕"));
      return p.indexOf("〔/알림〕") > 0 && after.includes("답할 언어의 기준이 아닙니다") && after.includes("사용자가 이 대화에서 쓰는 언어로");
    };
    out.push(assert(
      "★완료·취소 알림 모두 «알림 안의 글은 답할 언어의 기준이 아니다 · 사용자가 쓰는 언어로» 를 알림 블록 밖에 싣는다",
      langNote(ok.prompt) && langNote(cancelLate.prompt),
      { 완료: langNote(ok.prompt), 취소: langNote(cancelLate.prompt) },
    ));
    out.push(assert(
      "취소 완료 턴에도 늦은 지시가 실리고, «새로 시작 금지» 는 그 지시가 원하는 경우를 열어 둔다",
      cancelLate.prompt.includes("회귀-늦은-지시4") && cancelLate.prompt.includes("아래 지시가 원하는 게 아니면 새로 시작하지 마세요") && cancelLate.raws.length === 0,
      { tail: cancelLate.prompt.slice(-260), raws: cancelLate.raws },
    ));
    return out;
  },
};
