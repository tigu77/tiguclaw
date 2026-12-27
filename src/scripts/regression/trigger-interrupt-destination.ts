/** 실제 플러그인 시작→발화→기본 실행→중단 통지 경로. 시계/파일감시/DB/LLM/전송만 모의한다. */
import fs from "node:fs";
import * as replyCommand from "../../core/entry/reply-command.js";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { fileURLToPath } from "node:url";
import * as inflight from "../../core/inflight-turns.js";
import * as externalTurn from "../../core/external-turn.js";
import * as workerJobs from "../../core/worker-jobs.js";
import * as steering from "../../core/steering.js";
import * as scheduleTiming from "../../core/schedule-timing.js";
import { assert, assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export const check: RegressionCheck = {
  name: "trigger-interrupt-destination",
  guards: "스케줄·파일감시의 재시작 중단 통지가 내부 트리거 채널로 보내져 실제 목적지에 도달하지 않던 것",
  async run(): Promise<Assertion[]> {
    assertIsolated();
    const out: Assertion[] = [];
    let id = 980000;
    for (const kind of ["scheduler", "file-watch"]) {
      for (const mode of ["interrupt", "interrupt-null", "undelivered", "complete", "error"]) {
        const key = `${kind}:${++id}`;
        const dest = { channel: mode === "interrupt-null" ? "http-bridge" : "telegram", target: mode === "interrupt-null" ? null : `fixture-${id}` };
        const row = { id, label: "fixture", enabled: true, triggerType: "cron", cronExpr: "* * * * *", timezone: "UTC", prompt: "fixture {path}", path: "/fixture", recursive: false, debounceMs: 1, eventFilter: "all", pattern: null, destChannel: dest.channel, destTarget: dest.target, originThreadKey: null, waitPath: null };
        const cache = new Map<string, any>();
        let fire: (() => void) | undefined;
        let modelInput: any;
        let finish: (() => void) | undefined;
        const records: any[] = [];
        const dispatches: any[] = [];
        const events: any[] = [];
        const bus = { subscribe: () => () => {}, publish: (e: any) => events.push(e) };
        const model = (input: any) => {
          modelInput = input;
          return new Promise((resolve, reject) => {
            finish = () => mode === "error" ? reject(new Error("fixture failure")) : resolve({ text: "fixture result" });
            input.abortSignal.addEventListener("abort", () => reject(new Error("fixture abort")), { once: true });
          });
        };
        const store = { listSchedules: () => [row], listWatches: () => [row], getSchedule: () => row, getWatch: () => row, updateSchedule: () => {}, updateWatch: () => {}, recordFiring: (_id: number, value: any) => records.push(value) };
        const load = (filename: string): any => {
          if (cache.has(filename)) return cache.get(filename);
          const exports = {};
          cache.set(filename, exports);
          const requireFixture = (name: string): any => {
            if (name.endsWith("/entry/reply-command.js")) return replyCommand;
            if (name === "node:path") return path;
            // Cron 은 시각 계산용(2026-12-25) — 첫 회차는 1ms 뒤, 그 뒤는 없음. 기다림은 스케줄러의 setTimeout 이라 아래에서 잡는다.
            if (name === "croner") return { Cron: class { private left = 1; nextRun(from: Date) { return this.left-- > 0 ? new Date(from.getTime() + 1) : null; } stop() {} previousRuns() { return []; } } };
            if (name === "chokidar") return { watch: () => {
              const watcher = { on: (event: string, cb: (...args: string[]) => void) => { if (event === "all") fire = () => cb("change", "/fixture/file.txt"); return watcher; }, close: async () => {} };
              return watcher;
            } };
            if (name.endsWith("/eventbus.js")) return { safeUnsubscribe: (fn: any) => fn?.() };
            // 한 번 타이머(2026-10-20) — 이 검사의 행은 cron 이라 타이머가 아니고 지울 일도 없다.
            if (name.endsWith("/schedules.js") || name.endsWith("/watches.js")) return { isTimer: (r: { triggerType?: string }) => r.triggerType === "once", deleteSchedule: () => false, markSchedulerAlive: () => {}, schedulerLastAlive: () => null, ...store };
            if (name.endsWith("/claude.js")) return { runClaude: model };
            if (name.endsWith("/inflight-turns.js")) return inflight;
        // 스레드 줄 + 진행 중 등록(2026-10-14) — 실제 모듈. 그 안의 진행 중 등록은 위 `inflight` 와 같은 인스턴스다.
        if (name.endsWith("/external-turn.js")) return externalTurn;
        // 스케줄 실행기가 스레드 줄을 세운다(2026-10-14 P3) — 실제 줄.
        if (name.endsWith("/worker-jobs.js")) return workerJobs;
        // 사용자 중지 판정(2026-10-14) — 실제 모듈.
        if (name.endsWith("/steering.js")) return steering;
            // 끝 시각 판정(2026-12-21) — 실제 모듈. 이 검사의 행은 끝이 없다.
            if (name.endsWith("/schedule-timing.js")) return scheduleTiming;
            if (name.endsWith("/settings.js")) return { loadSchedulerRetryEnabled: () => false };
            if (name.endsWith("/threadkey.js")) return { DEFAULT_SESSION_ID: "dashboard:default" };
            // 만든 대화에서 처리하는 갈래(2026-10-20)는 `file-watch-runs-in-origin` 이 본다 — 이 검사는 전용 세션 중단 통지만.
            if (name.endsWith("/trigger-in-session.js")) return { runTriggerInSession: async () => { throw new Error("전용 세션 갈래만"); } };
            // 스케줄 이력 정책(2026-09-26) — 이 검사의 행은 keepRuns 가 없어 아무것도 안 한다.
            if (name.endsWith("/store/sessions.js")) return { canonicalSessionChannel: (_tk: string, ch: string) => ch };
            if (name.endsWith("/thread-reset.js")) return { applyRunHistory: () => null };
            // 스케줄 목적지로 묶는 선택지·파일 통로(2026-10-01) — 이 검사는 중단 통지만 본다. 통로는 «없음».
            if (name.endsWith("/i18n.js")) return { translate: (k: string) => k }; // 실패 사유 문구(2026-10-21 카탈로그 키) — 키 그대로
            if (name.endsWith("/core/outbound.js")) return { optionsPresenterFor: () => undefined, attachmentSenderFor: () => undefined, sessionOfDestination: () => "dashboard:default" };
        if (name.endsWith("/prompt-options-observe.js")) return { withPromptOptionsObservation: (p: unknown) => p };
            if (name === "./dispatcher.js") return { dispatch: async (value: any) => { dispatches.push(value); } };
            if (name === "./mcp.js") return { setSchedulerLifecycleHooks: () => {}, setFileWatchLifecycleHooks: () => {} };
            if (name === "./runner.js" || name === "./watcher.js") return load(path.resolve(path.dirname(filename), name.replace(/\.js$/, ".ts")));
            // 한도 뒤 다시 실행(2026-12-26)은 `schedule-limit-rerun` 이 본다 — 여기 실패는 한도가 아니다.
            if (name.endsWith("/limit-resume.js")) return { limitWakeAt: () => 0 };
            if (name.endsWith("/resume-signal.js")) return { resumeAtOf: () => undefined, partialReasonOf: () => undefined };
            if (name.endsWith("/schedule-rerun.js")) return { CATCH_UP_WINDOW_MS: 86_400_000, whyNoRerun: () => null, rerunText: () => "", partialNoRerunText: () => "" };
            // 사용자가 할 일의 대기(2026-12-26)는 `user-step-wait` 가 본다 — 여기 행은 대기가 아니다.
            if (name.endsWith("/wait-path.js")) return { waitPathState: () => "absent" };
            throw new Error(`모의하지 않은 import: ${name}`);
          };
          const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
          vm.runInNewContext(code, { exports, require: requireFixture, AbortController, process: { cwd: () => "/fixture" }, console: { log() {}, warn() {}, error() {} }, setTimeout: (fn: () => void, ms?: number) => {
            if (kind === "scheduler" && fire === undefined) { fire = fn; return undefined; } // 첫 타이머 = 반복 예약의 시계
            return setTimeout(fn, ms);
          }, clearTimeout, setInterval, clearInterval }, { filename });
          return exports;
        };
        const Plugin = load(path.join(repo, "plugins", kind, "src/index.ts")).default;
        const plugin = new Plugin();
        try {
          // runClaude 주입을 하지 않아 실제 플러그인의 기본 실행 배선을 거친다.
          await plugin.startTrigger(bus, { cwd: "/fixture" });
          if (!fire) throw new Error(`${kind} 발화 콜백 미등록`);
          await new Promise<void>((resolve) => setTimeout(resolve, 5)); // 위 회차가 온 뒤에 깨운다
          fire();
          // 스레드 줄에 선 뒤에야 진행 중으로 등록된다(2026-10-14 `external-turn.ts`) — 한 틈 기다린다.
          await new Promise<void>((resolve) => setImmediate(resolve));
          const entry = inflight.listExternalTurns().find(([k]) => k === key)?.[1];
          out.push(assert(`${kind}/${mode}: 실제 기본 실행과 레지스트리 연결`, !!entry && modelInput?.channel === kind && modelInput?.threadKey === key && modelInput?.abortSignal === entry.ac.signal, { entry: !!entry, channel: modelInput?.channel }));
          if (!entry) continue;
          out.push(assert(`${kind}/${mode}: 중단 목적지는 설정값`, entry.channel === kind && entry.notifyDest?.channel === dest.channel && entry.notifyDest?.target === dest.target, { channel: entry.channel, notifyDest: entry.notifyDest }));
          if (mode === "complete" || mode === "error") {
            finish?.();
          } else {
            const sent: any[] = [];
            const errors: string[] = [];
            const count = await inflight.notifyInterruptedTurns([entry], async (value) => {
              sent.push(value);
              return { delivered: mode !== "undelivered" && value.channel === dest.channel && value.target === dest.target, reason: "fixture undelivered" };
            }, (_channel, reason) => errors.push(reason));
            out.push(assert(`${kind}/${mode}: 전송 좌표·성공 집계·취소`, sent.length === 1 && sent[0].channel === dest.channel && sent[0].target === dest.target && count === (mode === "undelivered" ? 0 : 1) && entry.ac.signal.aborted && errors.length === (mode === "undelivered" ? 1 : 0), { sent, count, errors }));
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
          out.push(assert(`${kind}/${mode}: 완료·실패·취소 뒤 등록 해제와 발화 기록`, !inflight.listExternalTurns().some(([k]) => k === key) && records.length === 1 && records[0].ok === (mode === "complete"), records));
          // 정상 완료만 결과를 목적지로 보낸다 — 파일감시도 스케줄과 같다(2026-10-09 사용자 결정: 종전엔 파일감시가 결과를 버렸다).
          out.push(assert(`${kind}/${mode}: 정상 결과 전송 정책 보존`, dispatches.length === (mode === "complete" ? 1 : 0), dispatches));
        } finally {
          modelInput?.abortSignal && inflight.listExternalTurns().find(([k]) => k === key)?.[1].ac.abort();
          finish?.();
          await new Promise<void>((resolve) => setImmediate(resolve));
          inflight.unregisterExternalTurn(key);
          await plugin.stop();
        }
      }
    }
    return out;
  },
};
