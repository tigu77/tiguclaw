# antigravity

[English](README.md)

내 Google Antigravity 구독의 Gemini 로 비서를 실행합니다. 고치지 않은 Antigravity CLI(`agy`)를 턴마다 한 번 띄워 ACP 로
주고받습니다.

대시보드의 플러그인 → antigravity 에서 설치·로그인·모델 등록까지 연결합니다. 약관·데이터·한계: [설치 안내](../../docs/setup.ko.md#gemini-google-antigravity-구독).

**설정:** `agyPath` — `agy` 의 절대 경로. 비우면 `PATH`, `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`
(Windows 는 `%LOCALAPPDATA%\agy\bin`)에서 찾습니다. 작업 폴더에서는 찾지 않습니다.

**이럴 때는 시작하지 않습니다**(요청을 보내기 전이라 풀의 다른 모델로 넘어갈 수 있습니다).

- `agy` 가 없거나 1.6.2 미만이거나, 설정·로그인 상태를 읽지 못함
- API 키·Google Cloud 로 설정돼 있음(구독이 아님)
- 티구클로 전용 에이전트로 열리지 않았거나, 도구를 먼저 묻게 하는 훅이 실리지 않음
- 신뢰하지 않는 작업 폴더에 `.agents`·`.agent`·`_agents`·`_agent` 가 있음
- Mac 에서 로그인 키체인 파일이 없음(`agy` 를 아예 띄우지 않습니다. 키체인 내용은 읽지 않습니다)

**실행 중**에 `agy` 는 파일 읽기·쓰기와 웹 검색만 스스로 하고 나머지 도구는 코어가 MCP 로 줍니다. 훅은 웹 검색을 뺀
모두에 적용됩니다.

도구를 먼저 묻게 하는 것은 `agent-root/.agents/hooks.json` 의 `force_ask` 훅입니다. 티구클로가 띄운 `agy` 에만 `--add-dir` 로
싣고, 사용자의 `agy` 설정(승인 방식·크레딧)은 바꾸지도 요구하지도 않습니다. `agy` 는 훅의 실행이 실패하면 통과시키므로,
묻지 않고 끝난 도구가 보이면 그 자리에서 턴을 끊습니다. 이미 일어난 일은 되돌리지 못합니다.

아직 확인하지 못한 것: Windows·Linux 의 실제 `agy`(Windows 는 시험용 `agy` 로만 확인), 다른 기기에서 코드를 붙여넣어 구글 로그인을 끝까지 마치기, 잠긴 키체인, 한도를 다 쓴 뒤 추가 요금이 실제로 막히는지.
