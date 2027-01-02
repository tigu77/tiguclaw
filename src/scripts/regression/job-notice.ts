/**
 * 회귀: **작업자가 소환자만 풀 수 있는 것을 `notify_owner` 로 한 줄 알리고 계속 일한다** (2026-10-25,
 * [설계](../../../docs/decisions/2026-10-23-notify-owner-design.md) §14 · notice_id·작업당 최대 3회·비차단 배달.
 * 2026-11-10 결정: 업무상 글자 수 제한 없이 필요한 상황·개입을 전달한다).
 *
 * 사고(10-23 운영 인스턴스 실사례): 매니저가 «스튜디오 플레이어가 잠금을 쥐고 있다» 는 걸 **알고 있었는데** 알릴 통로가 없어
 * 2시간 20분을 기다렸다. 이 검사가 지키는 것(§14 번호):
 *  ① 소환자=세션 → 합성 턴 1 · 도구는 메인 턴을 기다리지 않는다 ② 소환자=도는 매니저 → 지시 채널 1(점검 시계 안 민다)
 *  ③ 합류가 즉시 꺼낸다 ③b 남의 합류는 안 깨운다 ③c·③d 중단된 합류는 꺼내지 않고 남은 알림은 정확히 1곳으로 ③e 세션 합류 선점
 *  ④ 소환자가 끝났으면 위로 ④b·④c 막 끝나는 창 ⑤ 중복·상한·길이 ⑥ 노출 ⑧ 답 잇기 ⑨ 진행 알림 ⑩ 카드 ⑫ 거두기 문구 ⑬ 기록
 *  ⑭ 비전달 상승 · 18-5 셸 대기 깨움 · 18-8 타임라인 다섯 갈래.
 *
 * ①~⑤·⑧~⑭ 의 배달은 **코어 `notifyOwner()` 직접 호출**(도구 핸들러 본문과 같은 호출)로 잰다 — 2026-10-29 보류 때 바꿨고 2026-11-01 해제 뒤에도 둔다
 *  ([보류 설계](../../../docs/decisions/2026-10-29-notify-owner-release-hold.md) R5). 노출·등록은 ⑥ 이 어댑터 요청 경계로 따로 잰다.
 *
 * 등급: 동작 검사(실제 도구·채널·러너·완료 출구·셸 대기·진행 틱·미니 DOM, 모델 호출 0 · 외부 송신 0). 전역 핸들러를 거므로 자식 프로세스 둘.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, i18nForContext, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootDashboard, jsonResponse, makeClock } from "./_mini-dom.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;

const runChild = async (file: string, label: string): Promise<{ d?: R; err?: string; out: string }> => {
  const r = await spawnWithin(120_000, label, ["--import", "tsx", path.join(HERE, file)], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
  const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  if (r.timedOut || line === undefined) return { err: r.timedOut ? "timeout" : r.err.slice(-800), out: r.out };
  return { d: JSON.parse(line) as R, out: r.out };
};

export const check: RegressionCheck = {
  name: "job-notice",
  guards:
    "작업자가 소환자만 풀 수 있는 막힘을 알고도 알릴 통로가 없어 몇 시간 기다리던 것(10-23 · 2시간 20분) — 그걸 열면서 생길 것: 차단(메인 턴을 기다림)·중복 배달·남발·합류를 못 깨움·중단된 합류가 가로챔·끝나는 소환자에서 조용한 유실·무관한 지시를 답으로 오인",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const [a, b] = await Promise.all([runChild("_job-notice-child.ts", "job-notice"), runChild("_job-notice-timeout-child.ts", "job-notice-timeout")]);
    // 어댑터가 **실제 모델 요청**에 싣는가 — 세 어댑터 × (키 없음: 매니저·서브 → 켬: 매니저·메인·매니저·서브 → 끔: 매니저·서브), 어댑터마다 **한 프로세스**에서
    //  순서대로·재시작 없이(자식 주석). 처음엔 설정 키가 없다 = 제품 기본(꺼짐 — 2026-11-02).
    const adapterRuns: Record<string, unknown> = {};
    for (const ad of ["claude", "codex", "openai"]) {
      const r = await spawnWithin(90_000, `job-notice-${ad}`, ["--import", "tsx", path.join(HERE, "_job-notice-adapters-child.ts"), ad, "worker,sub,on,worker,main,worker,sub,off,worker,sub"], {
        stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TIGUCLAW_REGRESSION_NO_LIVE_MODEL: "1" },
      });
      const line = r.out.trim().split("\n").filter((l) => l.startsWith("[")).pop();
      adapterRuns[ad] = line === undefined ? { err: r.timedOut ? "timeout" : r.err.slice(-300) } : JSON.parse(line);
    }
    if (a.d === undefined) return [assert("자식(job-notice)이 결과를 낸다", false, a.err)];
    if (b.d === undefined) return [assert("자식(job-notice-timeout)이 결과를 낸다", false, b.err)];
    const d = a.d, t = b.d;
    const show = (v: unknown): string => JSON.stringify(v).slice(0, 500);
    const out: Assertion[] = [];

    // 합류 시나리오의 전제 — 알림 전에 합류 등록이 실제로 확인됐다(안 되면 아래 ③ 계열 단언은 전제가 무너진 것이다).
    const jr = d.joinRegistered as R;
    out.push(assert(
      "③ 전제 — 다섯 합류 시나리오 모두 합류 등록을 확인한 뒤 알렸다",
      ["join", "otherJoin", "abortMgr", "abortSession", "sessionJoin"].every((k) => jr?.[k] === true),
      show(jr),
    ));

    // ① ② ③ — 배달 갈래
    const s = d.session as R;
    out.push(assert(
      "① 소환자=세션 — 합성 턴 1 · synthetic · worker-notice · 본문에 원문·job_id·notice_id · ★영원히 안 끝나는 메인 핸들러로도 도구가 즉시 반환 · 차례가 오면 꺼낸다(모델 턴 진행)",
      s.turns === 1 && s.synthetic === true && s.origin === "worker-notice" && s.hasText && s.hasIds && s.ms < 500 &&
        String(s.ret).includes("대화의 비서에게") && String(s.ret).includes("개입이 필요한 부분은 보류") && String(s.ret).includes("독립 작업만") && s.took === "(없음)" && s.inboxAfter === 0 &&
        show(s.events) === show(["sent", "taken/turn"]),
      show(s),
    ));
    const m = d.manager as R;
    out.push(assert(
      "② 소환자=도는 매니저 — 지시 채널 1 · 작업 쪽 글 + noticeOf · 답 안내 · ★점검 시계(stallReports·앵커) 안 민다 · 메인 턴 0 · 관측에 noticeOf(보낸 쪽 label)",
      m.got === 1 && m.source === "job" && m.noticeOf?.noticeId === "n1" && m.hasAnswerHow && m.stall === 1 && m.anchorKept && m.turns === 0 &&
        show(m.events) === show(["sent", "taken/steer"]) && m.steerEv?.[0]?.noticeOf?.label === "조사" && m.steerEv?.[0]?.source === "job",
      show(m),
    ));
    const j = d.join as R;
    out.push(assert(
      "③ ★합류 중인 소환자 매니저 — 1초 안에 돌아오고 맨 위 «📣» · 다른 id 는 기다리지 않고 지금 상태 · 스티어 0 · 메인 0",
      j.ms < 1000 && j.top && j.hasId && j.c2Running && j.steer === 0 && j.turns === 0 && show(j.events) === show(["sent", "taken/join"]),
      show(j),
    ));
    const oj = d.otherJoin as R;
    out.push(assert(
      "③b 남의 합류(같은 대화의 다른 매니저가 그 자식을 합류) — 알림은 받을 스레드(P 스티어)로 정확히 1 · Q 는 안 깨어남(시한까지) · Q 반환에 알림 없음",
      oj.toP === 1 && oj.toQ === 0 && oj.qNotice === false && oj.ms >= 1100 && oj.turns === 0,
      show(oj),
    ));
    const ja = d.joinAbort as R;
    out.push(assert(
      "③c·③d ★중단된 합류(신호가 선 순간 알림 도착)는 꺼내지 않는다 — 매니저: 즉시 «취소됨» · 스티어로 정확히 1(재배달) · 수신함 0 / 세션: 줄 선 합성 턴이 꺼냄 1",
      ja.mgr.cancelled && ja.mgr.joinTook === false && ja.mgr.ms < 1000 && ja.mgr.steer === 1 && ja.mgr.inbox === 0 && ja.mgr.turns === 0 &&
        show(ja.mgr.events) === show(["sent", "taken/steer*"]) &&
        ja.session.joinTook === false && ja.session.turns === 1 && show(ja.session.took) === show(["(none)"]) && show(ja.session.events) === show(["sent", "taken/turn"]),
      show(ja),
    ));
    const sj = d.sessionJoin as R;
    out.push(assert(
      "③e 세션 턴이 합류 중 — 합류가 꺼내고(1초 안·«📣») 줄 선 합성 턴은 `beforeTurn` 사유로 건너뜀(모델 호출 0) · 기록 skipped",
      sj.ms < 1000 && sj.top && sj.turns === 1 && typeof sj.skip === "string" && sj.skip.length > 0 && show(sj.events) === show(["sent", "taken/join", "skipped/turn"]),
      show(sj),
    ));
    const pd = d.parentDone as R;
    out.push(assert("④ 소환자 매니저가 이미 끝남 — 기록만으로 두지 않고 소유 세션 합성 턴 1 · 본문에 «'<부모>' 는 이미 끝나»", pd.turns === 1 && pd.threadKey === "dashboard:regr-notice-s" && pd.note, show(pd)));
    out.push(assert(
      "⑭ 비전달 상승 — 도는 부모에 지시 채널이 없으면(absent) 그 자리에서 소유 세션으로 1 · 반환 «대화의 비서에게»",
      show(d.absentUp.steer) === show(["absent"]) && d.absentUp.turns === 1 && String(d.absentUp.ret).includes("대화의 비서에게"),
      show(d.absentUp),
    ));

    // ④b·④c — 막 끝나는 창
    const fw = d.failWindow as R;
    out.push(assert(
      "④b-1 ★(가) 본 턴 실패 — 러너 finally 가 못 읽은 알림을 회수 → 실패 마킹 직후 세션 수신함 1 · 알림 턴 1(재배달) · 자식이 이미 끝났으면 0",
      fw.live.pStatus === "failed" && fw.live.inbox === 1 && fw.live.noticeTurns === 1 && fw.live.took[0] === null && fw.live.note &&
        show(fw.live.events) === show(["sent", "taken/steer", "taken/turn*"]) &&
        fw.childEnded.inbox === 0 && fw.childEnded.noticeTurns === 0,
      show(fw),
    ));
    out.push(assert(
      "④b-2 대조군 — 거두기 대기 중 알림은 거두기 턴이 소비(«〔작업자 알림〕») · 재배달 0",
      t.control?.consumed === true && t.control?.noticeTurns === 0 && t.control?.inbox === 0,
      show(t.control),
    ));
    out.push(assert(
      "④b-2 ★(다) 거두기 대기 중 시한 — abort 와 러너 finally 사이에 든 알림이 **끝나지 않는 완료 턴**(실제 줄)에서도 수신함 1 · 줄 순서 «완료 → 알림»",
      t.window?.pStatus === "done" && t.window?.cStatus === "running" && t.window?.inbox === 1 && show(t.window?.order) === show(["worker-completion", "worker-notice"]),
      show(t.window),
    ));
    out.push(assert(
      "④c ★완료 턴이 그 자식을 합류하면 그 합류가 즉시 꺼낸다(≤1초·«📣») · 뒤의 알림 턴은 `beforeTurn` 사유로 건너뜀",
      t.joinTakes?.join?.top === true && t.joinTakes?.join?.ms < 1000 &&
        show(t.joinTakes?.ran) === show([{ origin: "worker-completion", skipped: false }, { origin: "worker-notice", skipped: true }]) && t.joinTakes?.inbox === 0,
      show(t.joinTakes),
    ));

    // ⑤ ⑥
    const l = d.limits as R;
    out.push(assert(
      "⑤ 중복·횟수 상한·비공백 — 중복 배달 0·상한 미소모 · 다른 글 4번째는 cap · 빈 글 거절 · 300/301자 및 긴 이모지 본문 손실 없는 전달",
      l.turns === 3 && l.notices === 3 && String(l.a2).startsWith("이미") && String(l.d).includes("상한") && show(l.events) === show(["sent", "duplicate", "sent", "sent", "cap"]) &&
        String(l.ok300).startsWith("알림 n1") && String(l.ok301).startsWith("알림 n2") && String(l.empty).startsWith("빈 알림") && show(l.lenEvents) === show(["sent", "sent", "rejected"]) &&
        String(l.long).startsWith("알림 n1") && l.longChars > 8192 && l.longKept && l.longDelivered,
      show(l),
    ));
    const rv = d.revived as R;
    const AGAIN = (id: string): string => `앞서 답한 ${id} 과 같은 내용이 다시 왔습니다`;
    out.push(assert(
      "⑤b ★답한 뒤 되살아난 같은 글은 소환자에게 새 신호로 간다 — 새 턴이 실제로 돌고 «앞서 답한 n1» 을 밝힌다",
      String(rv.again).startsWith("알림 n2") && rv.secondRuns === true && String(rv.secondText).includes("notice_id n2") && String(rv.secondText).includes(AGAIN("n1")) &&
        show(rv.repeatOf) === show([null, "n1", "n2"]),
      show({ again: rv.again, second: rv.secondText, repeatOf: rv.repeatOf }),
    ));
    out.push(assert(
      "⑤b 답이 없는 동안은 배달 0 — 폴링 · notice_id 없는 지시 · 안 닿은 답 · 재신호 뒤 다시 미답 모두 «답 없음» 중복",
      rv.beforeAnswer === 1 && [rv.poll, rv.unlinked, rv.poll2, rv.undelivered].every((x: string) => x.startsWith("이미") && x.includes("답 없음")) && !String(rv.firstTurn).includes("앞서 답한"),
      show({ beforeAnswer: rv.beforeAnswer, poll: rv.poll, unlinked: rv.unlinked, poll2: rv.poll2, undelivered: rv.undelivered }),
    ));
    out.push(assert(
      "⑤b 재신호도 작업당 상한 3 안 — 네 번째는 cap · 턴 3",
      String(rv.third).startsWith("알림 n3") && String(rv.fourth).includes("상한") && rv.turns === 3 &&
        show((rv.events as string[]).filter((x) => !x.startsWith("taken") && x !== "answered")) === show(["sent", "duplicate", "duplicate", "sent", "duplicate", "sent", "cap"]),
      show({ third: rv.third, fourth: rv.fourth, turns: rv.turns, events: rv.events }),
    ));
    out.push(assert(
      "⑤b 도는 매니저 지시 채널과 합류 반환에도 같은 사실 — 첫 알림엔 없다",
      (rv.mgrAgain as string[]).length === 1 && rv.mgrAgain[0].includes(AGAIN("n1")) && !String(rv.mgrFirst).includes("앞서 답한") &&
        String(rv.join).startsWith("📣") && String(rv.join).includes(AGAIN("n2")) && d.joinRegistered?.revived === true,
      show({ mgrAgain: rv.mgrAgain, join: rv.join }),
    ));
    out.push(assert(
      "⑤b 다른 알림이 사이에 끼어도(A→B→A) — 답한 A 는 n1 을 이어 n3 으로 가고, 미답 A 는 중복이라 상한을 안 쓴다",
      String(rv.mixed.answered.ret).startsWith("알림 n3") && rv.mixed.answered.turns === 3 && show(rv.mixed.answered.repeatOf) === show([null, null, "n1"]) &&
        String(rv.mixed.open.ret).includes("(n1)") && String(rv.mixed.open.ret).includes("답 없음") && rv.mixed.open.turns === 2 && show(rv.mixed.open.repeatOf) === show([null, null]),
      show(rv.mixed),
    ));
    const fr = (d.failWindow as R).revived as R;
    out.push(assert(
      "⑤b ★매니저가 재신호를 못 읽고 끝나면 소유 세션 재배달에도 앞 알림 id 가 남는다 — 각 한 번만 꺼내고 알림 수(상한)는 그대로 2",
      fr.pStatus === "failed" && fr.noticeTurns === 2 && show(fr.took) === show([null, null]) && fr.inboxAfter === 0 && fr.count === 2 &&
        !fr.texts[0].includes("앞서 답한") && fr.texts[1].includes("notice_id n2") && fr.texts[1].includes(AGAIN("n1")),
      show(fr),
    ));
    const e = d.exposure as R;
    // ★소스 문자열이 아니라 **모델 경계에서 본 실제 요청**으로(독립 변이 사냥 구멍 1: 등록 줄을 끄는 변이가 문자열 검사를 통과했다) +
    //  양성 대조(그 턴이 실제로 매니저/메인으로 조립됐나 — 메인 턴의 «없음» 이 관측 실패로 공허하게 통과하지 않게).
    const runsOf = (n: string): R[] => (Array.isArray(adapterRuns[n]) ? adapterRuns[n] : []) as R[];
    const adapters = ["claude", "codex", "openai"].map((n) => {
      const [w0, s0, w, m, w2, s1, w3, s2] = runsOf(n);
      const ok = (t: R | undefined, role: string, on: boolean, has: boolean): boolean =>
        t?.on === on && t?.has === has && t?.role === role && t?.calls >= 1 && t?.err === undefined &&
        t?.contract?.old === 0 && t?.contract?.current === (has ? 1 : 0);
      return [n,
        ok(w0, "manager", false, false) && ok(s0, "sub", false, false) &&
        ok(w, "manager", true, true) && ok(m, "main", true, false) && ok(w2, "manager", true, true) && ok(s1, "sub", true, true) &&
        ok(w3, "manager", false, false) && ok(s2, "sub", false, false)] as const;
    });
    out.push(assert(
      "⑥ 노출 — 메인·엔드포인트 턴엔 없다 · 실행 중인 매니저·서브 턴엔 있다(도구 하나, 설명 = 내보낸 정본) · 끝난 잡엔 없다 · 설명 600자 이내 · ★세 어댑터의 실제 모델 요청: ★★설정 키 없음(기본 꺼짐)이면 매니저·서브 턴에 없다 → 켜면 재시작 없이 매니저·서브에 싣고 메인엔 안 싣는다 → 다시 끄면 없다(한 프로세스 · 모두 모델까지 간다 · 양성 대조: 매니저=agents/spawn_agent · 메인=workers · 서브=둘 다 없음) · steer_worker(메인·매니저 둘 다) 에 notice_id",
      e.main && e.endpoint && e.manager && e.sub && e.ended && e.descIsExport && e.descLen > 0 && e.descLen <= 600 && e.mainSteerHasNoticeId && e.mgrSteerHasNoticeId && adapters.every(([, ok]) => ok),
      show({ e, adapters, adapterRuns: Object.fromEntries(["claude", "codex", "openai"].map((n) => [n, runsOf(n).map((t) => ({ which: t.which, has: t.has, role: t.role, calls: t.calls, err: t.err }))])) }),
    ));
    const actualContracts = ["claude", "codex", "openai"].flatMap((n) => runsOf(n).filter((t) => t.has).map((t) => ({ adapter: n, which: t.which, ...t.contract })));
    const validSchema = (schema: R | undefined): boolean => {
      const props = schema?.properties as R | undefined;
      return schema?.type === "object" && show(Object.keys(props ?? {}).sort()) === show(["intervention", "situation"]) &&
        show([...(schema.required ?? [])].sort()) === show(["intervention", "situation"]) &&
        ["situation", "intervention"].every((key) => props?.[key]?.type === "string" && props[key].minLength === 1 && props[key].pattern === "\\S" && props[key].maxLength === undefined);
    };
    out.push(assert(
      "⑥ 실제 모델 요청 계약 — 세 어댑터 모두 신이름 정확히 1·구이름0, situation/intervention만 필수 비공백 문자열, message 별칭0, 설명 정본 동일",
      actualContracts.length === 9 && actualContracts.every((c) => c.current === 1 && c.old === 0 && c.descriptionMatches === true && validSchema(c.schema) && !/300자|1,?000자|자 이내/.test(String(c.description)) &&
        ["상위 결정·조치", "중대 사고·위험한 오정보", "답을 받기 전에는 한 번만", "되살아나면 다시 보내세요", "유효한 승인 안에서 스스로 해결", "진행·완료·단순 준수 신고", "개입이 필요한 부분은 보류", "독립 작업만", "반복 조회하거나 별도 대기층을 만들지"].every((part) => String(c.description).includes(part))),
      actualContracts,
    ));
    const ih = d.interventionHandler as R;
    out.push(assert(
      "⑥b 실제 handler 입구 — 구 message/누락/공백/비문자 거절·기록/턴0, schema도 거절·두 필드 정상값 통과",
      show(ih.names) === show(["request_owner_intervention"]) && ih.schemaValid === true &&
        ih.schemaInvalid?.length === 9 && ih.schemaInvalid.every((x: unknown) => x === true) &&
        ih.invalid?.length === 9 && ih.invalid.every((r: R) => r.isError === true && String(r.text).includes("비공백")) &&
        ih.afterInvalid?.notices === 0 && ih.afterInvalid?.turns === 0,
      ih,
    ));
    out.push(assert(
      "⑥b 실제 MCP→신규 handler→코어→세션 전달: 300자 초과 본문 무손실·공백 중복·3회·등록 뒤 설정 끄기",
      ih.schemaLong && validSchema(ih.bridgeSchema) && String(ih.okLong).startsWith("알림 n1") && ih.chars > 3000 && ih.kept && ih.eventKept && ih.delivered && String(ih.duplicate).startsWith("이미") &&
        ih.count === 3 && String(ih.cap).includes("상한") && String(ih.disabled).includes("꺼져") && ih.disabledFactory === true &&
        show(ih.events) === show(["sent", "duplicate", "sent", "sent", "cap", "rejected"]),
      ih,
    ));
    out.push(assert(
      "⑥b 성공뿐 아니라 중복·거절·상한·꺼짐도 개입 부분 보류/독립일만 계속, 전체 막힘 종료와 반복조회/새대기층 금지 안내",
      ih.guidance?.length === 13 && ih.guidance.every((s: string) => s.includes("개입이 필요한 부분은 보류") && s.includes("독립 작업만") && s.includes("전체 작업이 막혔다면") && s.includes("반복 조회하거나 별도 대기층을 만들지")),
      ih.guidance,
    ));
    const flow = d.interventionFlow as R;
    out.push(assert(
      "⑥c 합성 흐름 fixture — 미답 동안 개입 부분 보류/독립 계산·running 유지, 실제 수신 한번소비 및 notice_id+delivered 뒤에만 답 확정·재개",
      flow.before?.blocked === 0 && flow.before?.independent === 6 && flow.before?.pending === true && flow.before?.running === "running" && flow.before?.independentRunning === "running" && flow.before?.turns === 1 &&
        flow.consumedOnce === true && flow.expected.length > 1000 && String(flow.received).includes(flow.expected) &&
        flow.delivered === true && flow.answered === true && flow.after?.blocked === 1 && flow.after?.independent === 6 && flow.independentRunning === "running",
      flow,
    ));
    out.push(assert(
      "⑥c 수신면 session/manager/join은 개입 부분 보류·독립일 안내, manager 상위도 신규 도구·단순 신고 제외, report_to_user 기존 정책 보존",
      [flow.sessionGuide, flow.managerGuide, flow.joinGuide].every((s: string) => s.includes("보류하고 독립 작업만")) &&
        String(flow.managerGuide).includes("request_owner_intervention(situation, intervention)") && String(flow.managerGuide).includes("단순 준수 신고에는 쓰지") &&
        String(flow.sessionGuide).includes("이 턴의 글은 기본적으로 사용자에게 가지 않습니다(내부 기록)") && String(flow.sessionGuide).includes("report_to_user 를 부르고 보고를 쓰세요"),
      flow,
    ));
    out.push(assert(
      "⑥c 사고 겹침 대조 — 하위→매니저는 사용자 전달 완료 아님·동일 수신자 중복과 필요한 상위전달 구분, 전달불가 긴급건은 신속 반환(즉시 보장 아님)·비긴급 최종기록",
      String(flow.managerGuide).includes("하위→당신 전달은 메인·사용자 전달 완료가 아닙니다") &&
        [flow.managerGuide, flow.joinGuide, j.text].every((s: string) => s.includes("답을 받기 전에는 같은 수신자에게 같은 내용을 반복하지 않되, 아직 알아야 할 상위에는 전달") && s.includes("당신도 작업자이고")) &&
        [...ih.guidance, String(flow.managerGuide), String(flow.joinGuide), String(j.text)].every((s: string) => s.includes("피해를 키우는 부분만 중단하고 결과로 신속히 반환") &&
          s.includes("즉시 전달 보장 아님") && s.includes("긴 독립 작업으로 보고를 미루지") && s.includes("즉시 개입이 필요 없으면 최종 결과")),
      { managerGuide: flow.managerGuide, returnGuidance: ih.guidance },
    ));
    // find_capabilities — 그 매니저 턴에 claude 어댑터가 **실제로 만든** 인스턴스(활성 이름 그대로)를 질의 없음·질의 두 번 부른다.
    //  보류 때 카탈로그 항목을 뺐다 — 서버 도구 설명에서 요약을 다시 만드는 경로(`coreOnlyHits`)가 실제로 이 도구를 활성으로 내는지.
    const fc = runsOf("claude").find((t) => t.which === "worker" && t.on === true)?.fc as R | undefined;
    const fcOff = runsOf("claude").find((t) => t.which === "worker" && t.on === false)?.fc as R | undefined;
    const activeLine = (x: unknown): string | undefined => String(x ?? "").split("\n").find((l) => l.startsWith("- **notify-owner**"));
    out.push(assert(
      "⑥ find_capabilities — 매니저 턴의 실제 인스턴스 · 질의 없음/«notify 소환자 알림 owner» 모두 «- **notify-owner**» 항목이 나오고 «이번 턴 비활성» 표시가 없다 · 오류 아님",
      fc !== undefined && fc.noneErr === false && fc.queryErr === false &&
        activeLine(fc.none) !== undefined && !activeLine(fc.none)!.includes("비활성") && activeLine(fc.query) !== undefined && !activeLine(fc.query)!.includes("비활성"),
      show(fc === undefined ? null : { noneErr: fc.noneErr, queryErr: fc.queryErr, noneLine: activeLine(fc.none), queryLine: activeLine(fc.query), queryHead: String(fc.query).slice(0, 300) }),
    ));
    out.push(assert(
      "⑥ find_capabilities — ★설정 꺼짐(키 없음)의 매니저 턴 실제 인스턴스엔 «- **notify-owner**» 항목 자체가 없다(꺼진 기능을 광고하지 않는다) · 오류 아님",
      fcOff !== undefined && fcOff.noneErr === false && fcOff.queryErr === false && activeLine(fcOff.none) === undefined && activeLine(fcOff.query) === undefined,
      show(fcOff === undefined ? null : { noneLine: activeLine(fcOff.none), queryLine: activeLine(fcOff.query), queryHead: String(fcOff.query).slice(0, 300) }),
    ));

    // ⑧ 답
    const an = d.answer as R;
    out.push(assert(
      "⑧ ★답은 명시로만 — 무관한 지시(id 없음)·틀린 id 는 미해결 그대로(틀리면 안내) · 맞는 id + delivered 만 답 확정(그 하나만) · 머리 «[알림 n2 에 대한 답]» · answered 발행 1",
      show(an.afterPlain) === show([false, false]) && String(an.wrong).includes("그런 알림이 없습니다") && show(an.states) === show([false, true]) &&
        String(an.head?.[2]).startsWith("[알림 n2 에 대한 답]") && an.answeredEv?.length === 1 && an.answeredEv[0].noticeId === "n2" && an.answeredEv[0].answeredAt === "number" &&
        String(an.right).includes("답으로 기록"),
      show({ afterPlain: an.afterPlain, wrong: an.wrong, states: an.states, head: an.head, ev: an.answeredEv }),
    ));
    out.push(assert(
      "⑧ ★유효한 id 인데 전달 실패(absent) → 미해결 유지 · worker.steered 에 시도(answersNoticeId·outcome) 만 · 매니저 도구(agents.steer_worker)로도 답 확정",
      an.failedState === true && String(an.failed).includes("미해결") && show(an.failedAttempt) === show([{ outcome: "absent", answersNoticeId: "n1" }]) &&
        an.mgrState === true && String(an.mgrAns).includes("답으로 기록") &&
        show(an.attempts?.map((x: R) => x.answersNoticeId)) === show([null, "n9", "n2"]),
      show({ failed: an.failed, failedAttempt: an.failedAttempt, mgr: an.mgrAns, attempts: an.attempts }),
    ));

    out.push(assert(
      "⑧ ★이미 끝난 작업에 답(대상 없음) — 메인·매니저 두 갈래 모두 no-target 시도에 answersNoticeId 가 남는다(어느 알림의 답이었나) · 답 확정 없음",
      show(an.late?.attempts) === show([{ answersNoticeId: "n1", from: false }, { answersNoticeId: "n1", from: true }]) && an.late?.unanswered === true,
      show(an.late),
    ));
    out.push(assert(
      "⑧ ★다른 대화의 작업을 이름으로 짚은 답(other-session) — 시도에 answersNoticeId 가 남는다 · 전달 0 · 답 확정 없음",
      show(an.otherSession?.attempts) === show([{ outcome: "other-session", answersNoticeId: "n1" }]) && an.otherSession?.delivered === 0 && an.otherSession?.unanswered === true,
      show(an.otherSession),
    ));

    // ⑨ 진행 알림
    const pr = d.progress as R;
    out.push(assert(
      "⑨ 진행 알림은 일반 요약을 계속 보내되 내부 알림 원문/막힘 줄을 자동 중계하지 않는다 — 첫/반복/무관 지시/실패 답/요약 중 답 모두 · 요약 프롬프트에도 없음",
      [pr.first, pr.second, pr.failed, pr.raced].every((xs) => xs?.length === 1 && String(xs[0]).startsWith("⏳") &&
        String(xs[0]).includes("요약: 진행 중") && !/⛔|미해결 막힘|답받을 막힘|실패한 답의 막힘|요약 중 답받는 막힘/.test(String(xs[0]))) && pr.inPrompt === false,
      show(pr),
    ));
    out.push(assert(
      "⑨ 내부 알림의 본문/배달/미답은 보존되고 실제 답만 확정한다 — 진행 보고가 answeredAt/progressShown을 위조하지 않는다",
      pr.internal === true && pr.racedAnswered === true &&
        show(pr.states) === show([{ text: "미해결 막힘", answered: false, shown: false }, { text: "답받을 막힘", answered: true, shown: false }]) &&
        show(pr.failedState) === show([{ text: "실패한 답의 막힘", answered: false, shown: false }]),
      show({ internal: pr.internal, racedAnswered: pr.racedAnswered, states: pr.states, failed: pr.failedState }),
    ));
    const pdx = d.progressDetail as R[];
    out.push(assert(
      "⑨ 상세 우회도 차단 — 요약기 미등록/실패/정상 × bare/MCP 이름표: 기계 본문과 모델 입력에 notify_owner 원문 없음 · 일반 진행/다른 도구 상세/오류 사실은 유지",
      pdx?.length === 15 && pdx.every((x) => x.delivered === true && x.sent.length === 1 && String(x.sent[0]).startsWith("⏳") &&
        !String(x.sent[0]).includes(x.text) && !String(x.sent[0]).includes("⛔") && !String(x.promptText).includes(x.text) &&
        /오류로 끝났습니다|ended in an error/.test(x.sent[0]) &&
        (x.mode === "summary" ? String(x.sent[0]).includes("일반 진행 요약 유지") && String(x.promptText).includes("path=notify_owner-contract.md") :
          String(x.sent[0]).includes("path=notify_owner-contract.md")) &&
        (x.mode === "none" ? x.promptText === "" : String(x.promptText).includes(x.label))),
      pdx,
    ));
    out.push(assert(
      "⑨ 상세 경계는 파생 보고만 변경 — 원본 이벤트와 recent 스냅샷(detail/오류/key/다른 도구) 불변 · 내부 원문/배달/미답 보존 · 자동 표시나 가짜 답 없음",
      pdx?.length === 15 && pdx.every((x) => x.detail === `message=${x.text}` && x.raw === x.detail &&
        x.recentUnchanged === true && x.recentDetail === x.detail && x.recentError === true && x.recentKey === "#11" && x.otherDetail === "path=notify_owner-contract.md" &&
        x.noticeText === x.text && x.unanswered === true && x.shown === false && x.internal === true),
      pdx?.map((x) => ({ label: x.label, mode: x.mode, raw: x.raw, recentDetail: x.recentDetail, recentUnchanged: x.recentUnchanged, text: x.noticeText, internal: x.internal, unanswered: x.unanswered, shown: x.shown })),
    ));

    // ⑫ 거두기 · 18-5 셸
    const h = d.harvest as R;
    out.push(assert(
      "⑫ 거두기 대기 중 알림 → 거두기 턴 입력에 «〔작업자 알림〕» 묶음(알림 머리) · «지시» 묶음엔 없다 · 순수 조립도 세 묶음을 가른다",
      h.rounds === 1 && h.hasBlock && h.noticeHead && h.inInstr === false && h.pureSplit && show(h.events) === show(["sent", "taken/steer"]),
      show(h),
    ));
    out.push(assert(
      "18-5 ★매니저의 셸 대기(BashOutput)가 자식 알림으로 **일찍 돌아온다** — 사유 «작업자 알림»(«새 지시» 아님) · 셸은 계속 실행 중",
      d.shell?.why === true && d.shell?.notInstr === true && d.shell?.running === true && d.shell?.ms < 3000,
      show(d.shell),
    ));

    // ⑩ 카드 · 18-8 타임라인 — 실제 발행 payload · 실제 목록 응답으로
    const dash = bootDashboard({ clock: makeClock(), i18n: i18nForContext, upTo: "tabs.js", allIds: true, fetch: async () => jsonResponse({}, 404) });
    const sentP = an.payloads?.sent as R;
    const ansP = an.payloads?.answered as R;
    const jid = String(sentP?.jobId ?? "");
    const lineOf = (id: string): R =>
      dash.run(`(() => { const e = jobCards.get(${JSON.stringify(id)}); return e ? { text: e.noticeEl.textContent, display: e.noticeEl.style.display, answered: e.noticeEl.classList.contains("answered"), status: e.status, inDetail: e.noticeEl.parentNode.classList.contains("bg-job-detail"), collapsed: !e.el.classList.contains("open"), reachable: e.el.classList.contains("has-detail") } : null; })()`) as never;
    dash.run(`handleWorkerEvent(${JSON.stringify({ jobId: jid, threadKey: "dashboard:regr-notice-s", kind: "worker", label: "답받을작업", status: "running" })}, "10:00")`);
    dash.run(`renderEvent(${JSON.stringify({ type: "worker.notice", ts: Date.now(), payload: sentP })})`);
    const afterSent = lineOf(jid);
    dash.run(`renderEvent(${JSON.stringify({ type: "worker.steered", ts: Date.now(), payload: { jobId: jid, label: "답받을작업", outcome: "absent", answersNoticeId: "n1", message: "x" } })})`);
    const afterFailedAnswer = lineOf(jid);
    dash.run(`renderEvent(${JSON.stringify({ type: "worker.notice", ts: Date.now(), payload: ansP })})`);
    const afterAnswered = lineOf(jid);
    const before = an.list?.before as R;
    const after = an.list?.after as R;
    dash.run(`handleWorkerEvent(${JSON.stringify({ ...before, jobId: "hyd-before" })}, "10:00")`);
    dash.run(`handleWorkerEvent(${JSON.stringify({ ...after, jobId: "hyd-after" })}, "10:00")`);
    const hydBefore = lineOf("hyd-before");
    const hydAfter = lineOf("hyd-after");
    out.push(assert(
      "⑩ ★카드 — 실제 sent payload → «막힘: …» · 잡 상태 불변 · 실패한 답 시도(worker.steered)만으로는 줄 불변 · 실제 answered payload → «막힘(답 받음)»",
      afterSent.display !== "none" && afterSent.text.includes("막힘: 첫 막힘") && afterSent.answered === false && afterSent.status === "running" &&
        afterFailedAnswer.text === afterSent.text && afterFailedAnswer.answered === false &&
        afterAnswered.text.includes("막힘(답 받음): 둘째 막힘") && afterAnswered.answered === true,
      show({ afterSent, afterFailedAnswer, afterAnswered }),
    ));
    out.push(assert(
      "⑩ ★새로고침 — 실제 목록 응답(`activity.notice`)으로 같은 줄(답 확정 전 «막힘» · 후 «답 받음»)",
      hydBefore.text.includes("막힘: 둘째 막힘") && hydBefore.answered === false && hydAfter.text.includes("막힘(답 받음): 둘째 막힘") && hydAfter.answered === true,
      show({ hydBefore, hydAfter, before: before?.activity, after: after?.activity }),
    ));
    const states = [afterSent, afterFailedAnswer, afterAnswered, hydBefore, hydAfter];
    out.push(assert(
      "⑩ 알림 상시 줄 제거 — 실시간 미답/실패한 답/답 전달 및 목록 복원 모두 기존 접이식 상세 안에 있고 기본 접힘 · 알림만 있어도 상세 접근 가능",
      states.every((x) => x.inDetail === true && x.collapsed === true && x.reachable === true),
      states,
    ));
    const toggles = dash.run(`(() => {
      const e = jobCards.get(${JSON.stringify(jid)}), open = () => e.el.classList.contains("open"), result = [];
      e.el.querySelector(".bg-job-top").click(); result.push(open());
      e.el.querySelector(".bg-job-top").click(); result.push(open());
      builtinHandlers.get("job.toggleDetail")({ targetId: ${JSON.stringify(jid)} }); result.push(open());
      builtinHandlers.get("job.toggleDetail")({ targetId: ${JSON.stringify(jid)} }); result.push(open());
      return { result, reply: e.stepsEl.textContent };
    })()`) as R;
    dash.run(`handleWorkerEvent(${JSON.stringify({ ...after, jobId: "hyd-done", status: "done", completedAt: Date.now() })}, "10:00")`);
    const hydDone = lineOf("hyd-done");
    out.push(assert(
      "⑩ 기존 헤더/메뉴 상세 열기·닫기 유지 · 답 시도 본문 타임라인 보존 · 완료 스냅샷에서도 알림은 접힌 상세에 보존(읽음/해결 상태 신설 없음)",
      show(toggles.result) === show([true, false, true, false]) && String(toggles.reply).includes("x") &&
        hydDone.status === "done" && hydDone.inDetail === true && hydDone.collapsed === true && hydDone.reachable === true && hydDone.answered === true && hydDone.text === hydAfter.text,
      { toggles, hydDone },
    ));
    const lastSteps: R[] = [];
    for (const label of ["notify_owner", "mcp__notify-owner__notify_owner", "request_owner_intervention", "mcp__notify-owner__request_owner_intervention"]) {
      const id = `activity-${label}`;
      const detail = "message=상세에서만 확인할 내부 알림";
      const activity = { type: "llm.activity", ts: Date.now(), payload: { jobId: id, threadKey: `worker:${id}`, kind: "tool", label, detail, seq: 1 } };
      dash.run(`renderEvent(${JSON.stringify(activity)})`);
      // 새로고침/재연결에서 같은 activity 재생도 같은 표시 경로를 탄다.
      dash.run(`renderEvent(${JSON.stringify(activity)})`);
      lastSteps.push({ label, ...(dash.run(`(() => { const e = jobCards.get(${JSON.stringify(id)}); return { last: e.lastStep, displayed: e.lastStepEl.textContent, timeline: e.stepsEl.textContent, count: e.stepCount }; })()`) as R) });
    }
    dash.run(`renderEvent(${JSON.stringify({ type: "llm.activity", ts: Date.now(), payload: { jobId: "activity-read", threadKey: "worker:activity-read", kind: "tool", label: "Read", detail: "path=notify_owner-contract.md", seq: 1 } })})`);
    const otherStep = dash.run(`jobCards.get("activity-read").lastStep`) as string;
    out.push(assert(
      "⑩ lastStep 우회도 차단 — 신·구 bare/MCP 도구 상세만 상시 표시 제외 · 원본 타임라인/재생 중복 방지/일반 활동과 다른 도구 상세 보존",
      lastSteps.length === 4 && lastSteps.every((x) => x.last === x.displayed && !x.last.includes("상세에서만") && x.last.includes(x.label) && x.timeline.includes("message=상세에서만 확인할 내부 알림") && x.count === 1) &&
        otherStep.includes("path=notify_owner-contract.md"),
      { lastSteps, otherStep },
    ));
    // ★같은 밀리초에 난 두 알림 — 옛 알림(n1)의 답 이벤트가 최신 미해결(n2)을 덮지 않는다(GPT R1 #2 재현 모양). 최신은 서버 순번.
    const seqBase = { jobId: "seq-job", label: "순번", kind: "worker", threadKey: "dashboard:regr-notice-s" };
    dash.run(`handleWorkerEvent(${JSON.stringify({ ...seqBase, status: "running" })}, "10:00")`);
    for (const p of [
      { ...seqBase, outcome: "sent", noticeId: "n1", text: "옛 막힘", at: 1000 },
      { ...seqBase, outcome: "sent", noticeId: "n2", text: "새 막힘", at: 1000 },
      { ...seqBase, outcome: "answered", noticeId: "n1", text: "옛 막힘", at: 1000, answeredAt: 2000 },
      { ...seqBase, outcome: "duplicate", noticeId: "n1", text: "옛 막힘", at: 1000 },
    ]) dash.run(`renderEvent(${JSON.stringify({ type: "worker.notice", ts: Date.now(), payload: p })})`);
    const seq = lineOf("seq-job");
    out.push(assert(
      "⑩ ★같은 시각의 두 알림 — 옛 알림의 답·중복 이벤트가 뒤늦게 와도 카드는 최신 미해결(n2) «막힘: 새 막힘»",
      seq.text.includes("막힘: 새 막힘") && seq.answered === false,
      show(seq),
    ));
    // 18-8 — 같은 이벤트의 다섯 갈래(알림 배달 · 답 지시 · 실패한 답 · 결과 · 반송)가 서로 다른 줄로 그려진다
    const all = (an.steeredAll ?? []) as R[];
    const pick = {
      notice: all.find((x) => x.noticeOf !== undefined),
      answer: all.find((x) => x.answersNoticeId === "n1" && x.outcome === "delivered" && x.fromJobId !== undefined),
      failedAnswer: all.find((x) => x.answersNoticeId === "n1" && x.outcome === "absent"),
      result: all.find((x) => x.source === "job" && x.noticeOf === undefined && x.returnedByJobId === undefined),
      returned: all.find((x) => x.returnedByJobId !== undefined),
    };
    const labels: Record<string, string> = {};
    for (const [k, p] of Object.entries(pick)) {
      if (p === undefined) { labels[k] = "(payload 없음)"; continue; }
      const id = `tl-${k}`;
      dash.run(`renderEvent(${JSON.stringify({ type: "worker.steered", ts: Date.now(), payload: { ...p, jobId: id } })})`);
      labels[k] = String(dash.run(`(() => { const e = jobCards.get(${JSON.stringify(id)}); const l = e && e.stepsEl.querySelector(".bg-steer"); return l ? l.textContent : "(줄 없음)"; })()`));
    }
    const vals = Object.values(labels);
    out.push(assert(
      "18-8 ★타임라인 — 실제 payload 다섯(알림 배달 · 답 지시 · 실패한 답 · 결과 · 반송)이 서로 다른 줄 · 알림은 «'<보낸 작업>' 의 알림»(답 지시를 알림으로 그리지 않는다)",
      new Set(vals).size === 5 && !vals.includes("(payload 없음)") && labels.notice === "'자식' 의 알림" && !labels.answer!.includes("알림") && !labels.failedAnswer!.includes("알림"),
      show(labels),
    ));

    // ⑬ 기록 — 경로마다의 결과 어휘가 위 단언에 흩어져 있다(sent·taken(route)·skipped·duplicate·cap·rejected·재배달*). 로그 1차 진단면:
    out.push(assert(
      "⑬ 로그만으로 판정 — «[job-notice] '<label>' (<kind>:<id>) n1 1/3 · target=… · …자» 줄이 남는다",
      /\[job-notice\] '잠금대기' \(worker:[^)]+\) n1 1\/3 · target=dashboard:regr-notice-s · /.test(a.out),
      (a.out.match(/\[job-notice\][^\n]*/) ?? [""])[0].slice(0, 160),
    ));

    // ⑮ 설정으로 끄기(2026-11-02 — 기본 꺼짐 · 설계 docs/decisions/2026-11-02-notify-owner-setting.md)
    const xoc = d.offCall as R, xom = d.offMidTurn as R, xoq = d.offQueued as R, xoj = d.offAfterJoin as R, xocp = d.offComplete as R;
    const xoh = d.offHarvest as R, xohf = d.offHarvestFail as R;
    out.push(
      assert(
        "⑮ⓐ ★꺼짐 — 매니저·서브 팩토리 없음 · 코어 호출은 «설정에서 꺼져 보내지 않았습니다» 만 즉시 돌려준다 · 기록·수신함·지시 채널·합성 턴 0 · 거절(disabled) 발행",
        xoc?.loaded === false && xoc.factoryMgr === true && xoc.factorySub === true && String(xoc.r1).includes("설정에서 꺼져 있어 보내지 않았습니다") &&
          String(xoc.r2).includes("설정에서 꺼져") && xoc.ms < 1_000 && xoc.recorded === 0 && xoc.inbox === 0 && xoc.steer === 0 && xoc.turns === 0 &&
          show(xoc.events) === show(["rejected:disabled", "rejected:disabled"]),
        show(xoc),
      ),
      assert(
        "⑮ⓒ ★켜진 채 만든 도구를 끈 뒤 부르면 코어가 거절한다(재시작 없이) — 기록·수신함·턴 0",
        xom?.built === true && String(xom.ret).includes("설정에서 꺼져") && xom.recorded === 0 && xom.inbox === 0 && xom.turns === 0 && show(xom.events) === show(["rejected:disabled"]),
        show(xom),
      ),
      assert(
        "⑮ⓓ ★켜짐 때 줄 선 세션 알림 턴은 끈 뒤 차례가 오면 **모델 없이 건너뛴다** · 수신함 비움 · 기록은 남는다(recorded · skipped/turn:disabled)",
        xoq?.queued?.turns === 1 && xoq.queued.inbox === 1 && String(xoq.skip).includes("설정에서 꺼져") && xoq.inboxAfter === 0 && xoq.kept === 1 && xoq.state === "recorded" &&
          show(xoq.events) === show(["sent", "skipped/turn:disabled"]),
        show(xoq),
      ),
      assert(
        "⑮ⓓ' 합류가 먼저 받은 알림은 끈 뒤 그 턴 차례에 기존 «이미 전달» 갈래로 건너뛰고 **taken/join·답 확정을 덮지 않는다** · 수신함 0",
        d.joinRegistered?.offJoinFirst === true && xoj?.joined === true && String(xoj.skip).includes("이미 다른 자리") && xoj.inbox === 0 &&
          xoj.before?.state === "taken" && xoj.before.route === "join" && xoj.before.answered === "number" &&
          xoj.after?.state === "taken" && xoj.after.route === "join" && xoj.after.same === true && !show(xoj.events).includes("disabled"),
        show(xoj),
      ),
      assert(
        "⑮ⓔ 꺼짐에서도 작업 완료 보고(완료 재주입 턴)는 그대로 간다",
        xocp?.got === true && xocp.status === "done",
        show(xocp),
      ),
      assert(
        "⑮ⓖ ★거두기 대기 — 켜짐 때 지시 채널에 들어간 알림이 끈 뒤 **거두기 턴을 열지 않는다**(결과 전 0회) · 자식 결과로 한 번 돌고 그 입력엔 알림 없음 · 매니저 정상 완료 · 재배달 0 · 기록(recorded) · 대조: 켜짐이면 알림으로 한 바퀴 더",
        xoh?.off?.beforeResult === 0 && xoh.off.rounds === 1 && xoh.off.resultInLast === true && xoh.off.noticeInInput === false && xoh.off.status === "done" &&
          xoh.off.noticeTurns === 0 && xoh.off.inbox === 0 && xoh.off.state === "recorded" && show(xoh.off.events).includes("skipped/steer:disabled") &&
          xoh.on?.beforeResult === 1 && xoh.on.rounds === 2 && xoh.on.noticeInInput === true && xoh.on.resultInLast === true && xoh.on.status === "done" && !show(xoh.on.events).includes("disabled"),
        show(xoh),
      ),
      assert(
        "⑮ⓖ' 알림 + 사용자 지시 → 끔 → 지시만으로 거두기 턴(알림 없음) → 그 턴 실패 → 지시는 기존대로 «반영 못 한 지시» 로 소유 세션에 · ★정리한 알림은 복원·재배달 0",
        xohf?.rounds === 1 && xohf.instrInInput === true && xohf.noticeInInput === false && xohf.lateUserCarried === true &&
          xohf.noticeTurns === 0 && xohf.inbox === 0 && xohf.noticeAnywhere === false && xohf.state === "recorded",
        show(xohf),
      ),
    );
    return out;
  },
};

export default check;
