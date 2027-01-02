/**
 * **운영 라우트** — 건강·로그·업데이트·재시작.
 *
 * ★`/self-update`·`/log-clear`·`/restart` 는 **비가역**이라 role 표에서 `admin` 이다
 *  (회귀 `bridge-role-table-complete` 가 그 등급을 못으로 박는다). 한자리에 모아두면
 *  "이 파일 안의 것은 전부 위험하다" 가 한눈에 보인다.
 */
import { readFileSync } from "node:fs";
import nodePath from "node:path";

// 앱 버전 = 레포 루트 package.json(데몬 cwd=repoRoot). 하드코딩 stale 방지 — /health 가 이걸
// 반환하고 대시보드 헤더가 표시한다. 읽기 실패 시 "unknown".
const VERSION: string = (() => {
  try {
    const raw = readFileSync(nodePath.join(process.cwd(), "package.json"), "utf8");
    const v = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof v === "string" && v !== "" ? v : "unknown";
  } catch {
    return "unknown";
  }
})();

import { getInflightTurns } from "../../src/core/inflight-turns.js";
import { listProjectRuns } from "../../src/core/entry/project-command.js";
import { writeJson } from "../../src/core/net/write-json.js";
import { appRoot, resolveHome, sourceRoot } from "../../src/core/paths.js";
import { getProcessIdentity } from "../../bin/runtime-identity.mjs";

import {
  ATTACH_MAX_COUNT,
  ATTACH_MAX_FILE_BYTES,
  ATTACH_MAX_TOTAL_BYTES,
  STAGED_FILE_MAX,
  STAGED_MESSAGE_MAX,
} from "./attachments.js";
import type { RouteCtx } from "./route-ctx.js";
import type { SelfUpdateRollback } from "../../src/core/self-update.js";

export const handleHealth = async (ctx: RouteCtx): Promise<void> => {
  const { res } = ctx;
  const buffer_size = ctx.bus ? ctx.bus.history().length : 0;
  // ★진행 중 메인 턴 — "살아있나" 가 아니라 "지금 누구를 위해 일하나" (2026-08-01 A5).
  //  재시작 전 확인용. 미등록이면 null 로 답한다(0 과 구분 — 모르는 걸 안전으로 읽으면
  //  그게 사고의 형상이었다).
  const inflight = getInflightTurns();
  const { bootUpdateResultsPending } = await import("../../src/core/self-update.js");
  writeJson(res, 200, {
    ok: true,
    ...getProcessIdentity({ home: resolveHome(), repoRoot: sourceRoot(), runtime: process.env.TIGUCLAW_RUNTIME ?? "built" }),
    version: VERSION,
    // ★프로세스 가동시간 — "이게 **새 프로세스인가**" 의 유일한 답 (2026-08-21 검토 F5).
    //  업데이트 후 복귀 판정에 쓴다. version 으로는 안 된다(sync 는 대개 버전을 안 올린다).
    uptime_ms: Math.round(process.uptime() * 1000),
    buffer_size,
    subscribers: ctx.sseClients.size,
    channel_handler: ctx.channelHandler !== null,
    active_turns: inflight === null ? null : inflight.count,
    active_turn_threads: inflight === null ? null : inflight.keys,
    // ★실행형 커맨드(`run:`)는 턴이 아니라 따로 센다 (2026-10-08). 턴에 섞으면 `run: npm run deploy:dev` 처럼 **자기
    //  인스턴스를 배포하는 실행**이 배포 가드에 자기 자신으로 걸려 영영 못 지나간다. 가드는 막지 않고 경고만 한다.
    active_runs: listProjectRuns(),
    // ★이 부팅이 직전 업데이트 결과(실패 선점·성공 대기·옆 보존 쓸기)를 아직 처리 중인가 — 단조(한 번 false 면 이 부팅에선 다시 true 가 안 된다).
    //  터미널 `tiguclaw update` 가 데몬을 멈추기 직전에 보고, 처리 중이면 기다린다(2026-11-27 §15 — 배달 중 정지로 결과를 끊지 않게).
    updateResultsPending: bootUpdateResultsPending(),
    // ★**첨부 상한을 화면에 알려준다** (2026-09-15 사용자 신고: 대시보드에서 10MB 넘는
    //  파일이 안 올라갔다). 바로 위 `version` 과 같은 이유다 — 주석이 "하드코딩 stale
    //  방지" 라고 적어놓은 그 기제인데, 첨부 상한엔 안 적용돼 있었다.
    //  같은 계약이 **네 곳**에 살고 있었다: 여기(서버)·텔레그램 채널·브라우저 JS·문구의
    //  "10MB". 서버 둘만 20MB 로 올렸고 브라우저 둘은 10MB 에 남아, 화면이 **보내기도
    //  전에** 거절했다(서버는 받을 수 있는데 손잡이가 막혀 있었다).
    // ★판정은 여기 값이 아니라 `ingestAttachments` 가 한다. 이건 화면이 **미리** 알려주기
    //  위한 재료일 뿐이고, 못 받으면 화면은 미리 막지 않는다(서버가 거절하고 그 문장이
    //  그대로 화면에 뜬다) — 모를 때 막으면 «서버는 받는데 화면이 거절» 이 또 생긴다.
    limits: {
      attachment_bytes: ATTACH_MAX_FILE_BYTES,
      attachment_total_bytes: ATTACH_MAX_TOTAL_BYTES,
      attachment_count: ATTACH_MAX_COUNT,
      // 대시보드 조각 업로드 경로(2026-12-11 설계 §3) — 위 셋(inline base64 경로)의 의미는 그대로다.
      staged_file_bytes: STAGED_FILE_MAX,
      staged_message_bytes: STAGED_MESSAGE_MAX,
    },
  });
  return;
};

export const handleLogStatus = async (ctx: RouteCtx): Promise<void> => {
  const { res } = ctx;
  const { readLogFileStatus } = await import("../../src/core/log-file-admin.js");
  writeJson(res, 200, readLogFileStatus());
  return;
};

export const handleLogClear = async (ctx: RouteCtx): Promise<void> => {
  const { res } = ctx;
  const { clearTodayLog, readLogFileStatus } = await import(
    "../../src/core/log-file-admin.js"
  );
  const result = clearTodayLog();
  // 비운 뒤 상태를 같이 준다 — 화면이 다시 조회하지 않아도 되고, "정말 비워졌나" 를
  // 결과가 스스로 증명한다(성공을 말만 하지 않는다).
  writeJson(res, result.ok ? 200 : 500, { ...result, status: readLogFileStatus() });
  return;
};

export const handleUpdateAvailability = async (ctx: RouteCtx): Promise<void> => {
  const { res } = ctx;
  const { checkUpdateAvailability } = await import(
    "../../src/core/update-availability.js"
  );
  const { sourceRoot } = await import("../../src/core/paths.js");
  writeJson(res, 200, await checkUpdateAvailability(sourceRoot()));
  return;
};

export const handleUpdateChangelog = async (ctx: RouteCtx): Promise<void> => {
  const { res, url } = ctx;
  const { readUpdateChangelog } = await import(
    "../../src/core/update-availability.js"
  );
  const { localeFromQuery } = await import("../../src/core/changelog.js");
  const { sourceRoot } = await import("../../src/core/paths.js");
  // 언어는 `/changelog` 와 **같은 규칙**으로 넘긴다 — 두 행이 나란히 있는데 한쪽만
  // 한국어면 그게 더 이상하다(설정 화면이 행 컴포넌트 하나로 둘을 그린다).
  writeJson(
    res,
    200,
    await readUpdateChangelog(sourceRoot(), {
      locale: localeFromQuery(url.searchParams.get("lang")),
    }),
  );
  return;
};

/**
 * `/api/self-update` 응답 본문 — 거절(busy)·미확인(unconfirmed)은 사유 문장(`message`)을 싣는다(2026-11-27 §15). 칩이 «이미 다른 업데이트가
 *  진행 중» 하나로 덮던 사유를 서버 문구(슬래시와 같은 렌더)로 띄운다. 그 밖은 결과 그대로.
 */
export const selfUpdateHttpBody = async (result: { status: string; rollback?: SelfUpdateRollback }): Promise<Record<string, unknown>> => {
  const { formatSelfUpdateResult } = await import("../../src/core/self-update.js");
  const legacy = result.rollback === undefined ? undefined : LEGACY_ROLLED_BACK[result.rollback];
  const body = legacy === undefined ? { ...result } : { ...result, rolledBack: legacy };
  return result.status === "busy" || result.status === "unconfirmed"
    ? { ...body, message: formatSelfUpdateResult(result as Parameters<typeof formatSelfUpdateResult>[0]) }
    : body;
};

/**
 * 종전 응답 키 `rolledBack` — 정의는 그대로 «실패 뒤 코드를 이전 커밋으로 reset 했나»(2026-12-13). 결과 객체가 `rollback` 으로 바뀌며 이
 *  배포된 admin 응답에서 키가 사라지던 것을 이 경계에서만 잇는다. 의존성·이전 빌드 복원까지의 판정은 `rollback` 이고, 여기서 참이어도
 *  «정상» 이 아니다(deps-failed·build-failed 도 코드는 되돌렸다 — 종전 값과 같다). 되돌리기를 시도하지 않은 실패는 종전처럼 키가 없다.
 */
const LEGACY_ROLLED_BACK: Record<SelfUpdateRollback, boolean | undefined> = {
  restored: true,
  "deps-failed": true,
  "build-failed": true,
  "code-failed": false,
  skipped: false,
  "not-attempted": undefined,
};

export const handleSelfUpdate = async (ctx: RouteCtx): Promise<void> => {
  const { res } = ctx;
  const { runSelfUpdate } = await import("../../src/core/self-update.js");
  // restart 는 부팅 시 박힌 전역 레지스트리(setSelfUpdateRestart)가 처리한다 —
  // 도구(update_self) 경로와 같은 배선.
  const result = await runSelfUpdate({});
  writeJson(res, 200, await selfUpdateHttpBody(result));
  return;
};

export const handleRestart = async (ctx: RouteCtx): Promise<void> => {
  const { res } = ctx;
  if (ctx.bus === null) {
    // observer 미연결 = 재시작 트리거 경로 없음. 거짓 200 금지.
    writeJson(res, 503, { error: "control bus not started" });
    return;
  }
  // ★재기동 수단이 없으면 **접수하지 않는다** (2026-10-03). 종전엔 이벤트를 던지자마자 202 를 돌려줬고, 정작 판단은
  //  그 뒤 코어(`restartDaemon`)가 해서 감독자가 없으면 로그에만 «중단» 을 남겼다 — 호출한 쪽(비서·대시보드)은 성공으로
  //  읽었다(외부 설치본 점검용 인스턴스: 202 를 받았는데 PID·가동 시간이 그대로). 판정은 코어의 같은 함수다.
  const { hasSupervisorRespawn, shouldExitForRestart } = await import("../../src/core/restart.js");
  if (!shouldExitForRestart({ platform: process.platform, respawnArranged: hasSupervisorRespawn() })) {
    // ★거절도 로그에 남긴다 — 원격 접속이 안 되는 기계에선 로그가 유일한 흔적이다(토스트는 몇 초 뒤 사라진다).
    console.warn(
      "daemon: 재시작 **거절** (http-bridge:dashboard) — 재기동 수단(감독자)을 찾지 못했다. 지금 종료하면 다시 뜨지 않는다. 데몬은 그대로 유지한다.",
    );
    writeJson(res, 409, { ok: false, restarting: false, error: "no-supervisor" });
    return;
  }
  ctx.bus.publish({
    type: "control.restart",
    ts: Date.now(),
    payload: { source: "http-bridge:dashboard" },
  });
  // 데몬이 곧 종료되므로 즉시 ack(이 응답 후 graceful shutdown 진행).
  writeJson(res, 202, { ok: true, restarting: true });
  return;
};

export const handleChangelog = async (ctx: RouteCtx): Promise<void> => {
  const { res, url } = ctx;
  // ★자리는 **하나**다 — `appRoot()`(헌법 SYSTEM.md 와 같은 분류). 개발 레포엔 루트에 그
  //  파일이 없지만(오버레이가 정본), 그 차이는 **빌드 스크립트**(`bin/copy-dist-assets.mjs`)
  //  가 흡수한다 — 제품 코드에 dev 사정을 넣지 않는다.
  // ★**이름**은 화면 언어가 정한다 (2026-09-02) — v0.46.0 에서 변경 내역을 언어별로 갈랐는데
  //  이 라우트가 `CHANGELOG.md` 한 이름만 읽어 한국어 화면에도 영어가 나왔다. 고르는 판정은
  //  코어(`core/changelog.ts`)가 소유한다 — 여기선 «어느 루트인가»·«어느 언어인가» 만 준다.
  const { readInstalledChangelog, localeFromQuery } = await import(
    "../../src/core/changelog.js"
  );
  const md = await readInstalledChangelog(
    appRoot(),
    localeFromQuery(url.searchParams.get("lang")),
  );
  // 없으면 빈 값으로 정직하게 — 화면이 "찾지 못했습니다" 를 띄운다(빈 화면 금지).
  writeJson(res, 200, { markdown: md });
  return;
};
