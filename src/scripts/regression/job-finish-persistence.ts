/** TC-05: 실제 완료·회수·저장 모듈을 매 부팅 새로 로드한다. DB만 유지하고 실행기·채널은 가짜다. */
import * as crypto from "node:crypto";
import * as ts from "typescript";
import { assert, assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";
import { readSourceSync } from "./_wiring.js";

const owner = "dashboard:tc05";
const raw = "TC05 원문 🧪\n둘째 줄  끝";
const channel = "http-bridge";
const schema = `PRAGMA temp_store=MEMORY; CREATE TABLE worker_jobs(
  job_id TEXT PRIMARY KEY,label TEXT,thread_key TEXT,channel TEXT,channel_user_id TEXT,status TEXT,
  started_at INTEGER,finished_at INTEGER,notify_channel TEXT,notify_target TEXT,kind TEXT,agent_name TEXT,
  detached INTEGER,result_text TEXT,result_chars INTEGER,error_text TEXT,error_chars INTEGER,error_name TEXT,
  notice_state TEXT,notice_session TEXT,notice_attempts INTEGER DEFAULT 0,notice_at INTEGER)`;

const compile = () => {
  const modules = new Map<string, Function>();
  for (const [key, file] of Object.entries({
    "./worker-jobs.js": "core/worker-jobs", "./job-report-delivery.js": "core/job-report-delivery",
    "../store/worker-jobs.js": "store/worker-jobs",
  })) {
    const js = ts.transpileModule(readSourceSync(`src/${file}.ts`), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    modules.set(key, new Function("exports", "require", js));
  }
  return modules;
};

export const check: RegressionCheck = {
  name: "job-finish-persistence",
  guards: "종료 원문 저장만 실패했는데 결과 전달 뒤 재시작 중단으로 번복해 중복 실행을 유도하는 문제",
  run: async () => {
    assertIsolated();
    // 프로젝트의 Node 타입에는 아직 sqlite 선언이 없다. 실행 시 내장 모듈만 사용.
    const { DatabaseSync } = await import("node:sqlite" as string);
    const modules = compile();
    const checks: Assertion[] = [];
    const ko = JSON.parse(readSourceSync("locales/ko.json"));
    for (const fault of ["none", "once", "body", "status", "settle", "all", "stop", "failed"]) {
      for (const delivered of [true, false]) {
        const db = new DatabaseSync(":memory:");
        const booted: Array<Record<string, any>> = [];
        try {
          db.exec(schema);
          let effects = 0, replays = 0, writes = 0;
          const turns: Array<{ text: string; threadKey: string; turnOrigin: string }> = [];
          const sends: Array<{ text: string; target: string }> = [];
          const effect = () => { effects++; return raw; };
          const boot = (first: boolean) => {
            const send = async (msg: typeof sends[number]) => {
              sends.push(msg);
              return { delivered: !first || delivered, reason: "fixture" };
            };
            const stub = {
              getDb: () => ({ prepare: db.prepare.bind(db), transaction: (f: Function) => () => {
                db.exec("BEGIN"); const r = f(); db.exec("COMMIT"); return r;
              } }),
              isConversationLive: () => true, isHumanSessionKey: () => true, notifySessionThreadKey: (x: string) => x,
              turnSessionOf: (m: {threadKey: string}) => m.threadKey, getChannelOutbound: () => ({ deliver: send }), deliverOutbound: send,
              translate: (k: string, v: Record<string,string>) => ko[k].replace(/\{(\w+)\}/g, (_: string, p: string) => v?.[p] ?? ""),
              getEventBus: () => ({ subscribe: () => () => {}, publish() {}, emit() {} }), stampFor: () => ({}), bumpRevision: () => 1,
              isDerivedThread: () => false, redactSecrets: (x: string) => x, createSteeringChannel: () => ({}), hasNotices: () => false,
              isRateLimited: () => false, readLocale: () => "ko", canonicalSessionChannel: (x: string) => x, isUserConversationThread: () => true,
              attachmentSenderFor: () => undefined, optionsPresenterFor: () => undefined,
            };
            const cache: Record<string, any> = { "node:crypto": crypto };
            const load = (key: string) => {
              if (cache[key]) return cache[key];
              const mod = modules.get(key);
              if (!mod) return stub;
              const exports = cache[key] = {} as Record<string, unknown>;
              mod(exports, load);
              if (key === "../store/worker-jobs.js") exports.pruneTerminalWorkerJobsCounted = () => ({ unconfirmed: {} });
              return exports;
            };
            const w = load("./worker-jobs.js");
            booted.push(w);
            w.registerWorkerRunner(async () => { replays++; effect(); });
            return { w, d: load("./job-report-delivery.js") };
          };
          const { w } = boot(true);
          const id = w.registerJob({ kind: "worker", label: "tc05", task: "fixture", threadKey: owner, channel, channelUserId: "u", notifyDest: { channel, target: owner } });
          const stopped = fault === "stop", failed = fault === "failed";
          db.function("reject_write", (column: string) => {
            if (column === "body") writes++;
            return Number(fault === "all" || (fault === "status" && column !== "notice") ||
              (fault === "settle" && column === "notice") || (column === "body" && (fault === "body" || failed || (fault === "once" && writes === 1))));
          });
          for (const [key, col] of [["body", "result_text"], ["status", "status"], ["notice", "notice_state"]]) {
            db.exec(`CREATE TRIGGER fail_${key} BEFORE UPDATE OF ${col} ON worker_jobs
              WHEN ${key === "notice" && fault === "settle" ? "OLD.notice_state='sending' AND" : ""} reject_write('${key}') BEGIN SELECT RAISE(ABORT,'TC05_SAVE'); END`);
          }
          w.__setMainHandlerForTest(async (m: typeof turns[number] & { reply: (text: string) => Promise<void> }) => {
            turns.push(m);
            if (fault === "none" && delivered) await m.reply(raw);
            else throw Error("force raw fallback");
          });
          const result = effect();
          if (!stopped) await w.onWorkerComplete(id, failed ? { error: "fixture", completedReport: result } : { result });
          const row = () => db.prepare("SELECT * FROM worker_jobs").get()!;
          const before = row();
          const first = sends.splice(0);
          // 부팅 시점에는 저장 장애 해제. 실행 레지스트리와 전달 모듈은 새 인스턴스.
          db.function("reject_write", (_column: string) => 0);
          const next = boot(false);
          next.d.reconcileNoticeStatesAtBoot();
          await next.w.recoverInterruptedJobs();
          const bootCount = sends.length;
          const recover = (threadKey: string) => next.d.recoverUndeliveredNotices({ channel, threadKey, channelAddress: threadKey });
          await recover("dashboard:other");
          const wrong = sends.length - bootCount;
          await recover(owner); await recover(owner);
          const after = row();
          const lost = ["body", "status", "all", "failed"].includes(fault);
          const unknown = stopped || fault === "all";
          const pending = !unknown && (!delivered || fault === "settle");
          const got = { effects, replays, writes, before: [before.status, before.notice_state], after: [after.status, after.notice_state], bootCount, first, sends };
          checks.push(assert(`${fault} / delivered=${delivered}`,
            effects === 1 && replays === 0 && wrong === 0 && !next.w.getJob(id) &&
            first.length === +!stopped && (stopped || first[0].text.includes(raw)) && [...first, ...sends].every(m => m.target === owner) &&
            (failed || stopped ? turns.length === 0 : turns.length === 1 && turns[0].threadKey === owner && turns[0].turnOrigin === "worker-completion" && turns[0].text.includes(raw)) &&
            before.status === (unknown || fault === "status" ? "running" : failed ? "failed" : "done") &&
            before.notice_state === (unknown ? null : fault === "settle" ? "sending" : delivered ? "delivered" : "undelivered") &&
            before.result_text === (lost || stopped ? null : raw) && after.result_text === before.result_text &&
            after.status === (unknown || fault === "status" ? "interrupted" : before.status) && after.notice_state === "delivered" &&
            (after.status !== "interrupted" || next.w.formatRunInfo(next.w.getJobForRead(id)).includes("추적 중단 · 실행 결과 불명")) &&
            (!pending || !/중단|끝난 작업/.test(sends[0]?.text.split("\n")[0] ?? "")) &&
            bootCount === +unknown && sends.length === +unknown + +pending &&
            (!unknown || (sends[0].text.includes("추적이 중단") && sends[0].text.includes("확인할 수 없"))) &&
            (!pending || (lost ? sends[0].text.includes("복구할 수 없") || sends[0].text.includes("확인할 수 없") : sends[0].text.endsWith(first[0].text) && sends[0].text.split(raw).length === 2)), got));
        } finally {
          // 부팅마다 새로 평가한 실행 레지스트리의 점검 시계를 닫는다 — 남으면 60초 뒤 다른 검사 중에 발화한다.
          for (const w of booted) { w.__resetJobsForTest(); w.__checkinTickForTest(); }
          db.close();
        }
      }
    }
    return checks;
  },
};
