/**
 * **이 화면을 보는 기기가 티구클로가 도는 컴퓨터인가** (2026-12-24, 파일 메뉴 설계 §14) — 접속 주소로만 정한다. 순수 함수.
 *
 * 기본 앱으로 열기·폴더에서 보기는 티구클로가 도는 컴퓨터의 화면에 창을 띄우므로, 다른 기기에서 누르면 누른 사람에게는 아무 일도 없어 보인다.
 * ★애매하면 «다른 기기» 다 — 그쪽은 새 탭·다운로드라 언제나 결과가 보인다.
 * ★권한 경계가 아니다(대시보드에 닿는 사람은 비서에게 무엇이든 시킬 수 있다). 창이 뜰 자리를 고르는 판정이다.
 * 한계: SSH 포트 포워딩(`ssh -L`)이나 표시 머리말 없이 Host 를 바꿔 넘기는 중계는 같은 컴퓨터와 구별되지 않는다. 반대로 같은 컴퓨터라도
 *  Tailscale 이름·컴퓨터 이름으로 접속하면 다른 기기로 본다.
 */
import { hostnameOf, isLoopbackHostname } from "../../src/core/net/host-guard.js";

/** 중계 서버가 붙이는 머리말 — 하나라도 있으면 실제 접속한 기기를 알 수 없다. */
const RELAY_HEADER = /^(?:x-forwarded-.+|forwarded|via|x-real-ip|x-client-ip|true-client-ip|cf-.+|tailscale-.+)$/;

const plainAddress = (a: string | undefined): string => (a ?? "").toLowerCase().replace(/^::ffff:(?=\d)/, "").replace(/%.*$/, "");

export const isSameComputer = (c: {
  remoteAddress: string | undefined;
  localAddress: string | undefined;
  host: string | undefined;
  headerNames: readonly string[];
}): boolean => {
  if (c.headerNames.some((h) => RELAY_HEADER.test(h.toLowerCase()))) return false;
  const remote = plainAddress(c.remoteAddress);
  const host = hostnameOf(c.host);
  if (isLoopbackHostname(remote)) return isLoopbackHostname(host);
  // 자기 LAN 주소로 접속 — 양쪽 끝이 같은 주소이고, 주소창에도 그 주소를 적었다.
  return remote !== "" && remote === plainAddress(c.localAddress) && host === remote;
};
