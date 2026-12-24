import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { getPaths } from "./paths.js";
import { systemOpener } from "./onboard-ready.js";

/** Fixed server home only; no browser-supplied path or shell. Success is a request, not a visible window. */
export const openHomeDirectory = async (
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  run: typeof execFile = execFile,
): Promise<void> => openDirectory(getPaths().home, platform, env, run);

/** Raised before any opener runs when the host has no desktop to show a window on. */
export class NoDisplayError extends Error {
  constructor() {
    super("No desktop display available");
  }
}

const requireDisplay = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv): void => {
  if (platform !== "darwin" && platform !== "win32" && !env.DISPLAY && !env.WAYLAND_DISPLAY) throw new NoDisplayError();
};

/**
 * Opens a server-chosen directory in the OS file browser on the daemon machine (2026-11-03: also the project menu's folder action).
 * Callers pass only paths they resolved themselves (fixed home, a linked project's registered path) — never text from a message.
 */
export const openDirectory = async (
  dir: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  run: typeof execFile = execFile,
): Promise<void> => {
  if (!(await stat(dir)).isDirectory()) throw new Error("Not a directory");
  requireDisplay(platform, env);
  const args = platform === "darwin" ? ["-a", "Finder", dir] : [dir];
  await new Promise<void>((resolve, reject) => {
    const child = run(systemOpener(platform), args, { timeout: 5000, windowsHide: true }, (err) => {
      // Explorer may exit nonzero after forwarding to an existing instance. Only claim process start on Windows.
      if (platform !== "win32") err ? reject(err) : resolve();
    });
    child.once("error", reject);
    if (platform === "win32") child.once("spawn", () => resolve());
  });
};

/** 여는 명령을 기다리는 시간 — `open` 은 곧 끝나고, `xdg-open` 은 앱이 도는 동안 안 끝날 수 있다(그러면 열린 것으로 본다. 죽이지 않는다). */
const LAUNCH_SETTLE_MS = 3000;

/**
 * 파일을 이 컴퓨터의 **기본 앱**으로 열거나(`open`) 파일 관리자에서 **보여 준다**(`reveal`) (2026-12-24, 파일 메뉴 설계 §14).
 *  부른 쪽이 판정한 진짜 경로만 받는다. 열 앱이 없는 등 명령이 실패하면 던진다 — 화면이 이유와 다음 길을 보여 줄 수 있게.
 *  Linux 의 파일 관리자는 «선택한 채 보기» 가 공통으로 없어 그 폴더를 연다.
 */
export const launchFile = async (
  file: string,
  how: "open" | "reveal",
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  run: typeof execFile = execFile,
): Promise<void> => {
  requireDisplay(platform, env);
  const args =
    how === "open" ? [file] : platform === "darwin" ? ["-R", file] : platform === "win32" ? [`/select,"${file}"`] : [path.dirname(file)];
  await new Promise<void>((resolve, reject) => {
    const settle = setTimeout(resolve, LAUNCH_SETTLE_MS);
    // `/select,"…"` 는 explorer 가 직접 읽는 모양이라 Node 의 따옴표 처리를 끈다(Windows 경로엔 `"` 가 들어갈 수 없다). 셸은 거치지 않는다.
    const child = run(systemOpener(platform), args, { windowsVerbatimArguments: platform === "win32" && how === "reveal" }, (err) => {
      if (platform === "win32") return; // explorer 는 성공해도 1 로 끝난다 — 시작했는지만 본다
      clearTimeout(settle);
      err ? reject(err) : resolve();
    });
    child.once("error", (e) => { clearTimeout(settle); reject(e); });
    if (platform === "win32") child.once("spawn", () => { clearTimeout(settle); resolve(); });
  });
};
