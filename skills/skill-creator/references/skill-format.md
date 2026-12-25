# skill-format — 티구클로 스킬 규격

skill-creator Phase 2 에서 SKILL.md 초안을 쓸 때의 형식. 티구클로·Claude Code·Codex 스킬 포맷은 동일(같은 SKILL.md frontmatter) — 그래서 wrapper-sync 로 상호 래핑된다.

## 파일 구조

```
<skills-root>/<name>/
  SKILL.md              # 필수 — frontmatter + 본문(절차)
  references/*.md       # 선택 — 상세 규격·긴 설명(본문 슬림 유지용)
  scripts/*             # 선택 — 결정적 헬퍼(node/bash 등). Bash 로 실행.
  agents/*.md           # 선택 — 참조용 역할 정의(주의: skills/ 안 agents 는 spawn_agent
                        #   자동 등록 안 됨. 등록형 서브에이전트는 <home>/agents 또는 레포 agents/).
```

## 발견 경로 (우선순위)

1. 프로젝트 전용: `<project>/.tiguclaw/skills/` (최우선)
2. 홈 공통: `<home>/skills/`
3. 빌트인 제품: 레포 `skills/` (`appRoot()/skills`)
4. 플러그인 번들: `plugins/<id>/skills/`

같은 이름은 위(프로젝트)가 이긴다. **매 턴 라이브 발견 → 스킬 추가·수정에 재시작 불요.**

## frontmatter

```yaml
---
name: <kebab-case, 파일 폴더명과 일치>
description: "<트리거 문구가 담긴 한두 문단>"
---
```

- **name**: 소문자·하이픈. 발동 키.
- **description**: 이게 발동을 결정한다. 규칙:
  - **적극적으로(pushy)**: 스킬은 undertrigger 경향 → "~할 때", "~요청 시", "'…' 같은 말" 을 **사용자 표현으로 여러 개** 나열. should-trigger 케이스를 문장에 녹여라.
  - **구현이 아니라 의도**: "무엇을 해주는가/언제 원하는가" 중심. 내부 방식 설명 금지.
  - **경계 명시**: 헷갈리는 인접 스킬과 구분하는 한 줄(예: "code-review 와 구분 — 이건 …").
  - **길이 예산**: description 은 매 턴 capability 인덱스에 prepend 되므로 과길이 금지. 트리거에 필요한 만큼만.

## 대시보드 메뉴 (선택 — `context-menu`)

첨부 카드와 답변 속 로컬 파일 링크의 메뉴에 항목을 더한다. 기본 항목(미리 보기·열기·Finder/탐색기에서 보기·다운로드·내용 복사·경로 복사)은 이 방법으로 빼거나 바꿀 수 없다. 누르면 그 파일의 실제 경로와 함께 이 스킬을 부르는 메시지가 대화에 들어간다. 다른 명령이나 주소는 적을 수 없다.

```yaml
context-menu:
  - on: file
    label: "슬라이드 미리보기 만들기"
    icon: "🖼"
    ext: pptx, ppt
```

- `on: file`·`label` 은 필수, `icon`·`danger: true`(누를 때 확인 창)는 선택.
- `ext` 는 **한 줄에 쉼표로** 적는다. 생략하면 모든 파일에 나온다. 비었거나 여러 줄 목록이면 그 항목은 나오지 않고 데몬 로그에 이유가 남는다.
- 반영: 메뉴 항목은 **대시보드를 새로고침한 뒤**, 본문은 다음 실행부터. 메뉴에서만 빼려면 그 항목만 지운다(스킬은 남는다). 연결 스킬을 없앨 땐 그 폴더만 지운다(삭제 승인 — 원래 스킬은 남는다). 플러그인이 넣은 항목은 그 플러그인을 꺼야 빠진다.
- 읽는 곳은 홈·번들·플러그인 스킬이다. 프로젝트 전용 스킬의 선언은 읽지 않는다.
- 본문에는 **받은 파일을 덮어쓰지 말고 결과를 새 파일로 만들어 `send_file` 로 보내라**고 적는다. 첨부는 사본이라 고쳐도 원본이 바뀌지 않는다. 필요한 도구가 없으면 설치하지 말고 무엇이 필요한지 알리게 한다.

**내가 만든 홈 스킬**은 머리에 위 항목만 더한다. **번들·플러그인·프로젝트 전용 스킬**은 원본을 고치거나 같은 이름으로 복사하지 말고, 홈에 `menu-` 로 시작하는 겹치지 않는 이름의 연결 스킬을 둔다.

```yaml
---
name: menu-report-check
description: 파일 메뉴에서 A 프로젝트의 report-check 스킬을 부르는 연결용.
disable-model-invocation: true
context-menu:
  - on: file
    label: "A 보고서 점검"
    ext: md
---
메시지에 적힌 파일이 <프로젝트 절대 경로> 아래에 있는지 먼저 확인하고, 아니면 이유를 말하고 멈춘다.
맞으면 invoke_skill(name: "report-check", path: "<프로젝트 절대 경로>")로 본문을 열어 그 파일에 적용한다.
열린 스킬의 기준 폴더가 <프로젝트 절대 경로> 아래가 아니면 다른 스킬이므로 멈추고 알린다.
```

첨부 사본은 프로젝트 폴더 밖에 있으므로 첨부에도 쓰려면 폴더 조건을 뺀다. `disable-model-invocation: true` 는 매 대화의 스킬 목록에서만 빼며, 이름으로 부르는 것은 된다.

## 본문

- 명령형 절차/체크리스트. 비서(또는 서브에이전트)가 그대로 수행.
- 긴 규격·표·예시는 `references/` 로 빼고 본문에선 "→ references/x.md" 로 가리켜 슬림 유지.
- 결정적 계산(집계·검증)은 `scripts/` 로. 프롬프트에 계산 맡기지 말 것.

## 트리거 검증 (초안 후)

description 이 제대로 발동하는지 점검:
- **should-trigger** 문장 4~6개: 이 스킬이 반드시 떠야 할 사용자 요청 예시.
- **should-NOT-trigger** 4~6개: 헷갈리지만 떠선 안 되는 near-miss(특히 인접 스킬 영역).
- 실측하려면 skill-creator 의 eval 루프(§eval-method)로 트리거를 측정할 수도 있으나, 초안 단계는 이 서술 체크리스트로 충분. 과소/과대 발동이 보이면 description 문구를 조정.
