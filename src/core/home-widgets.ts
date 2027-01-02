// src/core/home-widgets.ts
/**
 * **홈 위젯 배치** — 무엇이 · 어떤 순서로 · 얼마나 크게 (2026-08-28, 위젯 플랫폼 §J).
 *
 * ★**좌표를 저장하지 않는다.** 이 파일에 `x`·`y`·픽셀·breakpoint 가 없는 것은 빠뜨린 게
 *  아니라 설계다(§J.1). 로드맵 A3 는 *"레이아웃은 비서가 읽고 쓸 수 있는 데이터여야
 *  한다"* 고 하고 프런트 노트는 *"그리드 좌표·픽셀은 Client-local"* 이라고 하는데,
 *  **비서에겐 브라우저가 없다.** 둘 다 지키는 방법은 비서가 쓰는 것을 좌표가 아니게
 *  만드는 것뿐이다 — 순서 배열 + 크기 등급이면 격자는 CSS 가 푼다.
 *  덤으로 breakpoint 마다 레이아웃이 한 벌씩 생기는 일도 없다.
 *
 * ★**판정이 순수 함수다**(`normalizeHomeWidgets`). 도구 핸들러 안에 두면 검사가 문자열
 *  grep 밖에 못 하고, 그러면 지키는 게 없다
 *  ([[feedback_simple_composable_no_duplication]] — *"검사가 껄끄러우면 코드가 잘못 놓인 것"*).
 *
 * ★**읽기는 홈 레이어만** 본다. 쓰기가 `<home>/settings.json` 으로 가는데 읽기를 레이어
 *  병합으로 하면, 프로젝트 `.tiguclaw/settings.json` 이 값을 가리는 순간 **쓰기가 먹은 것
 *  처럼 보이는데 화면은 안 바뀐다.** 읽는 자리와 쓰는 자리는 같아야 한다.
 */
import { getPaths } from "./paths.js";
import {
  readSettingsRootForWrite,
  readSettingsRootLenient,
  writeSettingsRootAtomic,
} from "./settings-file.js";
import { translate } from "./i18n.js";

/** 크기 등급 — 격자 좌표가 아니라 **의미**다. 실제 열 수는 CSS 가 정한다. */
export type HomeWidgetSize = "small" | "wide";

const SIZES: ReadonlySet<string> = new Set<HomeWidgetSize>(["small", "wide"]);

export interface HomeWidget {
  /** 이 배치 안에서만 유일하면 된다. 화면이 컨테이너를 식별하는 데 쓴다. */
  readonly id: string;
  /** `<plugin>/<widget>` — 이름공간은 폴더가 강제한다(§D.3). */
  readonly type: string;
  readonly size: HomeWidgetSize;
  /** 이 **인스턴스** 몫 설정(도시 등). 플러그인 설정(§D.1)과 자리가 다르다. */
  readonly config: Readonly<Record<string, string | number | boolean>>;
}

export interface HomeWidgetsResolution {
  readonly widgets: HomeWidget[];
  /** `widgets[i]` 가 원본 배열의 몇 번째 항목에서 왔나 — 순서 쓰기가 «정규화와 같은 판정» 으로 자리를 찾게(2026-10-20). */
  readonly sources?: readonly number[];
  /** 왜 떨어졌는지 — 모델이 고쳐서 다시 부를 수 있어야 한다. */
  readonly rejected: { readonly at: string; readonly reason: string }[];
}

/**
 * 홈에 놓을 수 있는 최대 개수.
 *
 * ★캡을 두는 이유는 화면이 아니라 **poll** 이다 — 위젯 하나가 곧 주기적인 외부 호출
 *  하나가 될 수 있다. 무한히 놓을 수 있으면 사용자가(또는 모델이) 자기도 모르게 데몬을
 *  크롤러로 만든다.
 *
 * ★**12 → 24** (2026-08-29 정태님: *"플러그인에 너무 과한 억제를 하지 말자"*). 여긴
 *  **사용자 자기 홈**이고, 12는 내가 근거 없이 고른 숫자였다. 진짜 비용은 개수가 아니라
 *  poll 이므로 이 캡은 폭주 방지선일 뿐이다 — 그 선은 넉넉해도 된다. 정확히 재려면
 *  *"poll 하는 위젯만 센다"* 가 맞지만, 그건 분기를 하나 더 만드는 값이 아직 없다
 *  (필요해지면 그때).
 */
export const HOME_WIDGET_MAX = 24;

/** `<plugin>/<widget>` — 소문자·숫자·하이픈. 경로가 되는 값이라 좁게 잡는다. */
const TYPE_RE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

/**
 * **자격증명 낱말** — 키 이름 어디에 있어도 걸린다(부분 문자열).
 *
 * ★규칙이 **하나**다. 종전엔 "어디서나 걸리는 낱말" 과 "낱말로 서 있을 때만 걸리는 낱말"
 *  둘로 나눴는데, 뒤쪽이 `accesskey`·`authkey`·`basicauth`·`authorization` 처럼 **붙여 쓴
 *  소문자·대문자 이름에서 통째로 사라졌다**(쪼갤 경계가 없으면 한 낱말이 된다).
 *  실측 29/29 통과 — 규칙의 절반이 없는 것과 같았다.
 */
/**
 * **이름만으로 자격증명이라고 부를 수 있는 낱말** — 평범한 설정 이름엔 안 들어간다.
 *
 * ★`key`·`auth`·`pass` 같은 **약한 조각은 뺐다** (2026-08-30). 그것들이 오탐 전부의
 *  출처였다 — 실측: 정상 위젯 키 24종 중 **20종(83%)** 이 막혔다(`chartKey`·`sortKey`·
 *  `dataKey`·`labelKey`·`titleKey`·`hotkey`·`sessionCount`·`tokenCount`·`passRate`…).
 *  차트·표 위젯을 만들면 거의 반드시 부딪히는데, 사유 문구는 *"자격증명처럼 보입니다"* 라
 *  작성자는 영문을 모른다.
 *
 * ★`apikey` 처럼 **붙여 쓴 형태**는 강한 낱말로 남긴다(`key` 단독과 다르다).
 */
// ★★**오늘 바꿨다가 되돌렸다** (2026-08-30). 이름 추측 → 값 관측으로 판정을 뒤집었는데,
//  적대 검토 2라운드가 그 수정에서 **P≥3 을 넷** 찾았다: 구분자 하나면 통과(Ed25519 개인키
//  전문이 `cert` 이름으로 홈 설정에 실렸다) · hex 갈래가 mongo ObjectId·git SHA 를 먹음 ·
//  대소문자 섞인 URL 차단 · 그리고 고치려던 83% 과차단이 다른 갈래로 되살아남.
//
//  ★세 판(이 판 / 값 관측 / 절충)이 **다 나빴다.** 매 라운드 새 결함이 나는 건
//  *"이름·값으로 열쇠를 알아맞히기"* 가 원리적으로 어렵다는 신호다. 그래서 **되돌리고
//  다음 릴리스로 미룬다** — 계속 고치면서 내보내는 것보다 낫다(수렴 v3).
//
//  ★남아 있는 결함은 **정상 키 과차단**(실측 24종 중 20종)이다. 로드맵에 적어뒀고,
//  다음엔 "차단은 좁고 확실하게, 나머지는 경고" 로 다시 설계한다.
const CREDENTIAL_WORDS = [
  "token", "secret", "password", "passwd", "credential", "bearer", "cookie",
  "jwt", "oauth", "signature", "authorization",
  // ★`key`·`session` 을 약한 목록에서 빼면서 잃은 것을 **합성어로** 되찾는다 —
  //  이것들은 평범한 설정 이름에 안 들어간다(위 주석 참조). 구분자는 판정 전에 지운다.
  "apikey", "accesskey", "privatekey", "secretkey", "sessionkey", "sessionid",
  "authtoken", "accesstoken", "refreshtoken", "clientsecret",
];

/**
 * 같은 자격증명 낱말이지만, **무해한 낱말을 덜어낸 뒤에** 본다 — 이것들은 평범한 이름에도
 * 자주 들어간다(`keyword`·`author`·`passenger`).
 */
const CREDENTIAL_WORDS_AFTER_STRIP = [
  // ★`key`·`pass`·`session` 을 **되돌렸다** (2026-08-30, 적대 검토 B조 P-2).
  //
  //  아침에 이 셋을 빼고 *"모호하지 않은 합성어로 되찾는다"* 고 적었는데, 그 되찾기가
  //  **손 목록**이었고 손 목록은 완전해지지 않는다. 실측: 자격증명 **24종이 새로 뚫렸다**
  //  (직전 판에선 전부 막혔다):
  //
  //      passphrase · passcode · pass · gpgPassphrase · signingKey · encryptionKey
  //      consumerKey · hmacKey · masterKey · deployKey · keyfile · …
  //
  //  진짜 export 로 돌려보니 `config.passphrase="correct-horse-battery-staple"` 와
  //  `config.signingKey="MIIEpAIBAAKCAQEA…"` 가 그대로 `<home>/settings.json` 에 쓰이고
  //  브라우저로 나갔다. `pass` 는 합성어를 **하나도** 안 넣었었다.
  //
  // ★**방향을 잘못 골랐다.** 이 가드는 비대칭이다 — 과차단은 되돌릴 수 있고(이름을 바꾸면
  //  된다) 유출은 되돌릴 수 없다(값이 화면·백업으로 나간 뒤다). 모호한 이름
  //  (`chartKey` vs `apiKey` — 문법이 같다)에서는 **막는 쪽이 기본**이어야 한다.
  //
  // ★남은 과차단은 결함이 아니라 **치르는 값**이다. 진짜 해법은 이름 맞히기가 아니라
  //  **플러그인이 선언하는 것**이다(설정 스펙의 secret 필드는 이미 있다) — 이 목록은
  //  선언 안 한 config 를 위한 **뒷받침**이지 분류기가 아니다.
  "auth", "cert", "private", "pwd", "key", "pass", "session",
];

/**
 * **자격증명 낱말을 품고 있지만 무해한 낱말** — 판정 전에 **지워서** 본다.
 *
 * ★지우고 보는 이유는 합성을 살리기 위해서다. `authorName` 은 `author` 를 지우면 `Name`
 *  만 남아 통과하고, `keywordToken` 은 `keyword` 를 지워도 `Token` 이 남아 걸린다.
 *  이름 전체를 열거하면 `authorName` 이 새 이름일 때마다 목록이 낡는다
 *  ([[feedback_hand_maintained_lists]]).
 */
const INNOCENT_WORDS = [
  "keyword", "monkey", "donkey", "turnkey", "keyboard", "hockey", "whiskey",
  "author", "passenger", "passage", "compass", "certain", "concert",
];

/**
 * **값이 대놓고 자격증명인가** — 이름으로 못 잡는 마지막 방어 (2026-08-30, 적대 검토 D조 D-1).
 *
 * ★사고: 이름 가드를 되돌리면서 **값 관측 갈래까지 같이 지웠다.** 그래서
 *  `pem: "-----BEGIN RSA PRIVATE KEY-----…"` 처럼 **값이 개인키인데** 이름에 걸릴 낱말이
 *  없어 그대로 통과했다. 실측으로 19종(`pem`·`githubPat`·`slackWebhook`·`databaseUrl`·
 *  `identityFile`·`kubeconfig`·…)이 홈 `settings.json` 에 쓰이고 브라우저로 나갔다.
 *
 * ★**좁고 확실한 모양만** 본다. 길이·엔트로피 같은 추측은 안 쓴다 — 그건 또 하나의
 *  이름 맞히기이고, 과차단이 늘면 사람들이 가드를 우회하는 법부터 배운다. 아래 다섯은
 *  **무해한 설정값이 될 수 없는 모양**이다.
 *
 * ★못 잡는 것을 적어 둔다(정직이 이 함수의 절반이다): `otp: "123456"`·`pinCode: "0000"`·
 *  `mnemonic: "abandon abandon ability"` 는 모양이 평범해서 여기서 안 걸린다. 그런 값은
 *  설정 스펙에 **`secret` 으로 선언**해야 한다 — 이 함수는 선언을 대신하지 못한다.
 */
const CREDENTIAL_VALUE_SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, // PEM 개인키
  /-----BEGIN (?:CERTIFICATE|OPENSSH|PGP)/, // 인증서·SSH·PGP 블록
  /\bgh[pousr]_[A-Za-z0-9]{16,}/, // GitHub 토큰
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/, // Slack 토큰
  /\bsk-[A-Za-z0-9_-]{16,}/, // OpenAI 계열 키
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/, // scheme://사용자:비밀번호@호스트
];

export const looksLikeCredentialValue = (value: unknown): boolean =>
  typeof value === "string" && CREDENTIAL_VALUE_SHAPES.some((re) => re.test(value));

/**
 * 자격증명처럼 **보이는** 키인가 — 거부 판정.
 *
 * ★이건 경계가 아니라 **가드**다. 진짜 경계는 §D.1 이 정한 것(secret 은 `.env`)이고,
 *  여기서 막는 건 흔한 실수 하나다: 모델이 친절하게 `apiKey` 를 위젯 설정에 넣는 것.
 *  이 레코드는 **브라우저로 나가고 백업에 들어간다** — 들어가면 조용히 샌다.
 *
 * ★**종전 정규식은 거의 아무것도 안 막았다** (2026-08-29, 적대 검토 A-F2). 앞에 `(^|[^a-z])`
 *  가 붙어 있어서 낱말이 이름 중간에 오면 통과했다 — `authToken`·`clientSecret`·
 *  `accessKey`·`x-api-key`·`bearer`·`cookie` 가 전부 뚫렸다.
 *
 * ★**첫 수정은 절반만 닫았다**(같은 날 적대 검토). 낱말 경계를 쓰는 갈래를 뒀는데, 경계가
 *  없는 이름(`accesskey`·`AUTHORIZATION`)에선 그 갈래가 통째로 무효였다. 그런데 **표본
 *  21종이 전부 camelCase 라 그 절반을 한 번도 안 밟았다** — 표본이 규칙을 다 밟지 않으면
 *  개수가 많아도 표본이 아니다.
 *
 * ★**틀리는 방향을 골랐다.** 잘못 막으면 위젯이 사유와 함께 떨어져 사용자가 즉시 안다.
 *  잘못 통과시키면 열쇠가 브라우저와 백업으로 **조용히** 나간다. 그래서 넓게 잡고,
 *  흔한 무해 낱말만 위에서 덜어낸다.
 *
 * @param key 설정 키 이름
 */
export const looksLikeCredentialKey = (key: string): boolean => {
  // ★구분자를 지우고 본다 — `apiKey`·`api_key`·`x-api-key` 는 같은 이름이다.
  const lower = key.toLowerCase().replace(/[-_]/g, "");
  // ★강한 낱말은 **지우기 전에** 본다 — 안 그러면 `author` 를 덜어내다 `authorization`
  //  까지 사라진다(실측으로 그렇게 뚫렸다).
  if (CREDENTIAL_WORDS.some((w) => lower.includes(w))) return true;
  let rest = lower;
  for (const w of INNOCENT_WORDS) rest = rest.split(w).join(" ");
  return CREDENTIAL_WORDS_AFTER_STRIP.some((w) => rest.includes(w));
};

const isScalar = (v: unknown): v is string | number | boolean =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean";

/**
 * 값 하나를 배치로 해석한다. **모르는 것은 조용히 고치지 않고 떨어뜨린다** —
 * 반쪽으로 살아난 위젯은 "왜 이렇게 떴지" 가 되고, 그건 아무도 못 고친다.
 *
 * @param raw `settings.json` 의 `dashboard.home.widgets` 또는 도구가 받은 배열.
 * @param knownPlugins 지금 **로드된** 플러그인 이름들. 코어는 위젯 id 목록을 모른다
 *   (등록소는 브라우저에 있다) — 그래서 확인할 수 있는 데까지만 확인한다: 플러그인이
 *   실재하는가. 목록을 여기 적어두면 그게 곧 드리프트다([[feedback_hand_maintained_lists]]).
 */
export const normalizeHomeWidgets = (
  raw: unknown,
  knownPlugins: ReadonlySet<string>,
): HomeWidgetsResolution => {
  const widgets: HomeWidget[] = [];
  const sources: number[] = [];
  const rejected: { at: string; reason: string }[] = [];
  if (raw === undefined || raw === null) return { widgets, rejected, sources };
  if (!Array.isArray(raw)) {
    return { widgets, rejected: [{ at: "widgets", reason: "배열이 아닙니다." }] };
  }
  const seen = new Set<string>();
  for (const [i, entry] of raw.entries()) {
    const at = `widgets[${i}]`;
    const drop = (reason: string): void => {
      rejected.push({ at, reason });
    };
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      drop("객체가 아닙니다.");
      continue;
    }
    const e = entry as Record<string, unknown>;
    const type = typeof e.type === "string" ? e.type.trim() : "";
    if (!TYPE_RE.test(type)) {
      drop(`type "${String(e.type)}" 이 <plugin>/<widget> 형식이 아닙니다.`);
      continue;
    }
    const owner = type.slice(0, type.indexOf("/"));
    if (!knownPlugins.has(owner)) {
      drop(
        `플러그인 "${owner}" 이 없거나 꺼져 있습니다 — 켜져 있는 것만 홈에 놓을 수 있습니다.`,
      );
      continue;
    }
    const id = typeof e.id === "string" ? e.id.trim() : "";
    if (id === "" || id.length > 64) {
      drop("id 는 1~64자 문자열이어야 합니다.");
      continue;
    }
    if (seen.has(id)) {
      drop(`id "${id}" 가 중복입니다.`);
      continue;
    }
    const sizeRaw = e.size === undefined ? "small" : e.size;
    if (typeof sizeRaw !== "string" || !SIZES.has(sizeRaw)) {
      drop(`size 는 small 또는 wide 여야 합니다(받은 값: ${String(e.size)}).`);
      continue;
    }
    let config: Record<string, string | number | boolean> = {};
    if (e.config !== undefined && e.config !== null) {
      if (typeof e.config !== "object" || Array.isArray(e.config)) {
        drop("config 는 객체여야 합니다.");
        continue;
      }
      const src = e.config as Record<string, unknown>;
      const keys = Object.keys(src);
      // ★**개수 상한을 걷어냈다** (2026-08-29 정태님). 종전엔 16개를 넘으면 떨어뜨렸는데
      //  **왜 16인지 한 줄도 적혀 있지 않았다** — 내가 그냥 고른 숫자였고, 지도·차트처럼
      //  설정이 많은 위젯을 만든 사람을 이유 없이 막는다. 레코드가 부는 걸 막는 건 개수가
      //  아니라 **아래 스칼라 규칙**이다(문자열·숫자·참거짓만 — 중첩 객체·배열이 안 들어온다).
      //  기준: 제한은 **사용자나 데몬이 다치는 것**에만 두고, 개발자 취향은 안 단속한다.
      let bad: string | undefined;
      for (const k of keys) {
        const v = src[k];
        // ★이름 **또는** 값 — 둘 중 하나만 걸려도 막는다. 이름 가드는 `pem`·`kubeconfig`
        //  처럼 낱말이 없는 이름을 못 보고, 값 가드는 모양이 평범한 값을 못 본다. 둘을
        //  같이 둬야 각자의 사각이 서로 덮인다.
        if (looksLikeCredentialKey(k) || looksLikeCredentialValue(v)) {
          bad =
            `config.${k} 는 자격증명처럼 보입니다 — 이 값은 브라우저로 나가고 백업에 ` +
            `들어갑니다. 열쇠는 홈 .env 의 TIGUCLAW_PLUGIN_<NAME>_<KEY> 로 두세요.`;
          break;
        }
        if (!isScalar(v)) {
          bad = `config.${k} 는 문자열·숫자·참거짓만 됩니다.`;
          break;
        }
        if (typeof v === "string" && v.length > 200) {
          bad = `config.${k} 가 200자를 넘습니다.`;
          break;
        }
      }
      if (bad !== undefined) {
        drop(bad);
        continue;
      }
      config = src as Record<string, string | number | boolean>;
    }
    if (widgets.length >= HOME_WIDGET_MAX) {
      drop(`홈 위젯은 최대 ${HOME_WIDGET_MAX}개입니다.`);
      continue;
    }
    seen.add(id);
    widgets.push({ id, type, size: sizeRaw as HomeWidgetSize, config });
    sources.push(i);
  }
  return { widgets, rejected, sources };
};

/**
 * `<home>/settings.json` 의 `dashboard.home.widgets` 원값.
 *
 * ★**읽기와 쓰기가 다른 함수를 쓴다**(2026-08-29, 적대 검토). 읽기는 못 읽어도 `{}` 로
 *  물러서지만(화면이 깨진 파일 하나로 죽으면 고칠 수단까지 잃는다), **쓰기는 거부한다** —
 *  그 `{}` 를 파일에 덮으면 모델 프로파일·테마가 함께 사라진다.
 */
const readRaw = (
  forWrite = false,
): { root: Record<string, unknown>; widgets: unknown; seeded: unknown } => {
  const file = getPaths().settings;
  const root = forWrite
    ? readSettingsRootForWrite(file)
    : readSettingsRootLenient(file);
  const dashboard = root.dashboard;
  const home =
    dashboard !== null && typeof dashboard === "object" && !Array.isArray(dashboard)
      ? (dashboard as Record<string, unknown>).home
      : undefined;
  const widgets =
    home !== null && typeof home === "object" && !Array.isArray(home)
      ? (home as Record<string, unknown>).widgets
      : undefined;
  const seeded =
    home !== null && typeof home === "object" && !Array.isArray(home)
      ? (home as Record<string, unknown>).seeded
      : undefined;
  return { root, widgets, seeded };
};

/** 지금 배치. 못 읽거나 깨졌으면 **빈 배열**(홈은 위젯 영역을 아예 안 그린다). */
export const readHomeWidgets = (
  knownPlugins: ReadonlySet<string>,
): HomeWidgetsResolution => normalizeHomeWidgets(readRaw().widgets, knownPlugins);

/**
 * `dashboard.home` 안을 한 번에 고친다 — **읽고·그 자리만 바꾸고·원자 교체**.
 *
 * ★쓰기가 셋(`writeHomeWidgets`·자동 편입·토글)이 됐다. 각자 «root→dashboard→home» 을
 *  풀면 그게 곧 같은 판단 세 벌이고, 빈 객체를 지우는 규칙 하나만 갈려도 설정 파일에
 *  껍데기가 남는다. 자리를 하나로 모은다
 *  ([[feedback_simple_composable_no_duplication]] — 「이음매에서 새면 이음매를 없애라」).
 *
 * ★깨진 파일이면 **여기서 던진다**(적대 검토 A-F1). 덮으면 모델 프로파일·테마가 함께
 *  사라지고, 모델은 "바꿨습니다" 를 받는다.
 */
const mutateHome = (fn: (home: Record<string, unknown>) => void | false): void => {
  const file = getPaths().settings;
  const { root } = readRaw(true);
  const existingDashboard = root.dashboard;
  const dashboard: Record<string, unknown> =
    existingDashboard !== null &&
    typeof existingDashboard === "object" &&
    !Array.isArray(existingDashboard)
      ? (existingDashboard as Record<string, unknown>)
      : {};
  const existingHome = dashboard.home;
  const home: Record<string, unknown> =
    existingHome !== null && typeof existingHome === "object" && !Array.isArray(existingHome)
      ? (existingHome as Record<string, unknown>)
      : {};
  // ★`false` = 바꿀 것이 없다 — 파일을 다시 쓰지 않는다(거절·변경 없음에도 서식·mtime 을 바꾸던 것, 레드팀 10-20).
  if (fn(home) === false) return;
  if (Object.keys(home).length === 0) delete dashboard.home;
  else dashboard.home = home;
  if (Object.keys(dashboard).length === 0) delete root.dashboard;
  else root.dashboard = dashboard;
  writeSettingsRootAtomic(file, root);
};

/**
 * 배치를 쓴다 — `setModelReasoning` 과 같은 형(읽고·그 키만 바꾸고·원자 교체).
 *
 * ★빈 배열이면 키를 **지운다.** 남겨두면 "설정한 적 없음" 과 "비워둠" 이 구분 안 되는데,
 *  화면 동작은 어차피 같다(안 그린다). 흔적을 안 남기는 쪽이 파일을 읽는 사람에게 정직하다.
 */
export const writeHomeWidgets = (widgets: readonly HomeWidget[]): void => {
  mutateHome((home) => {
    if (widgets.length === 0) delete home.widgets;
    else home.widgets = widgets;
  });
};

// ── 선언에서 오는 것 — 자동 편입과 토글 (2026-09-08) ──────────────────────────
//
// ★**이 둘은 배치를 «만들지» 않는다.** 순서·크기·config 는 여전히 `configure_home` 이
//  소유한다. 여기서 여는 건 «있다/없다» 한 축뿐이다 — 화면에 배치 편집기를 짓기 시작하면
//  판단이 두 곳이 된다(`http-bridge/index.ts` 가 그래서 쓰기를 막아뒀다).

/** 홈에 놓을 수 있는 위젯 하나 — 선언에서 온다(`plugins/manager.ts`). */
export interface AvailableWidget {
  readonly type: string;
  readonly size: HomeWidgetSize;
  readonly default: boolean;
}

/** 배치 안의 id 는 유일해야 한다. `<plugin>-<widget>` 이면 선언끼리 안 부딪힌다. */
const idForType = (type: string): string => type.replace("/", "-").slice(0, 64);

/**
 * 이미 쓰이는 id 를 피해서 하나 고른다.
 *
 * ★**자동 편입에도 필요하다** (자기 검토에서 잡았다). 종전엔 토글에만 있었는데, 사용자가
 *  `running-work-live` 라는 id 를 다른 위젯에 이미 붙여뒀으면 자동 편입이 **중복 id** 를
 *  쓴다 — 그러면 읽는 쪽(`normalizeHomeWidgets`)이 그 칸을 떨어뜨리고, `seeded` 엔
 *  «놓았다» 가 적혀 **다시는 안 놓인다.** 조용히 사라지는 부류라 아무도 못 고친다.
 */
const freeId = (type: string, used: ReadonlySet<string>): string => {
  const base = idForType(type);
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    // ★꼬리를 **붙이지 말고 자리를 비워서** 넣는다 (2026-09-09, 적대 검토 F3). 종전엔
    //  이미 64자로 자른 `base` 뒤에 `-2` 를 덧붙여 **66자**를 만들었는데, 읽는 쪽
    //  (`normalizeHomeWidgets`)은 65자부터 떨어뜨린다 — 그리고 `seeded` 엔 «놓았다» 가
    //  적혀 **다시는 안 놓인다.** id 를 만드는 함수가 읽는 쪽 규칙을 어기면 그 뒤의
    //  어떤 방어도 늦다([[project_hotpath_bound_preserve_record]] — 조용히 접힌다).
    const tail = `-${n}`;
    const cand = `${base.slice(0, 64 - tail.length)}${tail}`;
    if (!used.has(cand)) return cand;
  }
};

/**
 * 이미 **한 번 놓아본** 위젯들 — «다시 놓지 않는다» 를 기억하는 자리.
 *
 * ★이 기록이 없으면 자동 편입이 «사용자가 껐다» 를 못 본다. 껐는데 재시작마다 되살아나는
 *  위젯은 고장으로 읽히고, 그걸 끄는 유일한 방법은 플러그인을 지우는 것이 된다.
 *  배치(`widgets`)는 «지금 보이는 것» 이고 이건 «이미 물어본 것» 이라, 둘은 다른 사실이다.
 */
const readSeeded = (): Set<string> => {
  const { seeded } = readRaw();
  return new Set(
    Array.isArray(seeded) ? seeded.filter((x): x is string => typeof x === "string") : [],
  );
};

/**
 * 선언이 `default: true` 인 위젯을 홈에 **한 번** 놓는다.
 *
 * ★부팅에서 부른다. 이미 놓였거나(배치에 있음) 이미 물어봤으면(seeded) 아무것도 안 한다 —
 *  그래서 여러 번 불러도 안전하고, 사용자가 끈 것은 되살아나지 않는다.
 *
 * @param available 지금 돌고 있는 플러그인의 선언(`listAvailableHomeWidgets`).
 * @returns 새로 놓은 개수. 0이면 파일을 **안 건드린다**(부팅마다 설정이 다시 쓰이지 않게).
 */
export const seedDefaultHomeWidgets = (
  available: readonly AvailableWidget[],
): string[] => {
  const seeded = readSeeded();
  const { widgets } = readRaw();
  const present = new Set(
    Array.isArray(widgets)
      ? widgets
          .map((w) =>
            w !== null && typeof w === "object" && typeof (w as { type?: unknown }).type === "string"
              ? ((w as { type: string }).type)
              : "",
          )
          .filter((t) => t !== "")
      : [],
  );
  const add = available.filter(
    (w) => w.default && !seeded.has(w.type) && !present.has(w.type),
  );
  // ★**이미 놓여 있어서 건너뛴 것도 «물어본 것»이다** (2026-09-09, 적대 검토 F2).
  //  종전엔 `add` 가 비면 파일을 아예 안 건드려서, 사용자가 손으로(또는 `configure_home`
  //  으로) 먼저 놓아둔 기본 위젯이 `seeded` 에 **한 번도 안 적혔다.** 그 상태에서 끄면
  //  다음 부팅에 «아직 안 물어봤다» 로 읽혀 되살아나고, 껐다→되살아남이 끝나지 않는다.
  //  `widgets` 는 «지금 보이는 것», `seeded` 는 «이미 물어본 것» — 놓은 주체가 누구든
  //  거기 있다는 사실은 물어본 것과 같다.
  // ★**읽는 쪽이 받아들이는 것만** «있다» 로 센다 (2026-09-09, 적대 검토 P5). `present` 는
  //  파일의 **원값**이라, `normalizeHomeWidgets` 가 떨어뜨릴 항목(size 가 틀렸다든지)도
  //  «놓여 있다» 로 읽혔다. 그러면 화면엔 없는데 `seeded` 엔 «물어봤다» 가 적혀 **다시는
  //  안 놓인다** — 사용자가 그 깨진 줄을 지워도 영영 안 살아난다(실측).
  //  이 파일이 캡 `break` 옆에 적어둔 *"읽는 쪽이 거부할 것을 쓰지 않는다"* 를, 바로 두 줄
  //  위에서 다른 문으로 어기고 있었다.
  // ★`readRaw()` 를 다시 부르지 않는다 — 위에서 이미 읽었다. 같은 스냅샷을 봐야
  //  `present`(원값)와 `acceptedTypes`(읽는 쪽 판정)가 **같은 파일 상태**에 대한 말이 된다.
  const acceptedTypes = new Set(
    normalizeHomeWidgets(widgets, new Set(available.map((w) => w.type.split("/")[0] ?? "")))
      .widgets.map((w) => w.type),
  );
  const asked = available
    .filter((w) => w.default && !seeded.has(w.type) && acceptedTypes.has(w.type))
    .map((w) => w.type);
  if (add.length === 0 && asked.length === 0) return [];
  const placed: string[] = [];
  mutateHome((home) => {
    const cur = Array.isArray(home.widgets) ? (home.widgets as Record<string, unknown>[]) : [];
    const used = new Set(cur.map((w) => String(w?.id ?? "")));
    const next = [...cur];
    for (const w of add) {
      // ★**읽는 쪽이 거부할 것을 쓰지 않는다.** 캡을 넘겨 써두면 `normalizeHomeWidgets` 가
      //  떨어뜨리는데 `seeded` 엔 «놓았다» 가 남아 **다시는 안 놓인다** — 캡 있는 자리에
      //  반드시 도달해야 할 것을 두면 조용히 접힌다([[project_hotpath_bound_preserve_record]]).
      if (next.length >= HOME_WIDGET_MAX) break;
      const id = freeId(w.type, used);
      used.add(id);
      next.push({ id, type: w.type, size: w.size, config: {} });
      placed.push(w.type);
    }
    if (placed.length === 0 && asked.length === 0) return;
    if (placed.length > 0) home.widgets = next;
    home.seeded = [...seeded, ...asked, ...placed];
  });
  return placed;
};

/**
 * 위젯 하나를 홈에 놓거나 뺀다 — 상세 화면의 토글이 쓴다.
 *
 * ★**켜면 seeded 에도 적는다.** 안 적으면 «껐다가 켠» 위젯이 다음 부팅에 하나 더 붙는다
 *  (자동 편입이 «아직 안 물어봤다» 로 읽는다). 끌 때도 그대로 둔다 — 그게 이 기록의 일이다.
 */
export const setHomeWidgetEnabled = (
  type: string,
  on: boolean,
  available: readonly AvailableWidget[],
): { ok: boolean; reason?: string } => {
  const spec = available.find((w) => w.type === type);
  if (spec === undefined) {
    return { ok: false, reason: translate("srv.widgets.notRunning", { type }) };
  }
  const seeded = readSeeded();
  let changed = false;
  let capped = false;
  mutateHome((home) => {
    const cur = Array.isArray(home.widgets) ? (home.widgets as Record<string, unknown>[]) : [];
    const has = cur.some((w) => w?.type === type);
    if (on && !has) {
      const used = new Set(cur.map((w) => String(w?.id ?? "")));
      if (cur.length >= HOME_WIDGET_MAX) {
        // ★**거짓 성공을 내지 않는다.** 종전 초안은 여기서 조용히 빠져나가 «이미 그
        //  상태였습니다» 를 돌려줬는데, 사용자는 스위치를 눌렀는데 아무 일도 안 나는 것을
        //  본다 — 화면에 «되는 척» 하는 스위치가 생긴다.
        capped = true;
        return;
      }
      home.widgets = [...cur, { id: freeId(type, used), type, size: spec.size, config: {} }];
      changed = true;
    } else if (!on && has) {
      const next = cur.filter((w) => w?.type !== type);
      if (next.length === 0) delete home.widgets;
      else home.widgets = next;
      changed = true;
    }
    // ★끌 때는 seeded 를 **그대로 둔다** — `home` 은 파일에 있던 그 객체라 이미 들어
    //  있다. 되쓰면 자기 자신 대입이고, 지우면 다음 부팅에 되살아난다.
    if (on && !seeded.has(type)) home.seeded = [...seeded, type];
  });
  if (capped) {
    return { ok: false, reason: translate("srv.widgets.max", { n: HOME_WIDGET_MAX }) };
  }
  return changed ? { ok: true } : { ok: true, reason: translate("srv.widgets.unchanged") };
};

/**
 * **항목 하나**를 뺀다 — 위젯 패널 우클릭 «이 위젯 끄기»(2026-10-21, docs/decisions/2026-10-21-running-work-widget-design.md §⑥-b).
 *  종류 단위 끄기(`setHomeWidgetEnabled`)는 같은 종류를 **전부** 지운다 — 날씨 둘 중 하나에서 누르면 둘 다 사라졌다(아스트라 10-21).
 *  다시 켜기는 종류 단위 그대로다(플러그인 화면 스위치).
 * ★그 종류를 `seeded` 에 적는다 — 껐다는 건 «물어봤다» 다. 안 적혀 있던 기본 위젯이면 다음 부팅의 자동 편입이 되살린다
 *  (`seedDefaultHomeWidgets` 의 «이미 놓인 것도 물어본 것» 과 같은 구멍).
 */
export const removeHomeWidget = (id: string): { ok: boolean; reason?: string } => {
  let found = false;
  mutateHome((home) => {
    const cur = Array.isArray(home.widgets) ? (home.widgets as Record<string, unknown>[]) : [];
    const hit = cur.find((w) => w !== null && typeof w === "object" && w.id === id);
    if (hit === undefined) return false;
    found = true;
    const next = cur.filter((w) => w !== hit);
    if (next.length === 0) delete home.widgets;
    else home.widgets = next;
    const type = typeof hit.type === "string" ? hit.type : "";
    const seeded = Array.isArray(home.seeded) ? (home.seeded as unknown[]) : [];
    if (type !== "" && !seeded.includes(type)) home.seeded = [...seeded, type];
  });
  return found ? { ok: true } : { ok: false, reason: translate("srv.widgets.noSuchItem") };
};

/**
 * **순서만** 바꾼다 — 위젯 패널의 끌어서 놓기가 쓴다 (2026-10-20, [설계](../../docs/decisions/2026-10-20-widget-panel-design.md) §2.2).
 *
 * `ids` = 화면에 보이는(정규화된) 위젯의 새 순서. **지금 보이는 집합과 정확히 같을 때만**(순열) 쓴다 — 그새 비서가 넣거나 뺐으면
 * `conflict` 로 거절하고 화면이 최신 목록을 다시 읽는다(덮어쓰지 않는다). 크기·config·추가·제거는 여전히 `configure_home` 몫.
 * ★안 보이는 항목(꺼진 플러그인 것 · 깨진 항목)은 **제자리를 지킨다** — 보이는 것들이 차지하던 자리만 새 순서로 채운다.
 *  지우거나 뒤로 몰면 플러그인을 다시 켰을 때 그 위젯의 자리가 사라진다.
 * ★다른 자리(입력창 위)의 위젯도 같다 — 패널은 그것을 모르므로 `elsewhere` 로 빼고, 패널 것끼리의 순열만 받는다.
 */
export const reorderHomeWidgets = (
  ids: readonly unknown[],
  knownPlugins: ReadonlySet<string>,
  elsewhere: ReadonlySet<string> = new Set(),
): { ok: true; changed: boolean } | { ok: false; conflict: boolean; reason: string } => {
  if (!ids.every((x): x is string => typeof x === "string") || new Set(ids).size !== ids.length) {
    return { ok: false, conflict: false, reason: translate("srv.widgets.orderBad") };
  }
  let out: { ok: true; changed: boolean } | { ok: false; conflict: boolean; reason: string } = {
    ok: false,
    conflict: true,
    reason: translate("srv.widgets.conflict"),
  };
  mutateHome((home) => {
    const cur = Array.isArray(home.widgets) ? (home.widgets as unknown[]) : [];
    // 보이는 위젯이 원본에서 앉은 자리 — ★정규화가 고른 **그 항목**(첫 «유효» 항목)이다. 종전엔 «첫 id·type 일치» 로 따로 찾아,
    //  같은 id 의 무효 항목이 앞에 있으면 엉뚱한 자리를 바꾸고 «성공·변경 없음» 을 돌려줬다(레드팀 10-20 P4).
    const all = normalizeHomeWidgets(cur, knownPlugins);
    const here = all.widgets.flatMap((w, k) => (elsewhere.has(w.type) ? [] : [{ w, source: all.sources?.[k] as number }]));
    const visible = here.map((x) => x.w);
    const sources = here.map((x) => x.source);
    if (visible.length !== ids.length || !visible.every((w) => ids.includes(w.id))) return false;
    const byId = new Map(visible.map((w, k) => [w.id, cur[sources[k] as number]]));
    const sorted = [...sources].sort((a, b) => a - b);
    const next = [...cur];
    sorted.forEach((slot, k) => { next[slot] = byId.get(ids[k] as string); });
    const changed = next.some((e, k) => e !== cur[k]);
    out = { ok: true, changed };
    if (!changed) return false;
    home.widgets = next;
  });
  return out;
};
