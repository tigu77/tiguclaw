/**
 * **이 요청을 이 컴퓨터의 브라우저가 보냈나** (2026-12-30, 설계 docs/decisions/2026-12-30-html-direct-open.md §9.1) — HTML 을 이 컴퓨터의 브라우저로 넘겨도 되는지 정한다.
 *
 * 주소만으로는 SSH 터널과 구별되지 않는다(`same-computer.ts`). 그래서 연결의 **반대쪽 끝을 쥔 프로세스**를 macOS 에 묻는다 — 터널·중계면 중계 프로그램이다.
 * ★확실할 때만 true 다. 조회 실패·시한·모호함·macOS 아님은 모두 false 이고, 그러면 누른 브라우저의 새 탭으로 열린다.
 */
import { execFile } from "node:child_process";
import type { IncomingMessage } from "node:http";
import { defaultBrowserApp } from "../../src/core/open-home-directory.js";

const ASK_MS = 2000;
/** 시스템이 가진 WebKit 의 네트워크 프로세스 — Safari 와 웹 화면을 가진 앱이 쓴다. 어느 앱이든 이 컴퓨터의 화면이다(시뮬레이터 것은 다른 자리에 있다). */
const SYSTEM_WEBKIT = /^\/System\/(?:[^/]+\/)*WebKit\.framework\/(?:[^/]+\/)*com\.apple\.WebKit\.Networking$/;

const endpoint = (address: string | undefined, port: number | undefined): string => {
  const a = (address ?? "").replace(/^::ffff:(?=\d)/i, "");
  return `${a.includes(":") ? `[${a}]` : a}:${String(port)}`;
};

/** `lsof -Fpn` 의 출력에서 그 연결을 쥔 프로세스 — 정확히 하나일 때만. */
export const ownerOf = (listing: string, connection: string): string | null => {
  const owners = new Set<string>();
  let pid = "";
  for (const line of listing.split("\n")) {
    if (line.startsWith("p")) pid = line.slice(1);
    else if (line === "n" + connection) owners.add(pid);
  }
  const [only] = owners;
  return owners.size === 1 && only !== undefined && /^\d+$/.test(only) ? only : null;
};

export const fromLocalBrowser = async (
  req: Pick<IncomingMessage, "socket" | "headers">,
  platform: NodeJS.Platform = process.platform,
  run: typeof execFile = execFile,
): Promise<boolean> => {
  if (platform !== "darwin") return false;
  // 거절에만 쓴다 — Chrome 의 Android 포트 전달은 휴대폰의 접속을 이 Mac 의 Chrome 이 대신 건다.
  if (!/\bMacintosh\b/.test(req.headers["user-agent"] ?? "")) return false;
  const { socket } = req;
  // 상대 쪽에서 본 이 연결 — 양 끝의 주소와 포트가 모두 뒤집혀 있다.
  const connection = `${endpoint(socket.remoteAddress, socket.remotePort)}->${endpoint(socket.localAddress, socket.localPort)}`;
  const ask = (cmd: string, args: string[]): Promise<string> =>
    new Promise((resolve) => {
      // 실패나 시한으로 끝났으면 나온 글도 버린다 — 덜 나온 목록으로는 주인이 하나인지 모른다.
      run(cmd, args, { timeout: ASK_MS }, (err, stdout) => { resolve(err ? "" : String(stdout ?? "")); });
    });
  const [listing, browser] = await Promise.all([ask("/usr/sbin/lsof", ["-nP", "-a", `-iTCP:${String(socket.remotePort)}`, "-sTCP:ESTABLISHED", "-Fpn"]), defaultBrowserApp(run)]);
  const pid = ownerOf(listing, connection);
  if (pid === null) return false;
  const program = (await ask("/bin/ps", ["-o", "comm=", "-p", pid])).trim();
  if (socket.destroyed) return false; // 살아 있는 동안에는 이 포트가 다른 연결일 수 없다
  return SYSTEM_WEBKIT.test(program) || (browser !== null && program.startsWith(browser + "/"));
};
