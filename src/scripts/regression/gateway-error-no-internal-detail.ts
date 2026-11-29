/**
 * 회귀: **게이트웨이의 예상 밖 실패가 예외 원문을 밖으로 내보내지 않는다** (2026-11-28, CodeQL #28 후속 — 출시
 *  `3b8f3256` 의 `routes-gateway.ts`).
 *
 * ★사고 부류: `/v1/chat/completions` 가 모델 호출 예외의 `e.message` 를 502 본문·이미 200 으로 연 SSE 의 에러
 *  프레임·`gateway.call` 실패 이벤트에 그대로 실었고, 본문 읽기·첨부 저장 I/O 예외도 400 «invalid body: …»·
 *  «image parse failed: …» 로 원문을 실었다. 격리 재현: 합성 예외(가짜 경로)를 던지면 세 자리 모두 그 경로를 돌려줬다.
 * ★지키는 것(보존 계약): 정상 200(JSON·SSE·이미지) · 정형 실패 `empty_completion`·`tool_choice_unsatisfied` ·
 *  입력 오류 400/413 의 종전 안내 · 인증 401 · 실패 뒤 슬롯 반납(상한 1) · 풀 안 폴백.
 *
 * 등급: **동작** — 자식 프로세스가 빈 전용 홈(`TIGUCLAW_HOME`·`HOME`·`TMPDIR`·cwd)에서 핸들러를 실제로 부른다.
 *  모델 호출은 `__setAdapterForTest` 로 대체하고 `fetch` 는 막아 호출 수를 센다(0 이어야 한다).
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import { spawnProbe } from "./_probe-helpers.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

interface Captured { status: number | null; body: string; ended: boolean; escaped?: string; attempts: number; attachments: number }
interface Probe {
  mark: string;
  home: string;
  fixed: string;
  fetchCalls: number;
  r: Record<string, Captured>;
  failEvents: Array<Record<string, unknown>>;
  allGatewayEvents: Array<Record<string, unknown>>;
  expected: { badJson: string; tooLarge: string; imageTooMany: string };
}

/** 자식이 부르는 경우 수 — 줄면 그물이 조용히 작아진 것이다. */
const CASES = 17;
const INTERNAL = JSON.stringify({ error: { message: "internal error" } });

const errorOf = (c: Captured | undefined): { message?: unknown; type?: unknown } => {
  try {
    return ((JSON.parse(c?.body ?? "") as { error?: { message?: unknown; type?: unknown } }).error) ?? {};
  } catch {
    return {};
  }
};
const show = (c: Captured | undefined): string => `${String(c?.status)} ${(c?.body ?? "").slice(0, 80)}`;

export const check: RegressionCheck = {
  name: "gateway-error-no-internal-detail",
  guards:
    "게이트웨이가 모델 호출·본문 읽기·첨부 저장의 예상 밖 예외 원문을 502 본문·SSE 에러 프레임·gateway.call 이벤트·400 안내에 그대로 싣던 것(CodeQL #28 후속, 3b8f3256) — 정상 응답·정형 실패·입력 오류 안내·인증·슬롯 반납·폴백은 그대로",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const tmp = mkdtempSync(path.join(os.tmpdir(), "tgc-gwe-"));
    let p: Probe | undefined;
    let stderr = "";
    const refused: Record<"noRoot" | "sibling", { code: number | null; wrote: boolean }> = {
      noRoot: { code: null, wrote: true },
      sibling: { code: null, wrote: true },
    };
    try {
      // 검사 루트 `root/` 와 **이름 앞부분이 같은 형제** `root-sibling/` — 접두사 비교가 아니라 경로 경계로 가르는지까지 본다.
      const root = path.join(tmp, "root");
      const sibling = path.join(tmp, "root-sibling");
      for (const d of ["home", "uhome", "tmp", "cwd"]) mkdirSync(path.join(root, d), { recursive: true });
      mkdirSync(path.join(sibling, "home"), { recursive: true });
      const child = path.join(REPO, "src/scripts/regression/_gateway-error-no-internal-detail-child.ts");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        TIGUCLAW_HOME: path.join(root, "home"),
        HOME: path.join(root, "uhome"),
        TMPDIR: path.join(root, "tmp"),
        TIGUCLAW_DISABLE_ENV_FILE: "1",
      };
      const wrote = (home: string): boolean => existsSync(path.join(home, "settings.json")) || existsSync(path.join(home, "data"));
      // 설정 덮어쓰기·첨부 폴더 삭제를 하는 자식이다 — ①루트를 안 주면(= 단독 실행) ②루트 밖 홈이면 아무것도 안 쓰고 끝나야 한다.
      const { GATEWAY_PROBE_ROOT: _drop, ...noRoot } = env;
      void _drop;
      const r0 = spawnProbe(REPO, [child], { cwd: path.join(root, "cwd"), env: noRoot, timeout: 120_000 });
      refused.noRoot = { code: r0.status, wrote: wrote(path.join(root, "home")) };
      const r1 = spawnProbe(REPO, [child], { cwd: path.join(root, "cwd"), env: { ...env, GATEWAY_PROBE_ROOT: root, TIGUCLAW_HOME: path.join(sibling, "home") }, timeout: 120_000 });
      refused.sibling = { code: r1.status, wrote: wrote(path.join(sibling, "home")) || wrote(path.join(root, "home")) };
      const r = spawnProbe(REPO, [child], { cwd: path.join(root, "cwd"), env: { ...env, GATEWAY_PROBE_ROOT: root }, timeout: 120_000 });
      stderr = `${r.stderr ?? ""}`;
      const line = `${r.stdout ?? ""}`.split("\n").find((l) => l.startsWith("__J__"));
      p = line === undefined ? undefined : (JSON.parse(line.slice(5)) as Probe);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    out.push(
      assert(
        "★프로브가 실제로 돌았다 — 네트워크 호출 0(0건이면 아래는 미검사다)",
        p !== undefined && Object.keys(p.r).length === CASES && p.fetchCalls === 0 && Object.values(p.r).every((c) => c.escaped === undefined && c.ended),
        p === undefined ? `★실패 — ${stderr.slice(-220)}` : `경우 ${Object.keys(p.r).length}/${CASES} · fetch ${p.fetchCalls}`,
      ),
    );
    out.push(
      assert(
        "★자식은 임시 루트가 없거나(단독 실행) 홈이 루트 밖(이름이 비슷한 형제 폴더)이면 아무것도 안 쓰고 종료 2 — 사용자 홈 보호",
        refused.noRoot.code === 2 && !refused.noRoot.wrote && refused.sibling.code === 2 && !refused.sibling.wrote,
        `루트 없음 종료 ${String(refused.noRoot.code)}·씀=${String(refused.noRoot.wrote)} · 형제 홈 종료 ${String(refused.sibling.code)}·씀=${String(refused.sibling.wrote)}`,
      ),
    );
    if (p === undefined) return out;
    const r = p.r;
    const fixedJson = JSON.stringify({ error: { message: p.fixed } });
    const fixedFrame = `data: ${fixedJson}\n\n`;
    const leaks = (s: string): boolean => s.includes(p!.mark) || s.includes("SYNTH-GATEWAY-SECRET");

    // ── 모델 호출 실패: 세 자리 모두 같은 고정 문구 ──
    out.push(
      assert(
        "★★모델 호출 실패의 502 JSON 은 고정 문구 하나다 — 예외 원문(경로·스택)을 싣지 않는다",
        p.fixed !== "" && r.failJson?.status === 502 && r.failJson.body === fixedJson && !leaks(r.failJson.body),
        `${show(r.failJson)}${leaks(r.failJson?.body ?? "") ? " ★원문 노출" : ""}`,
      ),
    );
    const sse = r.failStream?.body ?? "";
    out.push(
      assert(
        "★★이미 200 으로 연 SSE 는 같은 고정 문구의 에러 프레임 하나로 끝난다(역할 청크 → 에러 → 종료, [DONE] 없음)",
        r.failStream?.status === 200 && r.failStream.ended && sse.includes('"delta":{"role":"assistant"}') && sse.endsWith(fixedFrame) &&
          sse.split(fixedFrame).length === 2 && !sse.includes("[DONE]") && !leaks(sse),
        `${String(r.failStream?.status)} 끝=${JSON.stringify(sse.slice(-60))}${leaks(sse) ? " ★원문 노출" : ""}`,
      ),
    );
    const evLeak = leaks(JSON.stringify(p.allGatewayEvents));
    out.push(
      assert(
        "★★gateway.call 실패 이벤트(JSON·SSE 둘 다)도 같은 고정 문구다 — 대시보드 기록에도 원문이 없다",
        p.failEvents.length === 2 && p.failEvents.every((e) => e.ok === false && e.error === p!.fixed) && !evLeak,
        `${p.failEvents.map((e) => `${String(e.stream)}:${String(e.error)}`).join(" · ")}${evLeak ? " ★원문 노출" : ""}`,
      ),
    );

    // ── 서버 쪽 I/O(본문 읽기·첨부 저장): 입력 오류가 아니다 → 500 고정 문구 ──
    out.push(
      assert(
        "★본문 읽기·첨부 저장의 예상 밖 I/O 는 500 + 고정 문구 `internal error`(OpenAI 규격) — 400 입력 안내로 원문을 싣지 않는다",
        r.bodyIo?.status === 500 && r.bodyIo.body === INTERNAL && r.imageIo?.status === 500 && r.imageIo.body === INTERNAL &&
          !leaks(r.bodyIo.body) && !r.imageIo.body.includes(p.home),
        `본문 ${show(r.bodyIo)} · 첨부 ${show(r.imageIo)}`,
      ),
    );

    // ── 보존 계약 ──
    const okStream = r.okStream?.body ?? "";
    out.push(
      assert(
        "★정상 응답은 그대로다 — JSON 200 본문 · SSE 내용 청크·stop·[DONE] · 이미지 1장이 모델 입력에 실림",
        r.okJson?.status === 200 && r.okJson.body.includes('"content":"PROBE_OK"') &&
          r.okStream?.status === 200 && okStream.includes('"delta":{"content":"PROBE_OK"}') && okStream.includes('"finish_reason":"stop"') && okStream.endsWith("data: [DONE]\n\n") &&
          r.imageOk?.status === 200 && r.imageOk.attachments === 1,
        `json ${String(r.okJson?.status)} · sse ${String(r.okStream?.status)} [DONE]=${String(okStream.includes("[DONE]"))} · 이미지 ${String(r.imageOk?.status)}/${String(r.imageOk?.attachments)}`,
      ),
    );
    const empty = errorOf(r.empty);
    const required = errorOf(r.requiredText);
    out.push(
      assert(
        "★정형 실패는 그대로다 — 빈 답 502 `empty_completion` · required 미충족 502 `tool_choice_unsatisfied`(각자의 안내 문장)",
        r.empty?.status === 502 && empty.type === "empty_completion" && String(empty.message).startsWith("The model returned an empty response") &&
          r.requiredText?.status === 502 && required.type === "tool_choice_unsatisfied" && String(required.message).startsWith('tool_choice is "required"'),
        `${show(r.empty)} · ${show(r.requiredText)}`,
      ),
    );
    const inputOk: Array<[string, boolean]> = [
      ["badJson", r.badJson?.status === 400 && p.expected.badJson !== "invalid body: " && errorOf(r.badJson).message === p.expected.badJson],
      ["notObject", r.notObject?.status === 400 && errorOf(r.notObject).message === "invalid body: body must be a JSON object"],
      ["tooLarge", r.tooLarge?.status === 413 && errorOf(r.tooLarge).message === p.expected.tooLarge],
      ["imageTooMany", r.imageTooMany?.status === 400 && errorOf(r.imageTooMany).message === p.expected.imageTooMany],
    ];
    const inputBad = inputOk.filter(([, ok]) => !ok).map(([n]) => `${n}=${show(r[n])}`);
    out.push(
      assert(
        "★요청자 입력 오류의 종전 안내는 전문 그대로다 — JSON 파서 문구·객체 아님 400 · 본문 한도 413 · 이미지 개수 상한 400",
        inputBad.length === 0,
        inputBad.length === 0 ? `${inputOk.length}종 유지` : inputBad.join(" · "),
      ),
    );
    out.push(
      assert(
        "★인증·슬롯·폴백은 그대로다 — 401(모델 0회) · 상한 1 에서 실패·I/O 뒤 다음 요청 200(반납) · 첫 후보 실패 시 둘째로 200",
        r.unauthorized?.status === 401 && errorOf(r.unauthorized).message === "unauthorized" && r.unauthorized.attempts === 0 &&
          r.afterFail?.status === 200 && r.afterIo?.status === 200 && r.fallback?.status === 200 && r.fallback.attempts === 2,
        `401=${String(r.unauthorized?.status)} · 실패뒤 ${String(r.afterFail?.status)} · I/O뒤 ${String(r.afterIo?.status)} · 폴백 ${String(r.fallback?.status)}/${String(r.fallback?.attempts)}회`,
      ),
    );
    const bridgeLines = stderr.split("\n").filter((l) => l.startsWith("http-bridge:"));
    out.push(
      assert(
        "★브리지 로그는 예외 이름만 남긴다(모델 호출·본문 읽기·첨부 저장) — 원문 없음",
        ["gateway model call failed (Error)", "gateway body read failed (Error)", "gateway image store failed (Error)"].every((s) => bridgeLines.some((l) => l.endsWith(s))) &&
          !bridgeLines.some(leaks),
        bridgeLines.some(leaks) ? "★브리지 로그에 합성 경로 노출" : bridgeLines.join(" · ").slice(0, 200),
      ),
    );
    return out;
  },
};
