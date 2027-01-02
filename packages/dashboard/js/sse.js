      // ★턴 실패 고지 (2026-07-26) — "에러가 났는데 조용히 있는 거 아니냐"(사용자 지적).
      // 실제로 조용했다. 폴백은 두 종류인데 고지가 한쪽만 있었다:
      //   ① 풀 *간* 폴백(지정 모델 거부 → 기본 프로파일) → 답변에 ⚠️ 고지 있음.
      //   ② 풀 *안* 폴백(codex 실패 → 같은 풀의 claude) → **고지 0**. 정상 답변만 보인다.
      // 오늘 codex 빈 응답 3건이 전부 ②였고, 그래서 몇 주간 아무도 몰랐다.
      // 답변 본문은 오염시키지 않는다(성공한 답은 그대로) — 대신 실패 사실을 별도 줄로 남긴다.
      // 개별 건은 여기(대시보드), 급증(3건+)은 코어 자가 진단(`health-sweep`)이 텔레그램으로 민다.
      const renderTurnFailure = (p, evTs) => {
        const tk = p.threadKey;
        if (isEndpointThread(tk)) return;   // 기계 API 호출 — 엔드포인트 뷰가 따로 보여준다.
        if (!isActiveThread(tk)) return;    // 멀티세션 — 자기 세션에만.
        const who = p.adapter ? String(p.adapter) : i18n("sys.model");
        // 받은 오류는 **다시 자르지 않는다** — 길이 상한은 서버(500자)가 정하고, 자른 사실도 서버가 말해 준다.
        //  종전 140자는 지원 값 목록 같은 정작 필요한 뒷부분을 숨겼다.
        const why = p.message
          ? ` — ${String(p.message)}${p.messageTruncated === true ? i18n("sys.turnFailed.truncated") : ""}`
          : "";
        // ★"다른 모델로 이어서" 는 **다음 후보가 실제로 있을 때만** (2026-07-30).
        //  종전엔 무조건 붙여서, 단일 모델 세션(의도적 설정)에서는 항상 거짓말이었다 —
        //  사용자는 오지 않을 답을 기다렸다(실측: 27분 과부하 중 7회 전부 후보 0).
        // ★인증 거부는 «잠시 후 다시» 로 안 풀린다 — 다시 발급해야 한다(2026-09-29). 그 경우 뒤 문장을 안 붙인다.
        const authRejected = p.cooldownReason === "auth";
        const next = p.hasFallback
          ? i18n("sys.fallback.trying")
          : authRejected ? "" : i18n("sys.fallback.exhausted");
        // ★사용량 한도면 **언제 풀리는지** 말한다 (2026-08-01, 사용자 지적).
        //  429 원문에 resets_at 이 오는데 위 `why` 가 당시 140자에서 잘라 **그 값 바로 앞에서**
        //  끊겼다. 서버는 그걸 파싱해 쿨다운까지 걸어놓고 있었으니 — 아는데 말을 안 한 것.
        //  이제 서버가 해제 시각을 payload 로 실어 준다(문구를 프런트가 다시 조립하지 않는다).
        let until = "";
        if (typeof p.cooldownUntilTs === "number" && p.cooldownUntilTs > Date.now()) {
          const d = new Date(p.cooldownUntilTs);
          const mins = Math.round((p.cooldownUntilTs - Date.now()) / 60000);
          // 날짜·시각 표기는 **화면 언어**를 따른다(고정 "ko-KR" 은 영어 화면에서도 한국식이었다).
          const loc = currentLocale();
          const when = mins >= 1440
            ? `${d.toLocaleDateString(loc, { month: "numeric", day: "numeric" })} ${d.toLocaleTimeString(loc, { hour: "2-digit", minute: "2-digit" })}`
            : d.toLocaleTimeString(loc, { hour: "2-digit", minute: "2-digit" });
          const dur = mins >= 1440
            ? i18n("sys.cooldown.days", { n: Math.round(mins / 1440) })
            : mins >= 60
              ? i18n("sys.cooldown.hours", { n: Math.round(mins / 60) })
              : i18n("sys.cooldown.mins", { n: mins });
          // 사유별 문구 — 인증 거부를 «사용량 한도» 로 보여주던 것(2026-09-29 지인 설치본). 사유를 모르면 중립으로.
          until = authRejected
            ? i18n("sys.cooldown.auth")
            : p.cooldownReason === "limit"
              ? i18n("sys.cooldown.note", { when, dur })
              : i18n("sys.cooldown.paused", { when, dur });
        }
        renderLocalChat(
          "error",
          i18n("sys.turnFailed", { who, why, until, next }),
          { ts: evTs, key: "turn-failure|" + (tk || "") },
        );
      };

      // 대화 압축 통지 (2026-07-29) — 옛 대화가 요약으로 바뀐 상태 변화를 사용자에게 알린다.
      // 임계 초과 시에만 발생하므로 매 턴 뜨지 않는다. 자기 세션에만(멀티세션 누수 0).
      /**
       * **접힌 양을 아는가** — 압축 완료 문구를 고르는 판정 (2026-09-15).
       *
       * ★claude 는 SDK 가 요약하고 우리는 `PostCompact` 로 결과만 받는데, **몇 턴·몇 자를
       *  접었는지는 안 준다.** 0을 그대로 그리면 화면이 *"0턴을 압축했습니다 (0자 → N자)"*
       *  라는 **거짓**을 말한다(헌법 §1 — 본 것과 안 본 것을 같은 말투로 말하지 마라).
       * ★순수 함수로 둔 이유는 검사가 **실행**해서 판정하기 위해서다. 종전에 이 판정을
       *  인라인으로 뒀더니 검사가 «변수 이름이 소스에 있나» 만 보게 됐고, 그 변수를
       *  선언만 남기고 안 쓰는 변이가 **그대로 통과**했다(2026-09-15 자기 변이에서 적발).
       */
      const hasFoldCounts = (p) =>
        Number(p && p.foldedTurns) > 0 && Number(p && p.foldedChars) > 0;

      /**
       * 압축 완료 문구 **고르기** — 아는 것만 말한다. 반환 `{key, params}`.
       *
       * ★술어만 따로 두면 모자란다 — 자기 변이에서 **술어는 그대로 두고 호출부만**
       *  `true` 로 바꾸는 편집이 검사를 두 번 통과했다. 그래서 «어느 문구를 고르는가»
       *  자체를 한 함수로 만들어 검사가 그 결과를 본다.
       * ★`i18n` 을 여기서 부르지 않는다 — 키와 인자만 돌려주면 검사가 카탈로그 없이
       *  판정을 실행할 수 있다.
       */
      const compactDoneMessage = (p, took) => {
        const to = (Number(p && p.summaryChars) || 0).toLocaleString();
        // 누적 요약만 다시 줄였다(접은 턴 없음, 2026-11-19 #3) — «이전 대화를 요약으로 압축했다» 가 아니라 그 사실대로.
        if (!hasFoldCounts(p) && Number(p && p.recompacted) > 0) {
          return { key: "sys.compact.recompacted", params: { to: (Number(p.recompactedTo) || 0).toLocaleString(), took } };
        }
        // 요약 길이도 모르면(Claude 가 상태 메시지로만 성공을 알림, 2026-12-19 #47) 길이를 말하지 않는다 — «0자» 는 거짓이다.
        if (!hasFoldCounts(p) && typeof (p && p.summaryChars) !== "number") return { key: "sys.compact.doneNoSize", params: { took } };
        if (!hasFoldCounts(p)) return { key: "sys.compact.doneNoCounts", params: { to, took } };
        return {
          key: "sys.compact.done",
          params: {
            turns: Number(p.foldedTurns),
            from: Number(p.foldedChars).toLocaleString(),
            to,
            took,
          },
        };
      };
      // ── 압축 문구 판정 끝 ──

      const renderCompacted = (p, evTs) => {
        const tk = p.threadKey;
        if (isEndpointThread(tk)) return;
        if (!isActiveThread(tk)) return;

        // 경과 — 기다린 시간이 얼마였는지 사후에도 보이게(진단의 1차 수치).
        const ms = Number(p.elapsedMs) || 0;
        const took = ms > 0 ? i18n("sys.compact.took", { sec: (ms / 1000).toFixed(1) }) : "";
        const picked = compactDoneMessage(p, took);
        renderLocalChat("info", i18n(picked.key, picked.params), {
          ts: evTs,
          key: "compacted|" + (tk || "") + "|" + evTs,
        });
      };

      // ★압축 **직전** 표시 (2026-08-10) — 출발점은 "압축이 오래 걸리는데 뭘 하는지
      //  모르겠다" 였다. 종전엔 사후(`llm.compacted`)만 그려서, 정작 기다리는 동안엔
      //  스피너만 돌고 이유가 없었다. 요약은 6~8만 자를 LLM 에 넣는 호출이라 길다.
      //  codex(폴드 직전)·claude(SDK PreCompact 훅) 둘 다 같은 이벤트를 낸다.
      /**
       * 압축 안내에 **경과시간**을 얹는다 (2026-08-25 사용자 요청: "⏳ 16s 이것만 들어가도").
       *
       * ★왜 진행률(%)이 아닌가: 요약은 LLM **한 번 호출**이라 중간 진척이 없다. 아는 건
       *  "무엇을 하는 중인가" 와 "몇 초째" 뿐이다. 가짜 진행률 바는 90%에서 멈춰 서고,
       *  그건 아무것도 안 보여주는 것보다 나쁘다.
       * ★형식은 `util.js` 의 **공용 `fmtElapsed`** 를 쓴다 — 드로어·채널힌트·옵션칩이 이미 쓰는
       *  그 함수다. 표현을 두 벌 만들면 같은 시간이 화면마다 다르게 보인다(오늘 모델 배지에서
       *  겪은 부류). 뱃지 클래스(`dur-badge running`)도 드로어와 **같은 것**을 쓴다.
       */
      /** threadKey → 압축 실패 안내 줄. 반복 실패를 **한 줄로 고쳐 쓰려고** 들고 있다. */
      const compactFailLines = new Map();
      /** threadKey → 이력 제외 안내 줄(`llm.history_trimmed`). 같은 이유로 스레드당 한 줄. */
      const historyTrimLines = new Map();
      /**
       * 스레드당 **한 줄로 고쳐 쓰는** 경고 — 압축 실패·이력 제외가 같은 규칙을 쓴다(2026-11-12, 한 곳).
       * ★**DOM 부착이 아니라 «목록이 갖고 있나» 를 묻는다** (2026-09-15, 아스트라 P2).
       *  가상목록은 화면 밖 노드를 DOM 에서 떼어도 논리 목록엔 유지한다 — 그래서
       *  `isConnected` 로 물으면 스크롤 위치에 따라 **같은 경고가 둘**이 된다.
       */
      const upsertThreadLine = (lines, threadKey, text, keyPrefix, ts) => {
        const failKey = String(threadKey || "");
        const prevLine = lines.get(failKey);
        if (prevLine && vtOwns(prevLine)) {
          const body = prevLine.querySelector(":scope .chat-message");
          if (body) setChatBody(body, text, false);
          const tsEl = prevLine.querySelector(":scope .ts");
          if (tsEl) tsEl.textContent = fmtTime(ts || Date.now());
          return;
        }
        // ★`chatLabel` 에 없는 종류를 지어내면 **라벨에 그 글자가 그대로 찍힌다**
        //  (`chatLabel[kind] || kind`). 같은 계열인 `compaction_stuck` 과 맞춘다.
        const line = renderLocalChat("error", text, { ts, key: keyPrefix + failKey });
        if (line) lines.set(failKey, line);
      };
      /** 이력 제외 안내 문구 — 무엇이 빠졌는지(턴 / 도구 기록만)를 서버가 센 수 그대로 고른다. */
      const historyTrimMessage = (p) => {
        const turns = Number(p.droppedTurns || 0);
        const tools = Number(p.toolsOmittedTurns || 0);
        if (turns > 0 && tools > 0) return i18n("sys.history.trimmedWithTools", { turns, tools });
        if (turns > 0) return i18n("sys.history.trimmed", { turns });
        // 통째로 빠진 턴은 없고 긴 턴·요약의 가운데가 생략됐다. ★도구 기록보다 먼저 — 그 문구는 «대화 글은 실렸다» 고 말한다.
        const clipped = Number(p.clippedTurns || 0);
        if (clipped > 0) return i18n("sys.history.clipped", { clipped });
        if (tools > 0) return i18n("sys.history.toolsOmitted", { tools });
        return "";
      };
      /**
       * 압축 진행 표시 장부 (2026-11-19 GitHub #3) — 키 = 서버의 **기다리는 구간**(`spanId`), 구간 없는 이벤트(Claude·옛 서버)는 대화당 한 칸.
       * ★상태가 먼저고 그리기는 그다음이다 — 종전엔 장부가 DOM 부착에 묶여(`isConnected` 거짓이면 지움), 가상목록 밖으로 나간 줄의 배지를
       *  끝에서 못 걷었고, 이력 로드 창에서 그리기가 미뤄지면 장부에 안 남았다. 그리고 대화당 한 칸이라 백그라운드 압축과 기다리는 요청이
       *  각자 짝을 내면 줄이 겹치고 앞선 끝이 뒤의 표시를 일찍 걷었다.
       * 값: `{ open, tk, el?, startTs }`. 닫힌 구간은 늦게 다시 온 시작(재생)을 막으려 잠시 남긴다(바운드).
       */
      const compactingTimers = new Map();
      const COMPACTING_KEEP = 300;
      const progressKey = (p) => (p && p.spanId ? "span:" + p.spanId : "tk:" + String((p && p.threadKey) || ""));
      const tickCompacting = () => {
        const now = Date.now();
        for (const e of compactingTimers.values()) {
          // 떨어진 노드는 갱신만 건너뛴다(지우지 않는다 — 끝에서 그 노드의 배지를 걷어야 한다).
          if (!e.open || !e.el || !e.el.isConnected) continue;
          const b = e.el.querySelector(":scope .dur-badge.running");
          if (b) b.textContent = "⏳ " + fmtElapsed(now - e.startTs);
        }
      };
      setInterval(tickCompacting, 1000);
      const dropBadge = (e) => {
        const b = e && e.el && e.el.querySelector(":scope .dur-badge.running");
        if (b) b.remove();
      };
      /**
       * 상한은 **닫힌 기록(재생 막기용)부터** 줄인다 — 열린 구간을 버리면 끝이 와도 그 배지를 못 걷는다(구현 검토 R1 ②).
       *  열린 것만 남았는데도 넘치면(끝을 못 받은 구간이 쌓인 경우) 가장 오래된 것의 배지를 걷고 버린다.
       */
      const keepBounded = () => {
        while (compactingTimers.size > COMPACTING_KEEP) {
          let victim;
          for (const [key, e] of compactingTimers) { if (!e.open) { victim = key; break; } }
          if (victim === undefined) {
            victim = compactingTimers.keys().next().value;
            dropBadge(compactingTimers.get(victim));
          }
          compactingTimers.delete(victim);
        }
      };
      /**
       * 압축이 끝났다 = 더는 안 돈다. 표식을 걷는다(끝난 뒤에도 도는 유령 방지). `spanId` 가 있으면 **그 구간만** —
       *  다른 구간·구간 없는 표시는 건드리지 않는다(늦게 온 다른 끝이 지금 기다리는 표시를 일찍 걷지 않게).
       */
      const stopCompactingTick = (p) => {
        const k = progressKey(p);
        const e = compactingTimers.get(k);
        if (p && p.spanId) {
          if (e) { dropBadge(e); e.open = false; e.el = null; }
          else compactingTimers.set(k, { open: false, tk: p.threadKey, el: null, startTs: 0 });
          keepBounded();
          return;
        }
        if (!e) return;
        compactingTimers.delete(k);
        dropBadge(e);
      };

      const renderCompacting = (p, evTs) => {
        const tk = p.threadKey;
        const k = progressKey(p);
        const prev = compactingTimers.get(k);
        let entry;
        if (p.spanId && prev) {
          // 같은 구간 — 닫혔으면 늦게 다시 온 시작(재생)이라 무시, 열렸고 목록에 그 줄이 있으면 새 줄 없음(합류·갱신).
          //  ★열렸는데 목록에 줄이 없으면(그때 다른 대화를 보고 있었거나 탭 이동으로 목록이 바뀜) 지금 그린다(구현 검토 R1 ①) —
          //   «구간이 살아 있다» 와 «화면에 그렸다» 는 수명이 다르다. 가상목록 밖으로 떨어진 줄은 목록이 소유하므로 다시 그리지 않는다.
          if (!prev.open) return;
          if (prev.el && vtOwns(prev.el)) return;
          entry = prev;
        } else {
          // 구간 없는 칸을 새 시작이 덮을 땐 앞 칸의 배지를 걷는다(잔여 방지).
          if (prev) dropBadge(prev);
          entry = { open: true, tk, el: null, startTs: typeof evTs === "number" ? evTs : Date.now() };
          compactingTimers.set(k, entry);
          keepBounded();
        }
        const startTs = entry.startTs;
        if (isEndpointThread(tk)) return;
        if (!isActiveThread(tk)) return;
        const turns = Number(p.pendingTurns) || 0;
        // ★이력 로드 창에서는 **그리기 한 단위**(열림·소유 재확인 → 줄 → 배지 → 장부 연결)를 통째로 미룬다(구현 검토 R2) — `renderLocalChat`
        //  만 미루면 미뤄진 줄이 장부에 안 묶여(`entry.el` 없음) 같은 구간 갱신이 또 그려 줄이 겹치고 배지가 없었다.
        //  미룬 그리기가 여럿 쌓여도 실행 때 다시 재므로(열림·목록 소유) 줄은 하나다.
        //  ★실행 때 다시 묻는 것: 아직 이 칸의 주인인가(끝·덮어쓰기로 지워졌으면 무효) · 지금도 보는 대화인가(보류 중 탭을 바꾸면 다른 대화에
        //   그리지 않는다 — 지연 실패 안내와 같은 규칙, 구현 검토 R3).
        const draw = () => {
          if (!entry.open || compactingTimers.get(k) !== entry || (entry.el && vtOwns(entry.el))) return;
          if (isEndpointThread(tk) || !isActiveThread(tk)) return;
          drawCompacting(entry, p, turns, evTs, tk, startTs);
        };
        if (holdSseEventDuringHistory(evTs, draw)) return;
        draw();
      };
      const drawCompacting = (entry, p, turns, evTs, tk, startTs) => {
        const el = renderLocalChat(
          "info",
          turns > 0
            ? i18n("compact.running", { turns })
            // 서버의 기다리는 구간은 조용히 닫힐 수 있다(취소·양보·기다리기만) — «끝나면 알려드린다» 를 약속하지 않는 문구.
            : p.spanId ? i18n("compact.runningWait") : i18n("compact.runningNoTurns"),
          // key 에 ts 를 넣어 같은 스레드의 다음 압축과 안 겹치게(사후 렌더와 동형).
          { ts: evTs, key: "compacting|" + (tk || "") + "|" + evTs },
        );
        // 중복/보류로 안 그려졌으면(renderLocalChat 이 undefined) 배지도 없다 — 상태는 이미 위에 있다.
        if (!el || !entry.open) return;
        const b = document.createElement("span");
        b.className = "dur-badge running";
        b.textContent = "⏳ " + fmtElapsed(Date.now() - startTs);
        const body = el.querySelector(":scope > .chat-message") || el;
        body.appendChild(b);
        entry.el = el;
      };

      // 전역 토스트는 채팅 밖의 Telegram 장애 대체 안내다. 본문은 저장하지 않는다.
      let seenScheduleNotices = [];
      try {
        const saved = JSON.parse(sessionStorage.getItem("scheduleNotices") || "[]");
        if (Array.isArray(saved)) seenScheduleNotices = saved.slice(-100);
      } catch { /* 저장소 제한 시 페이지 안에서만 중복 방지 */ }
      const scheduleAlerts = document.getElementById("schedule-alerts");
      const rememberScheduleNotice = key => {
        seenScheduleNotices.push(key);
        if (seenScheduleNotices.length > 100) seenScheduleNotices.shift();
        try { sessionStorage.setItem("scheduleNotices", JSON.stringify(seenScheduleNotices)); } catch { /* 메모리만 */ }
      };
      const scheduleNotice = (type, p) => {
        const what = p.label ? `#${p.scheduleId ?? "?"} '${p.label}'` : i18n("sys.sched.fallbackLabel", { id: p.scheduleId ?? "?" });
        if (type === "scheduler.recovered") return { kind: "info", text: i18n("sys.sched.recovered", { what }) };
        const where = p.destChannel ? ` → ${p.destChannel}` : "";
        const why = p.error ? ` (${String(p.error).slice(0, 120)})` : "";
        const isDelivery = p.phase === "dispatch" || p.phase === "dispatch_retry";
        // 자동 재전송이 예약된 실패는 **아직 확정이 아니다** — "유실됐다" 고 단정하지 않고
        // 무엇이 예정돼 있는지 알린다(결과는 복구/최종실패로 다시 알림). 재전송이 꺼져
        // 있거나 이미 재전송까지 실패한 건은 그대로 확정 실패.
        const tail = p.willRetry === true
          ? i18n("sys.deliver.retry")
          : "";
        const verb = p.phase === "dispatch_retry"
          ? i18n("sys.sendFailedFinal")
          : isDelivery
            ? i18n("sys.sendFailed")
            : i18n("sys.runFailed");
        return { kind: p.willRetry === true ? "info" : "error", text: i18n("sys.sched.error", { verb, what, where, why, tail }) };
      };
      const buildScheduleNotice = (type, p, ts) => {
        const notice = scheduleNotice(type, p);
        return buildLocalChat(notice.kind, notice.text, ts);
      };

      const renderEvent = (ev) => {
        // 전송 계층 하트비트(2026-07-26) — EventBus 이벤트가 아니라 SSE liveness 신호.
        // 수신 시각 갱신은 호출자(connectStream)가 이미 했으므로 여기선 **렌더 0**으로 즉시 반환
        // (이벤트 카운트·로그·채팅 어디에도 안 샘).
        if (ev && ev.type === "stream.heartbeat") return;
        // 첨부 메시지의 자리 확정(브리지 — 2026-12-13 순서 `reply.js` `noteMessagePlaced`) — 순서 상태만 고치고 끝(이벤트 수·로그·개요에 안 샘).
        // «현재 세션 컨텍스트» 측정(세션 저장 뒤·무효화) — 리소스만 고치고 끝(`session-context.js` 가 지금 보는 대화·리비전을 대조한다).
        if (ev && ev.type === "session.context") { if (typeof window.offerSessionContext === "function") window.offerSessionContext(ev.payload); return; }
        // 컨텍스트 게이지(요청마다) — 메인 게이지나 그 작업 카드 하나만 고치고 끝.
        if (ev && ev.type === "context.gauge") { offerGauge(ev.payload); return; }
        if (ev && ev.type === "channel.message.placed") { if (typeof noteMessagePlaced === "function" && ev.payload) noteMessagePlaced(ev.payload.threadKey, ev.payload.correlationId); return; }
        if (firstEvent) {
          const logEmpty = document.getElementById("log-empty");
          if (logEmpty) logEmpty.remove();
          firstEvent = false;
        }
        evCount += 1;
        evCountEl.textContent = i18n("sys.eventCount", { n: evCount });
        const navEventCount = document.getElementById("nav-event-count");
        if (navEventCount) navEventCount.textContent = String(evCount);
        if (currentView === "overview") setTimeout(showOverview, 0);
        const ts = fmtTime(ev.ts);
        // 전체 활동뷰 라이브 분기(§4, 별도 경로) — 아래 채팅뷰 if/return 사슬과 완전히 분리된
        // 호출. return 없이 항상 실행되고 나서 기존 로직이 이어진다(채팅뷰 무회귀).
        handleActivityLiveEvent(ev);
        if (ev.type === "llm.auxiliary_usage") {
          const tk = ev.payload && ev.payload.threadKey;
          if (typeof tk === "string" && /^(?:worker|agent):/.test(tk) &&
              typeof window.refreshJobUsageSoon === "function") window.refreshJobUsageSoon();
        }
        // 이 대화의 프로젝트 연결이 바뀌었다(비서 도구·`/project`·다른 화면) — 보고 있는 세션이면 칩을 다시 읽는다.
        if (ev.type === "session.projects.changed") {
          if (ev.payload && ev.payload.threadKey === activeThreadKey && window.refreshSessionProjects) window.refreshSessionProjects();
          return;
        }
        // 커맨드가 생기거나 지워졌다(비서가 register_command 로 만든 직후 📁 메뉴에 바로 보이게).
        if (ev.type === "commands.changed" && window.refreshSessionProjects) window.refreshSessionProjects();
        // 할 일 — 백그라운드 작업 카드의 «📋 지금 · 다음» 한 줄(메인 대화는 도구 카드로 이미 보인다).
        if (ev.type === "todo.update") { if (typeof window.setJobTodos === "function") window.setJobTodos(ev.payload); return; }
        // 턴 시작 «이 모델 · 이 강도» — 채팅 카드와 잡 카드가 turn_done 전에도 같은 값을 보인다(2026-09-30).
        if (ev.type === "llm.turn_meta") {
          const tk = ev.payload && ev.payload.threadKey;
          if (typeof tk === "string") {
            setTurnMeta(tk, ev.payload); handleJobTurnMeta(ev.payload, ev.ts);
            // 턴이 시작됐다(끼워넣기를 받을 수 있다) — 그 대화에서 앞 첨부 메시지를 기다리던 뒤 메시지를 놓는다(2026-12-13 순서 — `reply.js`).
            if (typeof noteTurnStarted === "function") noteTurnStarted(tk);
          }
          return;
        }
        // 중지된 시도 — 잡 종료 이벤트가 그보다 먼저 합계를 실어 보냈고 끝난 잡은 진행 중 목록에 없으므로,
        //  그 잡의 단건에서 «사용량 미확인» 이 붙은 합계를 다시 받는다.
        if (ev.type === "llm.turn_cancelled") {
          const tk = ev.payload && ev.payload.threadKey;
          if (typeof window.refreshJobUsageOf === "function") window.refreshJobUsageOf(tk);
        }
        // 진행 표시 종료(모든 채널) — 턴 종료 신호는 렌더를 막지 않고(return 안 함) 표시만 해제.
        // channel.message.out 이 안 오는 에러 턴까지 확실히 끄기 위한 authoritative 종료.
        if (ev.type === "llm.turn_done" || ev.type === "llm.turn_error") {
          const tk = ev.payload && ev.payload.threadKey;
          // 성공·실패 모두 잡 원장의 관측값/미보고 상태를 다시 받는다.
          if (typeof tk === "string" && /^(?:worker|agent):/.test(tk) &&
              typeof window.refreshJobUsageSoon === "function") window.refreshJobUsageSoon();
          // 비서가 방금 타이머를 걸었거나, 타이머가 막 울리고 지워졌을 수 있다 — 백그라운드 패널의 타이머 줄을 다시 받는다(bg-timers.js, 연달아 와도 한 번).
          if (typeof window.resyncTimers === "function") window.resyncTimers();
          if (ev.type === "llm.turn_done") {
            cancelErrClear(tk); markTurnDone(tk); // 성공 종결 = 즉시.
            setTurnCost(tk, ev.payload || {});    // 턴 비용(토큰) 카드에 고정 — 2026-07-26.
            setTurnEffort(tk, ev.payload || {});  // 실제로 보낸 추론 강도를 모델 옆에 — 2026-09-29.
          }
          // ★값을 붙인 **뒤에** «이 시도는 끝났다» 를 단다 — 앞에 달면 자기 턴의 비용·강도까지 막힌다(그 표시가 끝난 카드를 지킨다).
          markTurnCardDone(tk); // 턴 카드 마지막 스텝 pulse 정지(응답 누락·에러·hang 종료 대비).
          if (ev.type === "llm.turn_error") {
            scheduleErrClear(tk); // 에러 = 폴백 가능 → 유예 클리어(후속 진행 이벤트가 취소).
            renderTurnFailure(ev.payload || {}, ev.ts);
          }
        }
        // 엔드포인트·게이트웨이 = 같은 뷰(외부 호출 기록). kind 로 구분·필터한다.
        if (ev.type === "endpoint.call") { captureEndpointCall({ ...(ev.payload || {}), kind: "endpoint", ts: ev.ts }); return; }
        if (ev.type === "gateway.call") { captureEndpointCall({ ...(ev.payload || {}), kind: "gateway", ts: ev.ts }); return; }
        if (ev.type === "next-requests.changed") { window.nextQueue?.changed(ev.payload); return; }
        if (ev.type === "channel.message.in" || ev.type === "channel.message.out") {
          const tk = ev.payload && ev.payload.threadKey;
          // 엔드포인트 turn(기계 API 호출)은 채팅서 제외 — 방어적(보통 endpoint 는 channel.message
          // 미발생, llm.delta/turn 만; 캡처는 delta 누적 경로가 담당). 진행표시도 스킵.
          if (isEndpointThread(tk)) return;
          // ★새 인바운드 = 그 세션의 이전 제안은 끝났다 — 어느 길로 왔든(입력창·선택지·텔레그램·다른 탭, 합성 완료 보고 포함).
          //  아래 합성·대기 버블 분기가 일찍 return 하므로 **그보다 먼저** 부른다.
          if (ev.type === "channel.message.in" && typeof window.endChatSuggestion === "function") window.endChatSuggestion(tk, ev.ts);
          // ★합성 인바운드(매니저·에이전트 완료 재주입) — **그리지 말고 켜기만** (2026-08-13).
          //  이 턴은 사용자가 친 말이 아니라 메인이 결과를 맥락 입혀 정리하는 구간이다.
          //  버블로 그리면 스캐폴딩이 "나" 로 새고, 안 그리면 종전처럼 화면이 통째로 빈다
          //  (사용자: "딱 빈공간인 느낌"). 둘 다 아니게 — 진행 표시만 켠다.
          //  ★안 본 배지도 안 올린다: 내가 못 본 **답변**이 생긴 게 아니라 일이 시작된 것이다.
          if (ev.type === "channel.message.in" && ev.payload && ev.payload.synthetic) {
            cancelErrClear(tk);
            if (Date.now() - (ev.ts || 0) < 120000) markTurnActive(tk, { reason: ev.payload.reason });
            return;
          }
          // 아웃바운드 첨부(send_file, #2) = 턴 *중간* 산출물 — 최종 답변이 아니므로 턴 종료
          // (markTurnDone)·진행표시 해제를 하지 않는다(최종 text-out 이 마감). dedup 은 고유 ts 라
          // 최종 text-out(같은 role assistant, 다른 ts)과 키 충돌 없음. chat-history 로 이미 그렸으면 스킵.
          if (
            ev.type === "channel.message.out" &&
            ev.payload && ev.payload.attachments && ev.payload.attachments.length
          ) {
            cancelErrClear(tk); // 턴 살아있음(모든 세션) — 워킹표시 유지.
            if (!isActiveThread(tk)) return; // 멀티세션(B계층) — DOM 카드는 active 세션만.
            const akey = msgKey(ev.ts, "assistant");
            if (renderedMsgKeys.has(akey)) return;
            if (vtIsStaleForAppend(ev.ts)) return; // 첨부 out 도 동일 — replay 과거분 append 금지.
            renderedMsgKeys.add(akey);
            renderChannelMessage(ev, ts);
            return;
          }
          // 진행 표시(모든 채널) — 인바운드=턴 시작(텔레그램·CLI 포함), 아웃바운드=턴 종료.
          // ★재연결 replay 방어 — 버퍼가 흘리는 과거 .in 은 phantom 진행표시(짝 turn_done 없음)를
          // 만든다. 최근(2분 이내) .in 만 활성화 → 이미 끝난 옛 턴이 '작업 중'으로 안 뜬다.
          // ★워킹표시(activeTurns)·유예클리어는 모든 세션 무조건 처리(§3.4 — SSE 조기드롭 금지).
          if (ev.type === "channel.message.in") {
            cancelErrClear(tk); // 새 진행 = 유예 클리어 취소.
            if (Date.now() - (ev.ts || 0) < 120000) markTurnActive(tk);
            // 큐 대기 버블 승격 — 이 in echo(=처리 시작=취소 불가 경계, D3)가 대기 중이던 낙관적
            // 버블과 일치하면 새로 안 그리고 배지·✕ 취소 버튼을 떼고 서버 ts 키를 등록(중복 렌더
            // 방지). 매칭은 correlationId(있으면) 우선 → 동일 텍스트 오매칭 해소, 없으면(텔레그램
            // echo 등) 텍스트-매칭 폴백(보존 §6). 낙관적 버블은 active 세션 DOM 에만 있으므로
            // active 일 때만 승격(pendingQueued 는 전환 시 비워짐).
            // ★시작 = 취소 불가 경계 — 그 상관 id 의 선택지 카드 되살림은 이제 쓸 일이 없다(2026-10-28 A2).
            const inCid = ev.payload && !ev.payload.nextRequest && ev.payload.correlationId;
            if (inCid) window.nextQueue?.confirm(tk, inCid, "accepted");
            // ★접수 = 같은 대화에서 그 뒤에 보낸 메시지를 놓아도 된다(2026-12-13 순서 — `reply.js` `enterOrderLane`). 활성 탭 판정보다 먼저.
            if (inCid && typeof noteMessageAccepted === "function") noteMessageAccepted(inCid);
            if (inCid && typeof forgetPromptCardReopener === "function") forgetPromptCardReopener(inCid);
            // ★그 상관 id 의 첨부 미리보기 주소 정리(2026-12-12 대용량 첨부 §2-4 ②) — **활성 탭 판정보다 먼저**(탭을 옮겨 DOM 이 없어도 정리된다).
            //  낙관 버블이 아직 있으면 먼저 카드를 서버 주소(echo 의 rel)로 바꾼 뒤 폐기한다 — 새로고침 없이도 열린다. 멱등.
            if (inCid && typeof releaseSentObjectUrls === "function") {
              const own = pendingQueued.find((p) => p.cid === inCid && p.hasAtt);
              if (own && typeof retargetAttachmentCard === "function") retargetAttachmentCard(own.el, ev.payload && ev.payload.attachments);
              releaseSentObjectUrls(inCid);
            }
            // ★답 큐가 표시 탭과 다른 선택지 답(대화 밖 작업의 질문, 2026-10-28 B4)은 **그 큐 키**의 메아리로 승격한다 — 상관 id 가 정확히 같고
            //  그 버블의 답 큐가 이 키일 때만. 텍스트 폴백은 활성 탭에서만(숨은 스레드의 남의 글을 끌어오지 않게).
            const queueHit = inCid ? pendingQueued.findIndex((p) => p.cid && p.cid === inCid && p.queueKey === tk) : -1;
            if (isActiveThread(tk) || queueHit !== -1) {
              const inText = ev.payload && ev.payload.text;
              let pi = queueHit;
              // 답 큐가 명시된 버블은 위 «상관 id + 그 큐 키» 로만 승격한다 — 활성 탭의 다른 메아리(같은 글을 다른 곳에서 보냄)가 끌어가면
              //  ✕ 가 사라지고 실제 답은 계속 기다린다(GPT 0f P2). 아래 폴백은 답 큐 없는 버블(직접 친 글·평소 카드)만 — 종전 그대로.
              if (pi === -1 && inCid) pi = pendingQueued.findIndex((p) => !p.queueKey && p.cid && p.cid === inCid);
              // 글 폴백은 첨부 없는 버블만 — 첨부만 있는 두 전송은 글이 둘 다 빈 값이라 남의 카드를 승격(주소 교체·폐기)할 수 있다(2026-12-12).
              // 아직 보내지 않은 버블(`local` — 업로드 중·앞 메시지 대기)도 제외 — 다른 곳에서 보낸 같은 글이 그 버블을 끌어가면 이 메시지는 나중에 따로 간다(2026-12-13).
              if (pi === -1 && !inCid && !ev.payload?.nextRequest) pi = pendingQueued.findIndex((p) => !p.queueKey && !p.cid && !p.hasAtt && !p.local && p.text === inText);
              if (pi !== -1) {
                const { el } = pendingQueued.splice(pi, 1)[0];
                el.classList.remove("queued");
                const b = el.querySelector(".queued-badge"); if (b) b.remove();
                const xb = el.querySelector(".queued-cancel"); if (xb) xb.remove();
                el.dataset.ts = String(ev.ts);
                delete el.dataset.clock; // 이제 서버 시계 — 순서 판정에 다시 든다(virtualization vtNewestTs).
                // 입력 전 진행 경계만 닫는다. text 뒤 도구가 다시 연 그룹도 steering
                // 대상이지만, 확정 text로 닫혔거나 입력 뒤 시작한 그룹은 보존한다.
                const card = isActiveThread(tk) ? cardByThread.get(tk) : null;
                const groupTs = card ? vtTsOf(card.group) : null;
                if (card && !card.closedByText && groupTs !== null && groupTs <= ev.ts) interruptOpenTurn(tk);
                vtReposition(el);
                // ★확정 카드의 답글 표시는 **서버 값이 정본**이다 (2026-10-23 출시 후 결함, Codex 발견). 낙관 카드는 보내는 순간의
                //  `{ text, ts }` 만 알아(원문 행 id·완료 턴 id 없음) 같은 시각 메시지가 둘이면 원문을 못 골랐고, 새로고침하면 서버 값으로
                //  다시 그려져 멀쩡했다 — 정하는 곳이 둘(화면·서버)이던 이음매다. 서버가 확인한 값이 있으면 그걸로 바꾸고, 없으면 보낸 순간의 것을 둔다.
                const serverReply = ev.payload && ev.payload.replyTo ? buildReplyRef(ev.payload.replyTo) : null;
                if (serverReply) {
                  const prev = el.querySelector(".reply-ref");
                  const body = el.querySelector(".chat-message");
                  if (prev) prev.replaceWith(serverReply);
                  else if (body && body.parentNode === el) el.insertBefore(serverReply, body);
                }
                renderedMsgKeys.add(msgKey(ev.ts, "user"));
                return;
              }
            }
          } else if (!isStandaloneMessage(ev.payload)) { cancelErrClear(tk); markTurnDone(tk); } // out = 성공 종결(즉시). 독립 출력(실행 결과)은 어떤 턴의 끝도 아니다(2026-12-08).
          // ★안 본 메시지 적재 (2026-08-12) — **활성 세션 가드보다 먼저** 해야 한다.
          //  아래 `!isActiveThread → return` 이 비활성 세션을 여기서 끊으므로, 그 뒤에 두면
          //  정작 세려던 경우(다른 탭에 온 답)에 한 번도 안 불린다. 실제로 그렇게 뒀다가
          //  헤드리스 검증에서 배지가 안 떠서 잡았다 — 가드 위/아래는 의미가 정반대다.
          //  세는 건 비서 답변(out)만: 인바운드는 내가 다른 채널에서 친 말이라 "안 본" 이 아니다.
          // `unread:false` = 보고 기본 생략 턴의 «내부 처리» 통지 — 사용자에게 알릴 것이 아니라 배지를 올리지 않는다(notify-owner-report-contract §3-5).
          if (ev.type === "channel.message.out" && !(ev.payload && ev.payload.unread === false)) bumpUnread(tk);
          // ★멀티세션(B계층) — 채팅 스트림 DOM 은 active 세션만. 비active 는 워킹표시만 갱신하고
          // 스트림 미출력(원본은 chat_log/SSE 보존 = 전환 시 fetch 재빌드, §3.4).
          if (!isActiveThread(tk)) return;
          // dedup — chat-history 로 이미 그린 과거 메시지면(ts|role 일치) 스킵.
          const role = ev.type === "channel.message.out" ? "assistant" : "user";
          const key = msgKey(ev.ts, role, role === "assistant" ? standaloneIdOf(ev.payload) : "");
          const draw = () => {
            if (renderedMsgKeys.has(key)) return;
            // ★재연결 replay 로 온 *과거* 메시지는 바닥에 붙이지 않는다 — 붙이면 옛 메시지가
            //  최신처럼 보인다(vtIsStaleForAppend 주석의 실측 사례). 원본은 chat_log 에 있어
            //  위로 스크롤하거나 새로고침하면 제 순서로 나온다 = 손실 아님.
            if (vtIsStaleForAppend(ev.ts)) {
              console.debug("[sse] stale replay 무시(순서 보호):", role, new Date(ev.ts).toISOString());
              return;
            }
            renderedMsgKeys.add(key);
            renderChannelMessage(ev, ts);
          };
          // ★이력 로드 창이면 보류 (2026-07-28) — 이 창엔 리스트가 비어 있어 위 stale 가드가
          //  꺼진다(빈 리스트 = 비교 기준 없음). 지금 붙이면 뒤이어 prepend 되는 이력 아래에
          //  옛 메시지가 남아 순서가 깨진다. 이력 렌더 후 시간순으로 다시 흘린다(chat-core).
          //  ★미루는 건 `draw` 뿐 — 진행 표시·배지는 위에서 이미 한 번 끝났다(2026-10-09).
          if (holdSseEventDuringHistory(ev.ts, draw)) return;
          draw();
          return;
        }
        if (ev.type === "llm.activity") {
          const ap = ev.payload || {};
          if (ap.ts == null) ap.ts = ev.ts; // 숫자 ts — dedup 키(기능 B)·주석에 사용.
          cancelErrClear(ap.threadKey); // 도구 활동 = 턴 살아있음(폴백 진행) → 유예 클리어 취소.
          // 도구 실행시간(#3) — phase:"end" 는 새 스텝이 아니라 같은 seq 의 시작 스텝에
          // durationMs 를 주석(잡 카드 스텝 · 메인 스트림 라인 양쪽). 여기서 가로채 렌더로 안 감.
          if (ap.phase === "end") { annotateToolDuration(ap); return; }
          // 매니저 활동(threadKey=worker:<jobId>|agent:<jobId>)은 백그라운드 잡 카드 스텝으로 —
          // 모든 세션 무조건 처리(잡 카드=글로벌 드로어, 채팅 스트림 아님). 채팅 누수 차단.
          if (handleWorkerActivity(ap, ts)) return;
          // ★여기부터는 **메인 턴의 활동**이다 — 진행 표시에 "지금 무엇을 하는 중" 을 싣는다
          //  (2026-08-21 사용자 요청: "뭐하는 중인지 구분해서 알 수 있을까"). 위 줄에서 매니저·
          //  에이전트가 걸러졌으므로 백그라운드 잡이 메인 상태로 새지 않는다.
          setTurnPhase(ap.threadKey, ap.kind, ap.label);
          // ★§3.4 마스터 데이터 보존 — 전 스레드 활동 원본을 activityByStep 에 무필터 저장(후속
          // 전체 활동 뷰 인에이블러). 렌더 게이트(B계층)는 아래 activeThreadKey 필터에서만 건다.
          // 재연결 때 재생된 옛 턴의 시작이 같은 번호의 새 시작을 덮지 않게 한다 — 덮으면 뒤이은 옛 끝이 새 단계의 것으로 읽힌다.
          const known = activityByStep.get(stepKey(ap.threadKey || "?", ap.seq));
          if (!(known && known.ts > ap.ts)) activityByStep.set(stepKey(ap.threadKey || "?", ap.seq), ap);
          // 멀티세션(B계층) — 채팅 스트림 DOM(스폰 칩 포함)은 active 세션만. 세션 A 스폰 칩이 B 에
          // 새지 않음(§3.3 교차 누수 0 — 스폰 스텝의 부모 threadKey 가 곧 그 세션이므로 자연 격리).
          if (!isActiveThread(ap.threadKey)) return;
          const draw = () => {
            // ★재연결 replay 순서 보호 (2026-07-28 검수) — dedup(renderedActivityKeys)이
            //  중복은 막지만 **순서**는 안 본다. 이력 페이지에 없던 옛 활동이 replay 로 오면
            //  최신 대화 아래에 도구 스텝이 붙는다(메시지·선택지에서 고친 것과 같은 부류).
            //  진행 중 활동은 항상 최신이라 이 가드에 안 걸린다(라이브 무영향).
            if (vtIsStaleForAppend(ev.ts)) {
              console.debug("[activity] stale replay 무시(순서 보호):", ap.label || ap.kind || "?");
              return;
            }
            renderActivity(ap, ts);
          };
          // ★이력 로드 창 보류 (2026-07-29 검토) — 메시지에만 걸려 있어 활동은 빈 리스트에
          //  그대로 붙었다(05d2f46 이 고친 것과 같은 버그가 이 경로에 남아 있었다).
          //  미루는 건 붙이기뿐 — 단계 표시·유예 취소는 도착 때 한 번(2026-10-09).
          if (holdSseEventDuringHistory(ev.ts, draw)) return;
          draw();
          return;
        }
        if (ev.type === "llm.delta") {
          const dp = ev.payload || {};
          cancelErrClear(dp.threadKey); // 델타 = 응답 스트리밍 중(폴백 진행) → 유예 클리어 취소.
          // 델타는 휘발성(최종 out 은 chat_log 보존) — active 세션만 스트림 렌더.
          if (!isActiveThread(dp.threadKey)) return;
          renderDelta({ ...dp, ts: ev.ts }, ts);
          return;
        }
        if (ev.type === "prompt.options") {
          // 선택지가 특정 세션에 귀속(threadKey 있음)이면 그 탭에서만 렌더. 미지정(레거시)은 active.
          const ptk = ev.payload && ev.payload.threadKey;
          if (ptk && !isActiveThread(ptk)) {
            // ★조용히 버리지 않는다 (2026-07-28) — 사용자에겐 "선택지가 안 뜬다"로만 보이고
            //  원인(다른 탭 소속)이 어디에도 안 남았다. 두 키를 함께 남겨 한 눈에 갈리게.
            console.warn(
              `[prompt-options] 다른 세션 소속이라 렌더 생략 — 이벤트=${ptk} 활성=${activeThreadKey}`,
            );
            return;
          }
          // ★재연결 replay 방어 (2026-07-28) — 이 렌더러엔 dedup 도 순서 가드도 없었다.
          //  replay 창(최근 50건)에 prompt.options 가 들어 있으면 **재연결할 때마다** 같은
          //  선택지가 채팅 바닥에 다시 그려진다("옛 메시지가 마지막에 들어온다" 실사고).
          //  메시지 경로가 이미 쓰는 두 가드를 그대로 적용한다: 같은 이벤트는 한 번만,
          //  그리고 이미 지나간 것은 바닥에 붙이지 않는다.
          //  ★진행 중 질문은 살린다 — 최신이면 stale 이 아니므로 재연결해도 버튼이 남는다.
          const okey = `${ev.ts}|${ptk || ""}`;
          const draw = () => {
            if (renderedPromptOptionKeys.has(okey)) return;
            if (vtIsStaleForAppend(ev.ts)) {
              console.debug("[prompt-options] stale replay 무시(순서 보호):", new Date(ev.ts).toISOString());
              return;
            }
            renderedPromptOptionKeys.add(okey);
            renderPromptOptions(ev.payload || {}, ts, ev.ts);
          };
          if (holdSseEventDuringHistory(ev.ts, draw)) return; // 이력 창 보류(2026-07-29).
          draw();
          return;
        }
        if (ev.type === "session.message") {
          const p = ev.payload || {};
          const draw = () => {
            if (p.threadKey !== activeThreadKey || vtIsStaleForAppend(ev.ts)) return;
            const div = buildHistoryDiv({ kind: ev.type, data: p, threadKey: p.threadKey, ts: ev.ts });
            if (!div) return;
            localChatCount += 1;
            refreshChatEmpty();
            vtAppend(div);
          };
          if (!holdSseEventDuringHistory(ev.ts, draw)) draw();
          return;
        }
        if (ev.type === "scheduler.error" || ev.type === "scheduler.recovered") {
          const p = ev.payload || {};
          const tk = p.threadKey;
          const here = !!tk && tk === activeThreadKey;
          // 탭 이동은 채팅 dedup만 초기화한다. 전역 알림은 같은 브라우저 탭의 SSE 재생까지 한 번.
          const key = scheduleNoticeKey(ev.type, ev.ts, p);
          const fresh = !seenScheduleNotices.includes(key);
          if (fresh && !here) {
            const source = openTabs.find(t => t.threadKey === tk)?.name || tk;
            const notice = scheduleNotice(ev.type, p);
            const card = document.createElement("button");
            card.textContent = (source ? `[${source}] ` : "") + notice.text; // 번호는 문장의 이름 앞에 있다
            card.title = i18n("common.close");
            card.onclick = () => card.remove();
            scheduleAlerts.appendChild(card);
            // 대화 이력이 없는 실패는 이 카드가 유일한 안내다.
            if (tk || ev.type === "scheduler.recovered") setTimeout(() => card.remove(), 15000);
          }
          if (fresh) rememberScheduleNotice(key);
          if (!here) return;
          const draw = () => {
            if (tk !== activeThreadKey || vtIsStaleForAppend(ev.ts)) return;
            const div = buildHistoryDiv({ kind: ev.type, data: p, threadKey: tk, ts: ev.ts });
            if (!div) return;
            localChatCount += 1;
            refreshChatEmpty();
            vtAppend(div);
          };
          if (!holdSseEventDuringHistory(ev.ts, draw)) draw();
          return;
        }
        // ★압축 고착 통지 (2026-07-30) — 발행은 했는데 **핸들러가 없어** 신호가 다시
        //  데몬 로그에만 있었다. "12일간 아무도 안 봤다"를 고친 신호를 또 안 보이게 두면
        //  같은 사고가 반복된다(감사 지적).
        if (ev.type === "llm.compaction_stuck") {
          const p = ev.payload || {};
          // 고착도 «끝» 이다 — 단 서버의 기다리는 구간 안 경보(`spanId`)는 끝이 아니다(끝은 그 구간의 끝 이벤트가, #3).
          if (!p.spanId) stopCompactingTick({ threadKey: p.threadKey });
          if (!isEndpointThread(p.threadKey) && isActiveThread(p.threadKey)) {
            renderLocalChat(
              "error",
              i18n("sys.compactStuck", {
                streak: p.streak || 3,
                chars: Number(p.foldChars || 0).toLocaleString(),
                reason: p.reason || i18n("common.unknown"),
              }),
              { ts: ev.ts, key: "compaction-stuck|" + (p.threadKey || "") },
            );
          }
          return;
        }
        // 다음 메시지 제안 — 고스트 모듈로 넘긴다(그 모듈이 표시 조건을 판단한다).
        if (ev.type === "chat.suggestion") {
          if (typeof window.applyChatSuggestion === "function") {
            window.applyChatSuggestion(ev.payload || {}, ev.ts);
          }
          return;
        }
        if (ev.type === "llm.compacting") {
          renderCompacting(ev.payload || {}, ev.ts);
          return;
        }
        // 서버의 기다리는 구간이 성공도 실패도 아니게 끝났다(취소·양보·폐기·기다리기만, 2026-11-19 #3) — 표시만 걷는다(줄 없음).
        if (ev.type === "llm.compacting_ended") {
          stopCompactingTick(ev.payload || {});
          return;
        }
        if (ev.type === "llm.compacted") {
          stopCompactingTick(ev.payload || {});
          renderCompacted(ev.payload || {}, ev.ts);
          return;
        }
        // ★압축이 **실패로 끝났다** (2026-09-15 사용자 신고). 종전엔 끝 신호가 «성공»
        //  하나뿐이라, 실패하면 «압축 중 ⏳» 이 영영 안 걷혔다 — 사용자는 아직 요약
        //  중인 줄 알았는데 턴은 진작 끝나 답까지 와 있었다.
        // ★키에 `ts` 를 **안 붙인다** — 실패는 임계를 넘은 뒤 매 턴 반복되므로, 붙이면
        //  같은 말이 줄줄이 쌓인다. 스레드당 한 줄로 갱신한다(`compaction_stuck` 이
        //  임계에서 한 번 크게 말하는 것과 역할이 다르다 — 이건 «지금 상태» 다).
        if (ev.type === "llm.compact_failed") {
          const p = ev.payload || {};
          stopCompactingTick(p);
          // ★**이력 로드 창에서는 «고쳐 쓸지» 판정까지 같이 미룬다** (2026-09-15, 레드팀 O5).
          //  `renderLocalChat` 은 그 창에서 자기 자신을 다시 부르도록 미루는데, 그러면
          //  아래 «한 줄로 고쳐 쓰기» 분기를 **건너뛴다** — 창이 열려 있는 동안 실패가
          //  올 때마다 새 줄이 쌓이고 맵도 안 갱신된다. 미루려면 **판정까지 같이** 미뤄야 한다.
          //  ★단 핸들러째(`renderEvent`) 다시 돌리지는 않는다(2026-10-09) — 위 표식 걷기는
          //   상태라 도착 때 한 번이면 되고, 미루는 건 아래 그리기 판정뿐이다.
          // ★문구는 «완료하지 못했다» 까지만 말한다 (2026-11-12) — 실패만으로는 이번 입력에서 무엇이 빠졌는지 모른다.
          //  실제로 빠졌으면 창 안전망이 `llm.history_trimmed` 를 따로 낸다(아래). Claude 실패도 같은 문구다.
          const draw = () => {
            if (isEndpointThread(p.threadKey) || !isActiveThread(p.threadKey)) return;
            // ★**이미 있으면 그 줄을 고쳐 쓴다** (2026-09-15 아스트라 지적). 종전엔 키에
            //  스레드만 넣고 «한 줄로 갱신된다» 고 적었는데, `renderLocalChat` 이 키 뒤에
            //  `ts` 를 붙여 중복을 판정하므로 **매번 새 줄이 쌓였다** — 주석이 코드보다
            //  세게 말한 자리다. 압축 실패는 임계를 넘은 뒤 매 턴 나므로 쌓이면 대화가 묻힌다.
            upsertThreadLine(
              compactFailLines,
              p.threadKey,
              i18n("sys.compact.failed", { reason: p.reason || i18n("common.unknown") }),
              "compact-failed|",
              ev.ts,
            );
          };
          if (holdSseEventDuringHistory(ev.ts, draw)) return;
          draw();
          return;
        }
        // ★이번 요청의 모델 입력에서 이력이 **실제로** 빠졌다 (2026-11-12 요약 실패 인계) — 창 안전망의 판정 그대로.
        //  원문 삭제가 아니다(문구가 구분한다). 압축 상태와 무관하므로 «압축 중» 표식은 건드리지 않는다.
        if (ev.type === "llm.history_trimmed") {
          const p = ev.payload || {};
          const draw = () => {
            if (isEndpointThread(p.threadKey) || !isActiveThread(p.threadKey)) return;
            const text = historyTrimMessage(p);
            if (text === "") return;
            upsertThreadLine(historyTrimLines, p.threadKey, text, "history-trimmed|", ev.ts);
          };
          if (holdSseEventDuringHistory(ev.ts, draw)) return;
          draw();
          return;
        }
        // ★도구 지연 고지 (2026-08-06) — 종전엔 이 이벤트를 **아무도 안 그렸다**. 그래서
        //  도구가 멈춰도 화면엔 "작업 중 · 39분" 만 돌았고 사용자는 느린 건지 멈춘 건지
        //  구분할 수 없었다(외부 설치본 실측). 경고가 로그에만 있으면 없는 것과 같다 —
        //  `llm.compaction_stuck` 때 고친 것과 같은 부류(발행은 했는데 소비처가 없음).
        if (ev.type === "llm.tool_slow") {
          const p = ev.payload || {};
          // ★서브에이전트류는 그리지 않는다 (2026-08-19 사용자 신고: "경고가 너무 자주 떠서
          //  혼란"). 오래 걸리는 게 정상이고(실측 평균 124초·최대 627초), 진행 스텝은
          //  **백그라운드 드로어에 실시간으로** 보인다 — 이 경고가 시키는 "확인해봐" 를
          //  사용자가 이미 다른 수단으로 하고 있다. 텔레그램 푸시는 같은 이유로 이미
          //  빼놨는데(shouldNotifyToolSlow) **화면에만 게이트가 없어** 여기로 새고 있었다.
          //  ★이름은 접두사가 붙어 올 수 있다(mcp__agents__spawn_agent) — 서버 판정과
          //   같은 규칙으로 벗겨서 본다.
          const bareTool = String(p.tool || "").startsWith("mcp__")
            ? String(p.tool).split("__").pop()
            : String(p.tool || "");
          const isSubagent = bareTool === "spawn_agent" || bareTool === "Agent" || bareTool === "Task";
          if (!isSubagent && !isEndpointThread(p.threadKey) && isActiveThread(p.threadKey)) {
            const secs = Math.round((Number(p.ms) || 180000) / 1000);
            renderLocalChat(
              "info",
              i18n("sys.toolSlow", { tool: p.tool || "?", sec: secs }),
              { ts: ev.ts, key: "tool-slow|" + (p.threadKey || "") + "|" + (p.tool || "") },
            );
          }
          return;
        }
        // 매니저 스티어(2026-08-05) — worker.* 접두사지만 **상태 전이가 아니다**(잡은 계속
        // running). 아래 generic 분기로 흘리면 status 없는 payload 가 "running" 으로 해석돼
        // 잡 상태를 건드리므로, 그 앞에서 타임라인 스텝으로 가로챈다.
        if (ev.type === "worker.steered") {
          const p = ev.payload || {};
          if (p.ts == null) p.ts = ev.ts; // 숫자 ts — dedup 키(llm.activity 동형).
          handleWorkerSteered(p, ts);
          return;
        }
        // 작업자 알림(2026-10-25 `notify_owner`) — 이것도 상태 전이가 아니다. 범용 분기로 흘리면 status 없는 payload 가
        //  잡 상태를 덮으므로 스티어와 같은 자리에서 먼저 가로채 작업의 접이식 상세로만 보낸다.
        if (ev.type === "worker.notice") {
          if (typeof window.setJobNotice === "function") window.setJobNotice(ev.payload || {});
          return;
        }
        // ★서브에이전트가 도구를 한 번도 안 쓰고 끝났다 — 품질 신호(생애주기 아님).
        //  실측(2026-08-07): 파일을 읽으라 시켰는데 5초/도구 0회로 값을 지어냈다. 정상 건은
        //  9~30회 쓴다. 단정하지 않고 **보고 있는 세션에만** 한 줄 남긴다(사람이 결과를
        //  의심해야만 알던 것을 표면으로).
        if (ev.type === "llm.agent_no_tools") {
          const p = ev.payload || {};
          if (isActiveThread(p.threadKey)) {
            // ★이벤트 시각과 잡 키를 싣는다 (2026-10-09 적대 검토) — 안 실으면 `Date.now()` 가
            //  찍혀 재연결·새로고침 replay 마다 같은 통지가 «방금» 으로 바닥에 다시 붙었다.
            renderLocalChat(
              "info",
              i18n("sys.agentNoTools", { name: p.agentName || "agent", chars: p.resultChars ?? "?" }),
              { ts: ev.ts, key: "agent-no-tools|" + (p.jobId || "") },
            );
          }
          return;
        }
        if (typeof ev.type === "string" && ev.type.indexOf("worker.") === 0) {
          // ★**순서를 먼저 묻는다** (2026-08-28, 증분 5b) — `resource-store` 가
          //  `event.revision === local.revision + 1` 인지 판정한다. `ignore` 는 replay·중복
          //  이고(종전엔 sticky 단조가 뒤에서 막던 것), `resnapshot` 은 놓친 구간이라
          //  스토어가 스냅샷을 다시 받는다(종전엔 재연결 대조가 하던 것).
          // ★게이트가 없으면(구버전 화면) `apply` 로 떨어져 **현행 그대로** 돈다.
          const decision =
            typeof window.gateWorkerEvent === "function"
              ? window.gateWorkerEvent(ev.payload || {})
              : "apply";
          if (decision !== "apply") return;
          handleWorkerEvent(ev.payload || {}, ts);
          return;
        }
        // 백그라운드 셸 관측 레인(ADR 2026-07-17 §1) — worker.* 라우팅과 동형. handleShellEvent
        // (view-shells.js) 가 shell.started/shell.exited 를 registry 갱신+뷰 리렌더로 처리.
        if (typeof ev.type === "string" && ev.type.indexOf("shell.") === 0) {
          handleShellEvent(ev.type, ev.payload || {}, ts);
          return;
        }
        const div = document.createElement("div");
        div.className = "ev " + typeClass(ev.type);
        div.dataset.type = (ev.type || "").toLowerCase();
        applyFilter(div);
        const head = document.createElement("div");
        const tsEl = document.createElement("span");
        tsEl.className = "ts"; tsEl.textContent = ts;
        const tyEl = document.createElement("span");
        tyEl.className = "type"; tyEl.textContent = ev.type;
        head.appendChild(tsEl); head.appendChild(tyEl);
        div.appendChild(head);
        const pre = document.createElement("pre");
        pre.textContent = JSON.stringify(ev.payload, null, 2);
        div.appendChild(pre);
        // 일반 이벤트(알 수 없는 유형)는 채팅선 숨김·로그 패널(데드)용 → vtItems 오염 방지 위해
        // 숨은 log-sink 에 넣고 소량 상한만 유지(#ev-filter 는 logSink.children 를 순회).
        logSink.insertBefore(div, logSink.firstChild);
        while (logSink.children.length > LOG_SINK_MAX) logSink.removeChild(logSink.lastChild);
      };

      /**
       * 로컬 채팅 줄(통지·오류·안내) 렌더.
       *
       * ★opts.ts 를 주면 **replay 방어**가 켜진다 (2026-07-28). 이벤트에서 온 통지는 반드시
       *  주라 — 안 주면 `Date.now()` 가 찍혀 **옛 통지가 방금 온 새 경고처럼** 바닥에 붙고,
       *  재연결마다 반복된다(스케줄 실패·턴 오류가 매번 다시 뜨던 실사고). 사용자가 직접
       *  만든 줄(전송 실패·안내 등 로컬 발생)은 언제나 지금이므로 안 줘도 된다.
       *  가드는 채팅 메시지와 동일: 같은 이벤트는 한 번만, 지나간 것은 바닥에 안 붙인다.
       */
      const renderLocalChat = (kind, text, opts) => {
        const evTs =
          opts && typeof opts.ts === "number" && Number.isFinite(opts.ts) ? opts.ts : null;
        if (evTs !== null) {
          // 이력 로드 창이면 통지도 보류한다(2026-07-29 검토) — 빈 리스트에선 아래 stale
          // 가드가 꺼지므로 옛 경고가 "방금 온 것" 처럼 붙는다. 이력 렌더 후 다시 흘린다.
          if (holdSseEventDuringHistory(evTs, () => renderLocalChat(kind, text, opts))) return;
          const nkey = `${(opts && opts.key) || kind}|${evTs}`;
          if (renderedNoticeKeys.has(nkey)) return; // replay 중복.
          if (vtIsStaleForAppend(evTs)) {
            console.debug("[notice] stale replay 무시(순서 보호):", nkey);
            return;
          }
          renderedNoticeKeys.add(nkey);
        }
        const logEmpty = document.getElementById("log-empty");
        if (logEmpty && firstEvent) {
          // 대화 탭의 빈 상태는 유지하고, 로그 placeholder만 정리합니다.
          logEmpty.remove();
          firstEvent = false;
        }
        localChatCount += 1;
        refreshChatEmpty();
        if (currentView === "overview") setTimeout(showOverview, 0);
        const div = buildLocalChat(kind, text, evTs);
        vtAppend(div);
        return div;
      };
      const buildLocalChat = (kind, text, evTs) => {
        const now = evTs !== null ? evTs : Date.now(); // 통지는 **발생 시각**으로 표기.
        const div = document.createElement("div");
        div.className = "ev local";
        div.dataset.ts = String(now); // 날짜 구분선 경계 판정용.
        // 이벤트 시각이 없으면 브라우저 시계다 — 서버 ts 와 섞어 순서를 판정하지 않는다(vtNewestTs).
        if (evTs === null) div.dataset.clock = "local";
        const head = document.createElement("div");
        const tsEl = document.createElement("span");
        tsEl.className = "ts";
        tsEl.textContent = fmtTime(now);
        const tyEl = document.createElement("span");
        tyEl.className = "type";
        const chatLabel = { user: i18n("common.sender.me"), reply: assistantName, error: i18n("common.error"), info: i18n("sys.notice") };
        tyEl.textContent = chatLabel[kind] || kind;
        head.appendChild(tsEl); head.appendChild(tyEl);
        div.appendChild(head);
        const msg = document.createElement("div");
        msg.className = "chat-message";
        // 봇 답변(reply)만 마크다운, 사용자/오류는 평문(SSE 권위본과 일관).
        setChatBody(msg, text, kind === "reply");
        div.appendChild(msg);
        // ★엘리먼트를 돌려준다 — 호출부가 여기에 경과시간 표식을 달 수 있게(압축 등).
        //  종전엔 아무것도 안 돌려줘서 "붙인 뒤 찾아오기" 가 필요했다.
        return div;
      };
