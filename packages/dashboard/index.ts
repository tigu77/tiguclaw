/**
 * tiguclaw-dashboard — *외부* process dashboard (architect contract 2026-05-15).
 *
 * 데몬과 분리된 별도 process. http-bridge endpoint 만 통해 통신.
 *  - 정적 HTML serve (`/`, `/index.html`)
 *  - 정적 앱 CSS serve (`/app.css`, dashboard-split Phase1 — ADR 2026-07-16)
 *  - same-origin proxy (`/api/*`) — token server-side 주입, browser 미노출
 *
 * routes:
 *  - GET  /app.css       → 정적 파일 (index.html 과 동일 no-store, 코드는 캐시 안 함)
 *  - GET  /js/<name>.js  → 정적 파일 (dashboard-split Phase2a, js/_manifest.json 화이트리스트)
 *  - GET  /api/inventory → bridge GET  /inventory       (JSON pass)
 *  - GET  /api/inventory-item → bridge GET /inventory-item?source= (JSON pass, 능력 항목 정의 본문·allowlist)
 *  - GET  /api/channels  → bridge GET  /channels        (JSON pass, 라이브 채널 presence 읽기전용)
 *  - GET  /api/context-menu-items → bridge GET /context-menu-items (JSON pass, 컨텍스트메뉴 외부 기여)
 *  - GET  /api/providers → bridge GET  /providers       (JSON pass)
 *  - GET  /api/model-profiles → bridge GET /model-profiles (JSON pass, 모델 프로파일 표시)
 *  - POST /api/set-profile-color → bridge POST /set-profile-color (write, 배지 색)
 *  - POST /api/set-default-profile → bridge POST /set-default-profile (write, 기본 프로파일 포인터 설정)
 *  - POST /api/set-suggestion → bridge POST /set-suggestion (write, 다음 메시지 제안 on/off)
 *  - GET  /api/suggestion → bridge GET /suggestion (read, 현재 값)
 *  - POST /api/set-memory-cap → bridge POST /set-memory-cap (write, 메모리 인덱스 캡)
 *  - GET  /api/memory-cap → bridge GET /memory-cap (read, 현재 값 + 허용 범위)
 *  - POST /api/set-limit-resume → bridge POST /set-limit-resume (write, 한도 자동 이어가기 on/off)
 *  - GET  /api/limit-resume → bridge GET /limit-resume (read, 현재 유효값)
 *  - POST /api/set-egress → bridge POST /set-egress (write, 함께 보낼 채널)
 *  - GET  /api/egress → bridge GET /egress (read, 현재 값 + 가능 채널)
 *  - POST /api/set-session-profile → bridge POST /set-session-profile (write, 이 세션(탭)만 sticky 프로파일)
 *  - POST /api/set-module-enabled → bridge POST /set-module-enabled (write, 모듈 활성/비활성 — P4a-2)
 *  - GET  /api/health    → bridge GET  /health          (JSON pass)
 *  - GET  /api/chat-history → bridge GET /chat-history  (JSON pass, 대화 이력 복원; threadKey qs 통과)
 *  - GET  /api/chat-search → bridge GET /chat-search    (JSON pass, 전 세션 가로질러 채팅 검색)
 *  - GET  /api/all-activity → bridge GET /all-activity  (JSON pass, 전체활동 크로스세션 타임라인)
 *  - GET  /api/session-model → bridge GET /session-model (JSON pass, 이 대화의 모델 선택 + 고를 수 있는 목록)
 *  - GET  /api/sessions  → bridge GET  /sessions        (JSON pass, 멀티세션 탭 목록+프리뷰)
 *  - GET  /api/projects  → bridge GET  /projects        (JSON pass, 프로젝트 목록)
 *  - GET  /api/projects/detail → bridge GET /projects/detail (JSON pass, 프로젝트 상세)
 *  - GET  /api/projects/capability → bridge GET /projects/capability (JSON pass, 프로젝트 전용 스킬·에이전트 본문)
 *  - GET  /api/events    → bridge GET  /events          (SSE pipe)
 *  - POST /api/messages  → bridge POST /messages        (body forward)
 *  - POST /api/uploads   → bridge POST /uploads         (write, 대용량 첨부 생성 — 64KiB 상한 본문)
 *  - PUT  /api/uploads/<id>?offset= → bridge PUT /uploads/<id> (write, 조각 — 순수 파이프·단절 전파)
 *  - POST /api/uploads/release → bridge POST /uploads/release (write, 회수·관측 — 64KiB 상한 본문)
 *  - POST /api/session-name → bridge POST /session-name (write, 세션 커스텀 이름 설정)
 *  - POST /api/restart   → bridge POST /restart         (admin, 데몬 재시작)
 *  - POST /api/cancel-queued → bridge POST /cancel-queued (admin, 대기 중 메시지 취소)
 *  - POST /api/cancel-worker → bridge POST /cancel-worker (write, 진행 중 백그라운드 매니저 취소)
 *  - GET  /api/file-view → bridge GET  /file-view       (JSON pass, Edit 카드 «지금 파일에서 보기» · 파일 보기 창)
 *  - GET  /api/file-target → bridge GET /file-target    (JSON pass, 파일 메뉴의 보내기 직전 확인)
 *  - GET  /api/file-download → bridge GET /file-download (byte pass, 파일 메뉴의 «다운로드»)
 *  - GET  /api/timers    → bridge GET  /timers          (JSON pass, 한 번 타이머 — 백그라운드 패널)
 *  - POST /api/cancel-timer → bridge POST /cancel-timer (write, 타이머 멈추기)
 *  - GET  /api/shells    → bridge GET  /shells          (JSON pass, 백그라운드 셸 관측 레인 시드)
 *  - GET  /api/shell-output → bridge GET /shell-output  (JSON pass, ★비소비 tail 스냅샷 폴링)
 *  - POST /api/kill-shell → bridge POST /kill-shell     (write, 백그라운드 셸 강제 종료)
 *
 * 외부 의존 0 — node 표준 http/fs/path/url 만. Channel/Observer import 0 (외부 client).
 */
import http from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { AsyncLocalStorage } from "node:async_hooks";
import { requestBridgeMessage } from "./bridge-message-request.js";
import { createHash } from "node:crypto";
import { assetFingerprintOf } from "../../src/core/asset-fingerprint.js";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isAllowedHost,
  isLoopbackHostname,
  parseAllowedHosts,
  rebindRejectionMessage,
} from "../../src/core/net/host-guard.js";
import { appRoot, getPaths, sourceRoot } from "../../src/core/paths.js";
import { portListenFailure } from "../../src/core/port-hint.js";
import {
  PLUGIN_ASSET_PREFIX,
  resolvePluginAssetIn,
} from "../../src/core/plugin-assets.js";
import { readThemeCss, withLayer, layerImport } from "../../src/core/theme.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// dashboard-split Phase2 (ADR 2026-07-16) — /js/<name>.js 화이트리스트. _manifest.json
// (로드순서 배열)을 기동 시 1회 읽어 Set 화 — 라우팅 데이터테이블. 매니페스트 없으면 빈
// 화이트리스트(그 phase 이전엔 /js/ 라우트 자체가 무의미 — 404 로 저절로 닫힘).
/**
 * 서빙하는 프런트 자산의 **내용 지문** — 배포마다 바뀌고, 안 바뀌면 그대로다.
 *
 * ★없어서 화면이 늙었다 (2026-08-28 실사용). 새로고침 판정이 **버전**만 봤는데, sync 배포는
 *  버전을 안 올린다 — 오늘 데몬을 28번 재시작하는 동안 브라우저는 **아침 JS 를 그대로**
 *  들고 있었고, 새로 만든 위젯 호스트가 그 화면엔 아예 없었다.
 * ★아이콘엔 이미 내용 해시를 쓰고 있었다(그 주석: *"손 번호를 쓰지 않는다 — 내용 해시는
 *  바뀔 때만 바뀌고 사람이 관리할 것이 없다"*). 같은 규칙을 JS·CSS 에도 적용한다.
 * ★프로세스가 뜰 때 한 번 잰다 — 배포는 프로세스를 갈아치우므로 그걸로 충분하다.
 */
let assetFingerprint = "";

const JS_MANIFEST_PATH = path.join(__dirname, "js", "_manifest.json");
let jsWhitelist: Set<string> = new Set();
try {
  const manifest: unknown = JSON.parse(
    fsSync.readFileSync(JS_MANIFEST_PATH, "utf8"),
  );
  if (Array.isArray(manifest)) {
    jsWhitelist = new Set(manifest.map((n) => path.basename(String(n))));
  }
} catch {
  jsWhitelist = new Set();
}
// 지문은 매니페스트를 읽은 **직후 한 번** 잰다 — 배포가 프로세스를 갈아치우므로 그걸로 족하다.
// 못 재면 빈 값이고, 화면은 종전대로 버전만 비교한다(회귀 0).
try {
  assetFingerprint = assetFingerprintOf(
    ["index.html", "file.html", "app.css", ...[...jsWhitelist].sort().map((n) => `js/${n}`)].map((f) =>
      fsSync.readFileSync(path.join(__dirname, f)),
    ),
  );
} catch {
  assetFingerprint = ""; // 못 재면 화면이 종전대로 버전만 비교한다(회귀 0).
}

import { describeFetchFailure, bridgeFailureLog } from "./bridge-error.js";
import { isSameComputer } from "./same-computer.js";
import { fromLocalBrowser } from "./local-browser.js";

const BRIDGE_PORT = parseInt(process.env.HTTP_BRIDGE_PORT?.trim() || "17011", 10);
// ★**브리지와 같은 기본값이어야 한다** (2026-09-18, 외부 설치본 조사). 종전엔 여기만
// `localhost` 였고 브리지는 `127.0.0.1` 을 듣는다 — 같은 환경변수 이름인데 **기본값이 달랐다.**
// Windows 에서 `localhost` 는 `::1`(IPv6) 을 먼저 가리키는데 브리지는 거기 안 듣는다.
// 평소엔 Node 가 IPv4 로 넘어가 연결되지만, 그 경로가 실패 모드를 하나 더 만든다
// ([[project_telegram_ipv6_blackhole_etimedout]] 과 같은 부류).
const BRIDGE_HOST = process.env.HTTP_BRIDGE_HOST?.trim() || "127.0.0.1";
const BRIDGE_TOKEN = process.env.HTTP_BRIDGE_TOKEN;
const DASHBOARD_PORT = parseInt(process.env.DASHBOARD_PORT?.trim() || "17010", 10);
// loopback 바인딩 기본 — 원격 노출은 tailscale serve(→127.0.0.1:<port> 프록시)가 담당.
// 와일드카드(::)로 바인딩하면 tailscaled 가 잡은 tailnet-IP:<port> 와 EADDRINUSE 충돌 →
// 대시보드가 못 떠 tailscale 프록시가 502 를 낸다. LAN 직접노출 필요 시 env 로 override.
// ★빈 값(`DASHBOARD_HOST=`)도 루프백으로 — `??` 는 "" 를 통과시켜 listen(port, "") = **모든 인터페이스**에 열렸다(2026-10-16 재검토 P3).
//  포트·브리지 값도 같은 규칙(빈 값=기본값)이다 — onboard·doctor 가 그렇게 읽는다.
const DASHBOARD_HOST = process.env.DASHBOARD_HOST?.trim() || "127.0.0.1";
// DNS 리바인딩 방어 — 루프백은 항상 허용, 그 외는 여기에 적은 이름만(원격 접속용).
// 부팅 시 1회 파싱(요청마다 env 를 다시 읽을 이유가 없다 — 값이 바뀌면 재시작이 맞다).
const ALLOWED_HOSTS = parseAllowedHosts(process.env.DASHBOARD_ALLOWED_HOSTS);

if (BRIDGE_TOKEN === undefined || BRIDGE_TOKEN.trim().length === 0) {
  console.error(
    "ERROR: HTTP_BRIDGE_TOKEN required. Same value as daemon. Put in .env to share.",
  );
  process.exit(1);
}

const TOKEN: string = BRIDGE_TOKEN.trim();

/** 이 요청을 보낸 기기가 티구클로가 도는 컴퓨터인가 — 화면(메뉴·누르기)·`/api/file-launch` 의 거절·`/api/file-browser`·플러그인 로그인이 **이 함수 하나**를 쓴다. 브리지가 다른 컴퓨터면 아니다. */
const fromSameComputer = (req: http.IncomingMessage): boolean =>
  isLoopbackHostname(BRIDGE_HOST) &&
  isSameComputer({
    remoteAddress: req.socket.remoteAddress,
    localAddress: req.socket.localAddress,
    host: req.headers.host,
    headerNames: Object.keys(req.headers),
  });

const bridgeUrl = (p: string): string =>
  `http://${BRIDGE_HOST}:${BRIDGE_PORT}${p}`;

/**
 * 이 요청을 보낸 브라우저의 `Accept-Language` — 브리지로 넘기는 요청에 그대로 싣는다 (2026-10-06).
 * ★설정에 언어가 없으면 화면은 브라우저 언어를 따르는데(`localeForViewer`), 같은 화면의 플러그인 문구(구독 인증 버튼)는
 *  데몬이 만든다 — 언어를 안 실으면 그 자리만 기본 언어로 남는다. 프록시 56곳에 인자를 달지 않고 요청 문맥으로 넘긴다.
 */
const viewerLanguage = new AsyncLocalStorage<string>();
const viewerLanguageHeader = (): Record<string, string> => {
  const v = viewerLanguage.getStore();
  return v === undefined ? {} : { "Accept-Language": v };
};

const proxyJson = async (
  res: http.ServerResponse,
  bridgePath: string,
  init?: RequestInit,
): Promise<void> => {
  try {
    // ★답이 끝나기를 기다리는 요청은 기본 fetch(응답 헤더 300초 상한)로 보내지 않는다 — `/messages`(09-24)와 같은 이유.
    //  `/session-fork` 는 부모 대화의 진행 중인 답이 끝난 뒤에 갈라지므로 같은 부류다(10-15 적대 검토 P3: 5분 넘으면 502 인데 서버는 나중에 갈랐다).
    if (bridgePath === "/messages" || bridgePath === "/session-fork" || bridgePath === "/session-carry") {
      const r = await requestBridgeMessage(res, bridgeUrl(bridgePath), TOKEN, String(init?.body ?? ""));
      if (!res.destroyed) {
        res.writeHead(r.status, { "Content-Type": r.contentType });
        res.end(r.text);
      }
      return;
    }
    const r = await fetch(bridgeUrl(bridgePath), {
      ...init,
      headers: {
        ...(init?.headers ?? {}),
        ...viewerLanguageHeader(),
        Authorization: `Bearer ${TOKEN}`,
      },
    });
    const text = await r.text();
    res.writeHead(r.status, {
      "Content-Type":
        r.headers.get("content-type") ?? "application/json; charset=utf-8",
    });
    res.end(text);
  } catch (e) {
    if (res.destroyed) return;
    // ★**로그에 «왜» 를 남긴다** — 종전엔 `fetch failed` 라는 껍데기만 응답에 있고
    //  로그엔 아무것도 없어, 사고 뒤에 원인을 확정할 수 없었다.
    console.warn(bridgeFailureLog(`${BRIDGE_HOST}:${String(BRIDGE_PORT)}`, bridgePath, e));
    res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: `bridge unreachable: ${describeFetchFailure(e)}` }));
  }
};

// 바이너리 프록시(첨부 파일·플러그인 데이터·아이콘) — 토큰 server-side 주입, bridge 의 content-type 보존.
// ★응답 본문은 **파이프**로 흘린다(2026-12-12 대용량 첨부 — 종전엔 `arrayBuffer` 로 통째 모아 파일 크기만큼 메모리를 썼다).
//  상태·헤더 전달 규칙은 그대로다(공유 소비자 — 플러그인 데이터·아이콘도 같은 함수).
/**
 * 브리지가 붙인 **실행 차단 헤더** — 바이트 프록시가 그대로 옮긴다 (2026-10-09 적대 검토).
 *
 * ★종전엔 타입·캐시 두 개만 옮겨서 브리지가 첨부에 단 nosniff·CSP sandbox·attachment 가
 *  **대시보드 오리진에서 통째로 빠졌다.** 브라우저가 실제로 받는 건 이 응답이라, 첨부 파일을
 *  `<script src=/api/attachments/..>` 로 부르면 같은 오리진 스크립트로 실행됐다(실측).
 *  판정(어떤 파일을 막나)은 브리지가 한다 — 여기는 고르지 않고 **있는 것을 옮기기만** 한다.
 * ★응답 헤더 전체를 넘기지 않는 이유: 모르는 헤더를 가장자리에서 열어 주는 것보다 이름을 아는
 *  헤더만 옮기는 쪽이 넓어지지 않는다. 길이(`Content-Length`)는 아래에서 조건을 보고 따로 옮긴다.
 */
const RAW_SAFETY_HEADERS = [
  "x-content-type-options",
  "content-security-policy",
  "content-disposition",
  "referrer-policy", // `/file-open` 의 HTML — 외부 요청에 대시보드 주소를 싣지 않는다
  // 영상·음악의 구간 요청(`/file-open`) — 브리지가 답했을 때만 있다.
  "accept-ranges",
  "content-range",
] as const;
const proxyRaw = async (
  res: http.ServerResponse,
  bridgePath: string,
  extraHeaders: Record<string, string> = {},
): Promise<void> => {
  try {
    const r = await fetch(bridgeUrl(bridgePath), {
      headers: { ...extraHeaders, Authorization: `Bearer ${TOKEN}` },
    });
    const headers: Record<string, string> = {
      "Content-Type": r.headers.get("content-type") ?? "application/octet-stream",
      "Cache-Control": r.headers.get("cache-control") ?? "private, max-age=86400",
    };
    for (const h of RAW_SAFETY_HEADERS) {
      const v = r.headers.get(h);
      if (v !== null) headers[h] = v;
    }
    // 전체 크기 — 브라우저가 받기 진행률을 보인다(2026-12-23). 압축된 응답은 `fetch` 가 풀어 내보내는 바이트와 길이가
    //  다르므로 옮기지 않는다. 상류가 덜 보내고 끊기면 아래 catch 가 연결을 끊어 «다 받음» 이 되지 않는다.
    const length = r.headers.get("content-length");
    if (length !== null && !r.headers.has("content-encoding")) headers["Content-Length"] = length;
    res.writeHead(r.status, headers);
    if (r.body === null) {
      res.end();
      return;
    }
    // 브라우저가 떠나면 파이프가 끊기고 상류 읽기도 멈춘다(아래 catch — 헤더가 나갔으면 응답만 닫는다).
    await pipeline(Readable.fromWeb(r.body as unknown as WebReadableStream<Uint8Array>), res);
  } catch (e) {
    // 본문을 흘리는 중에 끊겼다(브라우저 이탈·브리지 중단) — 응답을 고칠 수 없으니 닫기만 한다.
    if (res.headersSent) {
      res.destroy();
      return;
    }
    // ★**로그에 «왜» 를 남긴다** — 종전엔 `fetch failed` 라는 껍데기만 응답에 있고
    //  로그엔 아무것도 없어, 사고 뒤에 원인을 확정할 수 없었다.
    console.warn(bridgeFailureLog(`${BRIDGE_HOST}:${String(BRIDGE_PORT)}`, bridgePath, e));
    res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: `bridge unreachable: ${describeFetchFailure(e)}` }));
  }
};

const proxySse = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  // ★끊김 감지를 **브리지에 거는 것보다 먼저** 단다 (2026-10-09 적대 검토). 종전엔
  //  `await fetch` 뒤에 붙여서, 그 사이에 떠난 브라우저의 `close` 는 이미 지나간 뒤였다 —
  //  들을 사람이 없는 브리지 연결이 **영구히** 남았다(재연결이 잦을수록 쌓인다).
  //  fetch 자체도 같은 신호로 끊는다(헤더를 기다리는 중에 떠나도 붙잡지 않는다).
  const ac = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let cancelled = false;
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    ac.abort();
    if (reader !== null) {
      reader.cancel().catch(() => {
        /* ignore */
      });
    }
  };
  req.on("close", cancel);
  req.on("error", cancel);
  try {
    const r = await fetch(bridgeUrl("/events"), {
      headers: { Authorization: `Bearer ${TOKEN}` },
      signal: ac.signal,
    });
    if (!r.ok || r.body === null) {
      res.writeHead(r.status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`bridge error ${r.status}`);
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    reader = r.body.getReader();
    const decoder = new TextDecoder();
    while (!cancelled) {
      const { done, value } = await reader.read();
      if (done) break;
      try {
        res.write(decoder.decode(value, { stream: true }));
      } catch {
        cancel();
        break;
      }
    }
    try {
      res.end();
    } catch {
      /* ignore */
    }
  } catch (e) {
    // 브라우저가 떠나서 우리가 끊은 것 — 브리지 실패가 아니다(로그에 «unreachable» 을 남기지 않는다).
    if (cancelled) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
      return;
    }
    // ★SSE 는 헤더가 이미 나갔으면 응답을 못 고친다 — 그래서 **로그가 유일한 기록**이다.
    //  종전엔 그 자리에도 아무것도 안 남겼다.
    console.warn(bridgeFailureLog(`${BRIDGE_HOST}:${String(BRIDGE_PORT)}`, "/events", e));
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`bridge unreachable: ${describeFetchFailure(e)}`);
    }
  }
};

const readBody = async (req: http.IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

/**
 * **상한 있는 본문 읽기** — 업로드 생성·회수 두 POST 전용 (2026-12-12 대용량 첨부 설계 §2-3). 넘으면 `null`(호출부가 413).
 * ★위 `readBody`(무상한)를 쓰지 않는다. 브리지 `readBodyBounded` 와 같은 관례: 선언 길이가 크면 한 바이트도 안 받고,
 *  세다가 넘으면 **읽기를 멈춘다**(초과분을 쌓지도 끝까지 흘려보내지도 않는다 — 소켓은 살려 413 을 쓰고 `Connection: close` 로 닫는다).
 */
const UPLOAD_JSON_BODY_MAX = 64 * 1024;
const readBodyCapped = (req: http.IncomingMessage, limit: number): Promise<string | null> =>
  new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? NaN);
    if (Number.isFinite(declared) && declared > limit) {
      req.pause();
      resolve(null);
      return;
    }
    const chunks: Buffer[] = [];
    let seen = 0;
    const onData = (b: Buffer): void => {
      seen += b.length;
      if (seen > limit) {
        req.off("data", onData);
        req.off("end", onEnd);
        req.pause();
        resolve(null);
        return;
      }
      chunks.push(b);
    };
    const onEnd = (): void => resolve(Buffer.concat(chunks).toString("utf8"));
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", reject);
  });

/**
 * **조각 PUT — 순수 파이프** (2026-12-12 대용량 첨부 설계 §2-3). 본문을 모으지 않는다(요청·응답 둘 다 파이프).
 * ★크기·길이 판정은 **브리지 한 곳**이다 — 여기엔 같은 숫자를 두지 않는다. 토큰은 여기서 붙인다(브라우저 노출 0).
 * ★브라우저 쪽 단절 → 상류 요청을 파기한다(`/messages` 의 `requestBridgeMessage` 와 같은 규칙) — 브리지 PUT 이 중단·롤백·쓰기 소유 해제.
 * ★원요청을 다 보내기 전에 브리지가 답하면(413·409·429 …) 그 답을 전달하고 `Connection: close` · 남은 원요청 읽기를 멈춘다.
 */
const proxyUploadChunk = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  bridgePath: string,
): Promise<void> =>
  new Promise((resolve) => {
    let settled = false;
    const done = (): void => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    const headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` };
    const ct = req.headers["content-type"];
    if (typeof ct === "string") headers["Content-Type"] = ct;
    const cl = req.headers["content-length"];
    if (typeof cl === "string") headers["Content-Length"] = cl;
    const upstream = http.request(bridgeUrl(bridgePath), { method: "PUT", agent: false, headers }, (incoming) => {
      const early = !req.complete;
      if (early) {
        req.unpipe(upstream);
        req.pause();
      }
      res.writeHead(incoming.statusCode ?? 502, {
        "Content-Type": incoming.headers["content-type"] ?? "application/json; charset=utf-8",
        ...(early ? { Connection: "close" } : {}),
      });
      incoming.pipe(res);
      incoming.on("end", () => {
        if (early) upstream.destroy(); // 다 보내지 않은 상류 요청을 남겨 두지 않는다.
        done();
      });
      incoming.on("error", () => {
        res.destroy();
        done();
      });
    });
    upstream.on("error", (e) => {
      if (!res.headersSent && !res.destroyed) {
        console.warn(bridgeFailureLog(`${BRIDGE_HOST}:${String(BRIDGE_PORT)}`, "/uploads/<id>", e));
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8", Connection: "close" });
        res.end(JSON.stringify({ error: `bridge unreachable: ${describeFetchFailure(e)}` }));
      } else if (!res.writableFinished) {
        res.destroy();
      }
      done();
    });
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
      done();
    });
    req.pipe(upstream);
  });

const server = http.createServer((req, res) => {
  const lang = req.headers["accept-language"];
  const handle = async (): Promise<void> => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://localhost:${DASHBOARD_PORT}`);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "invalid request URL" }));
      return;
    }
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    // ★DNS 리바인딩 방어 (2026-08-24) — **CSRF 가드보다 먼저**. 아래 same-origin 검사는
    //  리바인딩을 못 막는다(브라우저가 same-origin 이라고 믿는다). 다른 축이라 둘 다 있어야
    //  하고, 이게 먼저 서야 GET(읽기)도 덮인다 — 아래 가드는 쓰기 메서드만 본다.
    if (!isAllowedHost(req.headers.host, ALLOWED_HOSTS)) {
      console.warn(
        `[dashboard] Host 차단: '${String(req.headers.host ?? "")}' ${method} ${pathname} — DNS 리바인딩 방어`,
      );
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: rebindRejectionMessage(req.headers.host, "DASHBOARD_ALLOWED_HOSTS") }));
      return;
    }

    // ★CSRF 가드 (2026-08-02, 실증으로 확인된 결함) ─────────────────────────────
    //  이 프록시는 `/api/*` 요청에 **브리지 토큰을 서버 쪽에서 붙여** 대신 보낸다.
    //  토큰이 브라우저에 노출되지 않는 건 맞지만, **프록시가 대신 붙여주므로** 사용자가
    //  방문한 아무 웹페이지나 `127.0.0.1:<port>/api/...` 로 POST 하면 그 부작용이 그대로
    //  일어난다. `Content-Type: text/plain` 이면 CORS 프리플라이트도 안 걸린다(단순 요청) —
    //  응답을 못 읽을 뿐 **부작용은 이미 났다**. 실측: `Origin: https://evil.example` 로
    //  `/api/open-path` 를 쏘니 그대로 처리됐다(403 은 경로 화이트리스트 덕이지 CSRF 가 아님).
    //
    //  ★이름을 열거하지 않는다 — **부작용이 있는 메서드 전부**(GET·HEAD 외)를 same-origin
    //   으로 제한한다. 새 POST 엔드포인트가 생겨도 저절로 덮인다.
    //  판정: `Sec-Fetch-Site`(현대 브라우저가 항상 보냄) 우선, 없으면 `Origin` 을 본다.
    //   둘 다 없으면 브라우저가 아니다(curl·스크립트) → 통과시킨다. 로컬 셸에서 쓰는
    //   진단·자동화를 막을 이유가 없고, 막아도 CSRF 방어에 보탬이 안 된다(공격면은 브라우저다).
    if (method !== "GET" && method !== "HEAD") {
      const site = String(req.headers["sec-fetch-site"] ?? "");
      const origin = String(req.headers["origin"] ?? "");
      const sameOrigin =
        site === ""
          ? origin === "" || origin === `http://${req.headers.host ?? ""}`
          : site === "same-origin" || site === "none";
      if (!sameOrigin) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            error: "cross-site request blocked (CSRF) — only the dashboard page can call this.",
          }),
        );
        return;
      }
    }

    // 정적 HTML.
    // `/file.html` = 파일 하나를 보는 새 탭(2026-12-24) — 같은 주입(언어·테마·아이콘)을 받는다.
    if ((pathname === "/" || pathname === "/index.html" || pathname === "/file.html") && method === "GET") {
      try {
        const html = await fs.readFile(
          path.join(__dirname, pathname === "/file.html" ? "file.html" : "index.html"),
          "utf8",
        );
        // ★아이콘 캐시 깨기 — **파일 내용 해시**로 (2026-08-27).
        //  아이콘은 `max-age=86400` 이라(내용이 고정인 자산이니 맞다) 파일을 바꿔도 브라우저가
        //  **하루 동안 옛 것을 계속 쓴다.** 파비콘은 특히 끈질기게 남는다 — 실제로 배경을
        //  뚫어 배포했는데도 화면엔 검은 사각형이 그대로였다.
        //  ★손 번호(`?v=2`)를 쓰지 않는다: 파일을 고치고 번호를 안 올리면 조용히 안 바뀌고,
        //   그 목록은 반드시 드리프트한다([[feedback_hand_maintained_lists]]).
        //   내용 해시는 **바뀔 때만** 바뀌고 사람이 관리할 것이 없다.
        //  실패해도 화면은 뜬다(해시 없이 나가면 종전 동작 = 캐시가 남을 뿐).
        let withHash = html;
        try {
          const stamp = async (file: string): Promise<string> =>
            createHash("sha1")
              .update(await fs.readFile(path.join(__dirname, file)))
              .digest("hex")
              .slice(0, 8);
          const [a, b] = await Promise.all([stamp("icon.png"), stamp("icon-solid.png")]);
          withHash = html
            .replace(/(["'])\/icon\.png\1/g, `$1/icon.png?v=${a}$1`)
            .replace(/(["'])\/icon-solid\.png\1/g, `$1/icon-solid.png?v=${b}$1`);
        } catch {
          /* 해시 실패 — 종전대로 나간다(화면은 정상, 캐시만 늦게 갱신) */
        }

        // ★탭 제목 — 테마 주입과 **따로** 실패한다(한쪽이 던져도 다른 쪽은 산다, 적대 검토 F5). 사용자가 정했으면 첫 렌더부터 그것.
        //  원본 제목(`defaultTitle`)도 같이 넘긴다 — 설정 화면이 «비우면 기본 제목» 으로 돌아갈 자리를 서버가 이미 바꿔 내보내서
        //  화면은 알 길이 없었다(적대 검토 F2). HTML 이스케이프, 치환자는 함수로(`$` 특수문자 — 아래 i18n 과 같은 이유).
        const htmlTitle = /<title>([\s\S]*?)<\/title>/.exec(withHash)?.[1] ?? "";
        const tabTitle: { title: string; defaultTitle: string } = { title: "", defaultTitle: htmlTitle };
        // ★기본 제목도 **화면 언어**로 (2026-10-01) — 원본 `<title>` 은 한국어라 영어 화면 탭에 «티구클로 대시보드» 가 떴다.
        //  신원 표식은 제목이 아니라 `<meta name="application-name">` 이라 바꿔도 안전하다(위 표식 주석).
        try {
          const { translate } = await import("../../src/core/i18n.js");
          const localized = translate("app.title");
          if (localized !== "app.title" && localized !== "") tabTitle.defaultTitle = localized;
        } catch {
          /* 원본 제목이 남는다 */
        }
        try {
          const { readDashboardTitle } = await import("../../src/core/settings.js");
          tabTitle.title = readDashboardTitle();
        } catch {
          /* 기본 제목이 남는다 */
        }
        const shownTitle = tabTitle.title !== "" ? tabTitle.title : tabTitle.defaultTitle;
        if (shownTitle !== htmlTitle) {
          const esc = shownTitle.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
          withHash = withHash.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${esc}</title>`);
        }

        // ★제품 저장소 주소 — 루트 package.json 의 `repository` 에서(손으로 박지 않는다). github 주소만 · 실패하면 비운다(링크 없음).
        //  ★작업 폴더가 아니라 `sourceRoot()` 다 — built 런타임의 대시보드는 cwd 가 `dist/` 라(거기엔 package.json 이 없다) 링크가
        //   조용히 안 떴다(2026-10-01 사용자 «별 관련해서 안 뜬다»). 회귀는 레포 루트에서 띄워 못 봤다.
        try {
          const pkg = JSON.parse(await fs.readFile(path.join(sourceRoot(), "package.json"), "utf8")) as { repository?: { url?: unknown } | string };
          const raw = typeof pkg.repository === "string" ? pkg.repository : String(pkg.repository?.url ?? "");
          const m = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(raw.trim());
          if (m !== null) withHash = withHash.replace(/<a id="repo-star" class="repo-star" href="#" ([^>]*?) hidden /, (_all, mid: string) => `<a id="repo-star" class="repo-star" href="https://github.com/${m[1]}" ${mid} `);
        } catch {
          /* 링크 없이 뜬다 */
        }

        // 보고 있는 기기(2026-12-24) — 파일 메뉴와 누르기가 읽는다. 서버도 `/api/file-launch` 에서 같은 함수로 다시 본다.
        withHash = withHash.replace(
          /<script id="tigu-viewer">[\s\S]*?<\/script>/,
          () => `<script id="tigu-viewer">window.__TIGU_VIEWER__ = ${JSON.stringify({ sameComputer: fromSameComputer(req), platform: process.platform })};</script>`,
        );

        // ★테마 상태 주입 — 실패해도 화면은 뜬다(기본 자리표시자가 남는다).
        let withMode = withHash;
        try {
          const { readTheme, availableThemes } = await import(
            "../../src/core/theme.js"
          );
          // ★설정 화면이 쓸 목록·현재값. 조회 엔드포인트를 따로 만들면 "무슨 테마가 있나"
          //  의 정본이 둘이 된다(언어가 `__TIGU_I18N__.available` 로 이미 그렇게 한다).
          const payload = { theme: readTheme(), themes: availableThemes(), ...tabTitle };
          withMode = withHash.replace(
            /<script id="tigu-appearance">[\s\S]*?<\/script>/,
            () =>
              `<script id="tigu-appearance">window.__TIGU_THEME__ = ${JSON.stringify(
                payload,
              ).replace(/</g, "\\u003c")};</script>`,
          );
        } catch {
          /* 기본 자리표시자(system) 가 남는다 */
        }

        // ★언어 카탈로그 주입 (2026-08-25) — 첫 렌더 전에 있어야 화면이 안 깜빡인다.
        //  실패해도 화면은 뜬다(기본 자리표시자가 남고, 폴백이 키를 그대로 보여준다).
        let withI18n = withMode;
        try {
          const { catalogForClient, localeForViewer } = await import("../../src/core/i18n.js");
          // 설정에 언어가 있으면 그것, 없으면 이 브라우저의 언어(`localeForViewer` — 판정은 거기 한 곳).
          const cat = catalogForClient(localeForViewer(viewerLanguage.getStore()));
          const payload = `<script id="tigu-i18n">window.__TIGU_I18N__ = ${JSON.stringify(cat).replace(/</g, "\\u003c")};</script>`;
          // ★치환자를 **함수로** 넘긴다 (2026-08-25 적대 검토 F2). 문자열로 넘기면 카탈로그
          //  값 안의 `$&`·`` $` ``·`$'`·`$$` 가 `String.replace` 의 특수문자로 해석돼,
          //  `<` 이스케이프를 마친 **뒤에** 페이지 자신의 HTML(`</script>` 포함)이 스크립트
          //  한복판으로 도로 들어간다. 실측: 값 하나에 `` $` `` 만 있어도 DOM 이 +89% 로
          //  부풀고 `window.__TIGU_I18N__` 가 undefined 가 된다(= 화면 전체가 기본 언어).
          //  try/catch 는 안 걸린다 — replace 는 "성공" 하기 때문이다.
          withI18n = withMode.replace(/<script id="tigu-i18n">[\s\S]*?<\/script>/, () => payload);
        } catch {
          /* 카탈로그 실패가 대시보드를 막지 않는다 */
        }
        // no-store — HTML(대시보드 코드)은 매 로드 최신을 받아야 한다. 캐시 헤더 없으면 브라우저가
        // heuristic 캐싱으로 옛 index.html 을 써서 업데이트(버그 픽스)가 일반 새로고침에 반영 안 됨.
        // (vendored .js 는 내용 고정이라 max-age 캐시 유지 — 코드는 index.html 에만 있음.)
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store, must-revalidate",
        });
        res.end(withI18n);
      } catch {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("dashboard html load failed");
      }
      return;
    }

    // 앱 CSS (dashboard-split Phase1, ADR 2026-07-16) — index.html 의 <style> 이 그대로
    // 옮겨온 코드다. index.html 과 동일하게 no-store(옛 코드 잔존 방지, 코드는 캐시 안 함).
    if (pathname === "/app.css" && method === "GET") {
      try {
        const css = await fs.readFile(
          path.join(__dirname, "app.css"),
          "utf8",
        );
        res.writeHead(200, {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "no-store, must-revalidate",
        });
        res.end(withLayer("tigu-base", css, true));
      } catch {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("app.css load failed");
      }
      return;
    }

    /**
     * 선택된 테마 프리셋 — `settings.json` 의 `theme` → `themes/<이름>.css` (2026-08-26).
     *
     * ★언어와 **같은 모양**이다(`locales/<lang>.json` + settings `locale`). 새 개념 0.
     * ★URL 에 이름이 안 실린다 — 이름은 settings 에서만 오므로 주소창으로 경로를 탈출할
     *  여지가 없다. 고른 게 없으면 빈 200(그때는 `app.css` 기본 팔레트가 그대로다).
     */
    if (pathname === "/theme-preset.css" && method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "no-store, must-revalidate",
      });
      // ★감싸지 않고 **가져온다** — 프리셋의 중괄호 오타가 레이어를 탈출하지 못하게.
      //  이유는 `layerImport` 헤더에.
      res.end(layerImport("tigu-preset", "/theme-preset-raw.css"));
      return;
    }

    // 프리셋 원본 — 위 `@import` 의 대상. **감싸지 않는다**(레이어는 import 가 건다).
    if (pathname === "/theme-preset-raw.css" && method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "no-store, must-revalidate",
      });
      res.end(readThemeCss());
      return;
    }

    /**
     * 사용자 테마 오버라이드 — `<home>/theme.css` (2026-08-26).
     *
     * ★**설정 화면이 아니라 파일**인 이유는 둘이다:
     *  ① **오버라이드가 공짜다.** `:root` 변수 76개를 640곳이 읽고 있으므로, 이 파일이
     *     `app.css` **뒤에** 얹히면 캐스케이드가 병합을 대신한다 — 적은 것만 덮이고 나머지는
     *     기본값이다. 우리가 병합 로직을 만들 필요가 없다.
     *  ② ★**파일이면 비서가 고칠 수 있다.** *"테마 좀 더 어둡게 해줘"* 가 된다. 설정 UI 만
     *     있으면 비서는 못 만진다(로드맵 A3 — Layout 은 비서가 읽고 쓰는 데이터여야 한다).
     *
     * 없으면 **빈 200** 이다 — 404 면 콘솔에 매번 에러가 찍혀 진짜 문제를 덮는다.
     * `no-store` 라 새로고침만으로 바로 반영된다(화면은 창이 다시 활성화될 때도 다시 읽는다).
     */
    if (pathname === "/theme.css" && method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "no-store, must-revalidate",
      });
      res.end(layerImport("tigu-user", "/theme-raw.css"));
      return;
    }

    // 사용자 테마 원본 — 위 `@import` 의 대상. 없으면 **빈 200**(404 면 콘솔이 매번 운다).
    if (pathname === "/theme-raw.css" && method === "GET") {
      let css = "";
      try {
        css = await fs.readFile(path.join(getPaths().home, "theme.css"), "utf8");
      } catch {
        // 없으면 없는 것 — 기본 테마 그대로.
      }
      res.writeHead(200, {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "no-store, must-revalidate",
      });
      res.end(css);
      return;
    }

    // 잎(leaf) JS 파일 (dashboard-split Phase2a, ADR 2026-07-16) — index.html 인라인에서
    // 옮겨온 코드다. 화이트리스트(_manifest.json 기반) + path.basename 강제로 경로 탈출 차단.
    // 데이터테이블 1개(jsWhitelist) — 이름별 분기 없음. index.html 과 동일 no-store(코드 캐시 안 함).
    if (pathname.startsWith("/js/") && method === "GET") {
      const base = path.basename(pathname.slice("/js/".length));
      if (!jsWhitelist.has(base)) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      try {
        const js = await fs.readFile(path.join(__dirname, "js", base), "utf8");
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store, must-revalidate",
        });
        res.end(js);
      } catch {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`js/${base} load failed`);
      }
      return;
    }

    // 정적 vendored 마크다운 파서 (marked, 단일파일·외부 의존 0).
    // 브랜드 아이콘 — 내용이 고정이라 vendored 자산과 같은 캐시 정책(앱 CSS/JS 의
    // no-store 와 다르다 — 매 요청 재전송할 이유가 없다).
    //
    // ★**둘로 나뉜다** (2026-08-27 사용자 지적: "테마를 바꾸니 검은색 주변이 좀 그러네").
    //  - `icon.png`       배경을 뚫은 것 — 화면 안 브랜드·파비콘. 어느 테마에도 얹힌다.
    //  - `icon-solid.png` 배경이 있는 것 — **apple-touch 전용**. iOS 는 홈 화면 아이콘의
    //    투명을 **검게 합성**해서, 뚫은 걸 주면 지금과 똑같거나 더 나빠진다.
    //  ★뚫을 때 "어두운 픽셀 제거" 로 하면 **게 몸통의 긁힘 무늬까지 뚫린다**(실측
    //   `23,2,0`). 배경은 푸른 기(B>R)·게 그림자는 붉은 기(R>B)라 색상으로 갈랐다.
    //  ★★이름을 **열거하지 않는다** (2026-09-02). 종전엔 두 이름이 손으로 적혀 있었고,
    //   세 번째(`plugin-default.png`)를 넣는 순간 그 목록이 곧 드리프트가 된다
    //   ([[feedback_hand_maintained_lists]]). 규칙은 «대시보드 폴더의 png» 하나다 —
    //   모양으로 판정하므로 경로 탈출(`../`·하위 폴더)은 성립하지 않는다.
    if (/^\/[a-z0-9][a-z0-9-]*\.png$/.test(pathname) && method === "GET") {
      try {
        const buf = await fs.readFile(path.join(__dirname, path.basename(pathname)));
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(buf);
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("icon not found");
      }
      return;
    }

    /**
     * 플러그인 자산 — `/plugin-asset/<plugin>/<경로>` (2026-08-28, 위젯 플랫폼 §E.1).
     *
     * ★위젯의 **브라우저 코드**를 플러그인이 들고 올 수 있게 하는 유일한 길이다. 종전엔
     *  대시보드가 파일마다 라우트를 손으로 썼는데(marked·mermaid·highlight, 아래), 그건
     *  **대시보드 자기 자산**이라 이 라우트로 흡수하지 않는다 — 그 디렉터리엔 `index.js`
     *  소스가 같이 있어서 확장자 허용만으로는 샌다. 여기 base 는 `plugins/<name>/web/` 라
     *  **구조적으로** 브라우저용 파일만 들어 있다.
     *
     * ★**판정은 여기 없다** — `core/plugin-assets.ts` 의 순수 함수가 한다. 경로 트래버설은
     *  정규식으로 지킬 수 있는 종류가 아니라 회귀가 **실제로 뚫어봐야** 하고, 그러려면
     *  서버를 안 띄우고 부를 수 있어야 한다(principle-check Q7).
     *
     * ★캐시를 안 건다. 플러그인 자산은 `/update` 로 바뀌는데 버전 지문이 없다 —
     *  하루짜리 캐시를 걸면 **업데이트 후에도 옛 위젯이 뜬다**(그게 훨씬 나쁘다).
     *  필요해지면 그때 지문을 붙인다(지금 없는 문제를 위한 최적화 금지).
     */
    if (pathname.startsWith(PLUGIN_ASSET_PREFIX) && method === "GET") {
      // 번들이 앞, 홈이 뒤 — 로더와 **같은 우선순위**다(같은 이름이면 번들이 이긴다).
      const r = resolvePluginAssetIn(
        [path.join(appRoot(), "plugins"), getPaths().commonPlugins],
        pathname,
        existsSync,
      );
      // ★막힌 이유를 밖에 알려주지 않는다 — 그 자체가 탐색 도구가 된다. 전부 404.
      if (!r.ok) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("not found");
        return;
      }
      try {
        const buf = await fs.readFile(r.file);
        res.writeHead(200, { "Content-Type": r.contentType, "Cache-Control": "no-store" });
        res.end(buf);
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("not found");
      }
      return;
    }

    if (pathname === "/marked.min.js" && method === "GET") {
      try {
        const js = await fs.readFile(
          path.join(__dirname, "marked.min.js"),
          "utf8",
        );
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(js);
      } catch {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("marked.min.js load failed");
      }
      return;
    }

    /**
     * 정적 vendored 다이어그램 렌더러 (mermaid v11, 단일파일·외부 의존 0·CDN 0).
     *
     * ★**3.4MB 다** — 나머지 자산을 다 합친 것보다 크다. 그래서 `index.html` 이 미리 걸지
     *  않는다: 화면이 `` ```mermaid `` 블록을 **실제로 만났을 때만** 이 URL 을 부른다
     *  (`markdown.js` 의 지연 로드). 다이어그램을 안 쓰는 사용자는 1바이트도 안 받는다.
     * ★로컬(127.0.0.1) 이라 첫 로드도 디스크 읽기 한 번이다 — CDN 을 안 쓰는 이유이기도 하다
     *  (오프라인·사내망에서 깨지면 안 되고, 외부로 요청이 나가서도 안 된다).
     */
    if (pathname === "/mermaid.min.js" && method === "GET") {
      try {
        const js = await fs.readFile(path.join(__dirname, "mermaid.min.js"), "utf8");
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(js);
      } catch {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("mermaid.min.js load failed");
      }
      return;
    }

    // 정적 vendored 코드 하이라이터 (highlight.js v11, 단일파일·외부 의존 0·CDN 0).
    if (pathname === "/highlight.min.js" && method === "GET") {
      try {
        const js = await fs.readFile(
          path.join(__dirname, "highlight.min.js"),
          "utf8",
        );
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(js);
      } catch {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("highlight.min.js load failed");
      }
      return;
    }

    // API proxy — token browser 미노출.
    if (pathname === "/api/inventory" && method === "GET") {
      await proxyJson(res, "/inventory");
      return;
    }
    // 오늘 로그 상태·비우기 — bridge GET /log-status(read) · POST /log-clear(admin).
    // 설정 뷰의 「로그」 항목이 소비. 비우기는 truncate 로만(지우기·옮기기 없음).
    if (pathname === "/api/log-status" && method === "GET") {
      await proxyJson(res, "/log-status");
      return;
    }
    if (pathname === "/api/log-clear" && method === "POST") {
      await proxyJson(res, "/log-clear", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      return;
    }
    // 업데이트 가용성 — bridge GET /update-availability (read). 헤더 칩이 소비.
    // ★이 경로 목록은 화이트리스트가 맞다(드리프트 신호 아님) — 브라우저가 브리지의
    //  아무 엔드포인트나 부르지 못하게 막는 게 목적이라, 한 줄이 곧 한 번의 허용 결정이다.
    if (pathname === "/api/update-availability" && method === "GET") {
      await proxyJson(res, "/update-availability");
      return;
    }
    // 자가 업데이트 실행 — bridge POST /self-update (admin). 헤더 칩의 확인 팝업이 소비.
    if (pathname === "/api/self-update" && method === "POST") {
      await proxyJson(res, "/self-update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      return;
    }
    // 인벤토리 항목 정의 본문 — bridge GET /inventory-item?source= (read). source 쿼리 그대로
    // 변경 이력 — bridge GET /changelog (read). 설정 뷰가 마크다운으로 렌더한다.
    if (pathname === "/api/changelog" && method === "GET") {
      // ★쿼리를 **그대로 넘긴다**(`?lang=` — 2026-09-02). 종전엔 경로만 넘겨서, 화면이
      //  언어를 실어도 브리지엔 도착하지 않았다. 프록시가 사슬 가운데 토막이라 양끝만
      //  보면 안 보인다([[feedback_verify_before_asserting]] — 실제로 그렇게 놓쳤다).
      //  검증은 브리지가 한다(`localeFromQuery`) — 여기서 다시 판정하면 규칙이 두 벌이 된다.
      await proxyJson(res, "/changelog" + (url.search ?? ""));
      return;
    }
    // 플러그인 관리 — bridge GET /plugins (read) · POST /plugins/action (admin).
    // 홈 위젯 배치 — bridge GET /home-widgets (read) · POST (write).
    // ★POST 는 **켜기/끄기 한 축**이다(2026-09-08). 순서·크기·config 는 여전히
    //  `configure_home` 도구만 쓴다 — 가장자리는 판단하지 않는다.
    if (pathname === "/api/home-widgets" && method === "GET") {
      await proxyJson(res, "/home-widgets");
      return;
    }
    if (pathname === "/api/home-widgets" && method === "POST") {
      await proxyJson(res, "/home-widgets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: await readBody(req),
      });
      return;
    }
    // 위젯 순서(2026-10-20, 위젯 패널 끌어서 놓기) — 판정(순열·충돌)은 코어. 409 = 그새 바뀜.
    if (pathname === "/api/home-widgets/order" && method === "POST") {
      await proxyJson(res, "/home-widgets/order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: await readBody(req),
      });
      return;
    }
    // 플러그인 데이터 라우트 (2026-08-28, 위젯 플랫폼 §E.2) — 홈 위젯이 값을 받는 길.
    // ★**프리픽스 하나**다. 플러그인마다 여기 한 줄씩 늘면 그게 곧 드리프트 자리다 —
    //  이 파일은 판정을 안 한다(모르는 플러그인·라우트는 bridge 가 404 로 답한다).
    // ★`proxyRaw` 다 — 이 라우트는 JSON 도 **바이트**도 낸다(지도 타일). `proxyJson` 은
    //  `text()` 로 읽어 바이너리를 깨뜨린다. raw 는 content-type·cache-control 을 그대로
    //  보존하므로 두 반환형이 **한 경로**로 지난다(분기 0).
    if (pathname.startsWith("/api/plugin-data/") && method === "GET") {
      const rest = pathname.slice("/api/plugin-data/".length);
      await proxyRaw(res, "/plugin-data/" + rest + (url.search ?? ""));
      return;
    }
    if (pathname === "/api/plugins" && method === "GET") {
      await proxyJson(res, "/plugins");
      return;
    }
    // 설치·제거·켜기·끄기 **+ 설정 한 칸 쓰기**(2026-08-28, §D). 액션이 늘어도 이 분기는
    // 안 는다 — 판정은 전부 bridge 뒤 코어에 있다(가장자리는 판단하지 않는다).
    if (pathname === "/api/plugins/action" && method === "POST") {
      await proxyJson(res, "/plugins/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: await readBody(req),
      });
      return;
    }
    // 업데이트 내역 — bridge GET /update-changelog (read). 같은 `{ markdown }` 모양이라
    // 설정 뷰가 「변경 이력」과 **같은 행 컴포넌트**로 그린다.
    if (pathname === "/api/update-changelog" && method === "GET") {
      await proxyJson(res, "/update-changelog" + (url.search ?? ""));
      return;
    }
    // 전달(bridge 가 allowlist 검사 후 파일 재-Read). 능력 상세뷰 본문 섹션이 소비.
    // 플러그인 아이콘 — 바이너리라 raw 프록시(첨부와 동형). 없으면 브리지가 404 를 주고
    // 화면이 기본 아이콘으로 떨어진다. 쿼리를 그대로 넘긴다.
    if (pathname === "/api/plugin-icon" && method === "GET") {
      await proxyRaw(res, "/plugin-icon" + (url.search ?? ""));
      return;
    }
    if (pathname === "/api/inventory-item" && method === "GET") {
      const qs = url.search ?? "";
      await proxyJson(res, "/inventory-item" + qs);
      return;
    }
    // 라이브 채널 presence — bridge GET /channels (read 토큰 server-side 주입). 채널 1급
    // 읽기전용 뷰(ADR 2026-07-16 §D4 Phase A). /api/inventory 와 동형 패턴.
    if (pathname === "/api/channels" && method === "GET") {
      await proxyJson(res, "/channels");
      return;
    }
    // MCP 서버가 제공하는 도구 상세(설명·파라미터) — 능력 뷰에서 항목을 열 때만 요청된다.
    if (pathname === "/api/mcp-tools" && method === "GET") {
      const name = url.searchParams.get("name") ?? "";
      await proxyJson(res, `/mcp-tools?name=${encodeURIComponent(name)}`);
      return;
    }
    // «현재 세션 컨텍스트» 스냅샷 — 쿼리(`threadKey`)를 통째로 넘긴다(아래 worker-jobs 와 같은 규칙).
    if (pathname === "/api/session-context" && method === "GET") {
      await proxyJson(res, `/session-context${url.search}`);
      return;
    }
    // 이 대화의 모델 선택(컴포저 드롭다운) — 쿼리(`threadKey`)를 통째로 넘긴다.
    if (pathname === "/api/session-model" && method === "GET") {
      await proxyJson(res, `/session-model${url.search}`);
      return;
    }
    // 실행 중 백그라운드 잡 하이드레이션(대시보드 부팅 시 라벨 복원 — worker.started SSE 놓친 경우).
    if (pathname === "/api/worker-jobs" && method === "GET") {
      // ★쿼리를 **통째로** 넘긴다 — `?jobId=` 단건 갈래(카드 펼침 시 지시문 원문)가 이 프록시를
      //  탄다. 안 넘기면 단건 요청이 조용히 «목록» 으로 떨어지고, 끝난 잡은 목록에 없으므로
      //  화면이 «원문이 사라졌다» 고 잘못 말한다.
      //  ★첫 판은 `jobId` **하나만 골라** 재조립했는데, 그건 손 목록이다 — 두 번째 파라미터가
      //   생기는 순간 조용히 버려진다. 바로 아래 `/endpoint-calls${url.search}` 를 포함해
      //   이 파일의 라우트 10곳이 이미 통째로 넘긴다([[feedback_hand_maintained_lists]]).
      await proxyJson(res, `/worker-jobs${url.search}`);
      return;
    }
    // 엔드포인트 호출 이력 (2026-08-01) — 뷰가 열릴 때 과거를 채운다. 종전엔 라이브 SSE
    // 로만 쌓아 새로고침·재시작이면 전멸했다. 쿼리(limit)를 그대로 넘긴다.
    if (pathname === "/api/endpoint-calls" && method === "GET") {
      await proxyJson(res, `/endpoint-calls${url.search}`);
      return;
    }
    // 컨텍스트메뉴 외부 기여 — bridge GET /context-menu-items (read 토큰 server-side 주입).
    // `_workspace/context-menu_architect_contract.md` §2.3. /api/inventory 와 동형 패턴.
    if (pathname === "/api/context-menu-items" && method === "GET") {
      await proxyJson(res, "/context-menu-items");
      return;
    }
    // 슬래시 명령 목록 — bridge GET /commands (read 토큰 server-side 주입). 대시보드 팝업.
    if (pathname === "/api/commands" && method === "GET") {
      await proxyJson(res, "/commands");
      return;
    }
    if (pathname === "/api/providers" && method === "GET") {
      await proxyJson(res, "/providers");
      return;
    }
    // 모델 프로파일 — bridge GET /model-profiles (read 토큰 server-side 주입). 대시보드 표시.
    if (pathname === "/api/model-profiles" && method === "GET") {
      await proxyJson(res, "/model-profiles");
      return;
    }
    // 기본 프로파일 포인터 설정 — bridge POST /set-default-profile (write 토큰 server-side
    // 주입, browser 미노출). body{name} 그대로 전달 — /api/session-name 과 동일 메커니즘.
    // 프로파일 배지 색 — bridge POST /set-profile-color (write 토큰 server-side 주입).
    if (pathname === "/api/set-profile-color" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/set-profile-color", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    if (pathname === "/api/set-default-profile" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/set-default-profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // 다음 메시지 제안 on/off — bridge (write 토큰 server-side 주입, browser 미노출).
    // /set-default-profile 과 동형: 설정 화면 토글이 부르고, settings.json 한 키만 바뀐다.
    // 메모리 인덱스 캡 — 설정 화면 슬라이더가 부른다. `0` 은 끄기.
    //  /set-suggestion 과 동형(write 토큰 server-side 주입, browser 미노출).
    if (pathname === "/api/compaction-settings" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/compaction-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    if (pathname === "/api/set-memory-cap" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/set-memory-cap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    if (pathname === "/api/memory-cap" && method === "GET") {
      await proxyJson(res, "/memory-cap");
      return;
    }
    // 한도 자동 이어가기 on/off — 설정 화면 한 줄이 읽고 쓴다. /set-memory-cap 과 동형(write 토큰 server-side 주입).
    if (pathname === "/api/set-limit-resume" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/set-limit-resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    if (pathname === "/api/limit-resume" && method === "GET") {
      await proxyJson(res, "/limit-resume");
      return;
    }
    // 작업자 알림(notify_owner) on/off — 설정 화면 한 줄이 읽고 쓴다. /set-limit-resume 과 동형(write 토큰 server-side 주입).
    if (pathname === "/api/set-notify-owner" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/set-notify-owner", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    if (pathname === "/api/notify-owner" && method === "GET") {
      await proxyJson(res, "/notify-owner");
      return;
    }
    if (pathname === "/api/set-suggestion" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/set-suggestion", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // 화면 언어 — bridge (write 토큰 server-side 주입). /set-suggestion 과 동형.
    // ★읽기 엔드포인트는 **안 만든다** — 현재 언어와 설치 목록은 이미 index.html 에 주입되는
    //  카탈로그(`window.__TIGU_I18N__`)에 실려 있다. 새로 만들면 정본이 둘이 된다.
    if (pathname === "/api/set-locale" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/set-locale", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // 화면 밝기·테마 프리셋 — 설정 화면의 두 줄이 쓴다.
    // ★읽기 엔드포인트는 **안 만든다** — 현재값과 설치 목록은 이미 index.html 에 주입된다
    //  (`window.__TIGU_THEME__`). 언어와 같은 규약이다: 만들면 정본이 둘이 된다.
    if (pathname === "/api/set-theme" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/set-theme", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // egress 채널(전역) — 컴포저 셀렉터가 읽고 쓴다. write 토큰은 server-side 주입.
    if (pathname === "/api/set-egress" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/set-egress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    if (pathname === "/api/egress" && method === "GET") {
      await proxyJson(res, "/egress", { method: "GET" });
      return;
    }
    // 현재 값 조회 — 설정 화면 초기 렌더용(읽기).
    if (pathname === "/api/suggestion" && method === "GET") {
      await proxyJson(res, "/suggestion", { method: "GET" });
      return;
    }
    // 세션(탭) 모델 프로파일 설정 — bridge POST /set-session-profile (write 토큰 server-side
    // 주입, browser 미노출). body{threadKey,profile} 그대로 전달 — /set-default-profile 과 동형.
    // 전역 default 는 안 건드림(세션 스코프). ADR model-dropdown §3-b.
    if (pathname === "/api/set-session-profile" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/set-session-profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // 모듈 활성/비활성 — bridge POST /set-module-enabled (write 토큰 server-side 주입). P4a-2
    // 프런트(view-providers.js)가 body{name,enabled} 그대로 전달 — /set-default-profile 과 동형.
    // 구독 인증(2026-09-05) — 목록은 읽기, 시작·마무리는 admin(브리지 role 표가 집행한다).
    // ★붙여넣은 값(리다이렉트 주소·토큰)은 그대로 통과시키고 **여기서 로그에 안 남긴다.**
    if (pathname === "/api/auth-providers" && method === "GET") {
      await proxyJson(res, "/auth-providers");
      return;
    }
    // 한도 조회는 **상세를 열 때** provider 하나만 — 목록이 느린 조회를 안 기다린다.
    // 명시 강제 갱신은 기존 Host/CSRF 보호를 통과한 POST만 나른다.
    if (pathname === "/api/auth-usage" && (method === "GET" || method === "POST")) {
      if (method === "GET" && url.searchParams.getAll("force").includes("1")) {
        res.writeHead(405, { "Allow": "POST", "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Use POST to refresh usage" }));
        return;
      }
      await proxyJson(res, "/auth-usage" + url.search, { method });
      return;
    }
    if (
      (pathname === "/api/auth-login-begin" || pathname === "/api/auth-login-finish") &&
      method === "POST"
    ) {
      const body = await readBody(req);
      await proxyJson(res, pathname.replace("/api", ""), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    if (pathname === "/api/auth-setup" && (method === "GET" || method === "POST")) {
      if (method === "GET") { await proxyJson(res, "/auth-setup" + url.search); return; }
      // 로그인 방식은 보고 있는 기기에 달렸다 — 화면의 말이 아니라 여기서 판정해 싣는다(파일 메뉴와 같은 함수).
      let body = await readBody(req);
      try { body = JSON.stringify({ ...(JSON.parse(body) as Record<string, unknown>), sameComputer: fromSameComputer(req) }); } catch { /* JSON 이 아니면 브리지가 거절한다 */ }
      await proxyJson(res, "/auth-setup", { method: "POST", headers: { "Content-Type": "application/json" }, body });
      return;
    }
    if (pathname === "/api/set-module-enabled" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/set-module-enabled", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // ★브리지 health 에 **자산 지문**을 얹는다 (2026-08-28). 화면이 "새 프런트가 나왔나" 를
    //  판단하는 재료인데, 종전엔 `version` 뿐이라 **sync 배포(버전 동일)에선 영영 안 바뀌었다**
    //  — 오늘 28번 재시작하는 동안 브라우저는 아침 JS 를 그대로 들고 있었다.
    //  브리지는 자기 자산을 모르므로 여기서 더한다(프록시 + 보강). 실패해도 종전 동작.
    if (pathname === "/api/health" && method === "GET") {
      try {
        const r = await fetch(bridgeUrl("/health"), {
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        const body = (await r.json()) as Record<string, unknown>;
        res.writeHead(r.status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ...body, assets: assetFingerprint }));
      } catch {
        await proxyJson(res, "/health"); // 못 얹으면 그냥 넘긴다(화면은 버전만 본다).
      }
      return;
    }
    // 대화 이력 — bridge GET /chat-history (read 토큰 server-side 주입). 대시보드가 SSE
    // 연결 전에 과거 채팅 버블을 복원하는 데 사용. limit 쿼리는 그대로 전달.
    if (pathname === "/api/chat-history" && method === "GET") {
      const qs = url.search ?? "";
      await proxyJson(res, "/chat-history" + qs);
      return;
    }
    // 채팅 검색(전 세션 가로질러) — bridge GET /chat-search. q/limit/threadKey 그대로 전달.
    if (pathname === "/api/chat-search" && method === "GET") {
      const qs = url.search ?? "";
      await proxyJson(res, "/chat-search" + qs);
      return;
    }
    // 전체활동(크로스세션) — bridge GET /all-activity (read 토큰 server-side 주입).
    // _workspace/all-activity_architect_contract.md §1.3. /api/chat-history 와 동일 메커니즘
    // (limit/beforeTs 쿼리 그대로 전달), threadKey 스코프 없음(전 스레드 병합이 본질).
    if (pathname === "/api/all-activity" && method === "GET") {
      const qs = url.search ?? "";
      await proxyJson(res, "/all-activity" + qs);
      return;
    }
    // 세션 목록 — bridge GET /sessions (read 토큰 server-side 주입). 대시보드 멀티세션
    // 탭 picker(존재하는 dashboard: 세션 + 프리뷰). /api/providers 패턴 동형.
    if (pathname === "/api/sessions" && method === "GET") {
      await proxyJson(res, "/sessions");
      return;
    }
    // 프로젝트 목록 — bridge GET /projects (read 토큰 server-side 주입). 대시보드 그리드.
    if (pathname === "/api/projects" && method === "GET") {
      await proxyJson(res, "/projects");
      return;
    }
    // 이 세션에 연결한 프로젝트 — 조회(read)·연결·해제(write). 판단은 코어, 여기는 배관(2026-10-08).
    if (pathname === "/api/session-projects" && method === "GET") {
      await proxyJson(res, `/session-projects${url.search}`);
      return;
    }
    if (pathname === "/api/session-projects" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/session-projects", { method: "POST", headers: { "Content-Type": "application/json" }, body });
      return;
    }
    // 프로젝트 전용 능력 본문 — bridge GET /projects/capability?path=&kind=&name= (read).
    // 프로젝트 상세에서 스킬·에이전트 행을 **누를 때만** 부른다(목록엔 본문을 안 싣는다).
    if (pathname === "/api/projects/capability" && method === "GET") {
      const qs = url.search ?? "";
      await proxyJson(res, "/projects/capability" + qs);
      return;
    }
    // 프로젝트 상세 — bridge GET /projects/detail?path= (read). path 쿼리 그대로 전달.
    if (pathname === "/api/projects/detail" && method === "GET") {
      const qs = url.search ?? "";
      await proxyJson(res, "/projects/detail" + qs);
      return;
    }
    // 첨부 파일 서빙 — bridge GET /attachments/<rel> (read 토큰 server-side 주입). 대시보드
    // 이력 이미지/파일 렌더용. rel 은 encoded 그대로 전달(bridge 가 decode + traversal 방어).
    if (pathname.startsWith("/api/attachments/") && method === "GET") {
      // 쿼리도 넘긴다 — 받는 이름(`name`)·저장 강제(`download`)를 브리지가 헤더로 만든다(종전엔 경로만 넘겨 해시 이름으로 받아졌다).
      await proxyRaw(res, "/attachments/" + pathname.slice("/api/attachments/".length) + url.search);
      return;
    }
    if (pathname === "/api/events" && method === "GET") {
      await proxySse(req, res);
      return;
    }
    // 대용량 첨부(2026-12-12 설계 §2-3) — 생성·회수는 작은 JSON(64KiB 상한, 무상한 readBody 를 쓰지 않는다) → 브리지 그대로.
    if ((pathname === "/api/uploads" || pathname === "/api/uploads/release") && method === "POST") {
      const body = await readBodyCapped(req, UPLOAD_JSON_BODY_MAX);
      if (body === null) {
        res.writeHead(413, { "Content-Type": "application/json; charset=utf-8", Connection: "close" });
        res.end(JSON.stringify({ error: "request body too large" }));
        return;
      }
      await proxyJson(res, pathname.slice("/api".length), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // 조각 PUT — 순수 파이프(쿼리 `?offset=` 그대로). CSRF·Host 가드는 위에서 비-GET 전부에 이미 걸렸다.
    if (pathname.startsWith("/api/uploads/") && method === "PUT") {
      await proxyUploadChunk(req, res, "/uploads/" + pathname.slice("/api/uploads/".length) + url.search);
      return;
    }
    if (pathname === '/api/next-requests' && (method === 'GET' || method === 'POST')) {
      res.setHeader('Cache-Control', 'no-store');
      await proxyJson(res, '/next-requests' + url.search, method === 'POST' ? {
        method, headers: { 'Content-Type': 'application/json' }, body: await readBody(req),
      } : {});
      return;
    }
    if (pathname === "/api/messages" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // 음성입력 전사(🎤, 2026-07-18) — bridge POST /transcribe (write 토큰 server-side 주입,
    // browser 미노출). /api/messages 동형 프록시. body{dataBase64,mimeType} 그대로 전달.
    if (pathname === "/api/transcribe" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/transcribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // 세션 커스텀 이름 설정 — bridge POST /session-name (write 토큰 server-side 주입,
    // browser 미노출). 계약 _workspace/session-tabs_architect_contract.md §3-3.
    // body{threadKey,name} 그대로 전달 — /api/messages 와 동일 메커니즘.
    if (pathname === "/api/session-name" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/session-name", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // 세션 보관/복원 — bridge POST /session-archive. 탭 "닫기" 의 서버 정본(비파괴 — 대화
    // 기록은 그대로, 목록에서만 숨김). 로컬 localStorage 만 쓰던 종전엔 기기마다 갈렸다.
    if (pathname === "/api/session-archive" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/session-archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // 대화 가지치기 — bridge POST /session-fork. 새 대화(가지)를 만들고 화면이 새 탭으로 연다.
    if (pathname === "/api/session-fork" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/session-fork", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // 가지 결론을 원래 대화로 — bridge POST /session-carry. 가지 비서의 정리를 기다리므로 /messages 와 같은 대기 경로.
    if (pathname === "/api/session-carry" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/session-carry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // 데몬 재시작 — bridge POST /restart (admin 토큰 server-side 주입, browser 미노출).
    if (pathname === "/api/restart" && method === "POST") {
      await proxyJson(res, "/restart", { method: "POST" });
      return;
    }
    // 대기 중 메시지 취소 — bridge POST /cancel-queued (admin 토큰 server-side 주입,
    // browser 미노출). ADR 2026-07-15. body{threadKey,correlationId} 그대로 전달.
    if (pathname === "/api/cancel-queued" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/cancel-queued", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // 진행 중 백그라운드 매니저 취소 — bridge POST /cancel-worker (write 토큰 server-side
    // 주입, browser 미노출). 2026-07-16. body{jobId} 그대로 전달, /api/cancel-queued 와
    // 동일 프록시 메커니즘(POST /api/messages 동형).
    if (pathname === "/api/cancel-worker" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/cancel-worker", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }
    // Edit·Write 카드의 «지금 파일에서 보기»(2026-10-21)·파일 보기 창 — 쿼리(path·rel)를 통째로 넘긴다.
    if (pathname === "/api/file-view" && method === "GET") {
      await proxyJson(res, `/file-view${url.search}`);
      return;
    }
    // 파일 메뉴의 보내기 직전 확인(2026-12-22) — 진짜 경로·이름만 온다.
    if (pathname === "/api/file-target" && method === "GET") {
      await proxyJson(res, `/file-target${url.search}`);
      return;
    }
    // 새 탭에서 바로 보는 PDF·이미지·영상·음악(2026-12-24) — 형식과 차단 헤더는 브리지가 정한다. 영상·음악은 구간 요청을 넘긴다.
    //  `/api/file-open/<이름>` 의 이름은 브라우저 탭 제목용이라 버린다(2026-12-31) — 무엇을 여는지는 쿼리만 정한다.
    if ((pathname === "/api/file-open" || pathname.startsWith("/api/file-open/")) && method === "GET") {
      const range = req.headers.range;
      await proxyRaw(res, `/file-open${url.search}`, range === undefined ? {} : { Range: range });
      return;
    }
    // 기본 앱으로 열기·폴더에서 보기(2026-12-24) — 창은 티구클로가 도는 컴퓨터에 뜨므로 **그 컴퓨터에서 보고 있을 때만**.
    if (pathname === "/api/file-launch" && method === "POST") {
      const body = await readBody(req);
      if (!fromSameComputer(req)) {
        const { translate } = await import("../../src/core/i18n.js");
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: translate("srv.fileLaunch.otherDevice") }));
        return;
      }
      await proxyJson(res, "/file-launch", { method: "POST", headers: { "Content-Type": "application/json" }, body });
      return;
    }
    // HTML 원본을 이 컴퓨터의 기본 웹 브라우저로(2026-12-30) — **이 컴퓨터의 브라우저에서 누른 것이 확실할 때만** 브리지에 넘긴다. 아니면 화면이 새 탭으로 연다.
    if (pathname === "/api/file-browser" && method === "POST") {
      const body = await readBody(req);
      if (!fromSameComputer(req) || !(await fromLocalBrowser(req))) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ result: "no" }));
        return;
      }
      await proxyJson(res, "/file-browser", { method: "POST", headers: { "Content-Type": "application/json" }, body });
      return;
    }
    // 파일 메뉴의 «다운로드»(2026-12-23) — 첨부와 같은 바이트 파이프(차단 헤더도 같이 옮긴다).
    if (pathname === "/api/file-download" && method === "GET") {
      await proxyRaw(res, `/file-download${url.search}`);
      return;
    }
    // 한 번 타이머(2026-10-20) — 백그라운드 패널이 건 대화 쪽에 보여 주고 멈춘다. /api/worker-jobs·/api/cancel-worker 동형.
    if (pathname === "/api/timers" && method === "GET") {
      await proxyJson(res, "/timers");
      return;
    }
    if (pathname === "/api/cancel-timer" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/cancel-timer", { method: "POST", headers: { "Content-Type": "application/json" }, body });
      return;
    }
    // 백그라운드 셸 관측 레인(ADR 2026-07-17 Phase 3, 표면 C) — bridge GET /shells
    // (read 토큰 server-side 주입). 사이드바 "🖥️ 셸" 뷰 오픈 시 시드. /api/worker-jobs 동형.
    if (pathname === "/api/shells" && method === "GET") {
      await proxyJson(res, "/shells");
      return;
    }
    // 셸 라이브 tail(표면 D, ★비소비 스냅샷) — bridge GET /shell-output?id= (read). 대시보드
    // 전용 폴링, 모델 BashOutput offset 미소비(ADR §1 불변식). id 쿼리 그대로 전달.
    if (pathname === "/api/shell-output" && method === "GET") {
      const qs = url.search ?? "";
      await proxyJson(res, "/shell-output" + qs);
      return;
    }
    // 셸 강제 종료 — bridge POST /kill-shell (write 토큰 server-side 주입, browser 미노출).
    // body{shellId} 그대로 전달, /api/cancel-worker 와 동일 프록시 메커니즘.
    if (pathname === "/api/kill-shell" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/kill-shell", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }

    // Server decides the home; never forward browser path/command input.
    if (pathname === "/api/home-directory" && method === "GET") {
      await proxyJson(res, "/home-directory");
      return;
    }
    if (pathname === "/api/open-home" && method === "POST") {
      await proxyJson(res, "/open-home", { method: "POST" });
      return;
    }

    // 프로젝트 폴더를 데몬 호스트 파일 탐색기로 열기(프로젝트 카드 ⋯ 메뉴). bridge 가 등록
    // 프로젝트 경로만 허용(검증). write 토큰.
    if (pathname === "/api/open-path" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/open-path", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }

    // 프로젝트 등록 해제(⋯ 메뉴 "제거") — bridge POST /project-forget (write 토큰 server-side
    // 주입). ★비파괴: 레지스트리 인덱스에서만 제거, 폴더/PROJECT.md 는 보존. body{path} 그대로 전달.
    if (pathname === "/api/project-forget" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/project-forget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }

    // 프로젝트 표시명 수정(⋯ 메뉴 "이름 수정") — bridge POST /project-rename (write).
    // body{path,name} 그대로 전달. bridge 가 PROJECT.md frontmatter 갱신 + 레지스트리 캐시 갱신.
    if (pathname === "/api/project-rename" && method === "POST") {
      const body = await readBody(req);
      await proxyJson(res, "/project-rename", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "not found" }));
  };
  void (async () => {
    if (typeof lang === "string" && lang.trim() !== "") await viewerLanguage.run(lang, handle);
    else await handle();
  })().catch(() => {
    // URL parsing alone is 400; dispatch/decode failures are internal errors.
    try {
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "internal server error" }));
    } catch { /* disconnected response — never reject again */ }
  });
});

// 포트를 못 열면 이유와 고칠 길을 한 줄로 남기고 끝낸다 — 데몬(plugins/dashboard)이 이 줄을 받아 자기 점검으로 사용자에게 알린다.
server.on("error", (err) => {
  const hint = portListenFailure(err, "DASHBOARD_PORT", DASHBOARD_PORT);
  if (hint === undefined) throw err;
  console.error(hint);
  process.exit(1);
});
server.listen(DASHBOARD_PORT, DASHBOARD_HOST, () => {
  console.log(
    `tiguclaw-dashboard listening on http://${DASHBOARD_HOST}:${DASHBOARD_PORT}`,
  );
  console.log(`  bridge: http://${BRIDGE_HOST}:${BRIDGE_PORT}`);
});

const shutdown = (): void => {
  server.close(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// ★부모(데몬) 사망 감지 — 고아 방지 (2026-07-27).
//  데몬 플러그인의 stop() 은 SIGTERM 을 보내지만 그건 데몬이 *정상 종료* 할 때만 돈다.
//  SIGKILL·크래시·하드킬이면 stop() 이 안 돌고 이 프로세스는 부모 없이 남아 포트를 계속 문다
//  (실측: 고아 대시보드 4개가 최장 6일 20시간 생존, 그중 3개는 이미 삭제된 임시 디렉터리에서).
//  부모가 *어떻게* 죽든 동작하려면 자식이 스스로 확인하는 수밖에 없다 — signal 0 은 프로세스를
//  건드리지 않고 존재만 묻는 표준 방법이다.
//  ★데몬이 띄운 경우에만 활성(env 부재 = 수동 실행 → 감시 안 함, 회귀 0).
const parentPid = Number(process.env.TIGUCLAW_PARENT_PID ?? "");
if (Number.isInteger(parentPid) && parentPid > 1) {
  const timer = setInterval(() => {
    try {
      process.kill(parentPid, 0); // 존재 확인만(시그널 미전달).
    } catch {
      console.log(
        `tiguclaw-dashboard: 부모 데몬(pid ${parentPid}) 종료 감지 — 함께 내려갑니다(고아 방지).`,
      );
      clearInterval(timer);
      shutdown();
    }
  }, 15_000);
  timer.unref?.(); // 이 타이머 때문에 프로세스가 살아있지는 않게.
}
