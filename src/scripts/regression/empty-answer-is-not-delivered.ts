/**
 * 회귀: **건넬 것이 없는 턴을 «전달됨» 으로 세지 않는다** (2026-12-18,
 * [기록](../../../docs/decisions/2026-12-18-empty-answer-is-not-delivered.md)).
 *
 * 사고(2026-12-16 아스트라 인계의 모의 관측 → 12-18 격리 합성 재현 16건): 도구·선택지 없는 일반 질문에 모델이 빈 글이나 공백만 내고
 *  정상 형식으로 끝나면, 채널 답·송신 이벤트·사본이 하나도 안 나가는데 진입점은 «전달됨 · ok» 로 끝냈다. 사용자는 아무 말도 못 받고
 *  작업 중 표시만 꺼졌다. 공백뿐인 답은 대화 기록에까지 빈 비서 답으로 저장됐다.
 * 이 검사가 지키는 것(OpenAI 호환·Claude, 모델 경계만 가짜 — 자식 `_empty-answer-child.ts`, 대시보드·텔레그램 좌표 각각):
 *  - 글 없음·공백뿐·제안 태그뿐(도구 0): 실패 안내 정확히 1회(채널 답 `turnFailed` · 송신 이벤트 · 사본 각 1) · 진입점 판정 ok 아님 ·
 *    모델 호출 1(후보가 둘이어도 다음 후보로 안 감) · 대화 기록 저장 0 · 제안 0 · `turn_error` 0
 *  - 런타임 안내(«도구 없이 답했다»·모델 폴백 고지)만 붙은 빈 답도 같다 — 안내가 답 행세를 하지 않는다
 *  - 종전 그대로: 정상 본문 · 선택지만 · 작업 도구 뒤 무글 · 첨부만 · Stop 훅 글 · 보고 기본 생략 턴 · 합성 턴(작업 점검 등)의 침묵
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;

export const check: RegressionCheck = {
  name: "empty-answer-is-not-delivered",
  guards:
    "일반 질문에 모델이 빈 글·공백만 내고 끝났는데 아무것도 안 보내고 «전달됨 · ok» 로 끝나던 것 — 사용자 무응답 + 공백 답 저장(2026-12-16 인계 · 12-18 재현)",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = [];
    const show = (v: unknown): string => JSON.stringify(v).slice(0, 900);

    // ── 판정 한 곳(`pickVisibleAnswer`) — 보일 글도 돈 도구도 없을 때만 싣는다 ─────────────────────────────
    const { pickVisibleAnswer } = await import("../../core/llm-runtime/adapters/_turn-completion.js");
    const { hasVisibleReply } = await import("../../core/next-message-suggestion.js");
    const pick = (cur: string, steps: Array<{ text: string } | { tool: string }>): R => pickVisibleAnswer(cur, steps, hasVisibleReply);
    const p = {
      empty: pick("", []),
      space: pick(" \n", [{ text: " \n" }]),
      tag: pick("<next-message>좋아</next-message>", [{ text: "<next-message>좋아</next-message>" }]),
      body: pick("본문", [{ text: "본문" }]),
      choice: pick("", [{ tool: "prompt_options" }]),
      work: pick("", [{ tool: "Read" }]),
      attach: pick("", [{ tool: "send_file" }]),
      promiseWork: pick("", [{ text: "확인하겠습니다." }, { tool: "Read" }]),
      explainChoice: pick("", [{ text: "설명" }, { tool: "prompt_options" }]),
    };
    out.push(assert(
      "★판정: 보일 글 0 · 도구 0(빈 글·공백뿐·제안 태그뿐)일 때만 `emptyAnswer` — 본문이 있거나 도구가 하나라도 돌았으면(선택지·작업·첨부) 없다",
      p.empty.emptyAnswer === true && p.space.emptyAnswer === true && p.tag.emptyAnswer === true &&
        [p.body, p.choice, p.work, p.attach, p.promiseWork, p.explainChoice].every((x) => x.emptyAnswer === undefined) &&
        p.choice.choiceEnd === true && p.empty.choiceEnd === undefined && p.explainChoice.text === "설명",
      show(p),
    ));

    // ── 채널 출구(`deliverTurnReply`) — 표식 + 실제로 나갈 글 없음일 때만 던진다 ─────────────────────────
    const { deliverTurnReply, finishTurnOutput, EmptyAnswerError } = await import("../../core/entry/reply-command.js");
    const { getEventBus } = await import("../../core/eventbus.js");
    const bus = getEventBus();
    const deliver = async (o: R, replyText: string, msgExtra: R = {}): Promise<R> => {
      const r: R = { replies: [] as string[], suggest: 0, copies: 0 };
      const msg = { channel: "cli", threadKey: `regr:empty-answer:${Math.random()}`, reply: async (t: string) => { r.replies.push(t); }, ...msgExtra };
      try {
        r.fate = await finishTurnOutput({
          msg: msg as never, out: o as never, appended: "", bus,
          deliver: () => deliverTurnReply({ msg, out: o as never, replyText, bus, turnMarkable: () => true, fanOut: async () => { r.copies += 1; }, suggest: () => { r.suggest += 1; } }),
        });
      } catch (e) {
        r.err = e instanceof Error ? e.name : String(e);
        r.isEmptyAnswer = e instanceof EmptyAnswerError;
      }
      return r;
    };
    const d = {
      flagged: await deliver({ text: "", emptyAnswer: true }, ""),
      flaggedSpace: await deliver({ text: "  ", emptyAnswer: true }, "  \n"),
      flaggedHook: await deliver({ text: "", emptyAnswer: true }, "\n\n훅 안내"),
      unflagged: await deliver({ text: "" }, ""),
      omitted: await deliver({ text: "", emptyAnswer: true, reportOmitted: true }, "", { reportDefault: "omit" }),
      // 런타임 안내(«도구 없이 답했다»)뿐인 글은 답이 아니다 — 안내에 Stop 훅 글이 더 붙었으면 그 글은 나간다.
      noticeOnly: await deliver({ text: "안내문", runtimeNotice: "안내문", emptyAnswer: true }, "안내문"),
      noticeHook: await deliver({ text: "안내문", runtimeNotice: "안내문", emptyAnswer: true }, "안내문\n\n훅 안내"),
      noticeBody: await deliver({ text: "본문\n\n안내문", runtimeNotice: "안내문" }, "본문\n\n안내문"),
      // 합성 턴(작업 점검·완료 재주입·대화 안 스케줄)은 사람 요청이 아니다 — 침묵은 종전대로 조용히 끝난다.
      synthetic: await deliver({ text: "", emptyAnswer: true }, "", { synthetic: true, turnOrigin: "worker-checkin" }),
      syntheticSpace: await deliver({ text: "  ", emptyAnswer: true }, "  ", { synthetic: true, turnOrigin: "worker-completion" }),
      // 끼워넣기 잔여 재주입 — `synthetic` 이지만 사람이 보낸 말이다(사람 턴에서 넘어온 것 · 합성 턴 도중 끼워넣어 넘어온 것).
      reinject: await deliver({ text: "  ", emptyAnswer: true }, "  ", { synthetic: true }),
      reinjectInbound: await deliver({ text: "", emptyAnswer: true }, "", { synthetic: true, turnOrigin: "inbound" }),
      reinjectInSynthetic: await deliver({ text: "", emptyAnswer: true }, "", { synthetic: true, turnOrigin: "worker-completion", waiterReach: { channel: "cli" } }),
      // Stop 훅이 런타임 안내와 같은 문장을 다시 냈다 — 그건 훅의 글이라 나간다(안내는 붙인 한 곳만 뺀다).
      noticeEchoHook: await deliver({ text: "안내문", runtimeNotice: "안내문", emptyAnswer: true }, "안내문\n\n안내문"),
    };
    out.push(assert(
      "★출구: 사람이 끼워넣은 말이 새 턴이 된 재주입(`synthetic`)은 사람 턴이다 — 빈 답이면 실패(출처 없음 · inbound · 합성 턴 도중 끼워넣기 모두)",
      [d.reinject, d.reinjectInbound, d.reinjectInSynthetic].every((x) => x.isEmptyAnswer === true && x.fate === undefined && x.replies.length === 0),
      show({ reinject: d.reinject, reinjectInbound: d.reinjectInbound, reinjectInSynthetic: d.reinjectInSynthetic }),
    ));
    out.push(assert(
      "★출구: Stop 훅이 런타임 안내와 같은 문장을 낸 글은 지우지 않는다(전달 1)",
      d.noticeEchoHook.err === undefined && d.noticeEchoHook.fate === "delivered" && d.noticeEchoHook.replies.length === 1,
      show(d.noticeEchoHook),
    ));
    out.push(assert(
      "★출구: 런타임 안내뿐인 빈 답도 실패다(안내만 «전달됨» 으로 나가지 않는다) · 안내 + Stop 훅 글·본문 + 안내는 그대로 전달",
      d.noticeOnly.isEmptyAnswer === true && d.noticeOnly.replies.length === 0 && d.noticeOnly.copies === 0 &&
        d.noticeHook.err === undefined && d.noticeHook.fate === "delivered" && d.noticeHook.replies.length === 1 && d.noticeHook.replies[0].includes("훅 안내") &&
        d.noticeBody.err === undefined && d.noticeBody.fate === "delivered" && d.noticeBody.replies.length === 1 && d.noticeBody.replies[0].includes("본문"),
      show({ noticeOnly: d.noticeOnly, noticeHook: d.noticeHook, noticeBody: d.noticeBody }),
    ));
    out.push(assert(
      "★출구: 합성 턴(사람 요청 아님)의 빈 글·공백은 종전 그대로 — 실패 안내 0 · 채널 답 0 · «전달됨»",
      [d.synthetic, d.syntheticSpace].every((x) => x.err === undefined && x.fate === "delivered" && x.replies.length === 0 && x.copies === 0),
      show({ synthetic: d.synthetic, syntheticSpace: d.syntheticSpace }),
    ));
    out.push(assert(
      "★출구: 표식 + 나갈 글 없음 → `EmptyAnswerError`(채널 답·사본·제안 0, «전달됨» 아님) · 표식이 있어도 덧붙은 글이 있으면 그 글을 보낸다 · 표식 없는 빈 글은 종전대로 조용히 «전달됨» · 보고 생략 턴은 «생략» 이 먼저",
      d.flagged.isEmptyAnswer === true && d.flagged.fate === undefined && d.flagged.replies.length === 0 && d.flagged.suggest === 0 && d.flagged.copies === 0 &&
        d.flaggedSpace.isEmptyAnswer === true && d.flaggedSpace.replies.length === 0 &&
        d.flaggedHook.err === undefined && d.flaggedHook.fate === "delivered" && d.flaggedHook.replies.length === 1 && d.flaggedHook.replies[0].includes("훅 안내") &&
        d.unflagged.err === undefined && d.unflagged.fate === "delivered" && d.unflagged.replies.length === 0 && d.unflagged.suggest === 1 &&
        d.omitted.err === undefined && d.omitted.fate === "omitted" && d.omitted.replies.length === 0,
      show(d),
    ));

    // ── 두 어댑터 실제 경로 — 모델 경계 → 어댑터 → 퍼사드 → route → 진입점 try/catch 원문 → 채널 대역 ───────────────
    for (const adapter of ["openai", "claude"] as const) {
      const child = await spawnWithin(180_000, `empty-answer-${adapter}`, ["--import", "tsx", path.join(HERE, "_empty-answer-child.ts"), adapter], {
        stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TIGUCLAW_REGRESSION_NO_LIVE_MODEL: "1" },
      });
      const line = child.out.trim().split("\n").filter((l) => l.startsWith('{"rows"')).pop();
      if (line === undefined) {
        out.push(assert(`자식(${adapter})이 결과를 낸다`, false, child.timedOut ? "timeout" : child.err.slice(-900)));
        continue;
      }
      if (child.timedOut || child.code !== 0) {
        out.push(assert(`자식(${adapter})이 정상 종료한다`, false, `timedOut=${child.timedOut} code=${child.code} signal=${child.signal} ${child.err.slice(-900)}`));
        continue;
      }
      const res = JSON.parse(line) as { rows: R[]; direct: R; fallback: R; after: R; notice: string };
      for (const channel of ["http-bridge", "telegram"] as const) {
        const row = (n: string): R => res.rows.find((r) => r.channel === channel && r.scene === n) ?? { missing: n };
        const blank = ["plainEmpty", "plainSpace", "plainTag", "reinjectSpace"].map(row);
        const reinj = row("reinjectSpace");
        out.push(assert(
          `★[${adapter}·${channel}] 글 없음·공백뿐·제안 태그뿐: 실패 안내 정확히 1회(채널 답 turnFailed · 송신 이벤트 · 사본 각 1, 같은 문구) · 제안 0 · 실패 훅 1`,
          blank.every((r) => r.err === undefined && r.replies?.length === 1 && r.replies[0].failed === true && r.replies[0].text === res.notice &&
            r.outEvents?.length === 1 && r.outEvents[0] === res.notice && r.copies?.length === 1 && r.copies[0] === res.notice &&
            r.suggestCalls === 0 && r.stopFailureHooks === 1 && r.failureLogged === 1) && res.notice.trim() !== "" && !res.notice.includes("srv."),
          show(blank),
        ));
        out.push(assert(
          `[${adapter}·${channel}] 재주입 장면은 제품 함수가 만든 \`synthetic\` 메시지다(사람 말의 복사본)`,
          reinj.synthetic === true,
          show({ synthetic: reinj.synthetic }),
        ));
        out.push(assert(
          `★[${adapter}·${channel}] 그 턴의 진입점 판정은 ok 가 아니다 · 모델 호출 1(후보 둘 — 다음 후보·재호출 0) · turn_error 0 · turn_done 1`,
          blank.every((r) => r.markKind === "model" && r.modelCalls === 1 && r.turnError === 0 && r.turnDone === 1),
          show(blank.map((r) => ({ scene: r.scene, markKind: r.markKind, modelCalls: r.modelCalls, turnError: r.turnError, turnDone: r.turnDone }))),
        ));
        out.push(assert(
          `★[${adapter}·${channel}] 빈 답은 대화 기록에 남지 않는다 — 기록 행·세션 연결·색인 0 · 화면 기록에 빈 비서 글 0(실패 안내 행만)`,
          blank.every((r) => r.transcriptsAdded === 0 && r.threadSaved === 0 && r.indexed === 0 && r.chatLog?.length === 1 && r.chatLog[0] === res.notice),
          show(blank.map((r) => ({ scene: r.scene, transcriptsAdded: r.transcriptsAdded, threadSaved: r.threadSaved, indexed: r.indexed, chatLog: r.chatLog }))),
        ));
        const normal = row("normal"), opt = row("optEmpty"), work = row("workEmpty"), hook = row("hookEmpty"), omit = row("omitEmpty");
        const quiet = (r: R): boolean => r.err === undefined && r.markKind === "ok" && r.replies?.length === 0 && r.copies?.length === 0 && r.stopFailureHooks === 0 && r.failureLogged === 0 && r.turnDone === 1;
        out.push(assert(
          `[${adapter}·${channel}] 대조 — 정상 본문은 그대로 1건(실패 표식 없음 · ok · 저장) · 제안 발사 1`,
          normal.err === undefined && normal.markKind === "ok" && normal.replies?.length === 1 && normal.replies[0].text === "정상" && normal.replies[0].failed === false &&
            normal.outEvents?.length === 1 && normal.copies?.length === 1 && normal.suggestCalls === 1 && normal.threadSaved === 1 && normal.stopFailureHooks === 0 && normal.modelCalls === 1,
          show(normal),
        ));
        out.push(assert(
          `★[${adapter}·${channel}] 종전 그대로 — 선택지만(카드 1 · 송신 0 · ok · 저장) · 작업 도구 뒤 무글(송신 0 · ok · 실패 안내 0)`,
          quiet(opt) && opt.renders === 1 && opt.outEvents?.length === 0 && opt.threadSaved === 1 && opt.suggestCalls === 1 &&
            quiet(work) && work.outEvents?.length === 0 && work.suggestCalls === 1,
          show({ opt, work }),
        ));
        out.push(assert(
          `★[${adapter}·${channel}] 종전 그대로 — Stop 훅이 글을 덧붙이면 그 글이 답(실패 안내 0 · ok) · 보고 기본 생략 턴은 «내부 처리»(채널 답 0 · 실패 안내 0 · ok)`,
          hook.err === undefined && hook.markKind === "ok" && hook.replies?.length === 1 && hook.replies[0].failed === false && hook.replies[0].text.includes("훅이 덧붙인 안내") && hook.stopFailureHooks === 0 &&
            omit.err === undefined && omit.markKind === "ok" && omit.replies?.length === 0 && omit.copies?.length === 0 && omit.stopFailureHooks === 0 &&
            omit.outEvents?.length === 1 && omit.outEvents[0] !== res.notice,
          show({ hook, omit }),
        ));
        const synth = row("synthEmpty");
        out.push(assert(
          `★[${adapter}·${channel}] 종전 그대로 — 합성 턴(작업 점검 등)의 침묵은 실패가 아니다(채널 답 0 · 실패 안내 0 · ok) · 빈 답 저장은 여전히 0`,
          quiet(synth) && synth.outEvents?.length === 0 && synth.threadSaved === 0 && synth.transcriptsAdded === 0,
          show(synth),
        ));
        if (adapter === "claude") {
          const att = row("attachEmpty");
          out.push(assert(
            `★[claude·${channel}] 종전 그대로 — 첨부만 보낸 턴(첨부 1 · 빈 글 송신 0 · ok · 실패 안내 0)`,
            quiet(att) && att.attachSent === 1 && att.outEvents?.length === 0,
            show(att),
          ));
        }
      }
      const dr = res.direct;
      out.push(assert(
        `★[${adapter}] 퍼사드는 빈 답을 던지지 않고 표식만 실어 한 번에 반환 — 명시 풀 + 기본 풀 체인에서도 모델 호출 1 · turn_done 1 · 저장 0`,
        ["plainEmpty", "plainSpace"].every((n) => dr[n]?.err === undefined && dr[n]?.modelCalls === 1 && dr[n]?.emptyAnswer === true && dr[n]?.turnDone === 1 && dr[n]?.threadSaved === 0),
        show(dr),
      ));
      const fb = res.fallback;
      if (adapter === "openai") out.push(assert(
        `★[${adapter}] 요청 풀을 못 써 기본 풀로 넘어간 턴이 공백만 내면 폴백 고지를 답으로 붙이지 않는다(빈 글과 같은 취급 — 표식 유지 · 모델 호출 1) · 본문이 있으면 고지는 그대로 붙는다`,
        fb.space?.err === undefined && fb.space?.emptyAnswer === true && fb.space?.text.trim() === "" && fb.space?.rejected === true && fb.space?.modelCalls === 1 &&
          fb.body?.err === undefined && fb.body?.emptyAnswer === false && fb.body?.text.startsWith("정상") && fb.body?.text.length > 10 && fb.body?.rejected === true,
        show(fb),
      ));
      out.push(assert(
        adapter === "openai"
          ? "★[openai] 공백뿐인 답으로 끝난 대화의 다음 요청 이력에 빈 비서 글 0(요청은 정상으로 나간다)"
          : "[claude] 공백뿐인 답으로 끝난 대화의 다음 턴이 정상으로 돈다(모델 호출 1)",
        res.after.err === undefined && res.after.modelCalls === 1 && (adapter !== "openai" || (res.after.inputItems >= 1 && res.after.blankAssistantMsgs === 0)),
        show(res.after),
      ));
    }
    return out;
  },
};
