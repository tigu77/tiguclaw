/**
 * 회귀: **커스텀 엔드포인트의 실패 응답도 `redactSecrets` 를 지난다** (2026-12-22, CodeQL #28 검토).
 *
 * 잡는 것: 채널은 «사용자에게 나가는 오류는 `redactSecrets` 를 반드시 지난다» 를 지키는데(`src/index.ts` catch),
 * 엔드포인트는 턴 예외의 `message` 를 **그대로** 500 JSON·SSE 에러 프레임에 실었다. 예외 글에 비밀 값이 섞이면
 * 외부 호출 앱에 그대로 갔다. 같은 사유가 `endpoint.call` 실패 완료 이벤트(대시보드 엔드포인트 뷰)의 `response` 에도
 * 실리므로, 관측 버스를 붙여 **그 이벤트도** 같은 기준(가림·사유 보존·발행 자체)으로 본다(R1 검토 — HTTP 만 가리고
 * 이벤트엔 원문을 넘기거나 실패 이벤트를 빠뜨려도 응답 검사만으론 못 잡았다).
 *
 * ★사유를 고정 문구로 바꾸지 않았다 — 호출 앱은 실패 이유가 필요하다. 그래서 **가려졌는가** 와 함께
 *  **비밀이 아닌 사유는 남았는가** 를 같이 본다(지나치게 가리는 변이도 빨강).
 *
 * 등급: **동작 검사** — 자식 프로세스가 진짜 브리지를 루프백에 띄우고 실제 HTTP 로 부른다. 모델은 주입(LLM·외부망 0).
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

const CHILD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "_endpoint-error-redacts-child.ts");

interface EpEvent {
  callId?: unknown;
  phase?: unknown;
  ok?: unknown;
  response?: unknown;
}
interface Hit {
  status: number;
  body: string;
  attempts: number;
  events?: EpEvent[];
}
interface Probe {
  secret?: string;
  secretEnv?: string;
  reasonMark?: string;
  r?: { ok: Hit; fail: Hit; failStream: Hit };
}

export const check: RegressionCheck = {
  name: "endpoint-error-redacts-secrets",
  guards:
    "커스텀 엔드포인트 실패 응답(500 JSON·SSE 에러 프레임)과 `endpoint.call` 실패 완료 이벤트가 예외 원문을 가리지 않고 내보내던 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const child = spawnSync(process.execPath, ["--import", "tsx", CHILD], {
      encoding: "utf8",
      timeout: 60_000,
      env: process.env,
    });
    const line = (child.stdout ?? "").split("\n").find((l) => l.startsWith("__J__"));
    let got: Probe = {};
    try {
      got = line === undefined ? {} : (JSON.parse(line.slice(5)) as Probe);
    } catch {
      got = {};
    }
    const r = got.r;
    if (r === undefined || got.secret === undefined) {
      out.push(assert("자식 프로브가 결과를 냈다", false, `exit=${child.status} stderr=${(child.stderr ?? "").slice(-600)}`));
      return out;
    }
    const secret = got.secret;
    const redacted = `[REDACTED:${got.secretEnv}]`;
    const mark = got.reasonMark ?? "";

    out.push(
      assert(
        "대조군 — 정상 호출은 200 과 모델 답을 준다",
        r.ok.status === 200 && r.ok.body.includes("PROBE_OK"),
        `status=${r.ok.status} body=${r.ok.body.slice(0, 120)}`,
      ),
    );
    out.push(
      assert(
        "전제 — 실패 경우 모두 주입한 모델이 실제로 불렸다(비밀이 든 예외가 던져졌다)",
        r.fail.attempts > 0 && r.failStream.attempts > 0,
        `attempts json=${r.fail.attempts} stream=${r.failStream.attempts}`,
      ),
    );
    out.push(
      assert(
        "★500 JSON 실패 응답에 비밀 값이 없고 가림 표식이 있다",
        r.fail.status === 500 && !r.fail.body.includes(secret) && r.fail.body.includes(redacted),
        `status=${r.fail.status} body=${r.fail.body.includes(secret) ? "(비밀 노출)" : r.fail.body.slice(0, 160)}`,
      ),
    );
    out.push(
      assert(
        "★SSE 에러 프레임에 비밀 값이 없고 가림 표식이 있다(종료 표식 유지)",
        r.failStream.status === 200 &&
          r.failStream.body.includes('"type":"error"') &&
          !r.failStream.body.includes(secret) &&
          r.failStream.body.includes(redacted) &&
          r.failStream.body.includes("data: [DONE]"),
        r.failStream.body.includes(secret) ? "(비밀 노출)" : r.failStream.body.slice(0, 200),
      ),
    );
    out.push(
      assert(
        "비밀이 아닌 실패 사유는 두 응답에 남는다(호출 앱이 이유를 안다)",
        mark !== "" && r.fail.body.includes(mark) && r.failStream.body.includes(mark),
        `json=${r.fail.body.includes(mark)} stream=${r.failStream.body.includes(mark)}`,
      ),
    );

    // ── 관측 이벤트(`endpoint.call`) — 호출마다 시작 1건 + 같은 callId 의 완료 1건.
    const pair = (h: Hit): { start?: EpEvent; done?: EpEvent; n: number } => {
      const ev = h.events ?? [];
      return {
        start: ev.find((e) => e.phase === "start"),
        done: ev.find((e) => e.phase === "done"),
        n: ev.length,
      };
    };
    const showPair = (h: Hit): string => {
      const p = pair(h);
      const resp = typeof p.done?.response === "string" ? p.done.response : "";
      return `n=${p.n} start=${String(p.start?.callId ?? "-")} done=${String(p.done?.callId ?? "-")} ok=${String(p.done?.ok ?? "-")} response=${resp.includes(secret) ? "(비밀 노출)" : resp.slice(0, 120)}`;
    };
    const ok = pair(r.ok);
    out.push(
      assert(
        "대조군 — 관측 버스가 붙었다: 정상 호출은 같은 callId 의 시작·완료(ok=true) 이벤트를 낸다",
        ok.n === 2 && ok.start !== undefined && ok.done?.ok === true && ok.done.callId === ok.start.callId,
        showPair(r.ok),
      ),
    );
    const failDone = (h: Hit): boolean => {
      const p = pair(h);
      return (
        p.n === 2 &&
        p.start !== undefined &&
        typeof p.start.callId === "string" &&
        p.done?.callId === p.start.callId &&
        p.done.ok === false
      );
    };
    const fj = pair(r.fail);
    const fs = pair(r.failStream);
    out.push(
      assert(
        "★두 실패 호출 모두 같은 callId 로 실패 완료 이벤트(phase=done·ok=false)를 낸다(호출끼리 callId 다름)",
        failDone(r.fail) && failDone(r.failStream) && fj.start?.callId !== fs.start?.callId,
        `json[${showPair(r.fail)}] stream[${showPair(r.failStream)}]`,
      ),
    );
    const respOf = (p: { done?: EpEvent }): string => (typeof p.done?.response === "string" ? p.done.response : "");
    const evRedacted = (p: { done?: EpEvent }): boolean => {
      const s = respOf(p);
      return !s.includes(secret) && s.includes(redacted) && mark !== "" && s.includes(mark);
    };
    out.push(
      assert(
        "★실패 완료 이벤트 response 에 비밀 값이 없고 가림 표식·비밀 아닌 사유가 남는다(두 경로)",
        evRedacted(fj) && evRedacted(fs),
        `json[${showPair(r.fail)}] stream[${showPair(r.failStream)}]`,
      ),
    );
    return out;
  },
};
