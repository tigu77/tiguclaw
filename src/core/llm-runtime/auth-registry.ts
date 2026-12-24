/**
 * auth-provider 레지스트리 — 라이브-리프레시 구독 인증(Tier 2)용 얇은 심(seam).
 *
 * 설계 근거: `_workspace/auth-provider-plugin_architect_contract.md`
 * (승격 시 docs/decisions/2026-07-18-auth-provider-plugin.md).
 *
 * ★존재 이유(미학 아님): 백엔드 어댑터가 auth 심볼을 정적 import 하면 그 auth 파일을
 * 빌드에서 뺄 때 컴파일이 깨진다. 백엔드가 이 레지스트리(항상 코어)만 참조하고 provider-id
 * 로 조회하면, 등록 배선(auth-providers.ts)을 Business 매니페스트에서 EXCLUDE 해도 백엔드는
 * 컴파일된다 — 레지스트리가 비어 codex 어댑터는 graceful self-disable(§4).
 *
 * §0 단방향 불변식: 코어는 레지스트리 + "어댑터의 자기 provider id"만 안다. 특정 *외부
 * 플러그인 이름* 을 하드코딩하지 않는다 — codex 어댑터가 자기 id "codex" 로 조회하는 것은
 * 자기 정체성 참조라 불변식 대상 아님(계약 §2).
 */
import type { ProviderUsage } from "../plugins/provider-usage.js";

/**
 * 라이브-리프레시 인증 provider 의 최소 계약.
 * refresh·만료판정·PKCE·토큰저장은 전부 provider 내부 은닉 — 호출자는 fresh 토큰만 받는다.
 */
/**
 * 한도 조회의 사정 (2026-11-21). `afterAuth` — 화면이 **인증이 바뀐 직후 저절로** 다시 묻는 조회다. 구현은 이때 자격을 저장하는 일
 * (토큰 갱신 등)을 일으키지 않는다 — 막 바뀐 자격과 겹쳐 저장이 엇갈리지 않게. 일반 조회·수동 새로고침의 계약은 그대로다.
 */
export interface UsageQueryOptions {
  readonly afterAuth?: boolean;
}

export interface AuthProvider {
  /** 이 auth 가 서빙하는 provider id (예: "codex"). 레지스트리 키 = 어댑터 자기 정체성. */
  readonly provider: string;
  /**
   * 유효한 fresh bearer 토큰을 반환. 재인증 필요(refresh 실패·토큰 0) 시 throw —
   * 호출자(백엔드)는 이를 폴백 신호로 취급한다.
   */
  getAccessToken(): Promise<string>;
  /**
   * **지금 인증돼 있나 — 네트워크 없이, 동기로** (2026-08-13).
   *
   * ★왜 `getAccessToken` 으로 대신할 수 없나: 그건 async 이고 **부작용이 있다**(만료가
   *  가까우면 refresh 를 때려 토큰을 갱신하고 홈 `.env` 를 다시 쓴다). "풀에 이 provider 를
   *  넣을까" 를 묻는 자리(모델 프로파일 조립·모듈 카드)에서 그걸 부르면 화면 한 번 여는
   *  것이 토큰 갱신을 일으킨다. 판정은 판정이어야 한다.
   *
   * ★왜 provider 가 직접 답해야 하나: "무엇이 있으면 인증인가" 는 provider 마다 다르다
   *  (codex 는 access **또는** refresh 만 있어도 살아난다 — refresh 로 새 access 를 받는다).
   *  호출자가 env 이름을 알아서 조합하면 그 판정이 두 벌이 되고, 한쪽만 갱신되는 순간
   *  특정 인증 형태의 사용자가 조용히 빠진다(claude 구독 사용자에게 실제로 그랬다).
   *
   * 미구현(undefined)이면 호출자가 자기 기본 판정으로 강등한다 — 기존 provider 무회귀.
   * 답이 `undefined` 면 **아직 모름**이다(로그인을 상대 프로그램이 갖고 있어 물어봐야 아는 provider) — 화면도 «모름» 으로 적는다.
   */
  isAuthenticated?(): boolean | undefined;
  /**
   * **인증하는 방법**(선언, 선택). 없으면 화면은 상태만 보여주고 버튼을 안 그린다 —
   * 모르는 것을 «여기서 됩니다» 라고 하지 않는다.
   */
  readonly login?: AuthLogin;
  /** **여러 단계를 이어서 하는 연결**(설치·로그인·모델 등록 등, 선택). 있으면 화면은 `login` 대신 이것을 그린다. */
  readonly setup?: AuthSetup;
  /**
   * **한도가 얼마나 남았나** — 옵셔널 (2026-09-07 정태님).
   *
   * ★사용자가 묻는 축은 둘뿐이다: *"주간 한도가 얼마나 남았나 · 시간 한도가 얼마나 남았나."*
   *  («어디서 토큰을 많이 쓰나» 는 다른 문제라 여기 안 들어온다.)
   * ★**알아내는 법은 provider 마다 다르고, 그 지식은 그 플러그인이 갖는다** — 코어는
   *  «남은 양» 이라는 표현만 안다. codex 는 전용 엔드포인트를 폴링하고, claude 는 SDK 가
   *  턴마다 주는 이벤트를 받는다. 여기서 갈리지 않고 한 문에서 모인다.
   * ★실패는 조용하다 — 비공식 경로는 언제든 막힌다. 못 가져오면 `undefined`(던지지 마라).
   * ★`force` — **사용자가 새로고침을 눌렀을 때** (2026-09-09 정태님). 캐시의 일은 «화면 한
   *  번 여는 동안의 중복 호출을 접는 것» 이므로, 다시 누른 것은 정의상 그 중복이 아니다.
   *  구현은 캐시를 지나되 **연타 하한**은 스스로 지킨다(비공식 경로를 무한히 때리지 않게).
   */
  getUsage?(force?: boolean, opts?: UsageQueryOptions): Promise<ProviderUsage | undefined>;
  /**
   * **지금 자격의 표지** — 옵셔널 (2026-11-21, 인증 후 한도 게이지 갱신).
   *
   * ★같은 자격이면 같은 값, 자격이 바뀌면(다시 로그인·계정 교체·갱신) 다른 값이다. 자격이 없거나 표지를 모르면 `""`. 네트워크·부작용 없이 동기로.
   * ★화면은 «인증됐나» 만으로는 **이미 인증된 provider 의 재인증**을 모른다 — 한도 답이 어느 자격의 것인지 가르려고 쓴다.
   * ★토큰 값을 그대로 돌려주지 마라(해시 앞부분·만료 시각처럼). 라우트는 이 값도 그대로 내보내지 않는다(`routes-auth.ts`).
   * 미구현이면 화면은 «인증됐나» 변화와 화면 붙여넣기 성공만으로 판단한다.
   */
  credentialTag?(): string;
}

/**
 * **어떻게 인증하나** — provider 가 스스로 말한다 (2026-09-05 정태님 요청: 인증 버튼).
 *
 * ★없던 건 능력이 아니라 **손잡이**였다. 발급 수단은 이미 있는데(`npm run codex-auth`,
 *  `npm run claude-auth`) 전부 **터미널 안**이라, 폰이나 원격에서는 인증할 길이 아예 없었다.
 *
 * ★그런데 화면이 «어떤 플러그인이 어떤 명령을 쓰는지» 를 알면 그 목록이 곧 드리프트한다
 *  ([[feedback_hand_maintained_lists]]). 그래서 **provider 가 자기 로그인 방법을 선언**하고
 *  화면은 그것만 그린다 — 셋째 구독이 생겨도 화면은 안 고친다.
 *
 * ★방법이 하나가 아니라는 것을 타입이 인정한다. 실측(2026-09-05):
 *   - codex = 순수 웹 OAuth(PKCE) → `openUrl` 로 **끝까지** 자동
 *   - claude = 번들 CLI(`claude setup-token`) → **TTY 가 필요**하다(비TTY 로 12초간 출력 0).
 *     09-30: python `pty.fork()` 는 부모 TTY 없이도 되어, 코어가 띄워 `openUrl` + `paste`(로그인 코드)로 끝낸다
 *     (`claude-token-issue.ts`). 못 띄우는 기계(Windows·python3 없음)에선 `command`(터미널 한 줄) + `paste`(토큰).
 *   한 가지 모양을 강요하면 둘 중 하나는 거짓말이 된다.
 */
export interface AuthLoginPlan {
  /** 확인 창에 그대로 뜨는 한 줄 — «지금 무엇이 일어나는가». */
  readonly summary: string;
  /** 브라우저로 보내야 하는 곳(웹 OAuth). 있으면 화면이 새 탭으로 연다. */
  readonly openUrl?: string;
  /** 그 기계 터미널에서 실행할 한 줄(TTY 가 필요한 흐름). 화면이 복사 버튼과 함께 보여준다. */
  readonly command?: string;
  /** 손으로 마무리할 때 무엇을 붙여넣나 — 있으면 붙여넣기 칸이 열린다. */
  readonly pasteHint?: string;
  /** 끝난 뒤 데몬 재시작이 필요한가(토큰을 프로세스가 이미 읽은 뒤라면 그렇다). */
  readonly needsRestart?: boolean;
}

/** provider 가 내주는 로그인 절차. `finish` 가 없으면 «시작만» 하는 흐름이다. */
export interface AuthLogin {
  /** 버튼에 쓰는 이름(예: "ChatGPT 로 로그인"). */
  readonly label: string;
  /** 로그인을 시작한다 — 부작용(콜백 서버 대기 등)은 provider 안에 숨는다. */
  begin(): Promise<AuthLoginPlan>;
  /** 사용자가 붙여넣은 것으로 마무리한다(자동 콜백이 안 왔을 때·CLI 토큰). */
  finish?(pasted: string): Promise<{ ok: boolean; message: string }>;
}

/**
 * **서버가 이어서 하는 연결** (2026-12-23, `docs/decisions/2026-12-23-gemini-connect-from-dashboard.md`).
 *
 * `AuthLogin.begin()` 은 계획을 한 번 돌려주고 끝나서 진행률·취소·시작 뒤의 실패·화면을 떠났다 돌아온 경우를 담지 못한다. 여기서는 일을
 * provider 가 끝까지 하고, 화면은 `state()` 를 다시 읽어 그리기만 한다.
 */
export interface AuthSetup {
  /** 지금 상태 — 부작용이 없다(네트워크·자식 프로세스 0). 문장은 부른 순간의 언어로 만든다. */
  state(): AuthSetupState;
  /** 시작하거나 도는 작업에 합류한다. `sameComputer` = 누른 화면이 데몬과 같은 컴퓨터에 있다(대시보드 서버가 판정한다) — 아니면 데몬 쪽 브라우저를 열지 않는다. */
  start(o: { sameComputer: boolean }): void;
  /** 사용자가 붙여넣은 코드. 로그·상태에 남기지 않는다. */
  paste(text: string): void;
  cancel(): void;
  /** 이 설치의 연결만 푼다(상대 프로그램의 로그아웃·삭제가 아니다). 됐는지와 무엇을 했는지 한 문장을 돌려준다. */
  disconnect(): { ok: boolean; message: string };
}
export interface AuthSetupState {
  /** 모델 목록에 등록돼 있다 — 로그인이 살아 있다는 뜻은 아니다(그건 `isAuthenticated`). */
  readonly connected: boolean;
  readonly busy: boolean;
  /** 버튼 이름들 — 없으면 그 버튼이 없다. */
  readonly action?: string;
  readonly disconnectAction?: string;
  readonly message?: string;
  readonly tone?: "good" | "bad";
  /** 0~100. */
  readonly percent?: number;
  /** 화면에서 끝내지 못할 때 터미널에서 할 한 줄. */
  readonly command?: string;
  /** 지금 단계에서 읽을 작은 안내. */
  readonly notes: readonly { readonly text: string; readonly url?: string }[];
  /** 로그인 페이지 — 버튼으로 보인다. `pasteHint` 가 함께 있으면 누른 화면이 새 탭으로도 열어 보고, 없으면 데몬 쪽이 이미 브라우저를 열었다. */
  readonly openUrl?: string;
  /** 코드 칸의 이름(무엇을 붙여넣을지). 있으면 칸이 보인다. */
  readonly pasteHint?: string;
}

/** provider-id 키 코어 레지스트리. */
const registry = new Map<string, AuthProvider>();

/**
 * auth provider 등록 — ★**먼저 잡은 쪽이 갖는다** (2026-09-01).
 *
 * ★종전엔 *"멱등 — 같은 id 재등록 시 최신으로 대체"* 였다. 코어만 등록하던 동안엔 무해했지만,
 *  **구독 인증을 플러그인으로 옮기면 그 규칙이 곧 가로채기 문**이 된다: 나중에 뜬 플러그인이
 *  `claude-subscription` 을 덮으면 *"이 토큰은 유효하다"* 를 그쪽이 답하게 된다.
 *
 * ★**규칙은 `tool-name-claim.ts` 와 같다** — 도구 이름도 같은 질문("늦게 온 것이 먼저 잡은
 *  것을 덮지 못하게")에 같은 답을 한다. 함수를 합치지는 않았다: 저쪽은 이름 배열과 브리지
 *  맵을 다루고 여기는 provider 객체 하나라, 하나로 묶으려면 제네릭이 판정보다 커진다.
 *  **같은 규칙이라는 것은 이 주석이 잇는다.**
 *
 * ★**조용히 버리지 않는다.** 거절하면 누가 무엇을 뺏으려 했는지 로그에 남긴다 — 플러그인
 *  작성자는 그걸 봐야 고친다([[feedback_logs_must_stand_alone]]).
 *
 * ★그리고 이건 **격리가 아니다.** 격리가 0이라 남의 코드가 이 모듈을 직접 import 해서
 *  `registry` 를 건드릴 수는 없지만(모듈 지역 변수다), 코어의 다른 문으로 우회할 여지는
 *  남는다. 여기서 막는 것은 **덮어쓰기 한 가지**다 — 그 이상을 약속하지 않는다.
 */
export const registerAuthProvider = (p: AuthProvider): void => {
  const held = registry.get(p.provider);
  if (held !== undefined) {
    if (held === p) return; // 같은 객체 재등록 = 무해한 중복 배선.
    console.warn(
      `[auth] provider id '${p.provider}' 는 이미 등록돼 있어 **거절**했습니다 — ` +
        `먼저 잡은 쪽이 갖습니다. 늦게 온 등록이 인증 판정을 덮으면 "이 토큰은 유효하다" 를 ` +
        `그쪽이 답하게 됩니다. 다른 id 를 쓰세요.`,
    );
    return;
  }
  registry.set(p.provider, p);
};

/** 등록 해제 — **그 객체가 지금 등록된 것일 때만**. 상태를 쥔 provider(`setup`)는 플러그인이 꺼질 때 스스로 부른다. */
export const unregisterAuthProvider = (p: AuthProvider): void => {
  if (registry.get(p.provider) === p) registry.delete(p.provider);
};

/**
 * 등록된 provider 전부 — 화면(인증 상태·버튼)이 읽는다.
 * ★이름을 열거하지 않는다. 레지스트리에 있는 것이 곧 이 설치가 가진 것이다.
 */
export const listAuthProviders = (): AuthProvider[] => [...registry.values()];

/** provider id 로 auth provider 조회. 부재 시 undefined(호출자가 graceful 처리). */
export const getAuthProvider = (provider: string): AuthProvider | undefined =>
  registry.get(provider);

/**
 * auth provider 부재 시 백엔드가 던지는 typed 에러. 부재 = 구독 인증 미설치/미인증
 * (Business EXCLUDE 빌드 또는 미인증 상태) → 기존 폴백 경로(claude 합류)로 전파. 코어 크래시 0.
 */
export class AuthProviderMissingError extends Error {
  constructor(
    readonly provider: string,
    detail = "subscription auth isn't installed or signed in",
  ) {
    super(`auth-provider "${provider}" missing: ${detail}`);
    this.name = "AuthProviderMissingError";
  }
}
