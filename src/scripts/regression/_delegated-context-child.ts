/**
 * `delegated-context-same-in-adapters` 의 자식 — 네 실행 경로가 **모델에 보내기 직전의 글**을 역할별로 받는다.
 *  Claude 는 가짜 query 의 `prompt`·`systemPrompt`, Codex 는 가짜 `/responses` 본문, OpenAI 호환은 회귀 모델의 입력, 외부 실행기(Gemini 가 타는
 *  공용 연결부)는 모의 실행기의 `open`·`send`. 서브의 입력은 손으로 짓지 않고 실제 소환 경로(`startDetachedAgent`)가 만든 것을 쓴다. 실모델·네트워크 0.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { check, done, home } from "./_executor-harness.js";
import { ADDR, codexFetch, PATHS, prepareOnce, QUESTION, RECOVERY, seen, wireLog, type Sent } from "./_adapter-wire.js";
import type { RegionASdkInput } from "../../core/llm-runtime/types.js";

const { upsertProject } = await import("../../store/projects.js");
const { linkProject } = await import("../../core/session-projects.js");
const { registerJob, createJobAbort, turnReachOf, getJob } = await import("../../core/worker-jobs.js");
const { startDetachedAgent } = await import("../../core/llm-runtime/capabilities/agent-registry.js");

// ── 대화·프로젝트 ── 이름·폴더·설명의 표식을 서로 다르게 둔다(하나가 다른 것 안에 세이지 않게).
const project = (key: string): { name: string; dir: string; desc: string } => {
  const p = { name: `이름-${key}`, dir: path.join(home, "projects", `dir-${key}`), desc: `설명-${key}` };
  mkdirSync(p.dir, { recursive: true });
  writeFileSync(path.join(p.dir, "PROJECT.md"), `---\nname: ${p.name}\ndescription: ${p.desc}\n---\n본문-${key}`);
  upsertProject({ path: p.dir, name: p.name, status: "active", description: p.desc });
  return p;
};
const alpha = project("alpha");
const beta = project("beta");
const gamma = project("gamma");
const OTHER = "dashboard:regr-dc-other";
const NONE = "dashboard:regr-dc-none";
linkProject(OTHER, gamma.name);

const human = (threadKey: string): RegionASdkInput => ({ text: "해줘", threadKey, channel: "http-bridge", channelAddress: ADDR, cwd: home } as RegionASdkInput);
const managerOf = (threadKey: string): RegionASdkInput => {
  const id = registerJob({ kind: "worker", label: "매니저", task: "t", threadKey, channel: "http-bridge", channelUserId: threadKey, notifyDest: { channel: "http-bridge", target: ADDR }, detached: true } as never);
  return { text: "맡은 일", threadKey: `worker:${id}`, turnOrigin: "worker", channel: "http-bridge", ...turnReachOf(getJob(id)!), cwd: home, workerDepth: 1 } as RegionASdkInput;
};
/** 서브 하나 — 실제 소환 실행부가 만든 입력으로 `go` 를 돌린다. */
const subOf = (parent: RegionASdkInput, go: (i: RegionASdkInput) => Promise<unknown>, o: { cwd?: string; tools?: string } = {}): Promise<void> => {
  const id = registerJob({ kind: "agent", label: "서브", task: "t", threadKey: parent.threadKey, channel: parent.channel, channelUserId: parent.threadKey, detached: true } as never);
  return new Promise<void>((resolve, reject) => {
    startDetachedAgent({
      jobId: id, agent: { name: "probe", description: "d", filePath: path.join(home, "probe.md"), source: "user", ...(o.tools !== undefined ? { tools: o.tools } : {}) } as never,
      def: "", prompt: "맡은 일", targetCwd: o.cwd ?? home, parentInput: parent, abort: createJobAbort(id, {}),
      __runForTest: async (i) => { try { await go(i); resolve(); } catch (e) { reject(e as Error); } return { text: "끝", model: "x", sessionId: "s" } as never; },
    });
  });
};
const { ExecutorUnavailableError } = await import("../../core/llm-runtime/rate-limit.js");
const { translate } = await import("../../core/i18n.js");
const REFUSAL = translate("srv.executor.notForOtherApps", { name: "ex" });
const times = (text: string, needle: string): number => text.split(needle).length - 1;
const linkOf = (s: Sent, p: typeof alpha) => ({ sys: [p.name, p.dir, p.desc].map((x) => times(s.sys, x)).join(), user: [p.name, p.dir, p.desc].map((x) => times(s.user, x)).join(), body: times(s.sys + s.user, p.dir === alpha.dir ? "본문-alpha" : "본문-gamma") });
const absent = (s: Sent, p: typeof alpha): boolean => JSON.stringify(linkOf(s, p)) === JSON.stringify({ sys: "0,0,0", user: "0,0,0", body: 0 });
/** 그 프로젝트만 사용자 글에 한 번 — 다른 대화의 프로젝트는 이름·경로·설명·본문 어느 것도 없다. */
const onlyOnce = (s: Sent | undefined, p: typeof alpha): boolean => s !== undefined && JSON.stringify(linkOf(s, p)) === JSON.stringify({ sys: "0,0,0", user: "1,1,1", body: 0 }) && absent(s, p === alpha ? gamma : alpha);
const nothing = (s: Sent | undefined): boolean => s !== undefined && absent(s, alpha) && absent(s, gamma) && !s.user.includes("맡긴 대화");
const brief = (s: Sent | undefined) => (s === undefined ? "보낸 글 없음" : { alpha: linkOf(s, alpha), gamma: linkOf(s, gamma), 맥락: s.user.slice(0, 1_400).split("\n").filter((l) => /맡긴|연결된|dest_|이름-|작업 보고|물은 것|Working/.test(l)) });

for (const [name, go] of Object.entries(PATHS)) {
  globalThis.fetch = (name === "codex" ? codexFetch : async () => { throw new Error("REGRESSION_NETWORK_BLOCKED"); }) as never;
  const S = `dashboard:regr-dc-${name}`;
  linkProject(S, alpha.name);
  await prepareOnce(S);
  const shot = async (label: string, f: () => Promise<unknown>): Promise<Sent | undefined> => {
    wireLog.length = 0;
    let err: unknown;
    try { await f(); } catch (e) { err = e; }
    const got = wireLog.at(-1);
    // 외부 실행기는 구독 모델이라 지침을 바꾼 바깥 호출을 받지 않는다(기존 계약) — 그 거절이 와야 하고, 다른 실패도 조용한 빈 결과도 아니다.
    if (name === "executor" && label === "지침 교체 서브") check(`${name} · ${label}: 정해진 이유로 거절한다`, err instanceof ExecutorUnavailableError && err.message === REFUSAL, String(err).slice(0, 600));
    else if (err !== undefined) check(`${name} · ${label}: 요청이 나갔다`, false, String(err).slice(0, 600));
    return got;
  };
  const mgr = managerOf(S);
  const subs = {
    "메인의 서브": await shot("메인의 서브", () => subOf(human(S), go)),
    "매니저의 서브": await shot("매니저의 서브", () => subOf(mgr, go)),
    "폴더를 준 서브": await shot("폴더를 준 서브", () => subOf(human(S), go, { cwd: beta.dir })),
    "도구 없는 서브": await shot("도구 없는 서브", () => subOf(human(S), go, { tools: "none" })),
  };
  const other = await shot("다른 대화의 서브", () => subOf(human(OTHER), go));
  const unlinked = await shot("연결 없는 서브", () => subOf(human(NONE), go));
  const scheduled = await shot("스케줄의 서브", () => subOf({ ...human("scheduler:7"), channel: "scheduler" } as RegionASdkInput, go));
  const manager = await shot("매니저", () => go(mgr));
  const before = [seen.opens.length, seen.sends.length].join();
  const replaced = await shot("지침 교체 서브", () => subOf(human(S), (i) => go({ ...i, systemPromptOverride: "OVERRIDE" })));
  const untouched = [seen.opens.length, seen.sends.length].join() === before;
  const replacedInside = await shot("지침 교체 내부 서브", () => subOf(human(S), (i) => go({ ...i, systemPromptOverride: "OVERRIDE", internal: true })));
  const main1 = await shot("메인", () => go(human(S)));
  const main2 = await shot("다음 메인", () => go(human(S)));

  for (const [who, s] of Object.entries(subs)) check(`${name} · ${who}: 맡긴 대화의 연결 프로젝트(이름·경로·설명)를 사용자 글에 정확히 한 번 받는다`, onlyOnce(s, alpha), brief(s));
  check(`${name} · 폴더를 준 서브의 작업 폴더는 준 폴더다`, subs["폴더를 준 서브"]?.user.includes(`Working directory: ${beta.dir}\n`) === true, brief(subs["폴더를 준 서브"]));
  check(`${name} · 다른 대화의 서브는 그 대화의 연결만 받는다`, onlyOnce(other, gamma), brief(other));
  check(`${name} · 연결 없는 대화와 스케줄의 서브에는 아무것도 싣지 않는다`, nothing(unlinked) && nothing(scheduled), [brief(unlinked), brief(scheduled)]);
  check(`${name} · 연결이 있든 없든 서브의 시스템 글은 같다`, unlinked !== undefined && unlinked.sys !== "" && subs["메인의 서브"]?.sys === unlinked.sys, [subs["메인의 서브"]?.sys.length, unlinked?.sys.length]);
  const children = [...Object.values(subs), other, unlinked, scheduled, manager];
  check(`${name} · 메인의 목적지 주소·직전 질문·전달 복구는 매니저와 서브에 없다`, children.every((s) => s !== undefined && [ADDR, QUESTION, RECOVERY].every((x) => !(s.sys + s.user).includes(x))), children.map(brief));
  // Claude 의 서브는 전부터 채널 이름을 받는다(스케줄·감시 등록의 필수 값) — 그대로 두고, 다른 경로로 새로 퍼뜨리지 않는다.
  if (name === "claude") check(`${name} · 서브가 받던 채널 이름을 잃지 않는다`, [...Object.values(subs), other, unlinked].every((s) => s?.user.includes("- 채널 (dest_channel): http-bridge\n") === true), Object.values(subs).map(brief));
  else check(`${name} · 서브에 목적지 안내와 위임 안내를 새로 싣지 않는다`, Object.values(subs).every((s) => s !== undefined && !/dest_channel\)|위 dest_channel|위임할 때 path/.test(s.user)), Object.values(subs).map(brief));
  check(`${name} · 매니저와 메인은 자기 머리말로 정확히 한 번 받는다`, onlyOnce(manager, alpha) && onlyOnce(main1, alpha) && manager!.user.includes("이 일을 맡긴 대화에 연결된 프로젝트(그 대화가") && main1!.user.includes("이 대화에 연결된 프로젝트("), [brief(manager), brief(main1)]);
  check(`${name} · 직전 질문과 전달 복구는 자식 턴들 뒤에도 메인이 받고, 한 번뿐이다`, [QUESTION, RECOVERY].every((x) => times(main1?.user ?? "", x) === 1 && times(main2?.user ?? x, x) === 0), [brief(main1), brief(main2)]);
  check(`${name} · 지침을 통째로 바꾼 호출에는 싣지 않는다`, (name === "executor" ? replaced === undefined && untouched : replaced?.sys.startsWith("OVERRIDE") === true && nothing(replaced)) && replacedInside?.sys.startsWith("OVERRIDE") === true && nothing(replacedInside), [brief(replaced), brief(replacedInside)]);
}
done();
