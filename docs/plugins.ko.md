# 플러그인 만들기

> 영어판: [plugins.en.md](plugins.en.md)

tiguclaw 는 플러그인으로 늘어납니다. 이 문서 하나만 보고 **위젯 하나 + 도구 하나**를 세울 수
있어야 합니다 — 안 되면 그건 문서 잘못이니 이슈로 알려주세요.

---

## 0. 먼저 알아야 할 것 — 격리가 없습니다

플러그인은 데몬과 **같은 프로세스**에서 돕니다. 파일을 읽고, 네트워크에 나가고, 코어를
`import` 할 수 있습니다. 아래에 나오는 권한 선언(`needs`)은 **강제가 아니라 선언**입니다 —
안 적어도 우회할 방법이 있습니다.

그래서 두 가지가 따라옵니다.

- **설치는 곧 신뢰 결정입니다.** 누가 만들었는지 모르는 플러그인은 깔지 마세요.
- **만드는 쪽에도 책임이 있습니다.** 무엇을 요구하고 무엇을 밖에 내보내는지는 작성자가
  정합니다. tiguclaw 는 *"사용자나 데몬이 다치는 것"* 만 막습니다.

---

## 1. 30초 판: 위젯 하나

플러그인은 폴더 하나입니다. `<홈>/plugins/hello/` 를 만드세요(홈은 보통 `~/.tiguclaw`).

**`package.json`**

```json
{
  "name": "hello",
  "version": "0.1.0",
  "description": "인사하는 위젯",
  "author": "당신 이름",
  "license": "MIT",
  "type": "module",
  "tiguclaw": {
    "schemaVersion": 1,
    "kind": "service",
    "name": "hello",
    "entry": "index.js",
    "needs": { "ui": ["chat-widget"] }
  }
}
```

**`index.js`** — 기본 내보내기는 **클래스**입니다.

```js
export default class Hello {
  // 데이터 라우트: 위젯이 모델을 안 거치고 값을 받는 길.
  getDataRoutes() {
    return {
      greeting: {
        ttlMs: 60_000,                      // 이 시간 안엔 다시 안 부른다
        handler: async (query) => ({ text: `안녕하세요, ${query.who ?? "세상"}!` }),
      },
    };
  }
}
```

**`web/widget.js`** — 브라우저에서 도는 부분입니다.

```js
window.tiguWidgets.register("hello/card", {
  mount(root, data, ctx) {
    const p = document.createElement("p");
    p.textContent = data?.text ?? "…";
    root.appendChild(p);
    // 타이머·구독이 있으면 여기 걸어두세요. 카드가 화면에서 사라질 때 불립니다.
    ctx.onDispose(() => { /* clearInterval 등 */ });
  },
});
```

> ★**`mount` 의 반환값은 쓰이지 않습니다.** 정리는 `ctx.onDispose(fn)` 로 겁니다(또는
> `unmount(root)` 를 같이 내보내도 됩니다). `return () => {}` 는 조용히 버려집니다.

데몬을 재시작하면 로그에 이렇게 뜹니다:

```
registered data routes from plugin: hello (greeting)
```

그리고 `/api/plugin-data/hello/greeting?who=Alex` 로 값이 나옵니다.

> **위젯을 위젯 패널에 두려면** 비서에게 말하면 됩니다 — *"hello 카드를 위젯 패널 맨 위에 둬"*.
> 위젯 패널은 어느 화면에서나 오른쪽 위 🧩 버튼으로 엽니다. 순서는 위젯 위의 손잡이를 끌어 바꿀 수도 있습니다.

---

## 2. 매니페스트 — `package.json` 의 `tiguclaw` 블록

| 키 | 뜻 |
|---|---|
| `schemaVersion` | 지금은 `1` |
| `name` | 플러그인 이름. 폴더명과 같게 두세요. **소문자·숫자·하이픈만** 쓰고 첫 글자는 소문자나 숫자여야 합니다(최대 64자) — `my-widget` 은 되고 `My-Widget` 은 **안 됩니다**. ★**앱과 함께 오는 이름은 예약**돼 있습니다 — 아래 참조 |
| `entry` | 폴더 기준 상대 경로. **기본 내보내기가 클래스**여야 합니다 |
| `kind` | 아래 표. 문자열 하나 또는 배열 |
| `needs` | 요구하는 것(§4) |
| `settings` | 사람에게 물어볼 것(§5) |
| `widgets` | 위젯 패널에 놓을 수 있는 위젯(§5-1) |

> ★**이름 규칙을 어기면 그 플러그인은 조용히 없는 것이 됩니다.** 화면엔 *"쓸 수 있는
> 플러그인을 못 찾았습니다"* 만 뜨고, 진짜 이유는 **로그에** 있습니다. 안 뜨면 이름부터
> 보세요.

`description`·`author`·`homepage`·`license` 는 **npm 표준 필드 그대로** 읽습니다 — 새 키를
만들지 않았습니다. 플러그인 목록에 그대로 보이고, 특히 **`author` 가 중요합니다**(격리가
없으니 "누가 만들었나" 가 설치 자리에서 유일한 판단 재료입니다).

### `kind` — 무엇으로 서는가

| kind | 구현할 것 | 언제 |
|---|---|---|
| `service` | (없음) | 도구·위젯·데이터만 낼 때. **대부분 여기** — 낼 것을 내면 그걸로 끝입니다 |
| `trigger` | `startTrigger()` | 스스로 깨어나야 할 때(주기·감시) |
| `observer` | `startObserver()` | 오가는 것을 지켜볼 때 |
| `channel` | `startChannel()` · `name` | 새 대화 채널을 붙일 때 |
| `provider` | 매니페스트에 `provider:{id,entry}` + 그 entry 가 모듈을 냄 | **대시보드 모듈 카드**를 낼 때 |

> ★**`provider` 는 «LLM provider» 가 아닙니다.** 이름이 그렇게 읽히지만, 이 kind 가 내는
> 것은 대시보드 «모듈» 화면 카드(요약·표·액션·이벤트)입니다. **새 모델을 붙이는 자리가
> 아닙니다.** 다른 에이전트 프로그램으로 비서를 돌리려면 실행기(§4-1)를 내고, OpenAI 호환
> 서버라면 플러그인 없이 [설정만으로](setup.ko.md#openai-호환-provider-붙이기) 붙습니다.
>
> 쓰는 법: 매니페스트에 `"kind": ["provider"]` 와 `"provider": { "id": "plugin.<이름>",
> "entry": "./src/provider.ts" }` 를 적고, 그 entry 에서 셋 중 하나를 냅니다 —
> `collectProvider()` 가 모듈을 돌려주거나, `provider`/`default` 로 `{ id, load }` 를 냅니다.

어느 kind든 아래는 **있으면 불립니다**(덕 타이핑):

- `start()` — 로드 직후 한 번
- `stop()` — 끄거나 지우거나 다시 설치할 때, 그리고 데몬이 종료될 때 한 번(`start()`·`start<Kind>()` 같은 시작 훅이 있는 플러그인만).
  **여기서 타이머·구독을 반드시 정리하세요.** 코어가 부르는 정리 훅은 `stop()` 하나입니다 —
  `dispose()` 는 부르지 않습니다. 시작이 도중에 실패한 뒤에도 불릴 수 있으니, 만들어지지 않은
  타이머·구독이 있어도 던지지 않게 쓰세요
- `getMcpServer()` — 모델이 쓸 도구(§3)
- `getDataRoutes()` — 위젯이 쓸 값(§6)
- `getExecutor(host)` — 비서를 돌릴 실행기(§4-1)

---

## 3. 도구 — 모델이 부르는 것

**아무것도 `import` 하지 않습니다.** 평범한 데이터로 적으면 됩니다.

```js
export default class Hello {
  getTools() {
    return [
      {
        name: "say_hello",                 // 소문자·숫자·밑줄
        description: "누군가에게 인사한다",   // ★모델이 이걸 보고 고릅니다. 꼭 적으세요
        parameters: {
          who: { type: "string", description: "인사할 사람" },
        },
        handler: async ({ who }, host) => `안녕하세요, ${who}!`,
      },
    ];
  }
}
```

- 인자 타입은 `string` · `number` · `boolean`. `enum: [...]` 으로 값을 좁힐 수 있고,
  `required: false` 면 모델이 생략할 수 있습니다.
- **문자열을 돌려주면 그게 답입니다.** 오류로 표시하고 싶으면 `{ text, isError: true }`.
- **던져도 대화는 안 끊깁니다** — 그 호출만 오류로 모델에게 돌아갑니다.
- 선언에 오타가 있으면 **그 도구만** 떨어지고 이유가 로그에 남습니다.

도구는 **모든 어댑터**(Claude·Codex·OpenAI)에서 같이 보입니다. 메인 대화든 스케줄 발화든
서브에이전트든 마찬가지입니다.

> ★**왜 SDK 를 안 쓰나.** 홈에 깔린 플러그인엔 `node_modules` 가 없어서
> `import ... from "@anthropic-ai/claude-agent-sdk"` 는 **로드에서 죽습니다.** 폴더에
> `npm i` 를 하면 되긴 하지만 실측 **247MB** 라, 도구 하나 선언하는 값으로는 맞지 않습니다.
> SDK 를 이미 쓰고 계시다면 `getMcpServer()` 도 그대로 됩니다(둘은 형제입니다).

---

## 4. `needs` — 요구하는 것

```json
"needs": {
  "network": ["api.example.com"],
  "ui": ["chat-widget"],
  "outbound": true,
  "llm": true,
  "auth": ["claude-subscription"],
  "executor": true
}
```

| 키 | 뜻 |
|---|---|
| `network` | `host.fetch` 로 나갈 수 있는 호스트(https, 정확히 일치) |
| `ui` | 화면에 붙을 자리 — 지금은 `["chat-widget"]` |
| `outbound` | `host.say()` 로 **스스로** 말할 수 있음 |
| `llm` | `host.ask()` 로 모델을 부를 수 있음 — **그 모델은 도구를 안 씁니다** |
| `auth` | `host.registerAuthProvider()` 로 **구독 인증을 이 설치에서 허용**할 수 있음 — 적은 id 만 |
| `executor` | `getExecutor()` 로 **비서의 턴을 다른 프로그램으로 돌릴** 수 있음 — 대화 내용이 그 프로그램으로 갑니다(§4-1) |

여기 없는 키를 적으면 로그에 경고가 남고 그 키만 무시됩니다(플러그인은 그대로 뜹니다).

선언은 **사용자에게 대가가 있는 것**에만 요구합니다 — 폰에 메시지가 가고, 돈이 나가고,
도구가 힘을 갖는 것. 이벤트를 구독하는 것처럼 대가가 없는 일엔 선언이 필요 없습니다.

그리고 §0 을 다시 떠올려 주세요: 이건 **보안 경계가 아닙니다.** 선언의 값은 사람이 설치할
때 무엇을 요구하는지 **보인다**는 데 있습니다.

---

### 4-1. 실행기 — 다른 에이전트 프로그램으로 비서를 돌리기

`needs.executor` 를 선언하고 `getExecutor(host)` 를 내면, 그 플러그인은 `plugin:<플러그인 이름>` 이라는 어댑터가
됩니다. 사용자가 `settings.json` 의 `models.providers` 에 그 어댑터를 적고 프로필에서 고를 때만 불립니다.

```json
{ "models": { "providers": { "my": { "adapter": "plugin:my-executor" } } } }
```

플러그인이 할 일은 «상대를 열고, 요청 하나를 보내고, 닫는 것» 입니다. 대화 이력·요약·도구·훅·폴백·취소는 코어가 합니다.

```js
getExecutor(host) {
  return {
    native: ["files", "search"],                             // 상대가 스스로 하는 일. 나머지 도구는 코어가 MCP 로 준다
    limits: { promptBytes: 180_000, systemBytes: 160_000 },  // 넘으면 코어가 보내지 않는다
    async open({ model, reasoning, cwd, system, tools, signal, io }) {
      // 기동과 확인까지만. 사용자 요청은 아직 보내지 않는다
      return { ok: true, session: { send, steer, close } };
    },
  };
}
```

- **`open` 이 실패하면 다른 모델로 넘어가고, `send` 뒤에 실패하면 넘어가지 않습니다.** 이미 전달된 요청을 다시
  실행하지 않기 위해서입니다. 그래서 설치·로그인·설정 확인은 전부 `open` 에서 하세요.
- 상대가 도구를 쓰려 하면 `io.approve()` 로 물으세요. 답을 받기 전에 실행하게 두면 사용자의 훅과 권한을 건너뜁니다.
- `close()` 는 자식 프로세스까지 끝내야 합니다. 여러 번 불릴 수 있습니다.
- 상대가 우리 도구 호출을 오래 기다려 주지 않으면 `limits.toolCallMs` 에 그 시간보다 조금 짧게 적으세요. 더 걸리는 호출은
  코어가 «아직 실행 중» 으로 돌려주고, 비서가 `await_tool_result` 로 결과를 이어서 받습니다.
- 상대가 MCP 도구 목록을 모델에게 알려 주지 않으면 `tools.list`(이름·설명·인자)를 지침에 실으세요. 안 그러면 모델이 도구를
  부르지 못합니다.
- 실패의 `hint` 는 사용자에게 그대로 보입니다. 상대가 준 문장을 넣지 마세요 — 그건 `detail` 에 두면 로그에만 남습니다.
- 받지 못한 사용량은 0 으로 채우지 말고 빼세요.
- 대화 카드의 배지에는 플러그인 이름이 보입니다. 다르게 보이려면 매니페스트에 `"badge": { "name": "My Agent", "color": "#7c3aed" }`
  를 적으세요. 둘 다 선택입니다. 이름은 24자까지(역슬래시 불가), 색은 `#rrggbb` 만 받고 글자색은 자동입니다. 사용자가 홈
  `theme.css` 에 적은 값(`--badge-plugin-my-executor-name`·`--badge-plugin-my-executor-color`)이 항목별로 먼저입니다.

계약 전문은 `src/core/llm-runtime/executor-registry.ts`, 실제 예는 번들 플러그인 `plugins/antigravity` 입니다.
아직 바뀔 수 있는 계약입니다.

---

## 5. `settings` — 사람에게 물어보는 것

```json
"settings": [
  { "key": "units", "type": "enum", "values": ["metric", "imperial"], "default": "metric" },
  { "key": "apiKey", "type": "secret" }
]
```

타입은 `string` · `number` · `boolean` · `enum` · `secret` · `color`.

`color` 는 `#rrggbb` 값 하나입니다. 화면엔 지금 색 견본이 보이고, 누르면 색을 고릅니다 — 고른 색은 «저장» 단추로 저장하고 «취소» 로 되돌립니다(선택기의 색 이벤트만으로는 저장하지 않습니다).
`default`(`#rrggbb`)는 반드시 있어야 하고 `env` 는 쓸 수 없습니다(설정 파일 칸입니다). 플러그인 로캘에 `settings.<key>.preview` 문구가 있으면 그 문구를 흰 굵은 글자로 쓴 단추가
고르는 동안 그 색으로 미리 보입니다(화면 안의 그림일 뿐 저장·동작은 없습니다). 예전에 다른 값(예: `enum` 이름)을 저장해 둔 칸을
`color` 로 바꿀 때는 `"aliases": { "옛값": "#rrggbb" }` 로 옛 값을 그 색으로 이어 읽게 할 수 있습니다 — 새로 저장하는 값은 `#rrggbb` 만 받습니다.

설정 화면의 행은 **이 선언에서 저절로 만들어집니다.** 화면 코드를 쓸 필요가 없습니다.

★**`secret` 은 파일에 저장되지 않습니다.** 홈 `.env` 에서 읽고, 화면엔 **있다/없다만**
보입니다. 값이 없으면 키 자체가 없습니다(빈 문자열이 아닙니다). 사용자는 설정 화면에서 값을
**넣거나 바꿀 수** 있고, 그 값은 홈 `.env` 로 갑니다(다시 화면에 나오지 않습니다). 플러그인이
부팅 때 읽는다면 적용엔 재시작이 필요하고, 화면이 그렇게 안내합니다.

이름 규칙은 `TIGUCLAW_PLUGIN_<이름>_<키>` 를 대문자로, `-` 는 `_` 로 바꾼 것입니다:

```
hello       / apiKey   →  TIGUCLAW_PLUGIN_HELLO_APIKEY
my-plugin   / api-key  →  TIGUCLAW_PLUGIN_MY_PLUGIN_API_KEY
```

`env` 를 단 칸(그 값의 정본이 홈 `.env` 의 그 변수)은 **기본 읽기 전용**입니다 — 잘못 넣으면 대시보드 자체가 안 뜨는 값(포트
등)이 있어서입니다. 화면에서 고치게 하려면 `"editable": true` 를 같이 적으세요. 직접 설치한 플러그인은 자기 이름공간
(`TIGUCLAW_PLUGIN_…`)의 키만 쓸 수 있고, 값에 따옴표·`#`·역슬래시는 받지 않습니다.

**값 후보를 내줄 수 있습니다** — `suggest` 에 이 플러그인의 데이터 라우트(§6) 이름을 적으면, 설정
화면이 그 칸 옆에 «찾기» 를 그립니다. 라우트는 `{ "items": [{ "value": "…", "label": "…" }], "note": "…" }`
를 돌려주고, 사용자가 하나를 **골라야** 저장됩니다(자동으로 넣지 않습니다). `note` 는 후보가 없을
때 보여줄 문구의 키로, 플러그인 카탈로그의 `suggest.note.<note>` 를 찾습니다. 단추 이름은
`suggest.<key>` 입니다(없으면 «찾기»).

```json
{ "key": "ownerId", "type": "string", "suggest": "owner-candidates" }
```

---


## 5-1. `widgets` — 위젯 패널에 놓을 수 있는 것

```json
"widgets": [
  { "id": "live", "size": "wide", "default": true, "labelKey": "widget.live" }
]
```

위젯 자체는 `web/widget.js` 가 `tiguWidgets.register("<플러그인>/<id>")` 로 등록합니다.
**여기 적는 것은 그 목록**입니다 — 등록은 브라우저에서 일어나므로, 이 선언이 없으면 데몬은
그 플러그인에 무슨 위젯이 있는지 알 방법이 없습니다. 그러면 플러그인 화면에 켜고 끌 스위치도
못 그리고, 비서도 이름을 몰라 위젯 패널에 올려 달라는 말을 못 알아듣습니다.

| 키 | 뜻 |
|---|---|
| `id` | `register("<플러그인>/<id>")` 의 뒷칸과 **같아야** 합니다. 소문자·숫자·하이픈 |
| `size` | `small`(기본) 또는 `wide`. 좌표가 아니라 크기 등급입니다(위젯 패널은 한 열이라 지금은 둘 다 패널 폭을 다 씁니다). 위젯이 폭에 맞추려면 CSS `@container` 를 쓰세요 — 위젯 상자가 컨테이너입니다 |
| `default` | 참이면 **설치되자마자 위젯 패널에 놓입니다**(아래 참조) |
| `labelKey` | 플러그인 화면의 스위치에 뜰 이름. 플러그인 자기 카탈로그의 키입니다(§7) |
| `slot` | 위젯이 뜨는 자리. 안 적으면 `panel`(오른쪽 위젯 패널)이고, `composer` 는 **대화 입력창 바로 위**입니다(아래 참조) |

> ★**`slot: "composer"` 위젯은 낮게 만드세요.** 입력창 위 줄 전체가 최대 120px 로 묶이고(세로가 낮은 화면에선 더 낮게)
> 넘치면 그 안에서 스크롤됩니다. `small` 은 나란히, `wide` 는 한 줄을 다 씁니다. 사용자가 입력 정보를 접으면
> 함께 숨지만 구독은 유지됩니다. 켜고 끄기·메뉴·정리(`ctx.onDispose`)는 패널 위젯과 같습니다.
> 위젯 하나는 한 자리에만 뜹니다 — 양쪽에 두려면 위젯을 둘 선언하세요.

> ★**`default` 는 앱과 함께 오는 플러그인에만 적용됩니다.** 사용자가 설치한 플러그인이
> 참이라고 선언해도 자동으로 놓이지 않습니다 — 위젯 패널은 사용자 자기 자리이기 때문입니다.
> 플러그인 화면의 스위치로는 똑같이 켤 수 있습니다.

> ★**설정이 있어야 뜻이 서는 위젯은 `default` 를 쓰지 마세요.** 예를 들어 날씨 위젯은
> 장소를 받아야 하는데, 빈 채로 위젯 패널에 놓이면 사용자는 «설정하세요» 카드만 보게 됩니다.

**한 번만 놓습니다.** 사용자가 스위치를 내리면 다시 놓지 않습니다. 순서와 크기를 바꾸는
것은 비서에게 말하면 됩니다("날씨를 맨 위로") — 스위치는 **보이기/숨기기**만 합니다.


## 6. 데이터 라우트 — 위젯이 값을 받는 길

```js
getDataRoutes() {
  return {
    forecast: {
      ttlMs: 10 * 60_000,
      handler: async (query, host) => {
        const r = await host.fetch(`https://api.example.com/f?q=${query.place}`);
        return await r.json();
      },
    },
  };
}
```

- `GET /api/plugin-data/<플러그인>/<라우트>?...` 로 열립니다.
- **TTL 안에는 캐시가 답합니다** — 탭이 몇이든 밖으로는 한 번. 동시에 물으면 합쳐집니다.
- **실패는 캐시하지 않습니다** — 새로고침하면 다시 시도합니다.
- **바이트도 낼 수 있습니다**: `{ contentType: "image/png", body: Uint8Array }`
  (지도 타일 등). 상한은 2MB 입니다.

---

## 6-1. 프로젝트 메뉴 — 모든 프로젝트의 📁 메뉴에 항목 더하기

`commands/<이름>.md` 에 `scope: projects` 를 달면 그 커맨드가 **대화에 연결한 모든 프로젝트의 메뉴**(대시보드 📁 칩 · 텔레그램 `/project`)에
공통 항목으로 뜨고, 누르면 그 프로젝트를 대상으로 돕니다. 같은 이름이 프로젝트 자기 커맨드나 사용자 홈 커맨드에 있으면 그쪽이 이깁니다.

| 종류 | 머리 블록 | 누르면 |
|---|---|---|
| 프롬프트형 | `scope: projects` + 본문 | 본문이 비서에게 갑니다 — 앞에 `[프로젝트 이름 — 경로 · 🧩 플러그인 제공]` 줄이 붙습니다 |
| 실행형 | `scope: projects` + `run: <셸 한 줄>` | 그 프로젝트 폴더에서 셸로 돕니다. **커맨드별 처음 한 번 승인**을 받고, 승인은 모든 연결 프로젝트·모든 인자에 걸립니다. run 줄이 바뀌면 다시 묻습니다(그 줄이 부르는 스크립트의 내용 변경은 다시 묻지 않습니다) |
| 처리기 | `scope: projects` + `handler: <이름>` (본문 없음, `run` 과 같이 못 씀) | 플러그인 코드의 처리기가 돕니다 |

**`confirm: true` 면 승인과 무관하게 매번 확인합니다** — 되돌리기 어려운 일(배포·삭제·외부로 보내기)에 씁니다(처리기도 같습니다).

### 확인 문구와 보기 — 커맨드 파일로만 정하기

확인 카드의 문구는 같은 머리 블록에 적습니다(`confirm: true` 와 함께). 홈 커맨드도 똑같고, 프로젝트 안의 커맨드
(`<프로젝트>/.tiguclaw/commands/`)라면 `scope: projects` 줄만 뺍니다.

```
---
scope: projects
run: npm run build:aab
confirm: true
confirm-message: 스토어용 AAB를 빌드할까요?
accept-label: 빌드 시작
cancel-label: 그만두기
cancel-message: 빌드를 취소했어요
---
```

문구를 바꿔도 실제로 돌 줄, 대상 프로젝트, 출처, 어느 버튼이 실행인지는 늘 함께 보입니다. **플러그인 승인 카드는 `cancel-message` 말고는 바꿀 수 없습니다.**

`options` 를 적으면 커맨드가 보기를 띄우고, 고른 것 하나만 합니다:

```
---
scope: projects
message: 무엇을 빌드할까요?
options: [{"label":"Android","command":"build-aab"},{"label":"iOS","run":"npm run build:ios"},{"label":"변경 요약","prompt":"지난 빌드 뒤 바뀐 것을 요약해줘"},{"label":"취소","cancel":true}]
cancel-message: 빌드를 그만뒀어요
---
```

| 보기 | 고르면 |
|---|---|
| `run` | 셸 한 줄. 실행형과 같습니다 — 플러그인이면 **보기마다** 처음 한 번 승인, `confirm: true` 면 매번 확인 |
| `command` | 이미 있는 커맨드를 그 프로젝트에서 부릅니다(다른 선택형도 됩니다). 그 커맨드의 확인·승인은 그대로 묻습니다. 인자·내장 명령(`/status` 등)은 못 적습니다 |
| `prompt` | 비서에게 그 글을 보냅니다 |
| `cancel: true` | 끝냅니다 |

- `options` 는 **한 줄 JSON** 입니다. 보기는 1~20개, 보기마다 동작은 정확히 하나입니다. 따옴표가 많은 셸 줄은 커맨드 파일로 두고 `command` 로 부르는 편이 쉽습니다.
- `confirm: true` 는 그 파일의 `run` 보기 전부에 걸립니다. `prompt` 보기는 묻지 않고 보내며, `command` 보기는 그 커맨드의 설정을 따릅니다. `run` 보기가 없는데 적으면 틀린 정의입니다.
- 선택형에 붙인 인자는 고른 커맨드로 그대로 가고, `run`·`prompt` 에서는 `$ARGUMENTS` 로 받습니다.
- 카드가 뜬 뒤 커맨드 파일이 바뀌면 옛 버튼은 아무것도 돌리지 않고 다시 묻습니다.
- **정의가 틀리면**(읽을 수 없는 `confirm`, 깨진 `options`, `confirm` 없는 확인 문구 등) 메뉴에서 빠지고, 부르면 이유를 알려 주고 끝납니다. 같은 이름의 다른 커맨드가 대신 돌지 않습니다. 다만 `/이름` 으로 불렀을 때 대화에 연결한 프로젝트에 이름이 같은 정상 커맨드가 있으면, 그 커맨드를 쓰거나 고르게 합니다.

### 처리기

처리기는 인스턴스 메서드 `getCommandHandlers()` 로 냅니다:

```js
getCommandHandlers() {
  return {
    show_board: async ({ project, args }, host) => {
      await host.postCard({ text: `${project.name} 보드`, widget: "board", data: { path: project.path } });
      return "보드를 열었습니다";
    },
  };
}
```

- `project` 는 **코어가 그 대화의 연결 기록에서 다시 찾은** 프로젝트입니다(사용자가 친 글자의 경로가 아닙니다).
- 반환 글이 답입니다(도구 처리기와 같은 꼴). 화면이 필요하면 `host.postCard` 로 위젯 카드를 붙이세요 — 텔레그램은 `text` 를 받습니다
  (`needs.ui: ["chat-widget"]` 필요).
- 처리기 이름은 소문자·숫자·밑줄. 처리기는 **이 데몬에 로드된 그 폴더의 코드일 때만** 불립니다 — 플러그인이 꺼졌거나 로드에 실패했으면
  «지금 처리하지 않는다» 고 답합니다.
- 같은 프로젝트의 같은 커맨드는 겹쳐 돌지 않고, `/stop` 으로 멈춥니다(멈춘 뒤의 `postCard`·`say`·반환 글은 나가지 않습니다).

---

## 6-2. 훅 — 플러그인과 함께 오는 훅

플러그인 폴더에 `hooks/hooks.json` 을 두면, 그 플러그인이 켜져 있는 동안 훅이 돕니다. 형식은 Claude Code 플러그인과 같습니다
(`{ "hooks": { "<이벤트>": [ { "matcher": "...", "hooks": [ { "type": "command", "command": "...", "timeout": 30 } ] } ] } }`).
훅 자체의 동작(입력 JSON·종료 코드 2 로 차단·stdout 이 맥락으로)은 [훅 문서](hooks.ko.md)와 같습니다.

- **설치·켜기가 곧 신뢰입니다.** 따로 승인을 묻지 않습니다 — 매 턴, 사람이 없는 턴(예약·감시·작업자)에서도 돕니다.
- **순서는 홈 → 프로젝트 → 플러그인입니다.** 사용자 훅이 먼저 막으면 플러그인 훅은 돌지 않습니다. 플러그인 훅의 종료 코드 2 도 차단입니다.
- 플러그인 훅의 출력 앞에는 `[🧩 <이름> 훅]` 한 줄이 붙어, 사용자 글이나 비서 글로 읽히지 않습니다.
- `command` 안의 `${CLAUDE_PLUGIN_ROOT}`(플러그인 폴더)·`${CLAUDE_PLUGIN_DATA}`(코드의 `dataDir` 과 같은 폴더)·`${CLAUDE_PROJECT_DIR}`
  (그 호출의 작업 폴더)를 글자 그대로 바꾸고, 같은 값을 환경변수로도 줍니다. 따옴표는 직접 다세요. 작업 폴더는 플러그인 폴더가 아니라
  그 호출의 작업 폴더입니다.
  - ★`CLAUDE_PLUGIN_DATA` 는 만들어 두지 않고, 홈 플러그인은 대개 플러그인 폴더 자신입니다(Claude Code 의 별도 데이터 폴더와 다릅니다).
- 파일은 **호출마다** 읽습니다 — 끄기·제거·내용 수정이 다음 호출부터 반영됩니다.
- 돌지 않는 것: `type` 이 `command` 가 아닌 항목 · `args` 를 쓰는 exec 형식 · 티구클로가 내지 않는 이벤트(`SessionStart` 등) ·
  잘못된 항목(`command` 없음·잘못된 `timeout`). 매니페스트 이름이 규칙(소문자·숫자·하이픈)에 맞지 않거나, 같은 이름의 앞선 폴더가 있으면
  그 파일을 읽지 않습니다. 이유와 함께 인벤토리에 보입니다.
- 지금 도는 플러그인 훅은 `/status` 의 «플러그인 훅» 줄, `/plugins`, 대시보드 인벤토리에서 봅니다.
- ★코드가 없는 플러그인 폴더는 화면에서 끌 수 없습니다. 멈추려면 폴더를 지우거나 홈 `settings.json` 의 `modules.disabled` 에 이름을 넣으세요.

## 6-3. 스킬 — 플러그인과 함께 오는 절차

플러그인 폴더에 `skills/<스킬 이름>/SKILL.md` 를 두면, 그 플러그인이 켜져 있는 동안 비서가 그 스킬을 씁니다. `SKILL.md` 형식은 홈 스킬과 같습니다
(앞머리 `name`·`description`, 본문 = 절차). 앱과 함께 오는 플러그인 폴더와 홈의 `plugins/` 폴더 둘 다 봅니다.
★여러 스킬을 주려면 각각 하위 폴더에 두세요 — `skills/SKILL.md` 가 바로 있으면(유효하면) 그 하나만 읽고 하위 폴더는 읽지 않습니다.

- **이름을 몰라도 찾습니다.** 비서는 `find_skills`(낱말로 찾기)로 찾고 `invoke_skill` 로 본문을 엽니다. `find_capabilities` 에서는 그 플러그인 항목 아래
  `[스킬]` 로 함께 보입니다(로드된 플러그인만).
- **꺼 둔 플러그인의 스킬은 보이지 않습니다**(찾기·상시 목록·이름 지정 열기 모두).
- 앞머리 `reach: main` 이면 메인 대화의 목록·찾기에만 보입니다(서브에이전트도 이름을 알면 열 수 있습니다). `disable-model-invocation: true` 는
  찾기에 안 나오고 이름을 지정해 열 때만 쓰입니다(홈 스킬과 같습니다).
- **같은 이름이면 프로젝트 스킬 > 홈 스킬 > 플러그인 스킬 > 앱 기본 스킬 순으로 하나만 남습니다.** 플러그인 스킬끼리 이름이 같으면 먼저 찾은 것
  (앱과 함께 온 플러그인 → 홈 플러그인)이 남습니다. 플러그인 스킬이 앱 기본 스킬을 가리면 데몬 로그에 한 줄 남습니다.
- ★켜져 있지만 로드에 실패했거나 로드되지 않은 플러그인 폴더의 스킬도 지금은 `find_skills` 에 보일 수 있습니다(`find_capabilities` 에는 안 나옵니다).
  정리는 후속입니다.

---

## 7. `host` — 플러그인이 만질 수 있는 전부

`getDataRoutes` 의 핸들러와 도구 구현이 받습니다.

| | |
|---|---|
| `host.fetch(url, init)` | 밖으로. `needs.network` 에 적은 호스트만 — 리다이렉트도 따라가기 전에 같은 대조를 거쳐 선언 밖이면 오류입니다. 선언 안 리다이렉트는 최대 5번 따라갑니다(`redirect: "manual"`·`"error"` 를 주면 따라가지 않음) |
| `host.settings` | 이 플러그인 몫 설정만(§5). 남의 것도, 코어 것도 안 보입니다 |
| `host.dataDir` | 이 플러그인 몫 저장 자리(`<홈>/plugins/<이름>`) |
| `host.locale` | 지금 쓰는 언어(설정한 언어, 없으면 이 컴퓨터의 언어, 그것도 없으면 영어) — 외부 API 에 언어를 넘길 때 |
| `host.log(msg)` | 로그. 접두사가 자동으로 붙습니다 |
| `host.postCard({text, widget, data})` | **지금 하는 답**에 카드를 붙입니다 |
| `host.on(type, fn)` | 코어 이벤트 구독. `"worker."` 처럼 `.` 으로 끝나면 접두사 |
| `host.say({channel, target, text})` | **스스로** 말합니다(`needs.outbound`) |
| `host.ask({prompt, scope, profile})` | 모델에게 묻습니다(`needs.llm`) — 사용자의 프로필 하나를 지정할 수 있습니다 |
| `host.registerAuthProvider(p)` | 구독 인증을 켭니다(`needs.auth`). 부팅 때 `startService(bus, host)` 에서 부르세요. 성공하면 돌려주는 `release()` 를 `stop()` 에서 부르면 등록이 풀립니다. 설치·로그인·모델 등록처럼 여러 단계면 `p.setup` 을 채우세요 — 플러그인 화면이 버튼·진행률·코드 입력칸을 그립니다(계약: `src/core/llm-runtime/auth-registry.ts`) |
| `host.connectModel({name, model, description})` · `connectedModel()` · `disconnectModel()` | 내 실행기를 모델 목록에 올리고, 확인하고, 내립니다(`needs.executor`). 사용자가 적어 둔 이름과 기본 모델은 바꾸지 않습니다 |

★**`say` 와 `ask` 는 실패를 값으로만 말합니다** — 로그에 안 남습니다. 반드시 받아서 보세요:

```js
const r = await host.say({ channel: "telegram", target: null, text: "끝났습니다" });
if (!r.ok) host.log(`못 보냄: ${r.error}`);      // needs.outbound 를 안 적었으면 여기로 옵니다

const a = await host.ask({ prompt: "한 줄로 요약해줘" });
if (a.ok) host.log(a.text);                       // ★`a` 를 그대로 쓰면 [object Object] 입니다
```

`postCard` 와 `say` 는 다릅니다. 앞은 *"지금 하는 답에 붙인다"* 라 **대화 중일 때만** 되고,
뒤는 *"내가 먼저 말한다"* 라 언제든 됩니다.

`ask` 는 좁습니다 — 모델·프로바이더를 고를 수 없습니다. 그건 사용자의 프로파일 설정이
정합니다(그래야 어떤 백엔드로 바꿔도 플러그인이 그대로 돕니다). 대화 좌표도 인자가 아니라
`plugin:<플러그인>:<scope>` 로 만들어집니다 — 남의 대화엔 닿지 않습니다.

**특정 프로필로 돌리기.** `profile` 에 모델 설정에서 고를 수 있는 프로필 이름 — 사용자가 만든 프로필, 아직 하나도 만들지
않았으면 기본 제공 `default` — 을 넘기면, 그 호출은
**그 프로필의 풀 안에서만** 돕니다(풀 안 후보가 실패하면 같은 풀의 다음 후보로 갑니다. 그 프로필의
`.fallback` 이나 기본 프로필로는 넘어가지 않습니다). 비워 두면 종전처럼 기본 풀입니다.

- 프로필이 **무엇인지**는 사용자가 정하고, **어느 이름을 넘길지**는 플러그인이 정합니다. 사용자가
  고르게 하려면 설정 칸을 하나 두고 그 값을 넘기세요: `host.ask({ prompt, profile: host.settings.profile })`.
- 고를 수 없는 이름 — 오타, 지운 프로필, `provider:model` 문자열, 고를 수 있는 목록에 없는 등급 이름, 이 설치에서 돌 수 있는 모델이 없는 프로필 — 은
  **모델을 부르지 않고** `{ ok: false, reason: "profile" }` 로 돌아옵니다. 다른 모델로 조용히 넘어가지 않습니다.

**돌아오는 것.** 성공이면 `{ ok: true, text, model?, usage? }` — `model` 은 답에 쓰인 모델, `usage` 는
백엔드가 알려 준 값 그대로입니다(알려 주지 않았으면 필드가 없습니다. 0 으로 채우지 않습니다). 실패면
`{ ok: false, error, reason }` 이고 `reason` 은 `"llm-not-declared"`·`"profile"`·`"timeout"`·`"cancelled"`·`"model"`
중 하나입니다. 분기는 `error` 문구가 아니라 `reason` 으로 하세요.

**한계.**

- 모든 `ask` 에는 시한(5분)이 있고, 도구를 부른 대화가 취소되면(`/stop`·백그라운드 작업 취소) 같이 멈춥니다.
- 모델은 **도구를 쓰지 않습니다.** 가져오기·읽기·후처리는 플러그인 코드(`host.fetch` 등)가 하고, `ask` 는
  그 사이의 판단·종합에 쓰세요. 웹 페이지·API 응답은 믿을 수 없는 데이터입니다 — 프롬프트에서 그렇게 표시하세요.
- 같은 `scope` 는 앞선 `ask` 이력을 이어 봅니다. 서로 독립인 호출이면 `scope` 를 다르게 주세요.
- 부른 모델이 도구 호출을 포기해도(도구 시한) 이미 돌던 `ask` 는 자기 시한까지 더 돌 수 있고, 핸들러는
  새 `ask` 를 시작할 수 있습니다. 도구 호출 하나 안의 `ask` 횟수·총비용 상한은 없습니다 — 한 호출에서
  `ask` 를 여러 번 부르지 말고, 오래 걸리는 작업 뒤에 두지 마세요.

**주기적으로 뭔가 하고 싶다면** `setInterval` 을 그냥 쓰세요. 막아둔 것 없습니다.
`stop()` 에서 정리만 해주시면 됩니다.

---

## 8. 브라우저 쪽 — `window.tiguWidgets`

```js
window.tiguWidgets.register("<플러그인>/<위젯>", {
  mount(root, data, ctx) {
    // ... root 안에 그린다
    ctx.onDispose(() => { /* 타이머·구독 정리 */ });
  },
  // 선택 — 떼어질 때 직접 치우고 싶으면
  unmount(root) {},
});
```

★**정리는 `ctx.onDispose` 또는 `unmount` 로만 됩니다.** `mount` 가 돌려주는 함수는
쓰이지 않습니다.

`ctx` 가 주는 것:

- `ctx.t("key")` — 번역. 문장을 서버에서 받지 마세요. `web/locales/ko.json`·`en.json` 에
  두면 사용자 언어로 나갑니다.
- `ctx.resource(name, fetchSnapshot)` — 실시간 값. 순서·재연결·스냅샷은 신경 쓸 필요
  없습니다. `.subscribe(fn)` 하면 값만 옵니다.
- `ctx.onDispose(fn)` — 카드가 사라질 때 부를 정리 함수.
- `ctx.locale` — 보는 사람의 언어.
- `ctx.providerUsage(root, "<provider>", 제목)` — 구독 한도 카드. `registerAuthProvider` 에 `getUsage` 를 낸 플러그인이면
  사용·잔여·초기화 시각과 새로고침을 플러그인 상세와 같은 값으로 그립니다. 조회·정리는 코어가 합니다.

`web/` 아래 파일은 `/plugin-asset/<플러그인>/<경로>` 로 서빙됩니다. CSS 는 거기서 링크하세요.

**색을 직접 쓰지 마세요.** 테마 토큰(`var(--fg)` 등)을 쓰면 사용자 테마를 따라갑니다.

### 8-1. 예시 — 코어 값을 내 방식으로 보이기

코어가 내는 리소스도 같은 문으로 받습니다. `session-context` 는 **지금 보는 대화**의 마지막 완료 요청 측정입니다 —
값은 `null`(아직 모름) 또는 `{ threadKey, context }` 이고, `context` 가 `null` 이면 미측정입니다. `context` 의 필드:
`provider`·`adapter`·`model`·`measuredAt`·`inputTokens`(미보고면 `null`)·`modelMaxTokens`·`effectiveWindowTokens`·
`compaction`(`"sdk"`·`"history"`·`null`)·`compactionTriggerChars`(이력 요약 발동 글자 — 토큰이 아닙니다)·`keepPercent`·`basis`(`"effective"`·`"modelMax"`·`null`)·`basisTokens`.
분모(`basis`)는 코어가 정합니다 — 위젯이 다시 고르거나 글자 수로 토큰을 추정하지 마세요. 어느 대화의 값인지·늦은 응답·
요약/초기화 뒤 무효화도 코어가 이미 걸렀습니다. 기본 위젯(«현재 세션 컨텍스트»)은 사용률로 보이고, 아래 예시는 같은 값을
**남은 양과 막대**로 보입니다. `<홈>/plugins/ctx-bar/` 에 네 파일을 두세요.

`package.json` — `"tiguclaw": { "schemaVersion": 1, "kind": "service", "name": "ctx-bar", "entry": "index.js",
"needs": { "ui": ["chat-widget"] }, "widgets": [{ "id": "bar", "labelKey": "widget.bar" }] }`.
`index.js` — `export default class CtxBar { async startService() {} }`(서버 일은 없지만 `service` 의 시작 훅은 둡니다). `web/locales/ko.json` —
`{ "widget.bar": "컨텍스트 잔량", "loading": "불러오는 중…", "unmeasured": "미측정", "left": "{n} 토큰 남음" }`.

```js
// ctx-bar/web/widget.js
window.tiguWidgets.register("ctx-bar/bar", {
  mount(root, _data, ctx) {
    const label = document.createElement("div");
    const bar = document.createElement("progress");
    bar.max = 100;
    root.append(label, bar);
    ctx.resource("session-context").subscribe((v) => {
      const c = v && v.context;
      // 분모가 없으면(미측정·기준 미상) 남은 양을 말하지 않는다.
      if (!c || c.inputTokens === null || c.basisTokens === null) {
        label.textContent = ctx.t(v ? "unmeasured" : "loading");
        bar.hidden = true;
        return;
      }
      const left = Math.max(0, c.basisTokens - c.inputTokens);
      label.textContent = ctx.t("left", { n: left.toLocaleString(ctx.locale) });
      bar.hidden = false;
      bar.value = Math.min(100, Math.round((c.inputTokens / c.basisTokens) * 100));
    });
  },
});
```

플러그인 화면의 스위치로 켭니다(사용자가 설치한 플러그인은 자동으로 놓이지 않습니다 — §5-1).

---

## 9. TypeScript 로 쓰기

**그냥 쓰시면 됩니다.** TypeScript 로 쓰고 컴파일해서 `entry` 를 그 결과물로 가리키세요 —
우리한테서 import 할 것은 없습니다.

★**타입 패키지는 제공하지 않습니다.** 계약은 **이 문서**입니다. 여기 적힌 것
(`getTools`·`getDataRoutes`·`host.*`·`window.tiguWidgets`)은 **안 깨뜨립니다.** 여기 없는
걸 쓰면 다음 버전에 깨져도 약속 밖입니다.

타입 패키지를 두면 버전·동기화·deprecation 이 따라오는데, 그건 여러분에게 주는 값보다
우리가 지는 부채가 큽니다. 필요해지면 그때 만듭니다.

에디터 도움은 JSDoc 으로 충분합니다:

```js
/** @param {{ text: string }} args @param {import("./types").PluginHost} host */
handler: async (args, host) => `안녕, ${args.text}`,
```

---

## 10. 배포

셋 다 됩니다 — 로더는 **매니페스트 + 불러올 수 있는 진입점**만 봅니다.

| 형태 | 하는 법 |
|---|---|
| 소스 폴더 | `<홈>/plugins/<이름>/` 에 그대로 두기 |
| 번들 `.js` | `entry` 를 번들 파일로. 소스를 안 내도 됩니다 |
| npm | `npm pack` → 홈에 풀고 **폴더 이름을 플러그인 이름으로 바꾸기**(아래 ★) |

★**폴더 이름이 곧 플러그인 이름이어야 합니다.** `npm pack` 이 만든 tarball 은 루트가
`package/` 라, 그대로 풀면 `<홈>/plugins/package/` 가 됩니다. 그러면 플러그인은 로드되고
도구·데이터 라우트는 도는데 **위젯 자산이 404 나고 `host.dataDir` 이 없는 폴더를 가리킵니다**
— 반쪽만 되는 조용한 실패입니다. 풀고 나서 폴더 이름을 바꾸세요.

번들·npm 은 **소스를 공개하지 않아도 된다**는 뜻이기도 합니다.

---

## 11. 안 되는 것 · 조심할 것

- **핸들러가 던져도 데몬은 안 죽습니다** — 그 요청만 502 가 되고 로그에 남습니다. 다만
  `start()` 에서 던지면 그 플러그인만 로드에 실패합니다(다른 플러그인은 무사합니다).
- ★**앱과 함께 오는 플러그인의 이름은 못 씁니다.** 지금 예약된 이름은 `antigravity`·`claude-subscription-auth`·`cli-channel`·
  `codex-subscription-auth`·`computer-use`·`dashboard`·`file-watch`·`http-bridge`·
  `running-work`·`scheduler`·`session-context`·`telegram-channel` 입니다. 폴더명이 아니라 **매니페스트의 `name`** 으로 봅니다(폴더는 아무렇게나
  둬도 됩니다). 그 이름으로 설치하면 *"같은 이름의 번들 플러그인이 있습니다"* 로 거부됩니다 —
  그 플러그인이 꺼져 있거나 로드에 실패했어도 마찬가지입니다. 이름은 예약된 것이지 그날
  잘 떴느냐에 달린 게 아닙니다.
- **위젯 설정에 열쇠를 넣지 마세요.** 그 값은 브라우저로 나가고 백업에 들어갑니다 —
  열쇠는 `secret` 타입이나 `.env` 로 두세요. 거부는 **이름으로** 걸립니다: `apiKey`·
  `authToken`·`passphrase`·`signingKey` 처럼 열쇠 낱말이 들어가면 값과 무관하게 막힙니다.
  ★`chartKey`·`sortKey` 처럼 평범한 이름도 같이 막힙니다 — `apiKey` 와 문법이 같아서
  (수식어 + `key`) 이름만으로는 못 가르고, 새는 쪽이 되돌릴 수 없어서 막는 쪽을 골랐습니다.
  막히면 사유가 함께 뜨니 이름을 바꾸거나 `secret` 으로 선언하세요.
- **끌 때 정리하세요.** 타이머·구독을 안 끄면 꺼진 플러그인이 계속 깨어납니다.
- **`plugins/<이름>/src/` 에 컴파일 산출물을 커밋하지 마세요** — `index.ts` 가 `./x.js` 를
  부르는데 그 파일이 실재하면 옛 코드가 돕니다.

---

## 12. 막히면

플러그인이 안 뜨면 로그부터 보세요 — `[plugin-loader]` 줄이 이유를 말합니다.

```
tiguclaw logs | grep plugin
```

그래도 모르겠으면 [이슈](https://github.com/tigu77/tiguclaw/issues)로 알려주세요.
**"문서만 보고 안 됐다" 는 그 자체로 유효한 버그입니다.**
