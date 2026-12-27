/**
 * 사용자가 할 일의 **끝난 신호** — 그 경로가 생겼나 (2026-12-26, 설계 docs/decisions/2026-12-26-user-step-wait-design.md).
 *  등록·박동·차례가 이 함수 하나를 부른다. 존재만 보고 내용은 열지 않는다. 볼 수 없으면(권한 등) `unknown` — «생겼다» 로도 «없다» 로도 읽지 않는다.
 */
import { statSync } from "node:fs";

export const waitPathState = (p: string): "present" | "absent" | "unknown" => {
  try {
    statSync(p);
    return "present";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unknown";
  }
};
