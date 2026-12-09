/**
 * `log-diagnosability` 검사용 자식 프로세스 (2026-08-01).
 *
 * ★왜 자식인가: 이 검사의 핵심은 **순서**다 — `load-env` 는 import 부작용이라
 *  `initFileLogging()` 보다 먼저 돈다. 그 순서를 진짜로 재현하려면 **새 프로세스에서
 *  진입점과 같은 import 순서로** 돌리는 수밖에 없다. 스위트 프로세스는 이미 둘 다
 *  로드된 뒤라 무엇을 해도 그 창을 재현할 수 없다.
 *
 * 진입점(src/index.ts)과 같은 순서: load-env 부작용 → initFileLogging → flush(파일 전용 쓰기를 넘긴다).
 */
import { flushEnvLoadLog } from "../../core/load-env.js";
import { initFileLogging, logToFileOnly } from "../../core/logging.js";
import { migrateLegacyAgent } from "../../core/paths.js";

// 폴백 선행 모드 — 진입점의 모듈 그래프가 비동기 import 를 기다리는 동안 이벤트 루프가 도는 것을 **결정적으로** 흉내 낸다:
//  로깅을 켜기 전에 한 번 양보하면 load-env 가 먼저 예약한 폴백이 먼저 돈다(2026-12-09 Windows 실측 순서).
if (process.env.LOG_DIAG_FALLBACK_FIRST === "1") await new Promise((r) => setImmediate(r));
// 로거 설치 직전 표식(콘솔에만) — 폴백이 이보다 먼저 `[env]` 를 냈는지(로거 설치 전 선행)를 부모가 본다.
process.stdout.write("LOG_DIAG_BEFORE_LOGGING\n");
const logFile = initFileLogging();
// 명시 flush 를 안 하는 진입점(CLI·스크립트) 흉내 — 폴백 하나로 찍히는지 본다.
// 명시 모드는 첫 await 전에 표식을 남긴다 — 요약이 그보다 앞서야 «명시 호출이 바로 썼다» 이다(폴백은 표식 뒤).
if (process.env.LOG_DIAG_SKIP_FLUSH !== "1") {
  flushEnvLoadLog(logToFileOnly);
  flushEnvLoadLog(logToFileOnly); // 멱등 — 다시 불러도 콘솔·파일 각각 한 줄
  console.log("LOG_DIAG_AFTER_EXPLICIT_FLUSH");
  // 파일 전용 쓰기도 소독한다 — 부모가 준 토큰 모양 합성 값(실제 자격 아님)을 실어 보낸다.
  const shaped = process.argv[2] ?? "";
  if (shaped !== "") logToFileOnly(`LOG_DIAG_FILE_ONLY bot${shaped}`);
}

// 정상 상태 경로 — 홈 AGENT.md 가 시드가 아니면 "skip" 을 찍는다(이게 error 면 안 된다).
await migrateLegacyAgent().catch(() => undefined);

// node 프로세스 경고 — 기본 리스너면 stderr 직행 = [error]. 같은 경고를 3번 낸다
// (반복이 접히는지도 함께 본다).
for (let i = 0; i < 3; i += 1) {
  process.emitWarning("합성 경고 — 회귀 검사용", "DeprecationWarning");
}

// 경고는 비동기로 배달된다(process.emitWarning → nextTick). 로그가 파일에 닿을 시간을 준다.
await new Promise((r) => setTimeout(r, 300));
console.log(`LOGFILE=${logFile}`);
// 부모가 LOCALAPPDATA 를 빼고(키 이름은 Windows 처럼 대소문자 무관으로 센다) 검사의 env 도우미로 띄웠는지.
console.log(
  `LOCALAPPDATA_KEYS=${Object.keys(process.env).filter((k) => k.toUpperCase() === "LOCALAPPDATA").length},${process.env.LOG_DIAG_CHILD_ENV ?? "none"}`,
);
process.exit(0);
