/**
 * **Windows 실행부** — `mac.ts` 의 형제. 여기도 불순하다(자식 프로세스).
 *
 * ★**의존성 0**: PowerShell 과 .NET(`System.Drawing`·`System.Windows.Forms`·`csc.exe`)은 Windows
 *  내장이다. 스크린샷 네이티브 모듈을 들이지 않는 이유는 mac 쪽과 같다 — 네이티브 빌드가
 *  붙으면 윈도우 설치에서 터진 이력이 있다([[project_windows_update_tsc_missing_prod_env]]).
 *  (2026-09-28 `node-screenshots` 도 검토했다 — 축소·영역 합성·JPEG 품질이 없어 그 코드를 우리가 새로 써야 해서 접었다.)
 * ★★**캡처는 PowerShell 스크립트가 아니라 컴파일한 작은 프로그램**이다 (2026-09-28). Windows Defender 가
 *  «PowerShell 스크립트가 화면을 복사해 저장하는 모양» 을 `HackTool:PowerShell/EmpireGetScreenshot` 로 차단한다
 *  (AMSI 검사 — 윈도우 돌쇠에서 차단 때마다 관측이 죽고 작업이 멈췄다). 같은 .NET 호출을 C# 로 옮겨 내장 `csc.exe` 로
 *  한 번 컴파일해 쓴다 — 로직·출력은 스크립트 시절과 **한 줄씩 같다**(실기 대조: 전체·N번·걸친 영역·틀린 번호·탐침).
 *  조작·유휴·앞 창 조회는 막히지 않으므로 PowerShell 그대로다.
 *
 * ★★**mac 과 다른 점 셋** (그래서 코드를 공유하지 않고 형제로 둔다):
 *  1. **권한 프롬프트가 없다.** Windows 는 화면 캡처에 TCC 같은 동의가 없어서, mac 의
 *     «권한 대화상자가 프로세스를 막는다»(설계 §4-2) 위험이 여기엔 없다.
 *  2. 대신 **세션**이 그 자리다. 데몬이 서비스(Session 0)로 떠 있으면 사용자 데스크톱이
 *     아예 없다 — .NET 이 «handle is invalid» 로 던지거나 화면을 0개로 센다. 이건 권한이
 *     아니라 **어떻게 띄웠나**의 문제라 처방이 다르다(`winPreflightMessage`).
 *  3. **디스플레이 배치를 OS 가 알려준다**(`Screen.AllScreens` 의 `Bounds`). mac 에선
 *     원점·배율을 알 수단이 없어 «조작은 주 화면 한정» 으로 접었는데(설계 §6-C), Windows 는
 *     그 정보가 공짜다. 2단계 기하가 이쪽에선 더 단순하다.
 *
 * ★**DPI 는 자식이 스스로 해결한다.** 프로세스가 DPI-unaware 면 Windows 가 **축소된 가상
 *  해상도**를 돌려줘서 «캡처는 됐는데 기하가 조용히 틀어진» 상태가 된다 — 맥의 배율 문제와
 *  같은 부류인데 증상이 더 은밀하다(그림은 멀쩡해 보인다). 데몬 전체를 DPI-aware 로 만들
 *  필요는 없다: **캡처가 자식에서 일어나므로 자식만 선언하면 된다.**
 *
 * ★★**절대 매달리지 않는다** — mac.ts 와 같은 불변식. MCP `callTool` 천장은 11분이라
 *  우리가 안 끊으면 턴이 그만큼 묶인다.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  winCaptureEnv,
  FRAME_LONG_EDGE,
  type CheckedTarget,
  type ScreenRect,
} from "./observe.js";
import {
  CLICK_HOLD_MS,
  GLIDE_MAX_MS,
  GLIDE_MIN_MS,
  GLIDE_MS_PER_PX,
  GLIDE_TICK_MS,
  keyDryEvents,
  postTimeoutMs,
  yieldEnv,
  type LowEvent,
  type YieldOpt,
} from "./control.js";
import { GLOW, SHADE, indicatorColorEnv, watchIndicatorChild, type IndicatorColor, type IndicatorHandle, type PillRect, type StopVia } from "./indicator.js";

/**
 * 탐침 한 줄에서 **화면 사각형 목록**을 읽는다. 못 읽으면 `null` — «모른다» 이고,
 * 그때 순수 판정은 요청을 막지 않는다(관측은 가역이다).
 */
const parseScreens = (line: string): ScreenRect[] | null => {
  try {
    const m = JSON.parse(line) as { screens?: unknown };
    if (!Array.isArray(m.screens)) return null;
    const rects = m.screens.filter(
      (r): r is ScreenRect =>
        typeof r === "object" &&
        r !== null &&
        ["x", "y", "w", "h"].every((k) => typeof (r as Record<string, unknown>)[k] === "number"),
    );
    return rects.length === 0 ? null : rects;
  } catch {
    return null;
  }
};

/**
 * 자식 하나의 시한 — **재고 정했다** (2026-09-17, 외부 설치본 실기).
 *
 * ★처음엔 15초를 «안 잰 값» 으로 박아뒀다. 실측이 들어왔으므로 확정한다:
 *
 *      preflight  790 / 801 / 782 ms      (자식 1개 · Add-Type C# 즉석 컴파일 포함)
 *      capture    900 / 937 / 899 ms      (자식 1개 · 캡처+축소+JPEG)
 *      콜드 종단  약 2초                   (데몬 재시작 직후 첫 호출, 로그 초 단위)
 *
 *  시한은 **자식 하나당**이므로 최대 관측치가 0.94초다. 8초면 **8배 여유**이고, 그만큼
 *  «최악으로 매달리는 시간» 이 절반이 된다. mac 이 4초인 것과도 균형이 맞는다(여긴
 *  PowerShell 기동 + 컴파일이 얹힌다).
 *
 * ★★**이 실측은 기계 하나짜리다** — Windows PC · 2560×1440 모니터 둘 · `dpi=v2`.
 *  느린 디스크·백신 실시간 검사·모니터가 더 많은 기계는 더 걸릴 수 있다. 8초를 고른 것은
 *  «4배면 충분» 이 아니라 **8배를 남겼기 때문**이고, 시한에 걸리는 사례가 실제로 보고되면
 *  그때는 숫자를 올리는 게 아니라 **무엇이 느린지부터 로그로 본다**(어느 자식인지가 찍힌다).
 */
const CHILD_TIMEOUT_MS = 8_000;

/** `powershell.exe` 를 **절대 경로로** 부른다 — PATH 를 믿지 않는다(mac 이 `/usr/sbin` 을 박는 것과 같다). */
const psExe = (): string =>
  path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );

/**
 * **캡처 프로그램 소스(C#) — 고정 리터럴이다.** 변하는 값은 전부 환경변수로 들어온다(`winCaptureEnv`).
 *
 * ★PowerShell 스크립트 시절과 **한 줄씩 같은 일**을 한다: ① DPI 선언(v2 → system) ② 화면 정렬(주 화면이 1번) ③ 대상
 *  (전체·N번·영역·탐침) ④ 긴 변 축소(HighQualityBicubic) ⑤ JPEG 품질 ⑥ 판정 수치 한 줄(`screens`·`w`·`h`·`dpi`).
 *  오류 형식도 같다 — 스스로 적는 오류는 stdout 의 `{"error":…,"type":…}` 한 줄, 번호 오류·세션 없음은 stderr + 종료코드 3·4.
 * ★왜 스크립트가 아닌가: Defender 가 PowerShell 로 화면을 복사하는 스크립트를 해킹 도구로 막는다(파일 머리 주석).
 *  컴파일된 프로그램은 그 검사(AMSI)를 지나지 않는다 — 2026-09-28 윈도우 실기에서 탐지 0건(전후 24건).
 * ★소스를 바꾸면 **해시가 바뀌어 새로 컴파일된다**(`captureExeName`) — 옛 exe 를 계속 쓰는 일이 없다.
 */
export const CAPTURE_CS = String.raw`using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

static class TiguclawCapture {
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  static string Env(string k) { return Environment.GetEnvironmentVariable(k) ?? ""; }
  static int Int(string k) { int v; int.TryParse(Env(k), out v); return v; }
  static string Esc(string s) { return (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", " ").Replace("\n", " "); }

  static int Main() {
    try { Console.OutputEncoding = new UTF8Encoding(false); } catch {}
    try { return Run(); }
    catch (Exception e) {
      Console.Out.WriteLine("{\"error\":\"" + Esc(e.Message) + "\",\"type\":\"" + Esc(e.GetType().FullName) + "\"}");
      return 1;
    }
  }

  static int Run() {
    string dpi = "none";
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) dpi = "v2"; } catch {}
    if (dpi == "none") { try { if (SetProcessDPIAware()) dpi = "system"; } catch {} }
    Screen[] all = Screen.AllScreens;
    Screen[] ordered = all.Where(s => s.Primary).Concat(all.Where(s => !s.Primary)).ToArray();
    if (ordered.Length == 0) { Console.Error.WriteLine("no-desktop: no screens in this session"); return 4; }
    string mode = Env("TIGUCLAW_MODE");
    Rectangle b;
    if (mode == "display") {
      int i = Int("TIGUCLAW_DISPLAY");
      if (i < 1 || i > ordered.Length) { Console.Error.WriteLine("Invalid display specified. Only " + ordered.Length + " display(s), valid values are 1.." + ordered.Length + "."); return 3; }
      b = ordered[i - 1].Bounds;
    } else if (mode == "region") {
      b = new Rectangle(Int("TIGUCLAW_X"), Int("TIGUCLAW_Y"), Int("TIGUCLAW_W"), Int("TIGUCLAW_H"));
    } else if (mode == "probe") {
      Rectangle p = ordered[0].Bounds; b = new Rectangle(p.X, p.Y, 1, 1);
    } else {
      b = ordered[0].Bounds;
    }
    if (b.Width <= 0 || b.Height <= 0) { Console.Error.WriteLine("no-desktop: empty bounds"); return 4; }
    Bitmap bmp = new Bitmap(b.Width, b.Height);
    using (Graphics g = Graphics.FromImage(bmp)) g.CopyFromScreen(b.X, b.Y, 0, 0, bmp.Size);
    int le = Int("TIGUCLAW_LONG_EDGE");
    int max = Math.Max(bmp.Width, bmp.Height);
    if (le > 0 && max > le) {
      double r = (double)le / max;
      int nw = Math.Max(1, (int)Math.Round(bmp.Width * r));
      int nh = Math.Max(1, (int)Math.Round(bmp.Height * r));
      Bitmap dst = new Bitmap(nw, nh);
      using (Graphics g2 = Graphics.FromImage(dst)) { g2.InterpolationMode = InterpolationMode.HighQualityBicubic; g2.DrawImage(bmp, 0, 0, nw, nh); }
      bmp.Dispose(); bmp = dst;
    }
    ImageCodecInfo enc = ImageCodecInfo.GetImageEncoders().First(c => c.MimeType == "image/jpeg");
    EncoderParameters eps = new EncoderParameters(1);
    eps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Int("TIGUCLAW_QUALITY"));
    int w = bmp.Width, h = bmp.Height;
    bmp.Save(Env("TIGUCLAW_OUT"), enc, eps);
    bmp.Dispose();
    StringBuilder js = new StringBuilder();
    foreach (Screen s in ordered) {
      if (js.Length > 0) js.Append(',');
      js.Append("{\"x\":" + s.Bounds.X + ",\"y\":" + s.Bounds.Y + ",\"w\":" + s.Bounds.Width + ",\"h\":" + s.Bounds.Height + "}");
    }
    Console.Out.WriteLine("{\"screens\":[" + js + "],\"w\":" + w + ",\"h\":" + h + ",\"dpi\":\"" + dpi + "\"}");
    return 0;
  }
}
`;

/** 컴파일해 쓰는 프로그램 파일 이름 — **소스 해시**가 들어간다(소스가 바뀌면 새로 컴파일되게). 순수. */
const exeName = (prefix: string, source: string): string =>
  `tiguclaw-${prefix}-${createHash("sha256").update(source).digest("hex").slice(0, 12)}.exe`;

/** 캡처 프로그램 파일 이름. 순수. */
export const captureExeName = (source: string): string => exeName("capture", source);

/**
 * **옛 해시의 같은 종류 exe 인가** — 컴파일한 김에 치울 대상. 순수(2026-11-24, ⑤ Windows).
 * ★접두사가 **같은** 옛 해시만 참이다 — 캡처 컴파일이 표시 도우미 exe 를, 도우미 컴파일이 캡처 exe 를 지우지 않는다.
 */
export const staleExe = (name: string, prefix: string, keep: string): boolean =>
  name !== keep && new RegExp(`^tiguclaw-${prefix}-[0-9a-f]+\\.exe$`).test(name);

/** `csc.exe` 인자 — 순수. System.Drawing·Windows.Forms 만 참조한다. `winexe` = 콘솔 없는 창 프로그램(표시 도우미). */
export const cscArgs = (sourcePath: string, outPath: string, target: "exe" | "winexe" = "exe"): string[] => [
  "/nologo",
  `/target:${target}`,
  "/optimize+",
  `/out:${outPath}`,
  "/r:System.Drawing.dll",
  "/r:System.Windows.Forms.dll",
  sourcePath,
];

/** .NET Framework 4 컴파일러 — Win10·11 기본 탑재. 64비트 먼저. 없으면 null. */
const cscExe = (): string | null => {
  const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
  for (const fw of ["Framework64", "Framework"]) {
    const p = path.join(root, "Microsoft.NET", fw, "v4.0.30319", "csc.exe");
    if (existsSync(p)) return p;
  }
  return null;
};

/** 컴파일 시한 — 실기에서 1초 안팎. 느린 디스크·백신 검사를 감안해 넉넉히. */
const COMPILE_TIMEOUT_MS = 30_000;

/**
 * **컴파일해 쓰는 프로그램 하나의 정의** (2026-11-24 — 캡처 하나에서 표시 도우미가 붙어 둘이 됐다).
 * ★`what` 은 사람 문구에 들어가는 **대상 이름(목적격까지)** 이다 — 컴파일러 없음·백신 차단 문구가 이것 하나를 쓴다.
 *  캡처는 «화면 캡처 프로그램을» 이라 종전 문구가 **바이트 그대로**다.
 */
interface ExeSpec {
  readonly prefix: string;
  readonly source: string;
  readonly target: "exe" | "winexe";
  readonly what: string;
  /**
   * 컴파일이 실패했는데 산출물이 없을 때 그것을 «백신이 지웠다» 로 읽나.
   * ★캡처는 **종전 그대로 참**이다(문구·판정 보존). 새 표시 도우미는 **거짓** — 컴파일 오류(`CS1002` 등)면 산출물은 원래
   *  안 생기므로, 그것을 백신 차단으로 보고하면 첫 컴파일 오류를 «백신» 으로 오보해 실기 확인을 건너뛰게 한다.
   *  도우미의 백신 판정은 오류 원문(`CS0016 … virus` 등)과 컴파일 **뒤** 사라짐(옮기기 `ENOENT`)으로만 한다.
   */
  readonly missingOutputIsBlock: boolean;
  /**
   * 실패한 컴파일을 **바로 다시 하지 않는다**(2026-11-25 아스트라 종합 인계 2-3) — 표시 도우미만 켠다. 표시는 조작마다 다시 띄우므로, 컴파일이 계속
   *  실패하는 기계(백신·정책·컴파일러 문제 — 원인은 단정하지 않는다)에서 조작마다 `csc` 를 새로 돌렸다. 실패하면 1분부터 두 배씩(최대 30분) 그 종류의
   *  컴파일을 쉬고 직전 실패를 그대로 돌려준다. 영구 포기는 아니다 — 간격이 지나면 다시 하고, 그 사이 exe 가 생기면(다른 프로세스·사람이 만듦) 바로 쓰며,
   *  성공하면 간격을 지운다. 진단(`indicatorSelfCheck`)은 간격을 무시한다. ★캡처는 켜지 않는다 — 막히면 `look` 이 실패하므로 고친 즉시 다시 해 봐야 한다.
   */
  readonly retryBackoff?: boolean;
}
const CAPTURE_EXE: ExeSpec = { prefix: "capture", source: CAPTURE_CS, target: "exe", what: "화면 캡처 프로그램을", missingOutputIsBlock: true };

/** 프로그램 위치 — 사용자별 앱 폴더(없으면 임시 폴더). 설치본·홈과 무관하게 한 벌이면 된다(소스가 같으면 같은 파일). */
const exePath = (spec: ExeSpec): string =>
  path.join(process.env.LOCALAPPDATA ?? os.tmpdir(), "tiguclaw", exeName(spec.prefix, spec.source));

/** 진행 중인 컴파일 — **종류마다** 하나(같은 종류의 겹친 요청만 한 빌드를 기다린다). */
const building = new Map<string, Promise<{ ok: true; exe: string } | RunFail>>();

/**
 * 실패 뒤 다시 컴파일하는 간격(`ExeSpec.retryBackoff`) — 1분부터 두 배씩, 최대 30분. 종류마다 연속 실패 수와 다음 시도 시각·직전 실패.
 * ★시각은 **단조 시계**(`performance.now()`)다 — 이 간격은 프로세스 안에서만 살므로, 시스템 시계를 되돌려도 늘어나지 않게(구현 검토 C1 ①).
 */
export const COMPILE_RETRY_FIRST_MS = 60_000;
export const COMPILE_RETRY_MAX_MS = 30 * 60_000;
const compileBackoff = new Map<string, { failures: number; until: number; last: RunFail }>();

/**
 * 프로그램이 있으면 그 경로, 없으면 **한 번** 컴파일한다(같은 종류의 동시 호출은 같은 컴파일을 기다린다).
 * ★임시 이름으로 만든 뒤 옮긴다 — 반쯤 쓰인 exe 를 다른 호출이 실행하지 않게.
 */
const ensureExe = async (spec: ExeSpec, o: { ignoreBackoff?: boolean } = {}): Promise<{ ok: true; exe: string } | RunFail> => {
  const exe = exePath(spec);
  if (existsSync(exe)) {
    compileBackoff.delete(spec.prefix);
    return { ok: true, exe };
  }
  const running = building.get(spec.prefix);
  if (running !== undefined) return running;
  const held = spec.retryBackoff === true && o.ignoreBackoff !== true ? compileBackoff.get(spec.prefix) : undefined;
  if (held !== undefined && performance.now() < held.until) {
    const secs = Math.ceil((held.until - performance.now()) / 1000);
    // 안내를 **앞에** 둔다 — 부르는 쪽이 문장을 잘라도(도우미는 300자) «이번엔 컴파일하지 않았다» 가 남게(C1 ②).
    return { ...held.last, detail: `(직전 실패 ${held.failures}회 — 이번엔 컴파일하지 않음, ${secs}초 뒤 다시) ${held.last.detail}` };
  }
  const job = (async (): Promise<{ ok: true; exe: string } | RunFail> => {
    const csc = cscExe();
    if (csc === null) {
      return { ok: false, reason: "failed", detail: `csc-missing: .NET Framework 4 컴파일러(csc.exe)를 찾지 못했습니다 — ${spec.what} 만들 수 없습니다`, stdout: "" };
    }
    const dir = path.dirname(exe);
    const nonce = randomUUID();
    const src = path.join(dir, `${spec.prefix}-${nonce}.cs`);
    const tmp = path.join(dir, `${spec.prefix}-${nonce}.tmp.exe`);
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(src, spec.source, "utf8");
      const built = await new Promise<RunOk | RunFail>((resolve) => {
        execFile(csc, cscArgs(src, tmp, spec.target), { timeout: COMPILE_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true }, (err, stdout) => {
          if (err === null) return resolve({ ok: true, stdout: String(stdout) });
          const killed = (err as { killed?: boolean }).killed === true;
          resolve({
            ok: false,
            reason: killed ? "timeout" : "failed",
            detail: killed ? `compile: ${COMPILE_TIMEOUT_MS}ms 초과` : `compile: ${String(stdout).trim().slice(0, 300) || err.message.slice(0, 300)}`,
            stdout: String(stdout),
          });
        });
      });
      if (!built.ok) return { ...built, detail: blockedOr(built.detail, spec.missingOutputIsBlock && !existsSync(tmp), spec.what) };
      // 다른 프로세스가 먼저 만들었으면 그걸 쓴다(같은 소스 = 같은 파일).
      await fs.rename(tmp, exe).catch(async (e: unknown) => { if (!existsSync(exe)) throw e; });
      // 소스가 바뀌어 이름(해시)이 바뀌면 옛 프로그램이 쌓인다 — 새 것을 만든 김에 **같은 종류만** 치운다.
      //  다른 버전 데몬이 실행 중이면 지워지지 않는다(Windows 가 막는다) — 그건 그대로 둔다.
      for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
        if (staleExe(f, spec.prefix, path.basename(exe))) {
          await fs.rm(path.join(dir, f), { force: true }).catch(() => {});
        }
      }
      return { ok: true, exe };
    } catch (e) {
      // rename 의 ENOENT = 방금 만든 파일이 사라졌다(격리) — 백신 쪽으로 분류한다.
      const msg = `compile: ${e instanceof Error ? e.message : String(e)}`;
      return { ok: false, reason: "failed", detail: blockedOr(msg, /ENOENT/.test(msg), spec.what), stdout: "" };
    } finally {
      await fs.rm(src, { force: true }).catch(() => {});
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  })().then((r) => {
    if (spec.retryBackoff === true) {
      if (r.ok) compileBackoff.delete(spec.prefix);
      else {
        const failures = (compileBackoff.get(spec.prefix)?.failures ?? 0) + 1;
        const wait = Math.min(COMPILE_RETRY_FIRST_MS * 2 ** (failures - 1), COMPILE_RETRY_MAX_MS);
        compileBackoff.set(spec.prefix, { failures, until: performance.now() + wait, last: r });
      }
    }
    return r;
  }).finally(() => { building.delete(spec.prefix); });
  building.set(spec.prefix, job);
  return job;
};

/**
 * ★**캡처 프로그램이 막힌 것은 여기서 가른다** (2026-09-29 적대 검토 P3). 캡처를 컴파일된 프로그램으로 바꾸자 기본
 *  Defender 는 안 막지만, **다른 백신·관리형 EDR·ASR 규칙**은 새 미서명 exe 를 격리하거나 실행을 거부한다. 그 실패는
 *  PowerShell/AMSI 문구가 아니라 `CS0016 … virus` · 방금 만든 파일이 사라짐 · `spawn … UNKNOWN/EPERM/EACCES/ENOENT` 로
 *  오고, 백신 판정이 그걸 못 읽어 «디스플레이 번호를 확인하라» 로 떨어졌다 — `ec68cc1c` 가 고친 사고를 새 기제로 되연 것.
 *  문구로 추측하지 않고 **일어난 자리**(컴파일·실행)에서 표식을 단다.
 */
export const blockedOr = (detail: string, vanished: boolean, what: string = CAPTURE_EXE.what): string =>
  vanished || /\bCS0016\b.*virus|\bvirus\b|ERROR_VIRUS_INFECTED/i.test(detail)
    ? `blocked: ${what} 백신·보안 정책이 격리하거나 막았습니다 (${detail.slice(0, 200)})`
    : detail;

/** 실행 자체가 안 된 것(프로세스가 시작도 못 함) — 우리가 방금 만든 exe 라 백신·정책 차단으로 본다. */
export const spawnRefused = (detail: string): boolean => /^spawn \S.* (UNKNOWN|EPERM|EACCES|ENOENT)\b/.test(detail);

/** 캡처 전용 래퍼 — 컴파일된 캡처 프로그램에 env 만 바꿔 넣는다(없으면 먼저 컴파일). */
const run = async (env: Record<string, string>): Promise<RunOk | RunFail> => {
  const exe = await ensureExe(CAPTURE_EXE);
  if (!exe.ok) return exe;
  const r = await runChild(exe.exe, [], env);
  if (r.ok || r.reason === "timeout") return r;
  return { ...r, detail: blockedOr(r.detail, spawnRefused(r.detail) || !existsSync(exe.exe)) };
};

interface RunOk {
  ok: true;
  stdout: string;
}
interface RunFail {
  ok: false;
  reason: "timeout" | "failed";
  detail: string;
  /** runChild가 확보한 비민감 종료 정보. 컴파일 준비 실패에는 없을 수 있다. */
  exitCode?: number | null;
  killed?: boolean;
  signaled?: boolean;
  /**
   * ★**죽은 자식이 남긴 stdout** (2026-09-19, 계약 3).
   *
   * ★★종전엔 실패 경로에서 이것을 **통째로 버렸다.** 그래서 시한 초과면 남는 것이
   *  `"8000ms 초과"` 뿐이었고, 실행부가 진행을 흘려도 **정작 필요한 경우(죽었을 때)에
   *  아무것도 못 읽었다** — 「몇 번째 step 에서 멈췄나」를 말할 수 있는 유일한 재료가
   *  여기 있는데 그걸 버리고 있었다.
   * ★내용은 **부분**일 수 있다(줄 중간에서 잘린다). 읽는 쪽은 **완전한 줄만** 쓴다.
   */
  stdout: string;
}

/**
 * **오류를 stdout 으로 끌어낸다** (2026-09-17 실기).
 *
 * ★PowerShell 은 자식으로 돌 때 stderr 를 **CLIXML** 로 싼다. 우리는 그걸 300자에서 잘라
 *  보여줬는데, 잘린 앞부분이 **CLIXML 서문뿐**이라 **진짜 오류가 안 보였다** — 컴파일이
 *  깨졌는데 «왜» 가 사라진 것이다. 그래서 스크립트가 **자기 오류를 stdout 에 JSON 으로**
 *  적게 한다(형식을 우리가 정한다 = 잘릴 일이 없다). stderr 는 보조로만 남는다.
 */
/**
 * 스크립트가 스스로 적은 오류(우리 형식) — 있으면 그게 «왜» 의 정본이다.
 *
 * ★**한 줄도 버리지 않는다** (2026-09-17 2차 실기). 종전엔 ①문자열이 아니면 ②JSON 이 안
 *  읽히면 **둘 다 `null`** 로 떨어져, 그 순간 «왜» 가 통째로 사라지고 껍데기만 남았다
 *  (실기 보고의 `detail:"System.Management.Automation.PSCustomObject"` 가 그 모양이다).
 *  이제 **못 읽어도 줄을 그대로** 주고, 문자열이 아니면 **그 값을 그대로** 보여준다.
 */
export const scriptError = (stdout: string): string | null => {
  const line = stdout.trim().split("\n").pop() ?? "";
  if (!line.startsWith("{")) return null;
  let v: { error?: unknown; type?: unknown; at?: unknown };
  try {
    v = JSON.parse(line) as typeof v;
  } catch {
    // 우리 형식처럼 생겼는데 못 읽었다 — 진단은 **원문**이 있어야 한다.
    return line.includes('"error"') ? `(읽을 수 없는 오류 줄) ${line}`.slice(0, 400) : null;
  }
  if (v.error === undefined) return null;
  const msg = typeof v.error === "string" ? v.error : JSON.stringify(v.error);
  // ★**«무엇이었나»(예외 형)** 를 같이 준다 — 메시지가 비거나 껍데기일 때 이게 유일한 단서다.
  const kind = typeof v.type === "string" && v.type !== "" ? ` [${v.type}]` : "";
  const at =
    typeof v.at === "string" && v.at.trim() !== ""
      ? ` @ ${v.at.trim().split("\n")[0] ?? ""}`
      : "";
  const full = `${msg}${kind}${at}`.trim();
  return full === "" ? null : full.slice(0, 400);
};

/**
 * **CLIXML 껍데기를 벗긴다** — 보조 경로.
 *
 * ★PowerShell 이 자식으로 돌면 stderr 가 `#< CLIXML` 로 시작하는 XML 이다. 그냥 앞에서
 *  자르면 **서문만 남고 진짜 오류가 사라진다**(실기에서 그렇게 «왜» 를 잃었다). 태그를
 *  걷어내고 **의미 있는 마지막 조각**을 준다.
 */
export const cleanPowerShellError = (raw: string): string | null => {
  const text = raw.trim();
  if (text === "") return null;
  if (!text.startsWith("#< CLIXML")) return text.slice(0, 400);
  const inner = text
    .replace(/^#< CLIXML\s*/, "")
    .replace(/<[^>]*>/g, "\n")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&") // 마지막에 풀어 &amp;quot; 등을 두 번 해석하지 않는다.
    .replace(/_x000D__x000A_|_x000A_/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  // ★★**«가장 긴 줄» 도 조각을 고른다** (2026-09-18, 집 Windows 실기 — 세 번째 얼굴).
  //  9/17 에 «앞에서 자르면 서문만 남는다» 를 «가장 긴 줄» 로 고쳤는데, 백신이 막은 사고에서
  //  **`+ CategoryInfo : ParserError: …` 를 골랐다.** 진짜 문장은 바로 윗줄이었다:
  //  *「This script contains malicious content and has been blocked by your antivirus software.」*
  //  그래서 «파싱 오류» 로 읽혔고, 스크립트를 몇 번이나 뜯어봤다.
  //
  // ★**길이가 아니라 «모양» 으로 고른다.** PowerShell 오류 출력의 부속 줄은 모양이 정해져
  //  있다(`+ CategoryInfo`·`+ FullyQualifiedErrorId`·`+ ~~~~` 밑줄·`위치 줄:`·`At …:1 char:1`).
  //  그것들을 **먼저 걷어내고** 남은 것 중에서 고른다 — 목록이 아니라 **판정**이다.
  //  ★그리고 부속 줄만 남으면 **그것이라도 준다**(침묵보다 낫다).
  // ★★**`+ ` 로 시작하는 줄은 전부 부속이다** (2026-09-18 실기 2차). 처음엔 `CategoryInfo`
  //  같은 **이름을 열거**했는데, 실기에서 `+ try { [Console]::…` 이라는 **오류가 난 소스
  //  줄의 인용**이 나왔다 — 목록에 없는 새 모양이다. [[feedback_hand_maintained_lists]]
  //  그대로다: 이름을 세지 말고 **모양으로 판정**한다. PowerShell 은 오류의 부속 줄
  //  (소스 인용·물결 밑줄·CategoryInfo·FullyQualifiedErrorId)을 **전부 `+` 로 시작**한다.
  const NOISE = /^(\+|위치 줄:|At line:|At [A-Za-z]:\\)/;
  const meat = inner.filter((l) => !NOISE.test(l) && !/^\+\s*$/.test(l));
  // ★★**본문이 깨져 있을 수 있다** (2026-09-18 실기). 이 오류는 **우리 스크립트가 시작되기
  //  전에** PowerShell 자신이 내므로, 우리가 스크립트 안에서 거는 UTF-8 강제가 **안 닿는다.**
  //  한국어 Windows 에선 그 문장이 CP949 로 나와 U+FFFD 범벅이 된다.
  //  ★그때는 본문을 고집하지 말고 **`FullyQualifiedErrorId` 를 같이 준다** — 그건 항상
  //   ASCII 라 안 깨지고, 진단에 필요한 이름이 거기 있다(`ScriptContainedMaliciousContent`).
  const errId = inner.find((l) => /FullyQualifiedErrorId/.test(l));
  const idPart = errId === undefined ? "" : ` [${errId.replace(/^\+\s*/, "")}]`;
  const pool = meat.length > 0 ? meat : inner;
  const best = pool.reduce((a, b) => (b.length > a.length ? b : a), "");
  if (best === "") return errId === undefined ? null : idPart.trim().slice(0, 400);
  const garbled = (best.match(/\uFFFD/g) ?? []).length > best.length / 10;
  return `${garbled ? "(본문이 깨져 있습니다)" : best}${idPart}`.slice(0, 400);
};

/** 백신 차단 판정 — 정의는 `observe.ts` 한 곳(안내문도 같은 판정을 쓴다). 여기선 호출부 호환을 위해 다시 내보낸다. */
export { antivirusBlocked } from "./observe.js";

/**
 * 스크립트를 try/catch 로 감싸 **오류를 우리 형식으로 stdout 에** 적게 한다.
 *
 * ★**JSON 을 손으로 만들지 않는다** (2026-09-17 2차 실기). 종전엔 `-replace` 로 따옴표·
 *  역슬래시를 직접 이스케이프해 문자열을 이어 붙였는데, 그 치환이 틀려서 **따옴표가 든
 *  오류 메시지가 JSON 을 깨뜨렸다** — 그리고 깨진 JSON 은 위에서 `null` 이 되어 «왜» 가
 *  사라졌다. 정작 이번 음수 스크롤 오류가 *따옴표가 든* 형 변환 메시지다. 이제
 *  `ConvertTo-Json` 이 이스케이프를 맡는다 — 우리가 틀릴 자리를 없앤다.
 * ★메시지에 더해 **예외 형(`type`)과 위치(`at`)** 를 싣는다. 메시지가 껍데기로 보일 때
 *  «그래서 그게 뭐였나» 를 답하는 것이 이 둘이다.
 */
const wrapped = (script: string): string =>
  [
    // ★★**출력을 UTF-8 로 못 박는다** (2026-09-18, 외부 검토 3차 P1).
    //  Windows PowerShell 은 stdout 을 **그 기계의 코드 페이지**로 내는데(한국어면 CP949,
    //  일본어면 CP932, 서유럽이면 CP1252) Node 는 UTF-8 로 읽는다. 그래서 **ASCII 밖 글자가
    //  U+FFFD 로 바뀌어 도착했다** — 되돌릴 수 없는 손실이라 하류에서 복구할 방법이 없다.
    //  실기에서 오류 하나가 «U+FFFD 82개, 한글 0자» 로 왔다(한국어 기계였을 뿐, 어느
    //  언어든 같은 길로 사라진다).
    //  ★2차 이후 «왜» 를 살리려 쌓은 세 겹(ConvertTo-Json · 예외형+위치 · detail 을 도구
    //   응답까지)이 **마지막 한 걸음에서 전부 무의미해지던 자리**다. 우리 오류 문구는
    //   거의 다 한글이다.
    //  ★`try` **밖**에 둔다 — 스크립트가 일찍 죽어도 오류 문구는 UTF-8 로 나와야 한다.
    //  BOM 없는 UTF8Encoding 이어야 첫 줄에 쓰레기 바이트가 안 붙는다.
    "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}",
    "try { $OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}",
    "try {",
    script,
    "} catch {",
    "  $err = $_",
    "  $msg = ''",
    "  try { $msg = [string]$err.Exception.Message } catch {}",
    "  if([string]::IsNullOrWhiteSpace($msg)){ try { $msg = [string]$err } catch {} }",
    "  $kind = ''",
    "  try { $kind = [string]$err.Exception.GetType().FullName } catch {}",
    "  $at = ''",
    "  try { $at = [string]$err.InvocationInfo.PositionMessage } catch {}",
    "  try {",
    "    [Console]::Out.WriteLine((@{ error = $msg; type = $kind; at = $at } | ConvertTo-Json -Compress))",
    "  } catch {",
    "    [Console]::Error.WriteLine($msg)",
    "  }",
    "  exit 1",
    "}",
  ].join("\n");

/**
 * **PowerShell 자식 하나** — 스크립트를 받는다.
 *
 * ★관측만 있을 땐 스크립트가 하나뿐이라 안 받았는데, 조작이 붙으며 셋이 됐다(캡처·유휴·입력).
 *  ★`-EncodedCommand`(UTF-16LE base64)는 **셋 다 그대로** — 명령줄 따옴표 규칙을 아예 안 지난다.
 *  ★실행 정책은 **그 기계의 것을 상속한다**(2026-11-24 — `-ExecutionPolicy` 를 넘기지 않는다, 데몬 `winPsArgs` 와 같은 꼴).
 *   정책이 이 실행을 거절하면 그 거절을 그대로 실패로 돌려준다 — 다른 방식으로 다시 띄우지 않는다.
 */
const psArgs = (script: string): string[] => [
  "-NoProfile",
  "-NonInteractive",
  "-EncodedCommand",
  Buffer.from(wrapped(script), "utf16le").toString("base64"),
];

const runScript = (script: string, env: Record<string, string>, timeoutMs: number = CHILD_TIMEOUT_MS, signal?: AbortSignal): Promise<RunOk | RunFail> =>
  runChild(psExe(), psArgs(script), env, timeoutMs, signal);

/**
 * **자식 하나** — PowerShell 이든 컴파일된 캡처 프로그램이든 같은 계약이다: 시한 · stdout 의 `{"error":…}` 가 정본 ·
 * 실패해도 stdout 을 버리지 않는다.
 */
const runChild = (file: string, args: string[], env: Record<string, string>, timeoutMs: number = CHILD_TIMEOUT_MS, signal?: AbortSignal): Promise<RunOk | RunFail> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve({ ok: false, reason: "failed", detail: "조작 취소 — 입력 전", stdout: "", exitCode: null, killed: false, signaled: false });
    // SIGKILL로 native 배치 전체를 중단하고 callback(close) 뒤에만 상위에서 키를 해제한다.
    const cancel = () => { child.kill("SIGKILL"); };
    const child = execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        env: { ...process.env, ...env },
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        signal?.removeEventListener("abort", cancel);
        const out = String(stdout);
        if (signal?.aborted) return resolve({ ok: false, reason: "failed", detail: "조작 취소 — 잔여 입력 중단(이미 보낸 입력은 되돌리지 않음)", stdout: out, exitCode: null, killed: err?.killed === true, signaled: err?.signal != null });
        // ★**스크립트가 제 오류를 stdout 에 적었으면 그게 정본**이다(형식을 우리가 정했다).
        const own = scriptError(out);
        if (err === null && own === null) return resolve({ ok: true, stdout: out });
        const killed = err?.killed === true;
        resolve({
          ok: false,
          reason: killed ? "timeout" : "failed",
          exitCode: err === null ? 0 : typeof err.code === "number" && Number.isSafeInteger(err.code) ? err.code : null,
          killed,
          signaled: err?.signal != null,
          detail: killed
            ? `${timeoutMs}ms 초과`
            : (own ?? cleanPowerShellError(String(stderr)) ?? err?.message.slice(0, 300) ?? "알 수 없는 실패"),
          // ★**버리지 않는다** — 죽은 자식이 어디까지 갔는지는 여기에만 남아 있다.
          stdout: out,
        });
      },
    );
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });

/**
 * **세션·DPI 프리플라이트** — 1×1 픽셀을 찍어 본다(mac 과 같은 모양).
 *
 * ★Windows 에선 이게 «권한 확인» 이 아니라 **«데스크톱이 있는가» 확인**이다. 그리고 그
 *  결과(화면 수·DPI 선언)를 `info` 로 올려 보낸다 — 코드를 쓰기 전에 사람이 재야 했던 두
 *  가지가 바로 이것이라, **관측 자체가 그걸 말하게** 했다.
 */
export const preflight = async (): Promise<
  | { ok: true; info?: string; screens?: readonly ScreenRect[] }
  | { ok: false; reason: "timeout" | "failed"; detail: string }
> => {
  const probe = path.join(
    os.tmpdir(),
    // mac 과 같은 이유로 **호출마다 고유**해야 한다 — 동시 관측이 서로의 산출물을 지운다.
    `tiguclaw-screen-probe-${String(process.pid)}-${randomUUID()}.jpg`,
  );
  try {
    const r = await run(winCaptureEnv({ kind: "probe" }, probe, { longEdge: 0 }));
    if (!r.ok) return r;
    try {
      const st = await fs.stat(probe);
      if (st.size === 0) return { ok: false, reason: "failed", detail: "빈 파일" };
    } catch {
      return { ok: false, reason: "failed", detail: "산출물 없음" };
    }
    const line = r.stdout.trim().split("\n").pop() ?? "";
    return {
      ok: true,
      info: line === "" ? undefined : line,
      ...(parseScreens(line) === null ? {} : { screens: parseScreens(line) as ScreenRect[] }),
    };
  } finally {
    await fs.rm(probe, { force: true }).catch(() => {});
  }
};

/**
 * 실제 캡처 — 찍고, 줄이고, JPEG 으로 저장하고 바이트를 돌려준다.
 *
 * ★mac 은 자식이 둘(`screencapture` → `sips`)인데 여기는 **하나**다. 한 프로세스가 다
 *  하므로 «변환만 실패» 라는 중간 상태가 없다 — 그래서 `longEdge: -1`(줄이기 실패) 경로가
 *  Windows 엔 없다. 대신 **실제 전달 크기**를 스크립트가 알려주므로 그 값을 그대로 쓴다
 *  (화면이 1600px 보다 작으면 안 줄이고, 그때 «긴 변 1600» 이라 말하면 그게 거짓이다).
 */
export const capture = async (
  // ★★**검증을 통과한 대상만 받는다** (2026-09-17, 외부 재검토). 종전엔 `CaptureTarget`
  //  이라 이 함수를 **직접 부르면** 화면 밖 좌표가 그대로 성공했다 — 검사가 도구 핸들러에만
  //  있었기 때문이다. 인터페이스(`ObserveBackend`)만 좁히는 것으로는 안 막힌다: 넓은 인자를
  //  받는 함수는 좁은 계약에 그냥 들어맞는다(반공변). **선언 자체**가 좁아야 한다.
  target: CheckedTarget,
  outPath: string,
): Promise<
  | {
      ok: true;
      bytes: number;
      longEdge: number;
      path: string;
      info?: string;
      deliveredPx: { w: number; h: number } | null;
    }
  | { ok: false; reason: "timeout" | "failed"; detail: string }
> => {
  const shot = await run(winCaptureEnv(target, outPath));
  if (!shot.ok) {
    await fs.rm(outPath, { force: true }).catch(() => {});
    return shot;
  }
  const line = shot.stdout.trim().split("\n").pop() ?? "";
  let longEdge = FRAME_LONG_EDGE;
  // ★★**이 값을 계산해놓고 버리고 있었다** (2026-09-18, 외부 검토 3차 P0). 같은 `w`·`h` 로
  //  `longEdge` 만 내고 `deliveredPx` 는 안 냈다 — 그래서 Windows 에선 프레임이 한 번도
  //  등록되지 않았고, **`frameId` 가 영영 발급되지 않아 조작 도구 다섯이 호출조차 불가능**
  //  했다. 관측은 내내 성공을 반환했다. 한 줄이 빠진 자리가 기능 전체를 닫고 있었다.
  let deliveredPx: { w: number; h: number } | null = null;
  try {
    const m = JSON.parse(line) as { w?: number; h?: number };
    if (typeof m.w === "number" && typeof m.h === "number") {
      longEdge = Math.max(m.w, m.h);
      deliveredPx = { w: m.w, h: m.h };
    }
  } catch {
    // 수치를 못 읽어도 캡처는 성립한다 — 상한을 그대로 쓴다(거짓말은 아니다, 상한이다).
  }
  try {
    const st = await fs.stat(outPath);
    if (st.size === 0) return { ok: false, reason: "failed", detail: "빈 파일" };
    return {
      ok: true,
      bytes: st.size,
      longEdge,
      deliveredPx,
      path: outPath,
      info: line === "" ? undefined : line,
    };
  } catch {
    return { ok: false, reason: "failed", detail: "산출물 없음" };
  }
};

// ─── 2단계: 조작 (2026-09-17, 설계 §15) ──────────────────────────────────────

/**
 * **Windows 실행부의 조작** — `SendInput`(user32) P/Invoke. 관측과 **같은 경로**다
 * (`powershell` + `Add-Type`), 그래서 의존성은 그대로 0이다.
 *
 * ★★**mac 과 갈리는 자리 셋** — 여기가 «공통 계약 + 얇은 실행부» 가 값을 하는 지점이다.
 *  판단(무엇을 쏠지)은 `control.ts` 한 곳에 있고, 아래는 **그것을 OS 말로 옮기기만** 한다.
 *
 *  1. **한글은 직접 주입한다.** `KEYEVENTF_UNICODE` 는 P/Invoke 가 진짜 마셜링을 하므로
 *     맥에서 막혔던 벽(JXA 가 `UniChar*` 를 못 넘긴다)이 여기엔 없다 —
 *     **클립보드를 안 쓴다**(사용자 클립보드를 건드리지 않는 게 더 낫다).
 *  2. **좌표는 절대 좌표를 0..65535 로 정규화**해서 준다(`VIRTUALDESK`). 가상 데스크톱
 *     전체가 좌표계라 **다중 모니터가 자연히 된다** — 맥에서 §6-C 로 접었던 제약이 없다.
 *  3. **`cmd` 는 Ctrl 로 옮긴다**(아래 `VK` 주석 참조).
 */
const CONTROL_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -AssemblyName System.Windows.Forms",
  // DPI — 좌표가 **물리 픽셀**이어야 한다. 관측과 같은 이유로 자식이 스스로 선언한다.
  "try{",
  "Add-Type -Namespace TC -Name Dpi2 -MemberDefinition @'",
  '[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);',
  '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
  "'@",
  "}catch{}",
  // ★**반환값이 stdout 으로 샌다** (2026-09-19 Windows 실기). 이 둘은 `bool` 을 주는데
  //  PowerShell 은 그것을 그대로 파이프라인에 흘려서, 우리 JSON 앞에 `False`·`True` 두 줄이
  //  붙어 왔다. 지금 파서는 **마지막 줄**만 보고 진행 파서는 JSON 이 아닌 줄을 버리므로
  //  무해했지만, «첫 줄» 을 보는 코드가 생기는 순간 조용히 속인다 — `[void]` 로 막는다.
  "try{[void][TC.Dpi2]::SetProcessDpiAwarenessContext([IntPtr](-4))}catch{}",
  "try{[void][TC.Dpi2]::SetProcessDPIAware()}catch{}",
  // ★`SendInput` 구조체 — 64비트 PowerShell 기준(`FieldOffset(8)`).
  // ★★`-UsingNamespace System.Runtime.InteropServices` 를 **쓰지 않는다** (2026-09-17 실기).
  //  `Add-Type -MemberDefinition` 은 생성 C# 에 그 `using` 을 **이미 넣는다** — 또 주면
  //  **중복 선언으로 컴파일이 깨진다.** 그리고 그 실패가 `idleSeconds()===null` → `user-active`
  //  로 흘러, «사람이 쓰는 중» 처럼 보였다(첫 클릭 전에 차단).
  "Add-Type -Namespace TC -Name In -MemberDefinition @'",
  "[StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }",
  "[StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }",
  "[StructLayout(LayoutKind.Explicit)] public struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public MOUSEINPUT mi; [FieldOffset(8)] public KEYBDINPUT ki; }",
  '[DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);',
  // ★**글자 → 진짜 키코드.** 이게 없으면 글자 키를 유니코드로밖에 못 넣는데, 유니코드
  //  주입은 **수식키를 안 탄다**(아래 `KeyName` 주석 — `ctrl+a` 가 «a» 로 들어갔다).
  '[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern short VkKeyScan(char ch);',
  // ★**전면 창을 자식 «안» 에서 본다**(계약 1). 실측 0.030ms/회 — 따로 띄우면 64ms 라
  //  «매 step 마다» 가 원리적으로 불가능해진다.
  '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  // ★**마지막 입력 시각** — 양보 판정(2026-11-30 §8-1). 구조체는 C# 기본 배치(순차)라 `StructLayout` 를 적지 않는다(명령줄 예산).
  "public struct LI { public uint s, t; }",
  '[DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LI p);',
  "'@",
  "$SZ=[Runtime.InteropServices.Marshal]::SizeOf([type][TC.In+INPUT])",
  // ★★**빈 연습(dry run)** — `SendInput` 만 건너뛰고 **나머지는 전부 진짜로 돈다**
  //  (2026-09-17 2차 실기). 좌표 정규화·형 변환·키 이름 해석·유니코드 분해가 다 실행되고
  //  **화면에는 아무 일도 안 일어난다.** 이번 음수 스크롤 실행 오류(`[uint32](-240)` 가
  //  던진 것)가 정확히 이 구간에서 났는데, 순수부 회귀 91건은 그걸 볼 수가 없었다.
  //  ★`SendInput` 을 부르는 자리는 **여기 하나뿐**이고 가드가 첫 줄이다 — 그래서 이 스위치가
  //   켜진 동안 입력이 새는 경로가 없다(회귀가 사용자 화면을 건드리면 안 된다).
  "$DRY = ($env:TIGUCLAW_DRY -eq '1')",
  // ★**실제로 쏜 횟수를 센다** (2026-09-19, 아스트라 §4). 종전엔 루프 밖에서 «받은 항목
  //  수» 를 세어 `sent` 로 냈다 — **빈 연습(`$DRY`)에서 한 번도 안 쐈는데 같은 수**가 나왔고,
  //  이름이 «보냈다» 라 읽는 쪽을 속인다. 여기서 세면 «부른 횟수» 가 된다.
  //  ★그래도 이것은 **«앱이 받았다» 가 아니다** — 그 판정은 재관측뿐이다.
  "$FIRED = 0",
  // ★**«시도» 는 빈 연습에서도 센다** (2026-11-24, ⑤ Esc — 맥 `TRIED` 와 같은 뜻). `$FIRED` 는 빈 연습에서 늘 0 이라
  //  «멈춘 뒤 입력을 시도하지 않았다» 를 못 보인다. 빈 연습 `return` **앞**에서 센다(실 입력은 그대로 0).
  "$TRIED = 0",
  // ★빈 연습의 **키 자취**(2026-11-30 §7 v4) — 키 입력의 VK(16진)·플래그를 순서대로 남겨 최종 줄 `keys` 로 낸다. `tried` 합계만으로는 Shift 를
  //  **언제** 떼는지·어느 키인지 못 가른다(독립 검토). 실 입력에선 비어 있다.
  "$TR=New-Object 'System.Collections.Generic.List[string]'",
  "function Send($i){ if($YV -and !$HU -and (Hum)){$script:HU=1}; $script:LO=NE; $script:TRIED = $script:TRIED + 1; if($DRY){ if($i.type -eq 1){ $TR.Add(('{0:x}.{1}' -f $i.ki.wVk,$i.ki.dwFlags)) }; return }; $script:FIRED = $script:FIRED + 1; [void][TC.In]::SendInput(1, @($i), $SZ) }",
  // ★★**줄마다 flush 해야 도착한다** (2026-09-19 실측: 세 줄을 쓰고 SIGKILL 하면 flush 없이는
  //  **1/3**, `Out.Flush()` 를 붙이면 **3/3**). 없으면 「진행을 흘리고 있다」고 믿는데 실제로는
  //  안 온다 — 성능 문제가 아니라 **계약 3 의 성립 조건**이다.
  "function Emit($o){ [Console]::Out.WriteLine($o); [Console]::Out.Flush() }",
  // ★**멈춤 요청 파일** (2026-11-24, ⑤ Esc — 맥 `POST_SCRIPT` 와 같은 규칙). 부모가 사람의 중지(단추·중지 조합)를 받으면 이 파일을 만든다.
  //  실행부는 **키를 읽지 않는다**(감지는 표시 도우미 하나, 결정은 부모 한 곳). 단계 경계(`mark`)와 `wait` 도중에만 본다 —
  //  단계 **안**(글자별 유니코드·드래그 보간·클릭 down/up)에서 멈추면 버튼·수식키가 눌린 채 남는다. 빈 연습도 같은 코드가 진짜 파일을 본다.
  "$STOPF = [string]$env:TIGUCLAW_STOP_FILE",
  "function StopAsked(){ return (($STOPF -ne '') -and [IO.File]::Exists($STOPF)) }",
  // ★★**사람이 쓰기 시작했나 — 양보 판정** (2026-11-30, 설계 `docs/decisions/2026-11-30-computer-use-yield-to-human.md` §8-1 — 맥 `POST_SCRIPT` 와 같은 식).
  //  `TIGUCLAW_YIELD="ε,기준"`(epoch ms, 본 입력에만 — 그 밖은 빈 값 = 끔). 마지막 입력 L = 지금 − (GetTickCount 하위 32비트 − dwTime, 음수면 +2³² — 순환은 이 한 줄).
  //  사람 = `L > 기준` 이고 `L > LO + ε`(LO = 마지막 발사 시도 시각). 발사구가 쏘기 직전마다 판정해 `$HU` 를 세우고(끈적), 멈춤은 안전 지점에서만.
  //  ★명령줄 예산 때문에 빈 연습 시험 입력은 맥에만 있다 — Windows 의 판정식 실행 확인은 담당자 인계(사람 입력)로.
  "$YV=[string]$env:TIGUCLAW_YIELD;if($YV){$q=$YV.Split(',');$YE=[int64]$q[0];$YS=[int64]$q[1]}",
  "function NE{[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()}",
  "function Hum{if(!$YV){return $false};$l=New-Object TC.In+LI;$l.s=8;[void][TC.In]::GetLastInputInfo([ref]$l);$d=([int64][Environment]::TickCount -band 4294967295)-$l.t;if($d -lt 0){$d+=4294967296};$L=(NE)-$d;$L -gt $YS -and $L -gt $LO+$YE}",
  // 안전 지점의 멈춤 사유 — 사람의 중지(멈춤 요청 파일)가 먼저, 그다음 사람 입력. 없으면 빈 문자열.
  "function Halt{if(StopAsked){'user-esc'}elseif($HU -or (Hum)){$script:HU=1;'user-active'}else{''}}",
  // `wait` 전용 — 기한(스톱워치)까지 ≤10ms 씩 자며 매번 멈춤을 본다. 멈춤이 없으면 **최소 ms** 를 지킨다(종전 `Start-Sleep ms` 한 번과 같은 하한).
  "function WaitOrStop($ms){",
  "  $sw = [Diagnostics.Stopwatch]::StartNew()",
  "  while($sw.ElapsedMilliseconds -lt $ms){",
  "    $h=Halt; if($h){ return $h }",
  "    $left = $ms - $sw.ElapsedMilliseconds",
  "    Start-Sleep -Milliseconds ([int][Math]::Max(1, [Math]::Min(10, $left)))",
  "  }",
  "  return ''",
  "}",
  "$CUR = -1; $STOP = $null",
  // 미끄러짐 박자 — `control.ts` 의 상수 하나(맥과 공유). 코드 상수라 스크립트에 박는다.
  `$GLIDE_MAX = ${String(GLIDE_MAX_MS)}; $GLIDE_MIN = ${String(GLIDE_MIN_MS)}; $GLIDE_PER_PX = ${String(GLIDE_MS_PER_PX)}; $GLIDE_TICK = ${String(GLIDE_TICK_MS)}; $CLICK_HOLD = ${String(CLICK_HOLD_MS)}`,
  // ★`0` 은 **«모른다»** 다(데스크톱 없는 세션에서 그렇게 온다) — «같다» 로 읽으면 가드가
  //  조용히 사라진다. 조작은 모르면 안 누른다(§14-7 의 비대칭).
  "function FrontNow(){ $h = [TC.In]::GetForegroundWindow(); if($h -eq [IntPtr]::Zero){ return $null }; return [string]$h.ToInt64() }",
  // 가상 데스크톱 — 절대 좌표 정규화의 분모다(음수 원점 모니터도 여기서 흡수된다).
  "$vs=[System.Windows.Forms.SystemInformation]::VirtualScreen",
  "function Abs($x,$y){",
  "  $nx = [int][Math]::Round((($x - $vs.X) * 65535.0) / [Math]::Max(1, $vs.Width - 1))",
  "  $ny = [int][Math]::Round((($y - $vs.Y) * 65535.0) / [Math]::Max(1, $vs.Height - 1))",
  "  return @($nx, $ny)",
  "}",
  "$MOVE=0x0001; $ABS=0x8000; $VDESK=0x4000; $WHEEL=0x0800; $HWHEEL=0x1000",
  "$BTN=@{ left=@{d=0x0002; u=0x0004}; right=@{d=0x0008; u=0x0010}; middle=@{d=0x0020; u=0x0040} }",
  "function Mouse($x,$y,$flags,$data){",
  "  $a = Abs $x $y",
  "  $i = New-Object TC.In+INPUT; $i.type = 0",
  "  $m = New-Object TC.In+MOUSEINPUT",
  // ★★`mouseData` 는 `uint` 인데 **휠 델타는 음수가 온다** — `[uint32](-240)` 은 «너무
  //  작다» 며 **던진다**(2026-09-17 실기: 음수 스크롤이 통째로 실행 오류였다). Win32 는
  //  이 자리를 **2의 보수 비트패턴**으로 읽으므로 하위 32비트만 떼어 넘긴다.
  "  $m.dx = $a[0]; $m.dy = $a[1]; $m.mouseData = [uint32]([int64]$data -band 4294967295)",
  "  $m.dwFlags = [uint32]($flags -bor $MOVE -bor $ABS -bor $VDESK)",
  "  $i.mi = $m; Send $i",
  "}",
  // ★★**휠 한 칸씩 나눠 쏜다** (2026-09-18, 외부 검토 3차 §5-2).
  //  실측: 음수는 -1200 까지 선형인데 **양수는 한 이벤트당 15줄에서 포화**했다
  //  (+360·+600·+1200 이 전부 15줄). 그런데 **같은 양을 여러 번 나눠 부르면 정확히
  //  누적된다** — 즉 «한 이벤트가 나르는 양» 에 상한이 있다는 뜻이다.
  //  ★그래서 한 번에 몰아 쏘던 것을 **실제 휠처럼 노치 단위로** 쪼갠다.
  //  ★이건 실측에 근거한 **가설적 수정**이다 — 포화의 진짜 주인이 앱인지 OS 인지는 우리가
  //   못 정한다. 판정은 재관측이다(그래서 결과 문구가 그렇게 말한다).
  "function Wheel($x,$y,$flags,$units){",
  "  $left = [int]$units",
  "  $guard = 0",
  "  while($left -ne 0 -and $guard -lt 200){",
  "    $step = if($left -gt 120){120} elseif($left -lt -120){-120} else {$left}",
  "    Mouse $x $y $flags $step",
  "    $left = $left - $step",
  "    $guard = $guard + 1",
  "  }",
  "}",
  // ★**`cmd` → Ctrl.** 모델이 `cmd+c` 라고 쓸 때 뜻하는 것은 «이 플랫폼의 주 수식키» 다.
  //  Windows 키로 옮기면 복사가 아니라 시작 메뉴가 열린다 — 이름을 그대로 두는 것이 오히려
  //  **의도를 배신**한다. 진짜 Windows 키가 필요하면 `win` 이라는 이름을 따로 받는다.
  //  ★이건 실행부의 **번역**이다(판단이 아니다) — 그래서 여기 산다.
  "$MODVK=@{ cmd=0x11; ctrl=0x11; alt=0x12; shift=0x10; win=0x5B }",
  "$VK=@{ enter=0x0D; 'return'=0x0D; tab=0x09; esc=0x1B; escape=0x1B; space=0x20; backspace=0x08;",
  "       'delete'=0x2E; up=0x26; down=0x28; left=0x25; right=0x27; home=0x24; end=0x23;",
  "       pageup=0x21; pagedown=0x22;",
  // 기능키·CapsLock·숫자패드(공통) + Windows 전용 키(`PLATFORM_ONLY_KEY_NAMES.win32`) — 2026-10-18. 값은 winuser.h VK_* 그대로.
  "       f1=0x70; f2=0x71; f3=0x72; f4=0x73; f5=0x74; f6=0x75; f7=0x76; f8=0x77; f9=0x78; f10=0x79; f11=0x7A; f12=0x7B; f13=0x7C; f14=0x7D; f15=0x7E; f16=0x7F; f17=0x80; f18=0x81; f19=0x82; f20=0x83; f21=0x84; f22=0x85; f23=0x86; f24=0x87;",
  "       capslock=0x14; num0=0x60; num1=0x61; num2=0x62; num3=0x63; num4=0x64; num5=0x65; num6=0x66; num7=0x67; num8=0x68; num9=0x69;",
  "       nummultiply=0x6A; numadd=0x6B; numsubtract=0x6D; numdecimal=0x6E; numdivide=0x6F; numenter=0x0D;",
  "       insert=0x2D; printscreen=0x2C; scrolllock=0x91; pause=0x13; numlock=0x90; menu=0x5D; hangul=0x15; hanja=0x19;",
  "       volumemute=0xAD; volumedown=0xAE; volumeup=0xAF; medianext=0xB0; mediaprev=0xB1; mediastop=0xB2; mediaplaypause=0xB3;",
  "       browserback=0xA6; browserforward=0xA7; browserrefresh=0xA8; browserstop=0xA9; browsersearch=0xAA; browserfavorites=0xAB; browserhome=0xAC }",
  "$KEYUP=0x0002; $UNI=0x0004; $EXT=0x0001",
  // ★★**탐색키는 «확장 키» 라고 밝혀야 한다** (2026-09-18, 외부 검토 3차 §5-1 가설).
  //  `wScan=0` 으로 VK 만 주면 Windows 가 스캔코드를 `MapVirtualKey` 로 유도하는데,
  //  방향키·Home·End·PageUp/Down 은 그 유도가 **숫자패드 쪽**을 가리킨다. NumLock 이 꺼져
  //  있으면 캐럿은 그래도 움직여서 «되는 것처럼» 보이지만, **Shift 가 눌린 순간 숫자패드는
  //  의미가 뒤집혀** 선택이 안 된다 — 실기에서 본 «캐럿만 이동, selLen 0» 이 정확히 그 모양이다.
  //  ★`click hold:["shift"]` 는 되고 `shift+left` 는 안 됐다는 감별이 여기를 가리켰다.
  // 확장 키 — 탐색키 + 숫자패드 나눗셈·NumLock·메뉴키·미디어·브라우저 키(스캔코드 유도가 다른 키를 가리키지 않게).
  "$EXTVK=@(0x21,0x22,0x23,0x24,0x25,0x26,0x27,0x28,0x2D,0x2E,0x6F,0x90,0x5D,0xA6,0xA7,0xA8,0xA9,0xAA,0xAB,0xAC,0xAD,0xAE,0xAF,0xB0,0xB1,0xB2,0xB3)",
  // `$xt` 는 풀이(`Res`)가 정한 확장 여부 그대로 — 확장 판정은 그 한 곳(§7 v4). ★이름을 `$ext` 로 두면 PowerShell 은 대소문자를 안 가려 상수 `$EXT` 를 가린다.
  "function KeyVk($vk,$down,$xt){",
  "  $i = New-Object TC.In+INPUT; $i.type = 1",
  "  $k = New-Object TC.In+KEYBDINPUT",
  "  $k.wVk = [uint16]$vk; $k.wScan = 0",
  "  $f = if($down){0}else{$KEYUP}",
  "  if($xt){ $f = $f -bor $EXT }",
  "  $k.dwFlags = [uint32]$f",
  "  $i.ki = $k; Send $i",
  "}",
  // ★**유니코드 직접 주입** — 코드 유닛마다 down/up. 서로게이트 쌍도 그대로 성립한다.
  "function Uni($text){",
  "  foreach($ch in $text.ToCharArray()){",
  "    foreach($isUp in @($false,$true)){",
  "      $i = New-Object TC.In+INPUT; $i.type = 1",
  "      $k = New-Object TC.In+KEYBDINPUT",
  "      $k.wVk = 0; $k.wScan = [uint16][char]$ch",
  "      $k.dwFlags = [uint32]$(if($isUp){$UNI -bor $KEYUP}else{$UNI})",
  "      $i.ki = $k; Send $i",
  "    }",
  "  }",
  "}",
  // ★지금 눌러둔 **명시** 수식키 — 아래 «배치 밖 글자를 유니코드로 새지 않게» 판정에만 쓴다(Shift 는 첫 입력 전 판정의 소유권이 맡는다).
  "$HELD=New-Object 'System.Collections.Generic.List[string]'",
  // ★★**키 이름 → 물리 키 풀이 `Res`** (2026-11-30 §7 v4) — 열마다 **첫 입력 전에** 풀고(아래 판정), 발사는 같은 풀이를 쓴다(캐시 — 같은 프로세스 안).
  //  종전엔 발사 **도중** 글자마다 `VkKeyScan` 을 불렀고 부모는 배치를 몰라, v3 는 «영문 밖 글자는 아무 키일 수 있다» 로 `a+1`·`num1+1` 까지 막았다.
  //  순서는 종전 `KeyName` 그대로: 수식키 표 → `numenter`(VK_RETURN+확장 — 같은 VK 라 표가 아니라 여기서 가른다) → 이름 표 → 긴 이름은 던짐 → 한 글자 `VkKeyScan`.
  //  ★★**글자 키는 «진짜 키»로 누른다** (2026-09-17 실기) — 유니코드 주입은 배치도 수식키도 안 타서 `ctrl+a` 가 «a» 삽입이 됐다.
  //   `VkKeyScan` 이 **현재 배치**에서 키코드(하위 바이트)와 Shift 필요(상위 bit0)를 준다. 없으면(`-1`) `$null` = 이 배치에 키가 없는 글자(유니코드로 넣는다).
  //  돌려주는 것: `v`(VK)·`x`(확장 — 판정은 여기 한 곳, `KeyVk` 는 받은 값을 쓴다)·`id`(물리 키 = VK/확장)·`k`(Shift 소유 — 1 명시 shift · 2 Shift 필요 글자 · 0 무관,
  //   정상 열과 정리 열이 **같은 값**을 읽는다).
  //  ★사전은 **대소문자 구분**이다 — PowerShell `@{}` 는 대소문자를 무시해 `a`·`A` 가 한 칸이 된다(Shift 비트가 다르다).
  "$RES=New-Object 'System.Collections.Generic.Dictionary[string,object]'",
  "function Res($n){",
  " if($RES.ContainsKey($n)){return $RES[$n]}",
  " $v=-1;$x=$false;$s=$false;$l=$n.ToLower();$m=$MODVK.ContainsKey($n)",
  " if($m){$v=$MODVK[$n]}elseif($l -eq 'numenter'){$v=0x0D;$x=$true}elseif($VK.ContainsKey($l)){$v=$VK[$l]}elseif($n.Length -ne 1){throw ('알 수 없는 키 이름: '+$n)}",
  " else{$c=[int][TC.In]::VkKeyScan([char]$n);if($c -ne -1){$v=$c -band 255;$s=(($c -shr 8) -band 1) -eq 1}}",
  " $r=$null;if($v -ge 0){$v=[int]$v;$x=$x -or ($EXTVK -contains $v);$r=@{v=$v;x=$x;id=\"$v/$x\";k=$(if($m){[int]($v -eq 16)}elseif($s){2}else{0})}}",
  " $RES[$n]=$r;return $r}",
  "$evs=ConvertFrom-Json $env:TIGUCLAW_EVENTS;$ITEMS=@($evs).Count",
  // ★★**첫 입력 전 판정** (2026-11-30 §7 v4) — `SendInput` 을 한 번도 부르기 전에 열 전체를 지금 배치로 풀어 본다.
  //  ①**같은 물리 키를 겹쳐 누르면 거절**: 키는 눌림/뗌 둘뿐이라 겹치면 첫 뗌에 이미 떨어지고 중지·정리 때 이미 뗀 키에 keyup 이 간다(§6).
  //   부모는 배치와 무관한 별칭·같은 이름만 막고, 서로 다른 글자(`;`/`:`·`x`/`X`·`q`/`@`)와 이름 키+글자는 여기서 가른다.
  //   거절이면 `{"refused":…}` 한 줄을 내고 발사 루프를 건너뛴다(`items` 는 받은 수 그대로 · `fired`·`tried` 0 = 입력 0).
  //  ②**Shift 소유권**: 물리 Shift = «명시 shift(`$SX`) 또는 Shift 필요 글자(`$OWN`)가 하나라도 눌림». 0→1 에서만 누르고 1→0 에서만 뗀다.
  //   Shift 필요 글자는 **명시 shift 와 무관하게 언제나 소유자**다 — 그래야 장부의 같은 이름(`A`)이 같은 물리 상태를 뜻한다(정리 열 `keyup A` 가
  //   Shift 를 떼야 하나를 이름만으로 안다 — 독립 검토 R1). 그래서 `shift↓ A↓ shift↑ A↑` 의 Shift 는 `A↑` 뒤에 한 번 떨어진다.
  //   종전엔 down/up 에서 따로 계산해 `shift↓ A↓ shift↑ A↑`·`A↓ shift↓ shift↑ A↑`·`A↓ B↓ A↑ B↑` 이 **이미 뗀 Shift 를 한 번 더 뗐다**.
  //  ③**정리 열**(앞 호출이 남긴 키를 떼는 새 프로세스): 열에서 처음 나오는 것이 `keyup` 인 키는 눌린 채로 시작한다(같은 규칙으로 소유자).
  //   ★정리 프로세스는 이름을 **다시** 푼다 — 두 호출 사이에 배치가 바뀌면 같은 풀이라고 보장하지 않는다.
  //  키마다 낼 `KeyVk` 인자 목록을 큐(`$KQ`)에 넣고 발사(`KeyName`)는 그것만 쏜다 — **판정 풀이 = 발사 풀이**.
  "$KQ=New-Object 'System.Collections.Generic.Queue[object]';$DOWN=New-Object 'System.Collections.Generic.Dictionary[string,string]'",
  "$OWN=New-Object 'System.Collections.Generic.List[string]';$F=New-Object 'System.Collections.Generic.Dictionary[string,string]';$SX=$false;$REF=$null;$si=-1",
  "foreach($e in $evs){if(($e.t -eq 'keydown' -or $e.t -eq 'keyup') -and !$F.ContainsKey($e.key)){$F[$e.key]=$e.t}}",
  "foreach($k in @($F.Keys)){if($F[$k] -eq 'keyup'){$r=Res $k;if($r){$DOWN[$r.id]=$k;if($r.k -eq 1){$SX=$true}elseif($r.k -eq 2){$OWN.Add($k)}}}}",
  "foreach($e in $evs){",
  " if($e.t -eq 'mark'){$si=$e.i;continue}",
  " if($e.t -ne 'keydown' -and $e.t -ne 'keyup'){continue}",
  " $n=[string]$e.key;$d=$e.t -eq 'keydown';$r=Res $n;$o=New-Object 'System.Collections.Generic.List[object]'",
  " if($r){",
  "  $h=$r.k -eq 1;$on=$SX -or $OWN.Count -gt 0",
  "  if($d){",
  "   if($DOWN.ContainsKey($r.id)){$REF='{\"refused\":\"key-already-down\",\"i\":'+$si+',\"key\":'+(ConvertTo-Json -Compress $n)+',\"held\":'+(ConvertTo-Json -Compress $DOWN[$r.id])+'}';break}",
  "   $DOWN[$r.id]=$n;if($h){$SX=$true}elseif($r.k -eq 2){$OWN.Add($n)}",
  "   if(!$on -and $r.k){$o.Add(@(16,$true,$false))};if(!$h){$o.Add(@($r.v,$true,$r.x))}",
  "  }else{",
  "   [void]$DOWN.Remove($r.id);if($h){$SX=$false}else{$o.Add(@($r.v,$false,$r.x));[void]$OWN.Remove($n)}",
  "   if($on -and !$SX -and $OWN.Count -eq 0){$o.Add(@(16,$false,$false))}",
  "  }",
  " }",
  " $KQ.Enqueue($o)",
  "}",
  "if($REF){Emit $REF;$evs=@()}",
  // 발사 — 판정이 정한 동작만 쏜다. 배치 밖 글자(풀이 `$null`)는 종전 그대로: 명시 수식키를 누른 채면 던지고(이 배치에 키가 없다 — 수식키와
  //  함께면 «눌렀다» 가 아니라 «글자를 넣었다» 가 된다), down 에서만 유니코드로 넣는다.
  "function KeyName($n,$d){",
  " $o=$KQ.Dequeue()",
  " if($MODVK.ContainsKey($n)){if($d){[void]$HELD.Add($n)}else{[void]$HELD.Remove($n)}}",
  " if($null -eq (Res $n)){",
  "  if($HELD.Count -gt 0){ throw ('이 자판 배치에서 «' + $n + '» 는 키로 누를 수 없습니다 — 수식키(' + ($HELD -join '+') + ')와 함께 쓸 수 없습니다. 글자를 넣는 것이 목적이면 steps 의 type 원소를 쓰세요.') }",
  "  if($d){Uni $n};return}",
  " foreach($k in $o){KeyVk $k[0] $k[1] $k[2]}",
  "}",
  "$last = $null",
  "foreach($e in $evs){",
  "  if($e.t -eq 'mousemove'){ Mouse $e.x $e.y 0 0; $last=@($e.x,$e.y) }",
  // 누르기·굴리기 **직전**에만 단추를 본다(아직 눌린 것 없음 — 끊어도 남는 것이 없다).
  "  elseif($e.t -eq 'mousedown'){ Mouse $e.x $e.y $BTN[[string]$e.button].d 0; $last=@($e.x,$e.y) }",
  "  elseif($e.t -eq 'mouseup'){",
  // 좌표가 없으면 **마지막으로 간 자리**에서 뗀다(정리 경로 — 맥과 같은 계약).
  "    $ux = $(if($null -ne $e.x){$e.x}elseif($null -ne $last){$last[0]}else{[System.Windows.Forms.Cursor]::Position.X})",
  "    $uy = $(if($null -ne $e.y){$e.y}elseif($null -ne $last){$last[1]}else{[System.Windows.Forms.Cursor]::Position.Y})",
  "    Mouse $ux $uy $BTN[[string]$e.button].u 0",
  "  }",
  "  elseif($e.t -eq 'mousedrag'){ Mouse $e.x $e.y 0 0; $last=@($e.x,$e.y) }",
  // ★**부호는 공통 계약과 같다** — 양수 = 문서 앞쪽(위 내용). Windows 휠도 양수가 forward 다.
  //  ★크기는 **대략**이다: 한 노치(120)가 보통 3줄이라, «픽셀 느낌» 을 맞추려고 2를 곱한다.
  //   정확한 양은 앱마다 다르므로 **재관측이 정본**이다(그래서 결과 문구가 그렇게 말한다).
  "  elseif($e.t -eq 'scroll'){",
  "    if($e.dy -ne 0){ Wheel $e.x $e.y $WHEEL ([int]$e.dy * 2) }",
  "    if($e.dx -ne 0){ Wheel $e.x $e.y $HWHEEL ([int]$e.dx * 2) }",
  "  }",
  "  elseif($e.t -eq 'unicode'){ Uni $e.text }",
  "  elseif($e.t -eq 'keydown'){ KeyName $e.key $true }",
  "  elseif($e.t -eq 'keyup'){ KeyName $e.key $false }",
  // ★입력이 아닌 원소는 **12ms 지연을 안 태운다** — 64개 열이면 0.77초가 그냥 샌다.
  // 단계 경계 — 멈춤 요청이면 이 단계는 **시작 전**이다(«미실행» 이 정확하다).
  "  elseif($e.t -eq 'mark'){ $h=Halt; if($h){ $STOP = '{\"stopped\":' + [int]$e.i + ',\"why\":\"' + $h + '\",\"saw\":\"\"}'; break }; $CUR = [int]$e.i; Emit('{\"step\":' + [int]$e.i + '}'); continue }",
  // `wait` 도중 멈춤 — 그 `wait` 단계는 다 못 기다렸으므로 그 단계부터 «미실행» 이다.
  "  elseif($e.t -eq 'wait'){ $h=WaitOrStop ([int]$e.ms); if($h){ $STOP = '{\"stopped\":' + $CUR + ',\"why\":\"' + $h + '\",\"saw\":\"\"}'; break }; continue }",
  // ★**미끄러짐** (맥과 같은 규칙, 0.1초 후보): 길이는 경과 시간(Stopwatch)으로 · ease-out 3차(목표 직전 감속) · 눌린 것 없음 ·
  //  도중·끝 멈춤 = 이 단계 «미실행». `Start-Sleep` 이 타이머 해상도로 더 쉬어도 길이는 시간이 정한다(점만 성겨진다).
  "  elseif($e.t -eq 'glide'){",
  "    $c0 = [System.Windows.Forms.Cursor]::Position",
  "    $gdx = [double]$e.x - $c0.X; $gdy = [double]$e.y - $c0.Y; $gd = [Math]::Sqrt($gdx * $gdx + $gdy * $gdy)",
  "    $gT = 0.0; if($gd -gt 0){ $gT = [Math]::Min([double]$GLIDE_MAX, $GLIDE_MIN + $gd * $GLIDE_PER_PX) }",
  "    $gu = 0.0; if($gT -le 0){ $gu = 1.0 }; $gstop = ''; $gsw = [Diagnostics.Stopwatch]::StartNew()",
  "    while($gu -lt 1){",
  "      $gstop=Halt; if($gstop){ break }",
  "      Start-Sleep -Milliseconds $GLIDE_TICK",
  "      $gu = [Math]::Min(1.0, $gsw.Elapsed.TotalMilliseconds / $gT); $gs = 1 - (1 - $gu) * (1 - $gu) * (1 - $gu)",
  "      Mouse ([int][Math]::Round($c0.X + $gdx * $gs)) ([int][Math]::Round($c0.Y + $gdy * $gs)) 0 0",
  "    }",
  "    if(-not $gstop){ $gstop=Halt }",
  "    if($gstop){ $STOP = '{\"stopped\":' + $CUR + ',\"why\":\"' + $gstop + '\",\"saw\":\"\"}'; break }",
  "    continue",
  "  }",
  "  elseif($e.t -eq 'guard'){",
  "    $f = FrontNow",
  "    if($null -eq $f){ $STOP = '{\"stopped\":' + $CUR + ',\"why\":\"front-unknown\",\"saw\":\"(못 읽음)\"}'; break }",
  "    if($f -ne [string]$e.front){ $STOP = '{\"stopped\":' + $CUR + ',\"why\":\"front-changed\",\"saw\":\"' + $f + '\"}'; break }",
  "    continue",
  "  }",
  // ★★**모르는 원소는 던진다 — 조용히 건너뛰지 않는다** (2026-09-19, 사용자가 «윈도우도
  //  됐나» 로 물어 드러났다). 종전엔 `else` 가 없어서, 맥에만 넣은 `mark`·`wait`·`guard` 가
  //  Windows 에서 **소리 없이 사라졌다**: 가드가 없으니 남의 창에 글자가 들어가고,
  //  `mark` 가 없으니 시한 초과 때 **실행된 step 을 「미실행」으로 보고**해 되돌릴 수 없는
  //  것을 두 번 누르게 한다. 한쪽만 고친 수정이 **조용한** 이유가 바로 이 `else` 부재다.
  "  else { throw ('알 수 없는 입력 원소: ' + [string]$e.t) }",
  // ★누른 뒤엔 `$CLICK_HOLD`(표시 도우미가 «눌림» 을 보고 고리를 번쩍인다 — ⑤ r4). 그 밖은 앱이 소화할 최소 틈 12ms.
  "  Start-Sleep -Milliseconds $(if($e.t -eq 'mousedown'){$CLICK_HOLD}else{12})",
  "}",
  // ★`items` = 받은 항목 수 · `fired` = **실제로 `SendInput` 을 부른 횟수**. 둘은 다르다
  //  (한 항목이 여러 번 쏘기도 하고, 빈 연습이면 0이다).
  //  `ConvertFrom-Json` 은 원소가 하나면 배열이 아니라 객체를 준다 — `@()` 로 감싸 센다.
  "if($null -ne $STOP){ Emit($STOP) }",
  // ★열 끝도 안전 지점이다(§9-2) — 멈춤·거절 없이 끝났는데 끝 무렵 사람 입력을 봤으면 알린다(단계 상태는 그대로 «완료»).
  "$BZ=0;if(($null -eq $STOP) -and !$REF -and $YV -and ($HU -or (Hum))){$BZ=1;Emit '{\"busy\":1}'}",
  "Emit('{\"items\":' + $ITEMS + ',\"fired\":' + $FIRED + ',\"tried\":' + $TRIED + ',\"keys\":\"' + ($TR -join ' ') + '\",\"stopped\":' + $(if($null -ne $STOP){$STOP}else{'null'}) + ',\"busy\":' + $BZ + '}')",
  // ★줄 앞 들여쓰기는 **보내지 않는다**(2026-11-30 §3-1) — PowerShell 에선 뜻이 없고 `-EncodedCommand` 는 1자 ≈ 2.67자라, 양보 판정을 더해도
  //  명령줄 예산(31,500 — 회귀)을 지키려는 같은 기능의 압축이다. 여기 문자열 리터럴이 줄을 넘어 이어지는 곳은 없다(here-string 닫는 `'@` 는 원래 줄 첫머리).
].map((l) => l.trimStart()).join("\n");

/**
 * **조작 프리플라이트** — Windows 엔 mac 의 «손쉬운 사용» 같은 **동의 스위치가 없다.**
 * 그래서 여기서 보는 것은 권한이 아니라 **데스크톱 세션**이다(관측과 같은 판정).
 *
 * ★★**그래도 «권한 없음» 같은 실패가 하나 있다**: UIPI — 우리보다 **높은 권한으로 도는 창**
 *  (관리자 권한 앱·UAC 대화상자)에는 `SendInput` 이 **조용히 안 닿는다.** 미리 알 방법이
 *  없으므로(창마다 다르다) 여기서 막지 못한다 — **재관측이 유일한 판정**이고, 결과 문구가
 *  그렇게 말한다. 「보냈다 ≠ 됐다」가 여기서도 그대로다.
 */
export const controlPreflight = async (): Promise<
  { ok: true } | { ok: false; reason: "no-permission" | "timeout" | "failed"; detail: string }
> => {
  const probe = await preflight();
  if (!probe.ok || probe.screens === undefined || probe.screens.length === 0) {
    return {
      ok: false,
      reason: "no-permission",
      detail: "데스크톱 세션이 없습니다(서비스로 떠 있으면 화면·입력이 닿지 않습니다).",
    };
  }
  return { ok: true };
};

/**
 * **사람이 마지막으로 입력한 뒤 경과 초** — `GetLastInputInfo`.
 *
 * ★★**이 값은 우리 입력도 센다**(mac 과 같다 — 거기선 실측으로 확인했다). Windows 는 소스를
 *  가르는 수단조차 없다. 그래서 «자기 입력에 자기가 막히는» 것을 막는 일은 **여기가 아니라
 *  순수부**가 한다(`lastSelfInputMs`) — 설계가 이 위험을 Windows 쪽으로 적어뒀는데, 맥에서
 *  먼저 터졌고 처방이 **플랫폼 공통**이라 이미 서 있다.
 */
/** ★유휴 스크립트는 **한 벌**이다 — 자가 점검이 «제품이 쓰는 바로 그것» 을 돌려야 한다. */
const IDLE_SCRIPT = [
  // ★위와 같은 이유로 `-UsingNamespace` 없음(중복 `using` → 컴파일 실패).
  "Add-Type -Namespace TC -Name Idle -MemberDefinition @'",
  "[StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }",
  '[DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
  '[DllImport("kernel32.dll")] public static extern uint GetTickCount();',
  "'@",
  "$l = New-Object TC.Idle+LASTINPUTINFO",
  "$l.cbSize = [uint32][Runtime.InteropServices.Marshal]::SizeOf([type][TC.Idle+LASTINPUTINFO])",
  // ★조회 실패를 «유휴» 로 읽지 않는다(2026-11-30 양보 구현 R1) — 실패면 `dwTime` 이 0 그대로라 «부팅 뒤 내내 유휴» 가 된다. `null` 을 내면 부모가
  //  «모름 = 쓰는 중» 으로 읽는다. 틱 차는 32비트 순환을 실행부(`CONTROL_SCRIPT` 의 `Hum`)와 같은 식으로 맞춘다(음수면 +2³²).
  "if(-not [TC.Idle]::GetLastInputInfo([ref]$l)){ [Console]::Out.WriteLine('{\"s\":null}'); return }",
  "$d = [int64][TC.Idle]::GetTickCount() - [int64]$l.dwTime; if($d -lt 0){ $d += 4294967296 }",
  "[Console]::Out.WriteLine('{\"s\":' + ([math]::Round(($d / 1000.0), 3)) + '}')",
].join("\n");

export const idleSeconds = async (onFailure?: (diagnostic: string) => void): Promise<number | null> => {
  const started = performance.now();
  const r = await runScript(IDLE_SCRIPT, {});
  const fail = (reason: "execution" | "timeout" | "empty-output" | "json-parse" | "invalid-number"): null => {
    // 원문·명령·경로는 전달하지 않는다. 진단 실패도 조회 결과(null)를 바꾸면 안 된다.
    try {
      onFailure?.(
        `유휴 조회 실패 — ${reason} · 경과 ${Math.round(performance.now() - started)}ms` +
        (!r.ok
          ? ` · 종료코드 ${r.exitCode ?? "모름"} · 강제종료 ${r.killed === true} · 시그널 ${r.signaled === true}`
          : ""),
      );
    } catch { /* 로그 장애와 무관하게 입력은 차단한다. */ }
    return null;
  };
  if (!r.ok) return fail(r.reason === "timeout" ? "timeout" : "execution");
  const last = r.stdout.trim().split("\n").pop() ?? "";
  if (last === "") return fail("empty-output");
  let v: { s?: number } | null;
  try {
    v = JSON.parse(last) as { s?: number } | null;
  } catch {
    return fail("json-parse");
  }
  return v !== null && typeof v.s === "number" && Number.isFinite(v.s) ? v.s : fail("invalid-number");
};

/**
 * **조작 스크립트 실행 한 자리** — 제품 발사(`post`)와 자가 점검(`selfCheck`)이 같이 쓴다(2026-10-23).
 * ★시한은 흘리는 이벤트로 정한다(`postTimeoutMs`) — 종전엔 자가 점검만 고정 8초라, 이벤트 수백 개의 빈 연습이 제품이라면 받았을
 *  시한보다 짧은 시한에 죽었다(집 Windows 전체 회귀에서 «dry 에서 실패: 8000ms 초과» — 기준·최종 양쪽에서 재현). 같은 열은 같은 시한이다.
 * ★`TIGUCLAW_DRY` 는 언제나 명시한다 — 자식은 `process.env` 를 물려받으므로 어디선가 켜져 있으면 **진짜 조작이 조용히 아무것도 안 하게** 된다.
 */
/**
 * 조작 스크립트에 넘기는 env — **한 곳**(순수). `TIGUCLAW_DRY`·`TIGUCLAW_STOP_FILE` 은 **언제나 명시**한다(없으면 `"0"`·빈 문자열) —
 * 자식은 `process.env` 를 물려받으므로 어디선가 켜져 있으면 진짜 조작이 조용히 아무것도 안 하거나 엉뚱한 파일에 멈춘다.
 */
export const controlEnv = (events: readonly LowEvent[], dry: boolean, stopFile?: string, yieldOpt?: YieldOpt): Record<string, string> => ({
  TIGUCLAW_EVENTS: JSON.stringify(events),
  TIGUCLAW_DRY: dry ? "1" : "0",
  TIGUCLAW_STOP_FILE: stopFile ?? "",
  // 양보 판정(2026-11-30 §9-6) — 본 입력의 `yield` 가 있을 때만 값, 그 밖은 빈 값(끔)을 **명시**한다.
  TIGUCLAW_YIELD: yieldEnv(yieldOpt),
});

const runControl = (events: readonly LowEvent[], dry: boolean, signal?: AbortSignal, stopFile?: string, yieldOpt?: YieldOpt): Promise<RunOk | RunFail> =>
  runScript(CONTROL_SCRIPT, controlEnv(events, dry, stopFile, yieldOpt), postTimeoutMs(events, CHILD_TIMEOUT_MS), signal);

/**
 * 조작 자식을 **흘려 읽으며** 띄울 인자 — 제품과 같은 스크립트·인자·env(2026-11-24). Windows 회귀가 진행 줄(`{"step":i}`)을 본 뒤
 * 멈춤 요청 파일을 만들어 «`wait` 도중 멈춤» 을 결정적으로 재는 데 쓴다(`post` 는 끝날 때 한 번에 읽는다).
 */
export const controlInvocation = (events: readonly LowEvent[], dry: boolean, stopFile?: string): { file: string; args: string[]; env: Record<string, string> } => ({
  file: psExe(),
  args: psArgs(CONTROL_SCRIPT),
  env: controlEnv(events, dry, stopFile),
});

/** 이벤트를 순서대로 쏜다 — 스크립트는 **고정 리터럴**, 값은 전부 `$env` (관측과 같은 규율). */
export const post = async (
  events: readonly LowEvent[],
  signal?: AbortSignal,
  /**
   * `stopFile` = 사람의 중지(단추·중지 조합)의 멈춤 요청 파일(있으면 실행부가 단계 경계·`wait` 도중에 본다 — 2026-11-24, ⑤ Windows) ·
   * `dry` = 빈 연습(입력 0) — 검사가 제품 `post` 를 지나 env 전달까지 같이 재게 한다(맥 `post` 와 같은 모양).
   */
  opts?: { stopFile?: string; dry?: boolean; yield?: YieldOpt },
): Promise<
  | {
      ok: true;
      /**
       * **실제로 `SendInput` 을 부른 횟수.**
       *
       * ★★**«앱이 받았다» 가 아니다** (2026-09-19, 아스트라 §4). 종전 이름은 `sent` 였고
       *  루프 **밖에서 받은 항목 수**를 셌다 — 빈 연습에서 한 번도 안 쐈는데 같은 수가 나왔고,
       *  실기에서 «`{ok:true, sent:1}` 인데 0자» 가 나왔을 때 그 수가 **아무것도 보장하지
       *  않는다**는 것이 드러났다. 이름이 읽는 쪽을 속였다.
       * ★효과의 판정은 **재관측뿐**이다. 이 숫자는 «우리가 몇 번 불렀나» 까지다.
       */
      fired: number;
      /** 자식이 흘린 진행 줄 — `stepsOutcome` 이 읽는다(계약 3). */
      stdout: string;
    }
  | { ok: false; reason: "timeout" | "failed"; detail: string; stdout: string }
> => {
  if (events.length === 0) return { ok: true, fired: 0, stdout: "" };
  // ★`TIGUCLAW_DRY` 를 **명시적으로 끈다**(`controlEnv`) — 켜는 쪽이 아니라 **끄는 쪽**을 못 박는다.
  const r = await runControl(events, opts?.dry === true, signal, opts?.stopFile, opts?.yield);
  if (!r.ok) return r;
  try {
    const v = JSON.parse(r.stdout.trim().split("\n").pop() ?? "") as { fired?: number };
    const v2 = v as { fired?: number };
    return {
      ok: true,
      fired: typeof v2.fired === "number" ? v2.fired : events.length,
      stdout: r.stdout,
    };
  } catch {
    return { ok: false, reason: "failed", detail: `산출 판정 불가: ${r.stdout.slice(0, 80)}`, stdout: r.stdout };
  }
};

/**
 * **실행부 자가 점검** — 입력을 **하나도 내지 않고** 스크립트가 도는지만 본다
 * (2026-09-17, 외부 설치본 제안).
 *
 * ★이번 결함(중복 `using` → C# 컴파일 실패)은 **순수부 회귀 91건이 전부 초록인데** 실행부가
 *  아예 안 돌던 것이다. 그 공백이 여기 있었다: 검사는 «무엇을 쏠지» 만 재고, «쏘는 쪽이
 *  컴파일이라도 되나» 는 아무도 안 봤다.
 * ★**제품이 만드는 바로 그 스크립트**를 돌려야 한다 — 검사용으로 다시 쓴 C# 은 이 부류를
 *  못 잡는다(그 사본은 중복 `using` 이 없을 테니까).
 * ★`TIGUCLAW_EVENTS` 를 **빈 배열**로 준다: 구조체·P/Invoke·함수 정의가 전부 컴파일되고
 *  루프는 0번 돈다 = **입력 0**.
 */
/**
 * 빈 연습이 통과시킬 **대표 이벤트** — 실행부가 «던지는» 부류를 전부 한 번씩 밟는다.
 * ★음수 휠이 여기 있는 이유: 그게 실기에서 실제로 던졌다(`[uint32]` 는 음수를 못 받는다).
 */
const DRY_EVENTS: readonly LowEvent[] = [
  // ★미끄러짐(⑤ r4)도 밟는다 — 커서 조회·보간·발사 시도가 빈 연습에서 실제로 돈다(독립 검토 R1 검사 부족 7).
  { t: "glide", x: 0, y: 0 },
  { t: "mousemove", x: 0, y: 0 },
  { t: "mousedown", x: 0, y: 0, button: "left", count: 1 },
  { t: "mousedrag", x: 1, y: 1, button: "left" },
  { t: "mouseup", button: "left", count: 1 },
  { t: "scroll", x: 0, y: 0, dx: 0, dy: 120 },
  { t: "scroll", x: 0, y: 0, dx: -120, dy: -120 },
  { t: "keydown", key: "ctrl" },
  { t: "keydown", key: "a" },
  { t: "keyup", key: "a" },
  { t: "keyup", key: "ctrl" },
  { t: "keydown", key: "enter" },
  { t: "keyup", key: "enter" },
  { t: "unicode", text: "가A\n" },
  // ★**배관 원소도 밟는다** (2026-09-19). 이것이 없으면 빈 연습이 `mark`·`wait`·`guard` 를
  //  **한 번도 안 지나간다** — 실제로 그 셋을 맥에만 넣고 Windows 에는 안 넣었는데, 스모크가
  //  전부 초록이었다(모르는 원소를 조용히 건너뛰었기 때문이다).
  { t: "mark", i: 0 },
  { t: "wait", ms: 1 },
  // ★**일부러 어긋나는 값**을 준다 — 가드가 «멈춘다» 를 빈 연습에서 확인하는 유일한 길이다.
  //  실제 전면 창이 무엇이든 이 값과 같을 수 없다.
  // 모든 이름 있는 키(이 플랫폼) — 표가 이름을 다 푸는지(2026-10-18). 가드보다 **앞**이어야 지나간다.
  ...keyDryEvents("win32"),
  { t: "guard", front: "(없는 창)::tiguclaw-dry" },
];

export const selfCheck = async (): Promise<
  | { ok: true; idleSeconds: number | null; textSurvives: boolean; dryFired: number; dryStopped: boolean }
  | { ok: false; where: "idle" | "input" | "dry"; detail: string }
> => {
  const idle = await runScript(IDLE_SCRIPT, {});
  if (!idle.ok) return { ok: false, where: "idle", detail: idle.detail };
  const input = await runControl([], false);
  if (!input.ok) return { ok: false, where: "input", detail: input.detail };
  // ★**이벤트를 실제로 통과시켜 본다 — 입력은 0이다**(`TIGUCLAW_DRY`).
  //  빈 배열은 «컴파일이 되나» 까지만 본다. 루프 안에서 던지는 부류(음수 휠의 `[uint32]`,
  //  모르는 키 이름, 좌표 정규화)는 **이벤트가 흘러야** 드러난다.
  //  ★시한은 제품 `post` 가 같은 열에 주는 것과 같다(`runControl`) — 점검만 더 짧으면 «제품은 되는데 점검이 빨강» 이 된다.
  const dry = await runControl(DRY_EVENTS, true);
  if (!dry.ok) return { ok: false, where: "dry", detail: dry.detail };
  // ★빈 연습이면 **한 번도 안 쏴야** 한다 — 그 숫자가 이름의 뜻을 지킨다.
  const dryFired = (() => {
    try {
      const v = JSON.parse(dry.stdout.trim().split("\n").pop() ?? "") as { fired?: number };
      return typeof v.fired === "number" ? v.fired : -1;
    } catch {
      return -1;
    }
  })();
  // ★**오류 문구의 한글이 살아서 오는가** (2026-09-18, 외부 검토 3차 P1).
  //  일부러 실패시켜 되돌아온 글자를 본다 — 인코딩이 어긋나면 여기서 U+FFFD 가 된다.
  //  ★이것도 **입력 0**이다: 던지는 자리가 `Send` 앞이고, 빈 연습이라 애초에 안 쏜다.
  //  ★**한글 전용이 아니다.** 어긋나는 것은 «코드 페이지 ↔ UTF-8» 이지 한국어가 아니다
  //   (일본어 CP932·중국어 CP936·서유럽 CP1252 전부 같은 모양이다). 그래서 검사도 우리
  //   문구를 찾지 않고, **우리가 보낸 글자가 그대로 돌아오는지**를 본다 — 한글·라틴 악센트·
  //   한자·이모지(서로게이트 쌍)를 한 번에 태운다.
  const echo = "키é漢🙂";
  const probe = await runControl([{ t: "keydown", key: echo }], true);
  const textSurvives = !probe.ok && probe.detail.includes(echo);
  // ★**가드가 실제로 멈췄나** — 빈 연습 목록 끝에 일부러 어긋나는 `front` 를 두었으므로
  //  반드시 멈춰야 한다. 이 값이 `false` 면 가드가 **안 도는 것**이고, 그건 남의 창에
  //  글자가 들어가는 길이다(맥에만 넣고 Windows 에 안 넣었던 그 상태가 정확히 그것이다).
  const dryStopped = (() => {
    try {
      const v = JSON.parse(dry.stdout.trim().split("\n").pop() ?? "") as { stopped?: unknown };
      return v.stopped !== null && v.stopped !== undefined;
    } catch {
      return false;
    }
  })();
  return { ok: true, idleSeconds: await idleSeconds(), textSurvives, dryFired, dryStopped };
};

/**
 * **지금 전면 창** — 열 안의 가드가 비교할 기준값(계약 1).
 *
 * ★형식은 **HWND 십진수**다 — 맥(`앱이름:pid`)과 달리 **창 단위**라 같은 앱의 다른 창으로
 *  옮겨간 것도 잡는다. 두 플랫폼의 정밀도가 **다르고**, 숨기지 않고 `look` 이 말한다.
 * ★★**`0` 은 `null` 로 올린다** — 실측(2026-09-19): 데스크톱 없는 세션에서 `0`이 온다.
 *  그걸 창 이름처럼 다루면 «전면 창이 0 이다» 라는 **거짓 기준**으로 가드가 돌게 된다.
 */
export const frontWindow = async (): Promise<string | null> => {
  const r = await runScript(
    [
      "Add-Type -Name FW -Namespace TC -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();'",
      "$h = [TC.FW]::GetForegroundWindow()",
      "[Console]::Out.WriteLine('{\"f\":\"' + $h.ToInt64() + '\"}')",
      "[Console]::Out.Flush()",
    ].join("\n"),
    {},
  );
  if (!r.ok) return null;
  try {
    const v = JSON.parse(r.stdout.trim().split("\n").pop() ?? "") as { f?: string };
    return typeof v.f === "string" && v.f !== "" && v.f !== "0" ? v.f : null;
  } catch {
    return null;
  }
};

// ─── 제어 표시 도우미 (2026-11-24, ⑤ Windows — 설계 `docs/decisions/2026-11-24-computer-use-indicator-esc-windows.md` §3-3) ──

/**
 * **표시 도우미 소스(C# 5) — 고정 리터럴.** 변하는 값(문구·빈 연습)은 환경변수로 들어온다. 가장자리 빛 수치만 `indicator.ts` `GLOW` 를 박아 넣는다
 *  (맥 `GLOW_JS` 와 같은 값 한 곳 — 값이 바뀌면 소스 해시가 바뀌어 exe 도 새로 만든다).
 *
 * ★하는 일 넷(맥 `INDICATOR_SCRIPT` 와 같다): ①화면마다 가장자리 주황 빛(가운데 투명 — 픽셀 알파 창 `UpdateLayeredWindow`, 아래 `ShowGlow`) ②주 화면 위쪽 **중지 단추**(누르면 `{"stop":1}`)
 *  ③**실제 커서** 둘레 고리(가짜 포인터 없음 · 버튼이 눌린 동안 굵게 번쩍임) ④중지 조합 감시 — `GetAsyncKeyState(VK_ESCAPE)` 와
 *  `GetAsyncKeyState(VK_SHIFT)` 최상위 비트가 **함께** 선 상태의 위→아래 엣지면 `{"keys":1}` 한 줄(`STOP_KEYS` — 2026-11-30, 설계 `…-stop-combo.md`).
 *  단독 Esc 는 멈춤이 아니다 — `GetAsyncKeyState` 는 `SendInput` 합성 입력도 보므로 옛 단독 Esc 감지는 비서가 앱에 보낸 Esc 에도 멈췄다.
 *  이 조합은 부모가 우리 열에서 막는다(`stopKeysAt`). **묻는 키는 이 둘뿐**이다(훅·원시 입력·키보드 상태 배열 없음 — 키를 모으지 않는다).
 *  누른 키는 삼키지 않는다.
 * ★**원격 화면에도 보인다** (⑤ r4): 캡처 제외(`WDA_EXCLUDEFROMCAPTURE`)를 **걸지 않는다** — 화면 공유 도구는 캡처로 화면을 보내므로
 *  제외하면 원격으로 보는 사람에게 표시가 안 보인다. 그래서 우리 `look` 그림에도 찍힌다(응답이 그렇게 말한다).
 * ★단추만 클릭을 받는다(`WS_EX_TRANSPARENT` 없음 · `WM_MOUSEACTIVATE` → `MA_NOACTIVATE`) — **언제나**(통과 모드 없음: 사람의 중지 클릭이
 *  새면 안 된다). 우리 클릭이 단추에 닿지 않게 하는 것은 **부모**다(맥과 같음): 준비 줄·옮김 응답에 실제 단추 사각형(물리 픽셀 — 실행부와
 *  같은 DPI v2 좌표)을 싣고, 부모가 발사 전에 겹치면 `TIGUCLAW_INDICATOR_MOVE` 에 요청 → 위↔아래로 옮겨 응답한다.
 * ★왜 PowerShell 이 아닌가: «PowerShell 이 루프에서 `GetAsyncKeyState` 를 부른다» 는 키로거 스크립트의 모양 그대로라
 *  AMSI 가 막을 길이 캡처(파일 머리 주석)보다 더 넓다. 캡처와 같은 내장 `csc.exe` 경로로 컴파일한다.
 * ★창은 전부 활성화되지 않고(`WS_EX_NOACTIVATE`·`ShowWithoutActivation`) 클릭을 통과시키며(`WS_EX_LAYERED|WS_EX_TRANSPARENT`)
 *  Alt+Tab·작업 표시줄에 안 나온다(`WS_EX_TOOLWINDOW`·`ShowInTaskbar=false`). 맨 위는 확장 스타일·`SWP_NOACTIVATE` 로만 —
 *  앞 창을 바꾸면 전면 창 가드가 모든 글자 입력을 멈춘다.
 * ★예외 대화상자(WinForms·WER)는 포커스를 가져간다 — 처리 안 된 예외를 던지게 두고 전부 잡아 `{"error":…}` 한 줄 후 종료 1.
 * ★고아 방지: 부모가 열어 둔 stdin 이 끝나면(부모 종료로 파이프가 닫힘) 스스로 끝난다(맥 `getppid()===1` 자리).
 * ★C# 5 다 — .NET Framework 4 `csc.exe` 는 식 본문 멤버(`=>`)·문자열 보간을 거절한다.
 * ★**실기 미검증**: 컴파일(C# 5)·포커스·단추 클릭과 비활성·표식 통과·클릭 통과·중지 조합 감지(사람의 Shift+Esc)·단독 Esc 가 멈추지 않음·혼합 DPI
 *  ·원격 표시(설계 §6·§11).
 */
export const INDICATOR_CS = String.raw`using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; public POINT(int x, int y) { X = x; Y = y; } }
[StructLayout(LayoutKind.Sequential)] struct SIZE { public int W, H; public SIZE(int w, int h) { W = w; H = h; } }
[StructLayout(LayoutKind.Sequential)] struct BLENDFUNCTION { public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat; }
[StructLayout(LayoutKind.Sequential)] struct BITMAPINFOHEADER { public int biSize, biWidth, biHeight; public short biPlanes, biBitCount; public int biCompression, biSizeImage, biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant; }

static class TiguclawIndicator {
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(POINT pt, uint flags);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr mon, int type, out uint dpiX, out uint dpiY);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
  const int VK_ESCAPE = 0x1B, VK_SHIFT = 0x10;
  const double GLOW_W = ${String(GLOW.width)}, GLOW_A = ${String(GLOW.alpha)}, GLOW_P = ${String(GLOW.falloff)};
  // 빛 색 — 기본은 내장 주황(GLOW.rgb), 설정 색(TIGUCLAW_INDICATOR_GLOW = "r,g,b")을 엄격히 읽었으면 그것(Main 에서 한 번 — Rgb).
  static int GLOW_R = ${String(GLOW.rgb[0])}, GLOW_G = ${String(GLOW.rgb[1])}, GLOW_B = ${String(GLOW.rgb[2])};
  // 단추 바깥 그림자(2026-11-30) — indicator.ts SHADE 값 그대로(맥 SHADE_JS 와 같은 한 곳). Shade = 클릭 통과 그림자 창(없으면 그림자만 없다).
  const double SHADE_W = ${String(SHADE.width)}, SHADE_A = ${String(SHADE.alpha)}, SHADE_P = ${String(SHADE.falloff)};
  static Overlay Shade;
  // "r,g,b"(각 1~3자리 정수 · 0~255)만 받는다 — 맥 RGB_JS 와 같은 규칙. 틀리면 null(내장 주황). ★끝은 \z — .NET 의 $ 는 끝 줄바꿈 앞에서도 맞는다(JS $ 와 다르다).
  static int[] Rgb(string s) {
    System.Text.RegularExpressions.Match m = System.Text.RegularExpressions.Regex.Match(s ?? "", @"^([0-9]{1,3}),([0-9]{1,3}),([0-9]{1,3})\z");
    if (!m.Success) return null;
    int r = int.Parse(m.Groups[1].Value), g = int.Parse(m.Groups[2].Value), b = int.Parse(m.Groups[3].Value);
    return (r <= 255 && g <= 255 && b <= 255) ? new int[] { r, g, b } : null;
  }
  static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010;
  static readonly object Gate = new object();
  static string Env(string k) { return Environment.GetEnvironmentVariable(k) ?? ""; }
  static string Esc(string s) { return (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", " ").Replace("\n", " "); }
  static void Emit(string line) { lock (Gate) { Console.Out.WriteLine(line); Console.Out.Flush(); } }
  static void Fail(Exception e) {
    try { Emit("{\"error\":\"" + Esc(e.Message) + "\",\"type\":\"" + Esc(e.GetType().FullName) + "\"}"); } catch {}
    Environment.Exit(1);
  }

  [STAThread]
  static int Main() {
    try { Console.OutputEncoding = new UTF8Encoding(false); } catch {}
    int[] glowRgb = Rgb(Env("TIGUCLAW_INDICATOR_GLOW"));
    if (glowRgb != null) { GLOW_R = glowRgb[0]; GLOW_G = glowRgb[1]; GLOW_B = glowRgb[2]; }
    if (Env("TIGUCLAW_DRY") == "1") { Emit("{\"ready\":1,\"dry\":1,\"glow\":" + GlowProbe() + ",\"shade\":" + ShadeProbe() + "}"); return 0; }
    try {
      Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
      Run();
    } catch (Exception e) { Fail(e); }
    return 0;
  }

  static void Run() {
    bool v2 = false;
    try { v2 = SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    if (!v2) { try { SetProcessDPIAware(); } catch {} }
    Thread watch = new Thread(delegate () {
      try { while (Console.In.Read() >= 0) {} } catch {}
      Environment.Exit(0);
    });
    watch.IsBackground = true;
    watch.Start();
    // 단추·고리 색 — 설정 색(TIGUCLAW_INDICATOR_TINT)을 엄격히 읽었으면 그것, 아니면 내장 주황(지금 그대로).
    int[] tintRgb = Rgb(Env("TIGUCLAW_INDICATOR_TINT"));
    Color tint = tintRgb != null ? Color.FromArgb(tintRgb[0], tintRgb[1], tintRgb[2]) : Color.FromArgb(255, 140, 0);
    // 화면 목록·배율 조회까지 빛 쪽 실패는 여기서 끝난다 — 아래 단추·고리·준비 줄은 언제나 간다.
    try { foreach (Screen s in Screen.AllScreens) ShowGlow(s.Bounds); } catch (Exception) {}
    string label = Env("TIGUCLAW_INDICATOR_LABEL");
    string waitLabel = Env("TIGUCLAW_INDICATOR_WAIT_LABEL");
    string movePath = Env("TIGUCLAW_INDICATOR_MOVE");
    Size ts = TextRenderer.MeasureText(label, Overlay.LabelFont);
    Rectangle pb = Screen.PrimaryScreen.Bounds;
    Rectangle wa = Screen.PrimaryScreen.WorkingArea;
    int lw = ts.Width + 24, lh = ts.Height + 10;
    int pillX = pb.X + (pb.Width - lw) / 2, topY = pb.Y + 34, botY = wa.Bottom - lh - 24;
    Overlay tag = new Overlay(new Rectangle(pillX, topY, lw, lh), Overlay.Kind.Label, tint, label);
    tag.Clicked = delegate () { Emit("{\"stop\":1}"); };
    tag.Show();
    // 바깥 그림자(2026-11-30) — 클릭 통과 창(Kind.Shade · WS_EX_TRANSPARENT)을 단추 창 **바로 아래**에(PlaceShade). 단추 창 크기·클릭 영역·PillJson 은 그대로다.
    //  배율·창 생성이 실패하면 그림자만 없다 — 단추·고리·준비 줄은 언제나 간다(빛과 같은 방향).
    double shadeK = 1.0;
    try { shadeK = ScaleOf(pb); Shade = new Overlay(new Rectangle(pillX, topY, lw, lh), Overlay.Kind.Shade, Color.Empty, ""); Shade.Show(); } catch (Exception) { HideShade(); }
    PlaceShade(tag, shadeK);
    bool pillShown = true;
    const int R = 18;
    Overlay halo = new Overlay(new Rectangle(0, 0, R * 2, R * 2), Overlay.Kind.Halo, tint, "");
    halo.Show();
    // 준비 줄 = 창을 다 띄운 **뒤**, 실제 단추 사각형과 함께(못 읽으면 단추를 내리고 null). 부모는 이 줄 전엔 누름을 보내지 않는다.
    Emit("{\"ready\":1,\"pill\":" + PillJson(tag, ref pillShown) + "}");
    bool wasDown = false;
    bool atTop = true;
    string lastMove = "";
    // 대기 모드(2026-11-30 §8-4) — 시작 epoch ms·주기 ms. 0 이면 실행 모드. 대기 중엔 단추를 위쪽 가운데에 두고 고리를 숨기며 문구에 남은 초를 넣는다.
    long waitS = 0, waitC = 0; long lastN = -1;
    Action relabel = delegate () {
      if (waitLabel != "") tag.SetText(waitLabel.Replace("{n}", lastN.ToString()));
      Size ws = TextRenderer.MeasureText(tag.Label, Overlay.LabelFont);
      int nw = ws.Width + 24;
      tag.Bounds = new Rectangle(pb.X + (pb.Width - nw) / 2, topY, nw, lh);
      tag.Region = Overlay.Capsule(nw, lh);
      tag.Invalidate();
      PlaceShade(tag, shadeK);
    };
    int flashUntil = Environment.TickCount;
    System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    timer.Interval = 20;
    timer.Tick += delegate (object sender, EventArgs e) {
      try {
        // 사람의 중지 조합(STOP_KEYS) — Esc 와 Shift(좌·우 공통 VK)가 함께 눌린 상태의 엣지. 상태 기반이라 누른 순서와 무관하다.
        bool down = (GetAsyncKeyState(VK_ESCAPE) & 0x8000) != 0 && (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
        if (down && !wasDown) Emit("{\"keys\":1}");
        wasDown = down;
        // 비켜 달라는 요청(부모가 씀) — ';' 로 끝난 새 내용일 때만(반쯤 쓰인 요청·공유 위반은 다음 틱에). 받으면 위↔아래로 옮기고
        //  **옮긴 뒤 실제 사각형**을 응답한다 — 옮김 실패면 옛 사각형(부모가 다시 겹침을 보고 거절), 사각형을 못 읽으면 단추를 내리고 null.
        if (pillShown && movePath != "") {
          string mv = "";
          try { if (File.Exists(movePath)) mv = File.ReadAllText(movePath); } catch (IOException) {} catch (UnauthorizedAccessException) {}
          if (mv != lastMove && mv.EndsWith(";")) {
            lastMove = mv;
            long ws0, wc0;
            if (WaitReq(mv, out ws0, out wc0)) {
              // 대기 요청 — 위쪽 가운데로 · 고리 숨김 · 카운트다운 문구(응답 **전에** 바꿔 응답 사각형이 대기 모드의 것이 되게).
              waitS = ws0; waitC = wc0; atTop = true; halo.Hide();
              lastN = WaitN(waitS, waitC, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
              relabel();
            } else {
              atTop = !atTop;
              int y = atTop ? topY : botY;
              // 옮김이 성공하고 **실제 창 사각형**을 읽었을 때만 새 자리를 알린다 — 실패하면 실행부가 기다리다 «미실행» 으로 끝난다.
              if (!SetWindowPos(tag.Handle, HWND_TOPMOST, pillX, y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE)) atTop = !atTop;
              PlaceShade(tag, shadeK);
            }
            Emit("{\"pill\":" + PillJson(tag, ref pillShown) + ",\"req\":\"" + Esc(mv) + "\"}");
          }
        }
        if (waitC > 0) {
          long nn = WaitN(waitS, waitC, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
          if (nn != lastN) { lastN = nn; relabel(); }
          return;
        }
        Point p = Cursor.Position;
        SetWindowPos(halo.Handle, HWND_TOPMOST, p.X - R, p.Y - R, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE);
        // 버튼이 눌렸으면(누가 눌렀든) 고리를 잠깐 굵게 — 클릭 자리가 눈에 보이게. 우리 클릭은 CLICK_HOLD_MS 동안 누른다.
        int now = Environment.TickCount;
        if (Control.MouseButtons != MouseButtons.None) flashUntil = now + 250;
        halo.SetFlash(now - flashUntil < 0);
      } catch (Exception ex) { Fail(ex); }
    };
    timer.Start();
    Application.Run();
  }

  // 가장자리에서 d 픽셀 안쪽의 미리 곱한 BGRA(int — 리틀엔디언 바이트 B,G,R,A). 거리는 모니터 배율 k 로 나눠 정수로 내린다 —
  //  맥 고리 j(가장자리에서 j pt)와 같은 계단. 식은 indicator.ts GLOW 그대로.
  static int GlowPixel(int d, double k) {
    double t = Math.Floor(d / k);
    if (t >= GLOW_W) return 0;
    double a = GLOW_A * Math.Pow(1 - t / GLOW_W, GLOW_P);
    return ((int)Math.Round(a * 255) << 24) | ((int)Math.Round(GLOW_R * a) << 16) | ((int)Math.Round(GLOW_G * a) << 8) | (int)Math.Round(GLOW_B * a);
  }

  // 빈 연습 줄에 싣는 표본 — 창 없이 **실제 띠 경로**(GlowBand → GlowParts → GlowStrip)로 합성 화면 300×200 을 배율 1·1.5 로 만들어
  //  띠 넓이 합과 점별 픽셀([x,y,덮였나,값])을 낸다. 회귀가 GLOW 식으로 기대값을 따로 계산해 대조한다(Windows 기계에서).
  static string GlowProbe() {
    Rectangle s = new Rectangle(0, 0, 300, 200);
    int[,] pts = { { 0, 100 }, { 0, 0 }, { 5, 3 }, { 57, 100 }, { 58, 100 }, { 86, 100 }, { 87, 100 }, { 150, 100 }, { 299, 100 }, { 150, 199 }, { 299, 199 } };
    double[] ks = { 1.0, 1.5 };
    StringBuilder b = new StringBuilder("[");
    for (int i = 0; i < ks.Length; i++) {
      int band = GlowBand(s, ks[i]);
      Rectangle[] parts = GlowParts(s, band);
      int[][] strips = new int[parts.Length][];
      long area = 0;
      for (int j = 0; j < parts.Length; j++) { strips[j] = GlowStrip(s, parts[j], ks[i], band); area += strips[j].Length; }
      if (i > 0) b.Append(',');
      b.Append("{\"k\":" + ks[i].ToString(System.Globalization.CultureInfo.InvariantCulture) + ",\"band\":" + band + ",\"area\":" + area + ",\"px\":[");
      for (int q = 0; q < pts.GetLength(0); q++) {
        int x = pts[q, 0], y = pts[q, 1], hits = 0; uint v = 0;
        for (int j = 0; j < parts.Length; j++) {
          Rectangle r = parts[j];
          if (x >= r.X && x < r.Right && y >= r.Y && y < r.Bottom) { hits++; v = (uint)strips[j][(y - r.Y) * r.Width + (x - r.X)]; }
        }
        if (q > 0) b.Append(',');
        b.Append("[" + x + "," + y + "," + hits + "," + v.ToString() + "]");
      }
      b.Append("]}");
    }
    return b.Append(']').ToString();
  }

  // 모니터 배율(96dpi = 1). 못 읽으면 1 — 빛의 폭만 달라질 뿐이다.
  static double ScaleOf(Rectangle s) {
    try {
      uint dx, dy;
      IntPtr m = MonitorFromPoint(new POINT(s.X + s.Width / 2, s.Y + s.Height / 2), 2);
      if (m != IntPtr.Zero && GetDpiForMonitor(m, 0, out dx, out dy) == 0 && dx > 0) return dx / 96.0;
    } catch (DllNotFoundException) {} catch (EntryPointNotFoundException) {}
    return 1.0;
  }

  // 빛의 폭(물리 픽셀) — 배율을 곱해 올림, 화면 짧은 변의 절반을 넘지 않는다.
  static int GlowBand(Rectangle s, double k) { return Math.Min((int)Math.Ceiling(GLOW_W * k), Math.Min(s.Width, s.Height) / 2); }

  // 띠 넷(위·아래 = 전체 폭, 왼쪽·오른쪽 = 그 사이) — 겹치지 않아 모서리도 한 번만 칠한다. 화면 전체 크기 창 하나는 4K 에서
  //  33MB 비트맵이라 띠로 나눈다. 넓이가 0 인 띠는 뺀다.
  static Rectangle[] GlowParts(Rectangle s, int band) {
    if (band <= 0) return new Rectangle[0];
    Rectangle[] all = {
      new Rectangle(s.X, s.Y, s.Width, band), new Rectangle(s.X, s.Bottom - band, s.Width, band),
      new Rectangle(s.X, s.Y + band, band, s.Height - 2 * band), new Rectangle(s.Right - band, s.Y + band, band, s.Height - 2 * band) };
    return Array.FindAll(all, delegate (Rectangle r) { return r.Width > 0 && r.Height > 0; });
  }

  // 띠 하나의 픽셀 — 거리 = 화면 네 변까지의 최솟값.
  static int[] GlowStrip(Rectangle s, Rectangle r, double k, int band) {
    int[] lut = new int[band];
    for (int d = 0; d < band; d++) lut[d] = GlowPixel(d, k);
    int[] px = new int[r.Width * r.Height];
    for (int y = 0; y < r.Height; y++) {
      for (int x = 0; x < r.Width; x++) {
        int sx = r.X - s.X + x, sy = r.Y - s.Y + y;
        int d = Math.Min(Math.Min(sx, sy), Math.Min(s.Width - 1 - sx, s.Height - 1 - sy));
        px[y * r.Width + x] = d < band ? lut[d] : 0;
      }
    }
    return px;
  }

  // 화면 하나의 가장자리 빛. ★띠 하나의 준비(픽셀 배열·창 생성)부터 표시까지 **전부** 그 띠의 try 안이다 — 실패하면 그 띠만 없다.
  //  빛은 장식이고, 단추(확실한 중지 수단)·고리·중지 조합 감시를 끌어내리지 않는다(표시 실패가 조작을 막지 않는다와 같은 방향).
  static void ShowGlow(Rectangle s) {
    double k = ScaleOf(s);
    int band = GlowBand(s, k);
    foreach (Rectangle r in GlowParts(s, band)) {
      Overlay o = null;
      try {
        int[] px = GlowStrip(s, r, k, band);
        o = new Overlay(r, Overlay.Kind.Glow, Color.Empty, "");
        o.Show();
        o.SetPixels(r, px);
      } catch (Exception) { if (o != null) { try { o.Close(); } catch {} } }
    }
  }

  // 단추 바깥 그림자 한 점(미리 곱한 검정 — 알파만) — 캡슐 가장자리에서 바깥으로 d 물리 픽셀을 배율 k 로 나눠 내린 계단(맥 고리 j 와 같다).
  //  캡슐 안(d < 0)은 0번 고리 값 — Windows 단추는 불투명이라 가려지고, 영역(Region) 가장자리 계단의 틈만 메운다(맥은 단추가 알파 0.9 라 안을 비운다).
  static int ShadePixel(double d, double k) {
    double t = d < 0 ? 0 : Math.Floor(d / k);
    if (t >= SHADE_W) return 0;
    double a = SHADE_A * Math.Pow(1 - t / SHADE_W, SHADE_P);
    return (int)Math.Round(a * 255) << 24;
  }
  static int ShadeBand(double k) { return (int)Math.Ceiling(SHADE_W * k); }
  // 단추 w×h(Overlay.Capsule 과 같은 캡슐 — 지름 = 짧은 변)를 사방 band 키운 사각형의 픽셀. 거리 = 픽셀 가운데에서 캡슐 가운데 선분까지 − 반지름.
  static int[] ShadePixels(int w, int h, double k, int band) {
    int W = w + 2 * band, H = h + 2 * band;
    double r = Math.Min(w, h) / 2.0;
    int[] px = new int[W * H];
    for (int y = 0; y < H; y++) {
      for (int x = 0; x < W; x++) {
        double cx = x + 0.5 - band, cy = y + 0.5 - band;
        double dx = cx - Math.Min(Math.Max(cx, r), w - r), dy = cy - Math.Min(Math.Max(cy, r), h - r);
        px[y * W + x] = ShadePixel(Math.Sqrt(dx * dx + dy * dy) - r, k);
      }
    }
    return px;
  }
  // 그림자 창을 단추 창의 **실제** 사각형에 맞춰 픽셀을 새로 올리고(자리·크기 한 번에) 단추 창 바로 **아래**로 둔다.
  //  ★단추를 HWND_TOPMOST 로 옮기면 단추가 맨 위로 오므로 옮길 때마다 부른다. 실패하면 그림자만 내린다(단추·중지는 그대로 — Fail 없음).
  static void PlaceShade(Form tag, double k) {
    if (Shade == null) return;
    try {
      RECT wr;
      if (!GetWindowRect(tag.Handle, out wr)) throw new InvalidOperationException("GetWindowRect");
      int w = wr.Right - wr.Left, h = wr.Bottom - wr.Top, band = ShadeBand(k);
      // ★순서를 먼저 — 단추 아래로 못 보내면 그림자를 보이지 않고 내린다(SetWindowPos 는 실패를 false 로 돌려준다, 독립 검토 R1-3). 픽셀은 그 뒤에 올린다.
      if (!SetWindowPos(Shade.Handle, tag.Handle, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)) throw new InvalidOperationException("SetWindowPos");
      Shade.SetPixels(new Rectangle(wr.Left - band, wr.Top - band, w + 2 * band, h + 2 * band), ShadePixels(w, h, k, band));
    } catch (Exception) { HideShade(); }
  }
  static void HideShade() {
    if (Shade == null) return;
    try { Shade.Close(); } catch {}
    Shade = null;
  }
  // 빈 연습 줄에 싣는 그림자 표본 — 창 없이 **실제 픽셀 경로**(ShadeBand → ShadePixels)로 60×20 단추를 배율 1·1.5 로 만들어
  //  점별 픽셀([캡슐 기준 x, y, 값])을 낸다. 회귀가 SHADE 식으로 기대값을 따로 계산해 대조한다(Windows 기계에서).
  static string ShadeProbe() {
    int w = 60, h = 20;
    int[,] pts = { { 30, 10 }, { 30, -1 }, { 30, -3 }, { 30, -5 }, { -1, 10 }, { -4, 10 }, { 30, 20 }, { 30, 24 }, { -3, -3 }, { 65, 25 }, { 0, 0 } };
    double[] ks = { 1.0, 1.5 };
    StringBuilder b = new StringBuilder("[");
    for (int i = 0; i < ks.Length; i++) {
      int band = ShadeBand(ks[i]);
      int[] px = ShadePixels(w, h, ks[i], band);
      if (i > 0) b.Append(',');
      b.Append("{\"k\":" + ks[i].ToString(System.Globalization.CultureInfo.InvariantCulture) + ",\"w\":" + w + ",\"h\":" + h + ",\"band\":" + band + ",\"n\":" + px.Length + ",\"px\":[");
      for (int q = 0; q < pts.GetLength(0); q++) {
        int x = pts[q, 0], y = pts[q, 1];
        if (q > 0) b.Append(',');
        b.Append("[" + x + "," + y + "," + ((uint)px[(y + band) * (w + 2 * band) + (x + band)]).ToString() + "]");
      }
      b.Append("]}");
    }
    return b.Append(']').ToString();
  }

  // 대기 요청 — "<uuid>:wait:<시작 epoch ms>:<주기 ms>;"(끝에만 ';' — 접두사는 ';' 로 끝나지 않는다). 맥 WAIT_JS 와 같은 규칙(2026-11-30).
  static bool WaitReq(string mv, out long s, out long c) {
    s = 0; c = 0;
    if (!mv.EndsWith(";") || mv.IndexOf(';') != mv.Length - 1) return false;
    string[] p = mv.Substring(0, mv.Length - 1).Split(':');
    if (p.Length != 4 || p[0] == "" || p[1] != "wait") return false;
    if (!long.TryParse(p[2], out s) || !long.TryParse(p[3], out c) || s < 0 || c <= 0) { s = 0; c = 0; return false; }
    return true;
  }
  // 남은 초 = ⌈(주기 − (max(0, 지금 − 시작) mod 주기)) / 1000⌉ — 부모의 재확인 격자와 같다(맥 WAIT_JS 의 waitN).
  static long WaitN(long s, long c, long now) { long d = Math.Max(0, now - s) % c; return Math.Max(1, (c - d + 999) / 1000); }

  // 단추의 **실제** 사각형(물리 픽셀 — 실행부와 같은 DPI v2 좌표)을 JSON 으로. 못 읽으면 자리 모르는 단추는 두지 않는다 — 내리고 null.
  static string PillJson(Form tag, ref bool shown) {
    RECT wr;
    if (shown && GetWindowRect(tag.Handle, out wr)) return "{\"x\":" + wr.Left + ",\"y\":" + wr.Top + ",\"w\":" + (wr.Right - wr.Left) + ",\"h\":" + (wr.Bottom - wr.Top) + "}";
    if (shown) { tag.Hide(); shown = false; HideShade(); }
    return "null";
  }
}

class Overlay : Form {
  public enum Kind { Glow, Label, Halo, Shade }
  public static readonly Font LabelFont = new Font("Segoe UI", 10f, FontStyle.Bold);
  static readonly Color Key = Color.FromArgb(1, 2, 3);
  const int WM_MOUSEACTIVATE = 0x0021, MA_NOACTIVATE = 3;
  [DllImport("user32.dll", SetLastError = true)] static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize, IntPtr hdcSrc, ref POINT pptSrc, int crKey, ref BLENDFUNCTION pblend, int dwFlags);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr o);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr o);
  [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc, ref BITMAPINFOHEADER bi, uint usage, out IntPtr bits, IntPtr section, uint offset);
  readonly Kind kind;
  readonly Color tint;
  string text;
  bool flash;
  public Action Clicked;

  public void SetFlash(bool on) { if (on == flash) return; flash = on; Invalidate(); }
  // 대기 모드 문구(2026-11-30 §8-4) — 크기·영역은 부르는 쪽이 맞춘다.
  public void SetText(string t) { text = t ?? ""; }
  public string Label { get { return text; } }

  public Overlay(Rectangle bounds, Kind kind, Color tint, string text) {
    this.kind = kind; this.tint = tint; this.text = text;
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    StartPosition = FormStartPosition.Manual;
    AutoScaleMode = AutoScaleMode.None;
    // 빛(Glow)·단추 그림자(Shade)는 픽셀 알파(UpdateLayeredWindow)로 그린다 — 색 키(TransparencyKey)를 걸면 그 창엔 UpdateLayeredWindow 가 실패한다.
    if (kind != Kind.Glow && kind != Kind.Shade) {
      BackColor = kind == Kind.Label ? tint : Key;
      TransparencyKey = Key;
    }
    Bounds = bounds;
    // 중지 단추는 양끝이 반원인 캡슐이다(2026-11-25) — 창 영역으로 걸어 **보이는 곳 = 클릭 받는 곳**: 모서리 밖은 그리지도 받지도 않는다.
    if (kind == Kind.Label) Region = Capsule(bounds.Width, bounds.Height);
    DoubleBuffered = true;
  }

  // 지름 = 높이(짧은 변)인 반원 둘 + 그 사이 직사각형. 위치를 옮겨도(SetWindowPos) 창 기준이라 그대로 따라간다.
  public static System.Drawing.Region Capsule(int w, int h) {
    int d = Math.Min(w, h);
    using (GraphicsPath p = new GraphicsPath()) {
      p.AddArc(0, 0, d, d, 90, 180);
      p.AddArc(w - d, 0, d, d, 270, 180);
      p.CloseFigure();
      return new System.Drawing.Region(p);
    }
  }

  protected override bool ShowWithoutActivation { get { return true; } }

  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      // WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST — 테두리·고리는 + WS_EX_TRANSPARENT(클릭 통과).
      // 중지 단추(Label)만 클릭을 받는다(표식 동안은 Run 이 WS_EX_TRANSPARENT 를 켠다).
      cp.ExStyle |= 0x00080000 | 0x08000000 | 0x00000080 | 0x00000008;
      if (kind != Kind.Label) cp.ExStyle |= 0x00000020;
      return cp;
    }
  }

  // 단추를 눌러도 활성화하지 않는다 — 앞 창이 바뀌면 전면 창 가드가 글자 입력을 멈춘다(WS_EX_NOACTIVATE 와 겹쳐 둔다).
  protected override void WndProc(ref Message m) {
    if (m.Msg == WM_MOUSEACTIVATE) { m.Result = new IntPtr(MA_NOACTIVATE); return; }
    base.WndProc(ref m);
  }

  protected override void OnMouseDown(MouseEventArgs e) {
    base.OnMouseDown(e);
    if (kind == Kind.Label && Clicked != null) Clicked();
  }

  // 빛 띠의 픽셀(미리 곱한 BGRA)을 창에 올린다 — 이 창은 이후 WM_PAINT 로 그리지 않는다.
  public void SetPixels(Rectangle r, int[] px) {
    BITMAPINFOHEADER bi = new BITMAPINFOHEADER();
    bi.biSize = Marshal.SizeOf(typeof(BITMAPINFOHEADER)); bi.biWidth = r.Width; bi.biHeight = -r.Height; bi.biPlanes = 1; bi.biBitCount = 32;
    IntPtr screen = GetDC(IntPtr.Zero);
    IntPtr mem = CreateCompatibleDC(screen);
    IntPtr bits;
    IntPtr bmp = CreateDIBSection(screen, ref bi, 0, out bits, IntPtr.Zero, 0);
    IntPtr old = IntPtr.Zero;
    try {
      if (bmp == IntPtr.Zero || bits == IntPtr.Zero) throw new InvalidOperationException("CreateDIBSection");
      Marshal.Copy(px, 0, bits, px.Length);
      old = SelectObject(mem, bmp);
      POINT dst = new POINT(r.X, r.Y), src = new POINT(0, 0);
      SIZE size = new SIZE(r.Width, r.Height);
      BLENDFUNCTION bf = new BLENDFUNCTION(); bf.SourceConstantAlpha = 255; bf.AlphaFormat = 1;
      if (!UpdateLayeredWindow(Handle, screen, ref dst, ref size, mem, ref src, 0, ref bf, 2)) throw new InvalidOperationException("UpdateLayeredWindow " + Marshal.GetLastWin32Error());
    } finally {
      if (old != IntPtr.Zero) SelectObject(mem, old);
      if (bmp != IntPtr.Zero) DeleteObject(bmp);
      DeleteDC(mem);
      ReleaseDC(IntPtr.Zero, screen);
    }
  }

  protected override void OnPaint(PaintEventArgs e) {
    base.OnPaint(e);
    if (kind == Kind.Halo) {
      using (Pen pen = new Pen(tint, flash ? 7 : 3)) e.Graphics.DrawEllipse(pen, 4, 4, Width - 8, Height - 8);
    } else if (kind == Kind.Label) {
      TextRenderer.DrawText(e.Graphics, text, LabelFont, ClientRectangle, Color.White, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
    }
  }
}
`;

const INDICATOR_EXE: ExeSpec = { prefix: "indicator", source: INDICATOR_CS, target: "winexe", what: "표시 도우미를", missingOutputIsBlock: false, retryBackoff: true };

/** 도우미 컴파일 경로 실패의 단계 이름 — 기동(`startIndicator`)과 자가 점검(`indicatorSelfCheck`)이 같이 쓴다. */
const INDICATOR_COMPILE_FAILED = "표시 도우미 컴파일 실패";

/**
 * **도우미 자가 점검** — 제품이 쓰는 바로 그 소스를 컴파일(없으면)하고 빈 연습(`TIGUCLAW_DRY=1` — 창·키 0)으로 한 번 띄운다.
 * ★`selfCheck` 와 같은 자리다 — 순수부·원문 검사는 «컴파일이라도 되나» 를 못 본다(C# 5 판정은 대상 기계의 `csc.exe` 만 한다).
 */
export const indicatorSelfCheck = async (): Promise<{ ok: true; stdout: string; exe: string } | { ok: false; detail: string }> => {
  // 진단은 재시도 간격을 무시한다 — 사람이 고친 뒤 점검하면 바로 새로 컴파일해 본다.
  const built = await ensureExe(INDICATOR_EXE, { ignoreBackoff: true });
  if (!built.ok) return { ok: false, detail: `${INDICATOR_COMPILE_FAILED}: ${built.detail}` };
  // 기본색으로 잰다 — 바깥 env 에 남은 색이 자가 점검에 새지 않게 색 env 를 명시한다(색 설정 R1-2).
  const r = await runChild(built.exe, [], { TIGUCLAW_DRY: "1", ...indicatorColorEnv(undefined) });
  return r.ok ? { ok: true, stdout: r.stdout, exe: built.exe } : { ok: false, detail: `표시 도우미 빈 연습 실패: ${r.detail}` };
};

/**
 * **도우미를 띄운다** — `IndicatorBackend.start` 의 Windows 구현(맥 `mac.startIndicator` 의 형제).
 *
 * ★**동기로 핸들을 돌려준다**(계약). 처음엔 컴파일이 필요해 실제 기동은 그 뒤다 — 그 사이 `stop()` 이 불렸으면 **띄우지 않는다**
 *  (내린 표시가 늦은 컴파일로 되살아나지 않게). 컴파일 중에는 표시도 중지 조합도 없다(«표시가 조합을 말할 때만 조합이 있다»).
 * ★실패 단계 이름은 **여기 한 곳**: 컴파일 경로(컴파일러 없음·백신 차단 포함) = «표시 도우미 컴파일 실패: <원문>» → `onGone` 한 번.
 *  기동 거부·실행 뒤 종료는 `watchIndicatorChild` 가 같은 이름 규칙으로 말한다. 표시 실패는 조작을 막지 않는다.
 * ★`windowsHide: false` — 도우미는 `/target:winexe` 라 콘솔이 없고, `true` 면 Node 가 `SW_HIDE` 를 줘 **첫 창이 숨을 수 있다.**
 * ★stdin 은 파이프로 열어 두기만 한다 — 부모가 죽으면 닫히고, 도우미가 그 EOF 로 스스로 끝난다.
 */
export const startIndicator = (o: {
  label: string;
  /** 대기 모드 문구 템플릿(`{n}` = 남은 초) — 2026-11-30 §8-4. 없으면 빈 값. */
  waitLabel?: string;
  moveFile: string;
  /** 조작 표시 색 — 없거나 기본(주황)이면 빈 env(내장값). */
  color?: IndicatorColor;
  onStop: (via: StopVia) => void;
  onGone: (why: string) => void;
  onReady?: (pill: PillRect | null) => void;
  onPill?: (pill: PillRect | null, req: string) => void;
}): IndicatorHandle => {
  let stopped = false;
  let inner: IndicatorHandle | null = null;
  // ★끝남 확인 — 컴파일 중에 멈췄거나 컴파일이 실패했으면 **띄운 적이 없으니** 바로 끝난 것이다. 띄웠으면 그 자식의 `close`.
  let markClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  void ensureExe(INDICATOR_EXE).then((r) => {
    if (stopped) {
      markClosed();
      return;
    }
    if (!r.ok) {
      markClosed();
      o.onGone(`${INDICATOR_COMPILE_FAILED}: ${r.detail.slice(0, 300)}`);
      return;
    }
    inner = watchIndicatorChild(
      spawn(r.exe, [], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: false,
        env: { ...process.env, TIGUCLAW_DRY: "0", TIGUCLAW_INDICATOR_LABEL: o.label, TIGUCLAW_INDICATOR_WAIT_LABEL: o.waitLabel ?? "", TIGUCLAW_INDICATOR_MOVE: o.moveFile, ...indicatorColorEnv(o.color) },
      }),
      o,
    );
    void inner.closed.then(markClosed);
  });
  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      // 아직 안 띄웠으면(컴파일 중) 앞으로도 안 띄운다 — 그 자리에서 끝난 것이다(단추가 나타날 수 없다).
      if (inner === null) markClosed();
      else inner.stop();
    },
    closed,
  };
};
