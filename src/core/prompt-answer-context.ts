/**
 * **선택지 답을 그 질문에 잇는다** (2026-12-30, `docs/decisions/2026-12-30-request-notices-across-fallback.md` §B).
 *
 * 카드의 버튼·직접 입력은 질문 id 를 들고 오는데, 모델에는 «고른 값» 이나 «이거 쉽게 설명해줘» 만 닿았다. 대화별 «직전 질문» 한 칸
 *  (`pending-options.ts`)은 다른 말에 먼저 소진되거나 다음 질문에 덮여, 지난 질문의 카드에 답하면 무엇에 대한 말인지 모르거나 엉뚱한 질문에 붙었다.
 * ★질문은 발급 대장(`prompt-answer-claims.ts`)에서 꺼내 **답 글 앞에 배경으로** 붙인다 — 답글 인용(`reply-quote.ts`)과 같은 자리라 새 턴·끼워넣기·폴백이
 *  같은 글을 받는다. 대장에 없거나 다른 대화의 질문이면 붙이지 않는다(최신 질문으로 바꾸지 않는다).
 * 이 글은 모델이 읽는 배경이라 한국어다(서버 고정 문구 번역의 제외 범위).
 */
import { promptCardFor, type PromptCard } from "./prompt-answer-claims.js";

const same = (a: string, b: string): boolean => a.trim() === b.trim();
const optionText = (o: PromptCard["options"][number]): string => (same(o.label, o.value) ? `«${o.label}»` : `«${o.label}»(전송 값: ${o.value})`);

const CARD_START = "〔사용자가 질문 카드에 답했습니다";
const CARD_END = "〔/질문 카드〕";

/** 이 답이 무엇인가 — 채널이 «골랐다» 고 한 것만 고른 것이다. 직접 쓴 글은 보기의 값과 같아도 고른 것이 아니다. */
const answerLine = (card: PromptCard, answer: string, by: "option" | "typed" | undefined): string => {
  const picked = card.options.filter((o) => same(o.value, answer)).map((o) => `«${o.label}»`).join(" 또는 ");
  if (by === "option" && picked !== "") return `답: 고른 보기는 ${picked} 입니다. 새 지시가 아니라 이 질문의 답입니다.`;
  if (by === undefined && picked !== "") return `답: 보기 ${picked} 의 값과 같은 글입니다. 버튼으로 골랐는지 직접 썼는지는 알 수 없습니다.`;
  return "답: 보기를 고르지 않고 직접 쓴 글입니다. 이 질문에 대한 말로 읽되, 보기를 고르거나 실행을 승인한 것으로 넘겨짚지 마세요.";
};

/** 질문 카드 — 모델이 읽는 배경 글. */
export const promptAnswerContext = (card: PromptCard, answer: string, by?: "option" | "typed"): string =>
  [
    `${CARD_START} — 아래는 네가 물었던 카드(배경)이고, 사용자의 글은 ${CARD_END} 뒤에 있습니다〕`,
    `질문: ${card.question}`,
    ...(card.note !== undefined && card.note.trim() !== "" ? [`설명: ${card.note.trim()}`] : []),
    `보기: ${card.options.map(optionText).join(" · ")}`,
    answerLine(card, answer, by),
    CARD_END,
  ].join("\n");

/**
 * 들어온 메시지가 소비한 질문이 **이 대화의 것**이면 그 카드를 메시지에 싣는다 — 줄에서 기다리는 사이 대장에서 밀려나도 남게 입구에서 한 번.
 *  카드를 못 찾아도 «질문의 답» 이라는 표시(빈 글)는 남긴다 — 이 답에 다른 «직전 질문» 을 붙이지 않는다.
 */
export const attachPromptAnswer = (msg: { threadKey: string; text: string; promptAnswerId?: string; promptAnswerBy?: "option" | "typed"; promptAnswer?: string }): void => {
  if (msg.promptAnswerId === undefined) return;
  const card = promptCardFor(msg.promptAnswerId, msg.threadKey);
  msg.promptAnswer = card === undefined ? "" : promptAnswerContext(card, msg.text, msg.promptAnswerBy);
};

/** 답 글 앞에 카드를 붙인다. 없거나 빈 글(카드를 못 찾음 · 이미 본문에 들어 있음)이면 그대로. */
export const withPromptAnswer = (text: string, promptAnswer: string | undefined): string =>
  promptAnswer === undefined || promptAnswer === "" ? text : `${promptAnswer}\n\n${text}`;

const CARDS = new RegExp(`${CARD_START}[\\s\\S]*?\\n${CARD_END}\\n\\n`, "g");

/** 붙인 카드를 뺀 글 — 모델에 «사용자가 이렇게 물었다» 고 되짚어 줄 때 쓴다(카드는 사용자의 말이 아니다). 재주입 글은 카드가 여럿이거나 훅 배경 뒤에 온다. */
export const withoutPromptAnswer = (text: string): string => text.replace(CARDS, "");
