# 설치와 운영

[README](../README.md) 로 돌아가기 · [English](setup.en.md)

설치를 마쳤거나 마치는 중인 분을 위한 문서입니다. "이게 뭔지" 는 [README](../README.md) 에 있습니다.

### provider 고르기

| provider | 방법 |
|---|---|
| **Ollama (로컬)** | 키 불필요·무료·오프라인. Ollama 를 설치하고 `settings.json` 에 주소를 적습니다([아래](#ollama-로컬)). (작은 모델 = 품질 낮음.) |
| **Anthropic API 키** | console.anthropic.com 에서 발급 — 가장 쉬움, 종량제. |
| **Claude 구독** ⚠️ | Claude Pro/Max 구독 사용 — 온보드가 **대신 발급**합니다(`npm run claude-auth`, 브라우저 로그인만). API 키 불필요·종량 과금 없음. **약관 주의 — [아래](#구독-토큰을-쓰기-전에) 참고.** |
| **OpenAI API 키** | platform.openai.com — 종량제. |
| **codex (ChatGPT 구독)** ⚠️ | 설치 후 `npm run codex-auth` 로 로그인. **약관 주의 — [아래](#구독-토큰을-쓰기-전에) 참고.** |
| **Gemini (Google Antigravity 구독)** ⚠️ | 마법사에서 `later` 를 고르고, 대시보드의 **플러그인 → antigravity** 에서 연결합니다. 설치부터 모델 등록까지 해 드리고 구글 로그인만 하시면 됩니다([아래](#gemini-google-antigravity-구독)). |
| **OpenAI 호환이면 무엇이든** | OpenRouter·Groq·Together·vLLM·직접 띄운 엔드포인트 — 코드 없이 `settings.json` 에 적으면 됩니다. 아래 참고. |

#### OpenAI 호환 provider 붙이기

OpenAI API 를 말하는 엔드포인트라면 무엇이든 정식 provider 가 됩니다. 어댑터를 짜는 게 아니라
세 줄을 적으면 돼요. `<home>/settings.json` 에 이렇게 넣습니다:

```json
{
  "models": {
    "providers": {
      "openrouter": {
        "adapter": "openai",
        "baseURL": "https://openrouter.ai/api/v1",
        "apiKeyEnv": "OPENROUTER_API_KEY"
      }
    }
  }
}
```

`.env` 에 `OPENROUTER_API_KEY` 를 넣으면, 모델 이름을 쓰는 자리 어디서나 쓸 수 있습니다 —
`openrouter:anthropic/claude-sonnet-5` 처럼 직접 지정하거나, 모델 프로파일 풀에 넣거나,
폴백 대상으로 두거나요. OpenRouter 하나만 붙여도 수백 개 모델이 한 줄 거리에 들어옵니다.

키가 없는 서버(Ollama·LM Studio 같은 로컬 서버)는 `"apiKeyEnv": null` 로 적습니다.

**이름을 외울 필요는 없습니다.** 붙이고 나면 `/models` 가 그 provider 의 모델을 조회해
보여주고, 벤더가 알려주는 경우 컨텍스트 크기와 도구 사용 가능 여부도 `[131K · 도구✅]`
처럼 같이 붙습니다(안 알려주면 아무 표시도 안 붙습니다 — 모르는 걸 아는 척하지 않습니다).
다만 **목록에 있다고 다 쓸 수 있는 건 아닙니다** — 벤더가 오래된 모델을 목록에만 남겨두는
경우가 있어서, 고른 게 안 되면 그때 사유를 알려드립니다.

몇 가지 알아두실 것: 키는 환경변수에 있고 파일에는 안 들어갑니다(`apiKeyEnv` 는 변수
*이름*입니다). 빌트인 provider 이름은 덮어쓸 수 없어요 — 여기에 `anthropic` 을 적어도
무시되므로, 설정 하나가 믿고 쓰던 이름을 조용히 다른 데로 돌리는 일이 없습니다. `adapter` 가
`openai`·`claude`·`codex-oauth`·`plugin:<이름>` 이 아니면 어중간하게 도는 대신 거부됩니다.

### 키·토큰 발급 가이드

단계별 — 고른 provider 1개만 있으면 됩니다(대화는 웹 대시보드에서 · 텔레그램에서도 쓰려면 봇 하나 더). `onboard` 가 각 항목을 물어보며 이 힌트를 인라인으로 보여줍니다.

**텔레그램 봇 토큰** (선택 — 텔레그램에서도 대화하려면)
1. 텔레그램에서 **[@BotFather](https://t.me/BotFather)** 열고 `/newbot` 전송.
2. 봇 표시 이름 입력 → 그다음 `bot` 으로 끝나는 username 입력 (예: `my_assistant_bot`).
3. BotFather 가 `123456:ABC-DEF…` 형태 토큰을 줍니다 — 복사.
4. *(권장 — 1:1 전용 잠금)* `/setjoingroups` → **Disable**, `/setprivacy` → **Enable**.

**내 텔레그램 user ID** (소유자 allowlist)
- 가장 쉬움: `onboard` 중에 봇에게 메시지 1번 보내면 ID 자동 감지.
- 설치를 마친 뒤라면: 대시보드 → 플러그인 → **telegram-channel** 에서 토큰을 넣고 재시작한 뒤, 봇에게 말을 한 번 걸고
  «내 ID 찾기» 에서 자기 이름을 고릅니다(`.env` 를 직접 고칠 필요 없음).
- 수동: **[@userinfobot](https://t.me/userinfobot)** 에게 메시지 → 숫자 `Id` 확인.

**Anthropic API 키** (`sk-ant-…`)
1. **console.anthropic.com** 로그인.
2. **Settings → API Keys → Create Key** → 이름 입력 → 복사 (한 번만 표시됨).
3. **Plans & Billing** 에서 크레딧 충전 (종량제).

**Claude 구독** (API 키 대신 Claude Pro/Max 구독 사용) — ⚠️ [약관 주의](#구독-토큰을-쓰기-전에)

마법사에서 **claude-sub** 를 고르면 끝입니다. 토큰은 **저희가 받아 적습니다** — 브라우저가
열리면 로그인만 하세요. 따로 설치할 것은 없습니다(발급에 쓰는 `claude` 실행기가 `npm ci` 때
의존성으로 함께 깔립니다).

나중에 다시 받거나 계정을 바꾸려면 아무 때나:

```bash
npm run claude-auth      # 또는 tiguclaw claude-auth
```

대시보드의 **구독 토큰 발급** 버튼으로도 받을 수 있습니다. 새 탭에서 로그인하고 나온 코드를 붙여넣으면 저장까지 끝나고, 재시작하지 않아도 됩니다. Windows 에서는 새 창에 발급기가 열리고, 로그인하면 저장까지 그 창이 끝냅니다. `python3` 가 없는 맥·리눅스에서는 위 명령을 안내합니다.

**OpenAI API 키** (`sk-…`)
1. **platform.openai.com** 로그인.
2. **API keys → Create new secret key** → 복사.
3. **Billing** 에서 크레딧 충전.

**Google Gemini 키** (선택)
1. **aistudio.google.com** → **Get API key → Create API key** → 복사. (무료 한도 넉넉.)

**codex (ChatGPT 구독)** — *붙여넣을 키 없음* · ⚠️ [약관 주의](#구독-토큰을-쓰기-전에)
- 설치 후 `npm run codex-auth` 실행 → 로그인 URL 열림 → ChatGPT 로그인 → 권한 허용. 토큰 자동 저장·갱신. (ChatGPT Plus/Pro 구독 필요.)

#### Ollama (로컬)

*키 없음*
1. **ollama.com** 에서 설치 (macOS는 `brew install ollama`).
2. 모델 받기: `ollama pull llama3.2` (품질 원하면 `ollama pull qwen2.5:7b`).
3. `<home>/settings.json` 에 연결을 적습니다(다른 기기의 Ollama 면 그 주소로):
   ```json
   { "models": { "providers": { "ollama": { "adapter": "openai", "baseURL": "http://localhost:11434/v1", "apiKeyEnv": null } } } }
   ```
   이제 `ollama:qwen2.5:7b` 처럼 쓸 수 있습니다.

#### Gemini (Google Antigravity 구독)

*붙여넣을 키 없음* · 대시보드의 **플러그인 → antigravity** 에서 **설치하고 연결**(이미 설치하셨다면 **연결하기**)을 누르세요. 하실 일은 구글 로그인뿐입니다.

1. 구글의 공식 프로그램인 Antigravity CLI(`agy`, 약 110MB)가 없으면 구글 서버에서 받아 설치합니다. 관리자 권한은 필요 없습니다. 이미 있으면 그대로 쓰고, 1.6.2 보다 오래됐으면 업데이트할지 먼저 여쭙니다.
2. 브라우저에서 구글 계정으로 로그인합니다. 로그인 정보는 `agy` 가 보관하고 티구클로는 읽지 않습니다. 티구클로가 도는 컴퓨터에서 누르면 브라우저가 열리고, 로그인하면 저절로 끝납니다. 휴대폰이나 다른 컴퓨터에서 누르면 새 탭에서 로그인한 뒤 구글이 보여 준 코드를 화면의 칸에 붙여넣으세요. 코드는 이번에 누른 뒤 열린 페이지의 것만 쓸 수 있습니다.
3. 끝나면 모델 목록에 `gemini` 가 생깁니다. 쓰던 기본 모델은 그대로이고, 연결된 다른 모델이 없을 때만 Gemini 가 기본이 됩니다. 프로필을 직접 만든 적이 없으면 원래 쓰던 모델이 목록에 `auto` 라는 이름으로 함께 보입니다.

같은 화면에서 남은 한도를 보고 연결을 해제할 수 있습니다. 해제해도 `agy` 의 설치와 로그인은 그대로입니다. 처음 설치 마법사에서는 **later** 를 고르면 이 화면으로 안내합니다.

<details><summary>터미널에서 직접 하기</summary>

1. [Antigravity CLI](https://antigravity.google/docs/cli/getting-started) 를 설치하고 `agy login` 으로 **티구클로가 도는 그 컴퓨터 계정에서** 로그인합니다.
2. 대시보드에서 **연결하기** 를 누르거나, `<home>/settings.json` 에 적습니다:
   ```json
   {
     "models": {
       "providers": { "gemini": { "adapter": "plugin:antigravity" } },
       "profiles": { "gemini": { "pool": ["gemini:gemini-4-neon"] } }
     }
   }
   ```
   프로필을 하나라도 직접 적으면 자동으로 잡히던 기본 모델 대신 적은 것만 쓰입니다.

</details>

알아두실 것:
- **되는 것:** 대화, 파일 읽기·쓰기, 셸, 웹 검색, 서브에이전트·매니저, 추가 지시, 요약, 훅(웹 검색 제외). **안 되는 것:** 웹 검색을 훅으로 막거나 지켜보기, «빠름» 모드, 게이트웨이와 제한 엔드포인트, `/compact`. 모델 호출 수는 `agy` 가 알려주지 않아 «미확인» 으로 보입니다.
- **`agy` 의 설정은 바꾸지 않습니다.** 크레딧 사용 여부도 `agy` 에 정해 두신 대로 따릅니다.
- **도구를 쓰기 전 확인:** 티구클로가 `agy` 를 실행할 때만 «먼저 묻게 하는» 장치(훅)를 함께 실어, 파일을 읽고 쓰기 전에 티구클로의 차단 규칙과 훅을 거치게 합니다. `agy` 를 직접 쓰실 때는 영향이 없습니다. 장치가 실린 것을 확인하지 못하면 시작하지 않습니다.
- **그 장치가 고장 났을 때의 위험:** 훅의 실행 자체가 실패하면(시한 초과, 비정상 종료 등) `agy` 는 막지 않고 `agy` 에 정해 두신 승인 방식대로 진행합니다. 그러면 작업 폴더의 파일 쓰기 등이 티구클로의 차단 규칙을 거치지 않고 끝날 수 있습니다. 티구클로는 끝났다는 알림을 본 뒤에야 턴을 멈추고, 이미 바뀐 파일은 되돌리지 못합니다. 동시에 여러 도구를 부르는 중이었다면 여러 건일 수 있습니다. [공식 문서](https://antigravity.google/docs/hooks)의 실패 규칙에서 추정한 것이고, 실제로 일어난 것을 본 적은 없습니다.
- 티구클로가 요청을 넘긴 뒤 끊기면 다른 모델로 다시 실행하지 않습니다. 같은 일을 두 번 하지 않기 위해서입니다.
- **이어 말하기:** 같은 대화에서는 앞서 보낸 내용을 다시 보내지 않고 `agy` 의 대화를 이어 씁니다. 모델·지침·메모리가 바뀌었거나, 다른 모델이 사이에 답했거나, 45분 넘게 쉬었거나, 대화가 많이 커졌으면 티구클로의 기록으로 새로 엽니다. 어느 쪽이든 기억은 이어집니다.
- 새로 열 때 앞 대화가 길면 다 싣지 못할 수 있습니다. 요약을 기다리지 않고 바로 답하고, 못 실은 부분이 있으면 알려 드린 뒤, 답한 다음에 정리합니다. 정리가 끝나면 다음 말에서 한 번 새로 열어 빠졌던 내용을 채웁니다.
- `agy` 에 전역 훅(`~/.gemini/config/hooks.json`)을 두셨다면 그 훅은 티구클로가 실행한 `agy` 에서도 돕니다.
- **데이터:** 대화 내용이 구글로 갑니다. 구글은 이를 제품 개선에 쓸 수 있고 Antigravity 설정(Enable Telemetry)에서 끌 수 있습니다. `agy` 는 대화를 자기 폴더에도 남깁니다.
- **약관:** 구글은 `agy` 를 다른 화면에서 감싸 쓰거나 하위 에이전트로 부르는 것은 허용하고, 모델만 빼내 다른 프로그램의 추론 백엔드로 쓰거나 여럿이 나눠 쓰는 것은 금지합니다([약관](https://antigravity.google/terms) · [FAQ](https://antigravity.google/docs/faq/), 2026-12-23 확인). 분류·요약처럼 도구 없이 부르는 짧은 호출이 어느 쪽인지는 구글이 밝히지 않았습니다. 문제가 되면 Antigravity 이용이 정지될 수 있습니다. 게이트웨이와 제한 엔드포인트에서 이 모델을 받지 않는 것도 이 때문입니다.
- **Mac** 에서는 로그인 키체인이 있는 사용자 계정이어야 합니다. 없으면 `agy` 를 띄우지 않습니다. **Windows** 에서는 시험용 `agy` 로만 확인했고, **Windows** 와 **Linux** 의 실제 `agy` 로는 아직 확인하지 못했습니다.
- **아직 확인하지 못한 것:** 휴대폰이나 다른 컴퓨터에서 코드를 붙여넣어 구글 로그인을 끝까지 마치는 것(로그인 버튼과 코드 칸이 나오고, 틀린 코드를 넣으면 이유를 알려 주는 것까지 확인했습니다. 티구클로가 도는 Mac 에서 하는 로그인은 끝까지 확인했습니다), `agy` 에서 크레딧을 꺼 두었을 때 한도를 다 쓴 뒤의 추가 요금이 정말 막히는지.

### 구독 토큰을 쓰기 전에

⚠️ **구독(Claude Pro/Max · ChatGPT Plus/Pro)으로 얻은 토큰을 서드파티 도구에서 쓰는 것은 각
제공사 약관이 허용하지 않을 수 있습니다.** 구독은 대개 **그 회사의 공식 클라이언트**에서 쓰라고
파는 것이고, 프로그램적 접근에는 API 키(종량제)를 따로 둡니다.

정직하게 말씀드립니다 — 우리는 이 경로를 **막지 않습니다.** 실제로 잘 돌고, 개인이 자기
계정으로 자기 기계에서 쓰는 건 널리 하는 일입니다. 다만 **결과는 계정 주인에게 갑니다**:
제한·정지·해지가 일어나면 그건 tiguclaw 가 아니라 제공사와 사용자 사이의 일입니다. 모르고
고르는 일이 없도록 적어 둡니다.

**특히 LLM 게이트웨이와 같이 쓰지 마세요.** 게이트웨이(`/v1/chat/completions`)를 켜면 내가 만든
앱이 이 풀을 백엔드로 씁니다. 거기에 구독 토큰이 물려 있으면 **개인 구독이 임의 앱의 API
백엔드**가 되는데, 그건 대화형 개인 사용과 성격이 다릅니다. 게이트웨이가 쓸 프로파일은
**API 키 프로바이더로** 따로 두세요 ([LLM 게이트웨이](gateway.ko.md)).

약관이 걸리신다면 — **Ollama(로컬·무료)** 또는 **API 키(종량제)** 는 이 문제에서 자유롭습니다.

### 평소 사용

- **어디서나 제어** — `onboard` 가 `npm link` 를 자동 실행해, 어느 폴더에서나 `tiguclaw status | restart | stop | start | update | logs | doctor | uninstall` 가 됩니다(진짜 앱처럼). **`update` 가 복구 명령이기도 합니다** — 아래 [업데이트](#업데이트) 참고. *(레포 안에선 `npm run daemon:*` 도 가능.)*
- **설치기가 받은 전용 Node 로 설치했다면** 새 터미널에는 `tiguclaw`·`npm` 명령이 없습니다. 설치 폴더에서 이렇게 실행하세요(`daemon:update` 자리에 `daemon:status`·`doctor` 등) — macOS·Linux: `PATH="$PWD/.node/bin:$PATH" npm run daemon:update` · Windows PowerShell: `$env:Path = "$PWD\.node;$env:Path"; npm.cmd run daemon:update`
- **서비스 관리**(macOS / Linux / Windows 공통 명령): `npm run daemon:status | daemon:restart | daemon:stop | daemon:start | daemon:logs`.
- **일시정지 vs 제거** — `daemon:stop` 은 실행만 멈추고 등록은 유지합니다(다음 로그인 때 다시 자동 가동). `daemon:start` 로 재개. 완전히 없애려면 `daemon:uninstall`.
- **Windows 에서 정지·업데이트가 «Access is denied» 로 막히면** — 관리자 창에서 설치해 예약작업 권한이 관리자에게만 있는 경우입니다. `tiguclaw repair` 가 그 작업에 내 계정의 권한만 넣어 줍니다(다른 설정은 바꾸지 않습니다). 일반 창에서 거부되면 관리자 PowerShell 에서 한 번만 실행하세요. 그 뒤로는 일반 창에서 관리됩니다.
- **뭔가 이상하면?** `npm run doctor` 가 키·봇 도달·홈·서비스를 점검합니다.

**규칙 가르치기.** "앞으로는 항상 ~해줘" 라고 말하면 런타임 홈의 `AGENT.md` 에 적습니다 —
비서의 정체성 파일이자 **상시 지침이 사는 유일한 자리**예요. 여기 적힌 건 **매 턴** 실리니까
조용히 잊히지 않습니다. 가끔 찾는 사실(일정·링크·수치)은 메모리로, 특정 프로젝트 얘기는 그
프로젝트 폴더 안으로 갑니다. 비서가 쓰는 기준은 하나예요 — *이게 매 턴 필요한가?* 아니면
상세는 아래로 내리고 포인터만 남깁니다.

참고:

- `.env` 에는 봇 토큰·LLM 키가 들어 있어요 — **절대 커밋·공유 금지**(이미 gitignore 처리됨).
- LLM 사용 **비용은 본인 부담**(본인 키 / 구독).
- 설치는 **`npm ci`** 권장 — `package-lock.json` 그대로 결정적으로 깔고 lockfile 을 수정하지 않습니다. `npm install` 도 되지만 lockfile 을 로컬에서 살짝 바꿀 수 있어요(그 변경은 커밋 안 해도 됨).
- `npm run daemon:install` 은 OS별로 상시 서비스를 등록합니다:
  - **macOS** → launchd (crash 자동 재시작·로그인 시 가동).
  - **Linux** → systemd **user** 서비스 (`Restart=always`). 로그인 없이 부팅 가동하려면: `loginctl enable-linger $USER`.
  - **Windows** → 예약작업(**관리자 권한 불요**; 로그온 시 숨김 가동). 데몬이 죽으면 감독자가 바로 되살리고, 감독자까지 죽으면 1분 안에 예약작업이 다시 띄웁니다. 회사 PC 처럼 예약작업 등록이 정책으로 막힌 기계에서는 시작프로그램 폴더로 대신 등록합니다 — 이때도 데몬이 죽으면 감독자가 되살리지만, 감독자까지 죽으면 다음 로그온 때까지 다시 뜨지 않습니다.
  - 위 관리 명령은 3 OS 모두 동일합니다.
- **의존성이 깨져도 관리 명령은 항상 됩니다** — install / uninstall / restart / stop / start / **update** 는 순수 Node 로만 돕니다(빌드·`tsx` 불필요). 그래서 `node_modules` 가 깨졌거나 없어도 서비스를 멈추거나, 제거하거나, **`tiguclaw update` 로 되살릴 수** 있습니다.
- **뭔가 깨졌으면 `tiguclaw update` 한 줄입니다.** 데몬 정지 → `npm ci` → 재빌드 → 기동을 순서대로 하고, 설치·빌드가 실패하면 이전 상태로 되돌리기를 시도해 그 결과(되돌림 또는 확인 필요)를 알려줍니다. ★`npm ci` 를 직접 돌리지 마세요 — 데몬이 떠 있으면 네이티브 모듈 파일이 잠겨(`EPERM`) 설치가 깨집니다. 멀쩡히 돌던 설치가 그렇게 망가집니다. 정지를 먼저 해주는 게 `update` 가 있는 이유입니다.

### 업데이트

그냥 **"업데이트해줘"** 라고 하거나 `/update` 를 보내면 됩니다. 최신 코드를 받아 재시작하고, 다 되면 알려줍니다. 기억·세션·설정은 그대로 이어집니다 — 업데이트는 코드만 건드리고 데이터는 손대지 않아요. 새 코드를 설치·빌드하지 못하면 이전 버전으로 되돌리기를 시도합니다. 끝까지 되돌리지 못하면(예: 의존성 재설치 실패) 복원하지 못한 단계와 복구 방법(터미널에서 `tiguclaw update`)을 안내합니다 — 그 상태로 다시 시작하면 데몬이 뜨지 않을 수 있습니다. 새 버전이 설치된 뒤 재시작에서 뜨지 않는 경우는 자동으로 이전 버전으로 돌아가지 않습니다 — `tiguclaw logs` 로 원인을 확인해 주세요.

터미널에서 직접 하려면 **`tiguclaw update`** — 같은 일을 합니다(정지 → 최신 코드 → `npm ci` → 재빌드 → 기동, 설치·빌드가 실패하면 되돌리기 시도). 데몬이 아예 안 뜨는 상태에서도 이 명령은 됩니다.

★`git pull` 이나 `npm ci` 를 손으로 치지 마세요. 순서를 하나라도 빠뜨리면(특히 정지 없이 `npm ci`) 네이티브 모듈이 안 깔려 데몬이 못 뜹니다 — `update` 가 그 순서를 알고 있습니다.

### 재설치 · 런타임 모드

**재설치 / 복구** — `npm run onboard`(또는 `npm run daemon:install`)를 다시 실행하면 서비스 등록을 그 자리에서 덮어씁니다. 레포 폴더를 옮겼거나 서비스가 이상해졌을 때 쓰면 돼요 — 데이터는 건드리지 않고 안전합니다. macOS 에서는 이 설치의 등록인지 확인할 수 없으면 등록을 바꾸지 않고 멈추고, 이어 갈 방법을 알려 줍니다.

**런타임 모드** — `npm run onboard` 는 기본으로 **컴파일된 빌드**를 설치합니다: `dist/` 로 컴파일한 뒤 `node dist/src/index.js` 로 구동해요 — 부팅이 빠르고 실행 중 변환이 없습니다. 따로 할 건 없습니다.

**TypeScript 소스**로 바로 돌리고 싶다면 — 빌드 단계가 없고 업데이트가 받는 즉시 적용됩니다(개발할 때 편함) — `TIGUCLAW_RUNTIME=source` 로 설치하세요:

```bash
TIGUCLAW_RUNTIME=source npm run onboard
```

모드는 설치할 때 고정되어 저절로 바뀌지 않습니다 — 업데이트는 고른 모드를 유지합니다(built 설치는 자동 재컴파일, 업데이트마다 몇 초 추가). 나중에 바꾸려면 `TIGUCLAW_RUNTIME` 을 지정하고 install 을 다시 실행하세요.

### 한 기계에 인스턴스 하나 더

평소 쓰는 비서 옆에 시험용 비서를 하나 더 둘 수 있습니다. 두 인스턴스가 **레포 폴더·홈·포트·서비스
이름·봇**을 각자 가지면, 한쪽을 재시작하거나 업데이트(`/update`)해도 다른 쪽은 영향을 받지 않습니다.
첫 설치는 `onboard` 로 하고, 두 번째부터는 아래 순서를 따르세요. `onboard`·`npm run daemon:install` 은 홈을 지정하지 않아
첫 인스턴스의 서비스 등록을 겨눕니다. macOS 는 등록을 바꾸지 않고 멈추지만, Linux·Windows 에는 이 확인이 없습니다.

1. **레포를 따로 받아 빌드합니다.** 같은 폴더를 함께 쓰면 한쪽의 업데이트가 다른 쪽 코드까지 바꿉니다.
   ```bash
   git clone https://github.com/tigu77/tiguclaw.git tiguclaw-test
   cd tiguclaw-test
   npm ci
   npm run build:prod
   ```
2. **새 홈에 `.env` 를 만듭니다.** 기존 홈과 다른 폴더면 됩니다(예: `~/.tiguclaw-test`).
   ```bash
   # ~/.tiguclaw-test/.env
   HTTP_BRIDGE_PORT=17021   # 기본 17011 과 겹치지 않게
   DASHBOARD_PORT=17020     # 기본 17010 과 겹치지 않게
   TIGUCLAW_SERVICE_LABEL=com.tiguclaw.test
   # 여기에 LLM 키, 텔레그램을 쓴다면 봇 토큰도
   ```
   - 텔레그램 봇은 인스턴스마다 **따로** 만드세요. 한 봇 토큰을 둘이 쓰면 한쪽이 메시지를 못 받습니다.
   - 구독 로그인도 인스턴스마다 따로 합니다 — 새 레포 폴더에서
     `TIGUCLAW_HOME=~/.tiguclaw-test node bin/tiguclaw.mjs codex-auth`(또는 `claude-auth`).
     첫 홈의 `.env` 에서 Codex 토큰을 복사하지 마세요. 토큰 하나를 둘이 쓰면 한쪽이 갱신할 때 다른 쪽이 로그아웃될 수 있습니다.
3. **서비스를 등록합니다** — 새 레포 폴더에서:
   ```bash
   node bin/daemon.mjs install --home ~/.tiguclaw-test
   ```

이후 관리도 그 레포 폴더에서 `--home` 을 붙여 합니다:
```bash
node bin/daemon.mjs restart --home ~/.tiguclaw-test     # status·stop·start·update·logs·uninstall 도 같습니다
```
★`--home` 을 빠뜨리면 첫 인스턴스에 적용됩니다. `npm run daemon:*` 도 마찬가지이고, 전역 `tiguclaw` 명령은
첫 인스턴스 전용입니다(첫 레포의 코드로 실행됩니다).

Windows PowerShell 에서는 홈을 `"$HOME\.tiguclaw-test"` 처럼 적고, 구독 로그인은 이렇게 합니다:
```powershell
$env:TIGUCLAW_HOME = "$HOME\.tiguclaw-test"; try { node bin/tiguclaw.mjs codex-auth } finally { Remove-Item Env:TIGUCLAW_HOME }
```

### 삭제 (Uninstall)

아래는 첫 인스턴스 기준입니다. [두 번째 인스턴스](#한-기계에-인스턴스-하나-더)만 지우려면 그 레포 폴더에서
`node bin/daemon.mjs uninstall --home <그 홈>` 을 실행한 뒤 그 홈과 레포 폴더를 지우세요.

1. **서비스 중지·제거** — `npm run daemon:uninstall` (macOS launchd / Linux systemd user / Windows 예약작업 공통).
2. **데이터 삭제** — ⚠️ 되돌릴 수 없음 (세션·메모리·DB·agents·skills): `rm -rf ~/.tiguclaw` (또는 `TIGUCLAW_HOME` 이 가리키는 경로).
3. **전역 명령 제거** (`npm link` 했을 때만) — `npm rm -g tiguclaw`.
4. **프로젝트 폴더 삭제** — `rm -rf tiguclaw`.
5. *(선택)* 외부 정리 — **@BotFather** 에서 봇 삭제(`/deletebot`), 콘솔에서 API 키 폐기, 받은 로컬 모델은 `ollama rm <모델>`.
