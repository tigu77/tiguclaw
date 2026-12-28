/**
 * 고정 지침을 요청의 **어디에** 싣나 (2026-12-28).
 *
 * `gpt-6.3-astra` 는 같은 턴의 요청마다 `instructions` 몫만큼 캐시로 읽히지 않는 신호가 있었고, 같은 글을 `input` 맨 앞의
 * `developer` 메시지로 옮기자 사라졌다. 다른 모델에서는 반대 모양도 관측돼(`prompt-channel-split`) 확인한 모델만 옮긴다.
 * 모델을 더하려면 같은 비교를 거친다 — docs/decisions/2026-12-28-codex-instructions-placement.md.
 *
 * ★전송 사본에만 붙는다. 저장·요약·재생이 쓰는 `inputArray` 와 `ResponseInputItem` 에는 이 메시지가 없다.
 */
import type { ResponseInputItem } from "./openai-codex-oauth-history.js";

const LEAD_MODELS: ReadonlySet<string> = new Set(["gpt-6.3-astra"]);
/** 전송용 연결 문구 — 빈 `instructions` 를 백엔드가 받는지 확인된 적이 없다. */
const LEAD_NOTE = "Follow the developer instructions below.";

export interface CodexInstructionsMessage {
  type: "message";
  role: "developer";
  content: { type: "input_text"; text: string }[];
}
/** 실제로 보내는 `input` 항목. */
export type CodexWireItem = ResponseInputItem | CodexInstructionsMessage;

export interface InstructionsPlacement {
  /** 본문의 `instructions`. */
  readonly field: string;
  /** `input` 맨 앞에 붙일 것 — 옮기지 않으면 비어 있다. */
  readonly lead: readonly CodexInstructionsMessage[];
  /** 옮기느라 늘어난 고정 글자 수(연결 문구와 메시지 틀). 지침 원문은 들지 않는다. */
  readonly frameChars: number;
}

/** 요청 하나가 아니라 **턴에 한 번** 정한다 — 예산·본문·계측이 이 결과 하나를 함께 쓴다. */
export const placeInstructions = (instructions: string, o: { model: string; neutral: boolean }): InstructionsPlacement => {
  if (o.neutral || !LEAD_MODELS.has(o.model)) return { field: instructions, lead: [], frameChars: 0 };
  const message = (text: string): CodexInstructionsMessage => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] });
  return { field: LEAD_NOTE, lead: [message(instructions)], frameChars: LEAD_NOTE.length + `${JSON.stringify(message(""))},`.length };
};
