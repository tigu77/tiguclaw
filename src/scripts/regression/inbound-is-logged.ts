/**
 * 회귀: **들어온 메시지가 로그에 남는다 — 어디로 갔는지까지** (2026-09-28).
 *
 * 사고: 외부 설치본 로그엔 나가는 전달(`route`)만 있고 들어온 메시지 기록이 없어, «답하는 중에 보낸
 *  두 번째 메시지의 답이 버려진다» 를 로그만으로 확정하지 못했다(언제 왔는지 · steer 됐는지 · 새 턴이
 *  됐는지가 안 보였다). 원격이 안 되는 기계는 로그가 유일한 진단면이다.
 * ★본문은 절대 싣지 않는다 — 사용자가 로그 파일을 통째로 건넨다.
 */
import { readFileSync } from "node:fs";
import { formatInboundLog } from "../../core/inbound-log.js";
import { readEntrySource, stripComments } from "./_wiring.js";
import type { Assertion, RegressionCheck } from "./_framework.js";

const run = async (): Promise<Assertion[]> => {
  const secret = "비밀스러운 본문 SECRET-BODY";
  const line = formatInboundLog({ channel: "telegram", threadKey: "dashboard:x", textLength: secret.length, attachments: 2, route: "steer" });
  const queued = formatInboundLog({ channel: "http-bridge", threadKey: "dashboard:y", textLength: 3, attachments: 0, route: "queued" });
  const fresh = formatInboundLog({ channel: "cli", threadKey: "dashboard:z", textLength: 3, attachments: 0, route: "new", synthetic: true });
  const src = stripComments(readEntrySource());
  return [
    {
      name: "★한 줄에 채널·세션·길이·첨부·행선지(steer/대기/새 턴)가 있고 본문은 없다",
      ok:
        /channel=telegram session=dashboard:x len=\d+ att=2 → .*steer/.test(line) &&
        !line.includes("SECRET") &&
        queued.includes("대기") &&
        fresh.includes("새 턴") &&
        fresh.includes(" synthetic ") &&
        formatInboundLog({ channel: "telegram", threadKey: "dashboard:w", textLength: 5, attachments: 0, route: "command" }).includes("즉시 처리") &&
        !line.includes("synthetic"),
      got: `${line} | ${queued} | ${fresh}`,
    },
    {
      name: "★진입점이 steer 수락과 큐 적재 **둘 다**에서 남긴다(한쪽만이면 두 번째 메시지가 또 안 보인다)",
      ok:
        // 끼워넣기 수락·줄 적재의 갈림은 `admitTurn`(2026-11-01 진입점에서 옮김) — 갈래마다 진입점이 넘긴 기록 함수를 부른다.
        /onSteered: \(m\) => \{\s*console\.log\(inboundLine\(m, "steer"\)\)/.test(src) &&
        // 블록이어도(도착 알림 발행이 붙었다) 기록 한 줄이 **첫 문장**으로 그대로 남아야 한다 — 발행이 던져도 기록은 이미 나갔다.
        //  줄 갈래의 «앞 턴 뒤인가» 는 `admitTurn` 이 한 번 정해 넘긴다(2026-12-13 — 자리 확정 `onPlaced` 도 같은 값을 쓴다) · 진입점은 `threadHasQueuedTurn` 을 그 판정으로 준다.
        /onQueued: \(m, behind\) => (?:\{\s*)?console\.log\(inboundLine\(m, behind \? "queued" : "new"\)\)/.test(src) && /queuedBehind: threadHasQueuedTurn,/.test(src) &&
        /steerIntoTurn\(d\.channels, msg\)\) return Promise\.resolve\(d\.onSteered\(msg\)\);\s*[\s\S]{0,200}?const behind = d\.queuedBehind\(msg\.threadKey\);\s*d\.onQueued\(msg, behind\);\s*const queued = d\.enqueue\(/.test(readFileSync(new URL("../../core/entry/turn-lifecycle.ts", import.meta.url), "utf8")) &&
        /synthetic: msg\.synthetic === true,/.test(src) &&
        // 즉시 처리 명령 다섯 갈래 모두 — 큐를 안 타니 위 두 자리에 안 걸린다.
        (src.match(/console\.log\(inboundLine\(msg, "command"\)\);\s*publishInboundEcho\(msg\);/g) ?? []).length >= 5,
      got: "index.ts serializedHandler",
    },
  ];
};

export const check: RegressionCheck = {
  name: "inbound-is-logged",
  guards: "들어온 메시지 기록이 로그에 없어 «두 번째 메시지가 steer 됐나·새 턴이 됐나» 를 로그만으로 못 가르던 것(외부 설치본 2026-09-28)",
  run,
};
