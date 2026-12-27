/**
 * **한도로 실패한 전용 세션 회차를 다시 실행하나** (2026-12-26, 설계 docs/decisions/2026-12-26-schedule-limit-rerun-design.md).
 *
 *  대화 안 스케줄은 메인 핸들러가 이어가기를 건다(`limit-resume.ts`). 전용 세션(`scheduler:<id>`)은 핸들러를 지나지 않아 회차가 빠졌다 — 여기선
 *  «이어서 진행» 이 아니라 **같은 지시를 처음부터 한 번 더** 돌린다. 시각은 `schedules.rerun_at` 한 칸, 돌리는 것은 스케줄러의 박동이다.
 *  걸 때(실행기)와 돌리기 직전(플러그인)이 같은 판정을 쓰고, 안내 문구도 여기서만 만든다. 코어 자리인 이유: 자가 점검(`health-sweep`)이 함께 읽는다.
 */
import type { ScheduleRow } from "../store/schedules.js";
import { translate } from "./i18n.js";
import { formatResetAt } from "./llm-runtime/rate-limit.js";
import { isPastEnd, scheduleTiming } from "./schedule-timing.js";
import { loadLimitResumeEnabled } from "./settings.js";

/** 이보다 오래 지난 것은 돌리지 않는다 — 놓친 실행 보충·지난 타이머·다시 실행이 같은 창을 쓴다. */
export const CATCH_UP_WINDOW_MS = 24 * 60 * 60 * 1000;

const when = (at: number, now: number): string => formatResetAt(Math.max(0, at - now), now);

/** «사용량 한도 · … 다시 실행합니다» */
export const rerunText = (at: number, now: number): string => translate("srv.schedule.limitRerun", { when: when(at, now) });
/** «사용량 한도 · 다시 실행하지 않음 — 이유» */
const noRerunText = (why: string): string => translate("srv.schedule.limitNoRerun", { why });
export const partialNoRerunText = (): string => noRerunText(translate("srv.schedule.noRerun.partial"));

/** `at` 에 다시 실행하면 안 되는 이유(안내문) — 없으면 null. */
export const whyNoRerun = (row: ScheduleRow, at: number, now: number, cwd: string): string | null => {
  if (!loadLimitResumeEnabled(cwd)) return noRerunText(translate("srv.schedule.noRerun.off"));
  if (at < now - CATCH_UP_WINDOW_MS) return noRerunText(translate("srv.schedule.noRerun.stale"));
  // reboot·타이머는 다음 시각을 모른다(null) — 해당 없음.
  const next = scheduleTiming(row, now).nextRun;
  if (next !== null && next <= at) return noRerunText(translate("srv.schedule.noRerun.next", { when: when(next, now) }));
  if (isPastEnd(row, Math.max(at, now))) return noRerunText(translate("srv.schedule.noRerun.ended"));
  return null;
};
