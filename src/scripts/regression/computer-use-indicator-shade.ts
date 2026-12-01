/**
 * 회귀: **중지 단추 바깥 그림자** (2026-11-30, 정태님 «단추에 그림자 두는건 좋고 … 글자색은 그냥 두는게» —
 *  기록 `docs/decisions/2026-11-30-computer-use-yield-to-human.md` §20).
 *
 * 판정(실제 화면·창·입력 0):
 *  - 맥 조각(`SHADE_JS`)을 **화면 밖 비트맵**에 그리면: 캡슐 바깥 고리 j 의 알파 = `shadeAlphaAt(j)`(검정) · 고리 밖·캡슐 안은 투명 ·
 *    흰 배경에서 단추 바깥은 그림자만큼 어두워지고 **단추 안 픽셀은 그림자 없을 때와 같다**(단추 색 그대로) · 같은 레이어에 다시 깔아도 겹 수 그대로.
 *  - 맥 도우미 원문: 그림자는 클릭 통과 창(`panel` 기본 — `setIgnoresMouseEvents(false)` 는 단추 창 하나뿐)·단추 창보다 먼저 앞으로(단추가 위) ·
 *    단추가 옮겨질 때(비킴)·폭이 바뀔 때(대기 문구)마다 따라감 · 단추 자리 보고(`pillRect`)·단추 창 크기·글자(흰 굵은 글씨) 그대로 · 실패는 그림자만 · 빈 연습 기동.
 *  - Windows 도우미 원문(실행 0 — 인계): 같은 `SHADE` 값·식 · 그림자 창은 `Kind.Shade`(클릭 통과 · 색 키 없음 · 픽셀 알파) · 단추 창 바로 아래로 ·
 *    단추를 옮기는 세 자리 모두 뒤따름 · 단추를 내리면 그림자도 내림 · 실패는 그림자만(Fail 없음) · 빈 연습 표본이 같은 픽셀 함수를 지남 · 단추 영역·글자 그대로.
 *  ★Windows 픽셀 값 자체는 `computer-use-windows-executor-runs` W(vii)(Windows 기계에서 컴파일된 도우미의 표본)가 본다.
 */
import { execFile } from "node:child_process";
import { assert, assertIsolated, loadPluginModule, skip, type Assertion, type RegressionCheck } from "./_framework.js";

interface IndicatorModule { SHADE: { width: number; alpha: number; falloff: number }; shadeAlphaAt: (d: number) => number }
interface MacModule { PILL_JS: string; SHADE_JS: string; INDICATOR_SCRIPT: string }
interface WinModule { INDICATOR_CS: string }

const jxa = (src: string, env: Record<string, string> = {}): Promise<{ err: string | null; so: string }> =>
  new Promise((resolve) =>
    execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", src], { timeout: 8000, env: { ...process.env, TIGUCLAW_DRY: "1", ...env } }, (e, so) =>
      resolve({ err: e === null ? null : String(e).slice(0, 160), so: String(so) })),
  );

export const check: RegressionCheck = {
  name: "computer-use-indicator-shade",
  guards:
    "흰 화면에서 중지 단추 경계가 안 보이던 것 — 그리고 그림자를 넣으며 단추의 클릭 영역이 넓어지거나(둘레 클릭 가로채기), 그림자가 단추를 덮거나, " +
    "단추 색·글자가 바뀌거나, 단추가 옮겨질 때 그림자가 옛 자리에 남거나, 그림자 실패가 단추·중지를 끌어내리는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = [];
    const ind = await loadPluginModule<IndicatorModule>("../../../plugins/computer-use/src/indicator.ts");
    const mac = await loadPluginModule<MacModule>("../../../plugins/computer-use/src/mac.ts");
    const win = await loadPluginModule<WinModule>("../../../plugins/computer-use/src/win.ts");
    const { SHADE } = ind;

    // ── S1 식 ─────────────────────────────────────────────────────────────
    out.push(assert(
      "S1 그림자 식: 가장자리(0) = alpha · 바깥으로 갈수록 옅어짐 · width 부터 0 · 음수 0 · 옅다(최대 0.3 미만)",
      ind.shadeAlphaAt(0) === SHADE.alpha && ind.shadeAlphaAt(1) < ind.shadeAlphaAt(0) && ind.shadeAlphaAt(SHADE.width - 1) > 0 &&
        ind.shadeAlphaAt(SHADE.width) === 0 && ind.shadeAlphaAt(-1) === 0 && SHADE.alpha < 0.3,
      SHADE,
    ));

    // ── S2 맥 조각 — 화면 밖 렌더 ───────────────────────────────────────────
    if (process.platform !== "darwin") {
      out.push(skip("S2 맥 그림자 조각(화면 밖 렌더링)", `platform=${process.platform} — osascript 는 macOS 것이다`));
    } else {
      const w = 136, h = 26, W = SHADE.width;
      const probe = [
        "ObjC.import('Foundation'); ObjC.import('AppKit'); ObjC.import('QuartzCore'); ObjC.import('CoreGraphics');",
        mac.PILL_JS,
        mac.SHADE_JS,
        "function bmp(L, BW, BH){ var rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, BW, BH, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0); var g = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep); L.renderInContext(g.CGContext); g.flushGraphics; return rep; }",
        "function px(rep, x, y){ var c = rep.colorAtXY(x, y); return [Number(c.redComponent), Number(c.greenComponent), Number(c.blueComponent), Number(c.alphaComponent)]; }",
        `var w = ${String(w)}, h = ${String(h)}, SW = w + 2 * SHADE_W, SH = h + 2 * SHADE_W, mid = Math.floor(SH / 2);`,
        // 그림자만 — 같은 레이어에 두 번 깔아 겹 수가 늘지 않는지도 본다(대기 문구 폭이 바뀔 때 다시 깐다).
        "var S = $.CALayer.layer; S.setFrame($.NSMakeRect(0, 0, SW, SH)); shadeInto(S, w, h); shadeInto(S, w, h); var n = Number(S.sublayers.count); var sr = bmp(S, SW, SH);",
        "var rings = []; for (var j = 0; j < SHADE_W; j++) { rings.push(px(sr, SHADE_W - 1 - j, mid)); }",
        "var inside = px(sr, Math.floor(SW / 2), mid); var corner = px(sr, 0, 0);",
        // 왼쪽 반원의 45° 방향, 가장자리에서 2.5pt 바깥 — 캡슐이면 고리 2 근처(알파 > 0), 직사각형 모서리면 상자 안쪽이라 0(독립 검토 R1-4).
        "var r = h / 2, dd = (r + 2.5) / Math.SQRT2; var diag = [px(sr, Math.floor(SHADE_W + r - dd), Math.floor(mid - dd)), px(sr, Math.floor(SHADE_W + r - dd), Math.floor(mid + dd))];",
        // 흰 배경 + 그림자 + 단추(제품 `pillInto`) 를 그림자 있이/없이 — 단추 안 픽셀 같음 · 단추 바로 바깥은 어두워짐.
        "var WHITE = $.CGColorCreateSRGB(1, 1, 1, 1);",
        "function scene(withShade){ var R = $.CALayer.layer; R.setFrame($.NSMakeRect(0, 0, SW, SH)); R.setBackgroundColor(WHITE); if (withShade) { var Q = $.CALayer.layer; Q.setFrame($.NSMakeRect(0, 0, SW, SH)); shadeInto(Q, w, h); R.addSublayer(Q); } var P = $.CALayer.layer; P.setFrame($.NSMakeRect(SHADE_W, SHADE_W, w, h)); pillInto(P, h); R.addSublayer(P); return bmp(R, SW, SH); }",
        "var a = scene(true), b = scene(false);",
        "JSON.stringify({n: n, rings: rings, inside: inside, corner: corner, diag: diag, pillWith: px(a, Math.floor(SW / 2), mid), pillWithout: px(b, Math.floor(SW / 2), mid), edgeWith: px(a, SHADE_W - 1, mid), edgeWithout: px(b, SHADE_W - 1, mid)});",
      ].join("\n");
      const r = await jxa(probe);
      type P = number[];
      const v = ((): { n: number; rings: P[]; inside: P; corner: P; diag: P[]; pillWith: P; pillWithout: P; edgeWith: P; edgeWithout: P } | null => { try { return JSON.parse(r.so); } catch { return null; } })();
      const ringBad = v === null ? ["no-output"] : v.rings.flatMap((c, j) => {
        const want = ind.shadeAlphaAt(j);
        return Math.abs((c[3] ?? -1) - want) <= 0.02 && (c[3] === 0 || ((c[0] ?? 1) < 0.02 && (c[1] ?? 1) < 0.02 && (c[2] ?? 1) < 0.02)) ? [] : [{ j, got: c, want }];
      });
      out.push(assert(
        "★S2 맥 `SHADE_JS` 를 화면 밖에 그리면: 캡슐 바깥 고리 j 의 알파 = shadeAlphaAt(j)±0.02(검정) · 캡슐 안·고리 밖 투명 · 둥근 끝 대각선도 고리 안(직사각형이 아니다) · 다시 깔아도 고리 수 = SHADE.width",
        r.err === null && v !== null && ringBad.length === 0 && (v.inside[3] ?? 1) === 0 && (v.corner[3] ?? 1) < 0.01 && v.n === W &&
          v.diag.length === 2 && v.diag.every((c) => (c[3] ?? 0) >= ind.shadeAlphaAt(4) && (c[3] ?? 1) <= ind.shadeAlphaAt(0) + 0.02),
        { err: r.err, ringBad, v },
      ));
      const same = (x: P | undefined, y: P | undefined): boolean => x !== undefined && y !== undefined && x.length === 4 && x.every((c, i) => Math.abs(c - (y[i] ?? -9)) < 0.002);
      out.push(assert(
        "★S2 흰 배경 위 단추: 그림자가 있어도 **단추 안 픽셀은 그대로**(단추 색 유지) · 단추 바로 바깥은 그림자만큼 어두워진다(경계가 보인다)",
        v !== null && same(v.pillWith, v.pillWithout) && (v.edgeWithout[0] ?? 0) > 0.99 && (v.edgeWith[0] ?? 1) < 0.85 && (v.edgeWith[0] ?? 0) > 0.6,
        v && { pillWith: v.pillWith, pillWithout: v.pillWithout, edgeWith: v.edgeWith, edgeWithout: v.edgeWithout },
      ));

      // ── S2b 실패 주입 — 조각 적재는 아무것도 부르지 않고 · 그리기 예외는 부른 쪽으로 가며 · 트랜잭션은 짝이 맞는다(독립 검토 R1-1·R1-2) ──
      const inject = [
        "ObjC.import('Foundation'); ObjC.import('AppKit'); ObjC.import('QuartzCore'); ObjC.import('CoreGraphics');",
        // 트랜잭션 깊이를 세는 대리(실제 것에 넘긴다) · 색 생성을 일부러 실패시킨다
        "var RT = $.CATransaction, depth = 0; $.CATransaction = { get begin(){ depth++; RT.begin; return undefined; }, get commit(){ depth--; RT.commit; return undefined; }, setDisableActions: function(v){ RT.setDisableActions(v); } };",
        "var realColor = $.CGColorCreateSRGB; $.CGColorCreateSRGB = function(){ throw new Error('color-injected'); };",
        "var loaded = true; try { eval(" + JSON.stringify(mac.SHADE_JS) + "); } catch (e) { loaded = false; }",
        "var colorThrew = false; try { var A = $.CALayer.layer; shadeInto(A, 40, 20); } catch (e) { colorThrew = /color-injected/.test(String(e)); }",
        "var depthAfterColor = depth; $.CGColorCreateSRGB = realColor;",
        // 레이어 변경 도중 예외 — 트랜잭션이 열린 채 남지 않아야 한다
        "var bad = { setSublayers: function(){ throw new Error('layer-injected'); }, addSublayer: function(){} };",
        "var layerThrew = false; try { shadeInto(bad, 40, 20); } catch (e) { layerThrew = /layer-injected/.test(String(e)); }",
        "var depthAfterLayer = depth;",
        "var B = $.CALayer.layer; shadeInto(B, 40, 20); var okCount = Number(B.sublayers.count);",
        "JSON.stringify({loaded: loaded, colorThrew: colorThrew, depthAfterColor: depthAfterColor, layerThrew: layerThrew, depthAfterLayer: depthAfterLayer, depthEnd: depth, okCount: okCount});",
      ].join("\n");
      const ij = await jxa(inject);
      const iv = ((): Record<string, unknown> | null => { try { return JSON.parse(ij.so) as Record<string, unknown>; } catch { return null; } })();
      out.push(assert(
        "★S2b 맥 그림자 실패 주입: 조각을 싣기만 해서는 색을 만들지 않는다(색 생성 실패에도 적재 성공 — 단추 준비로 간다) · 색·레이어 예외는 `shadeInto` 를 부른 쪽으로 · 트랜잭션은 매번 닫힌다(깊이 0) · 그 뒤 정상 호출은 고리를 다 깐다",
        ij.err === null && iv !== null && iv["loaded"] === true && iv["colorThrew"] === true && iv["depthAfterColor"] === 0 &&
          iv["layerThrew"] === true && iv["depthAfterLayer"] === 0 && iv["depthEnd"] === 0 && iv["okCount"] === W,
        { err: ij.err, iv },
      ));

      // ── S3 맥 도우미 원문 + 빈 연습 ──────────────────────────────────────
      const s = mac.INDICATOR_SCRIPT;
      const at = (t: string): number => s.indexOf(t);
      const iShadeFront = at("  try { shade = panel(main.origin.x, TOPY, lw, lh); placeShade(); shade.orderFrontRegardless; keep.push(shade); } catch (e) { shade = null; }");
      const dry = await jxa(s);
      const wiring = {
        // 조각이 쓰기 전에 실린다 · 단추 조각 뒤(같은 블록)
        loaded: at(mac.SHADE_JS) > at(mac.PILL_JS) && at(mac.SHADE_JS) < iShadeFront,
        // 그림자 창은 `panel()` 기본(클릭 통과)이고, 클릭을 받게 하는 줄은 단추 창 하나뿐
        clickThrough: s.split("setIgnoresMouseEvents(false)").length === 2 && s.includes("  tag.setIgnoresMouseEvents(false);") &&
          s.includes("    p.setIgnoresMouseEvents(true); p.setLevel(1000); p.setHidesOnDeactivate(false);") && !/shade\.setIgnoresMouseEvents/.test(s),
        // 그림자를 먼저 앞으로 → 단추 창이 그 위
        belowPill: iShadeFront > 0 && iShadeFront < at("  tag.orderFrontRegardless; keep.push(tag);"),
        // 단추 사각형 + 사방 SHADE_W · 크기가 바뀔 때만 고리를 새로 · 실패는 삼킴(단추 그대로)
        follows: s.includes("shade.setFrameDisplay($.NSMakeRect(f.origin.x - SHADE_W, f.origin.y - SHADE_W, f.size.width + 2 * SHADE_W, f.size.height + 2 * SHADE_W), true);") &&
          // 크기는 그린 **뒤에** 기록 · 실패하면 그림자 창을 내리고 다시 쓰지 않는다(옛 자리·일부 고리가 남지 않게)
          s.includes("if (sz !== shadeSize) { shadeInto(shade.contentView.layer, f.size.width, f.size.height); shadeSize = sz; } } catch (e) { try { shade.orderOut($()); } catch (e2) {} shade = null; } }") &&
          s.includes("function placeShade(){ if (!shade) { return; } try { var f = tag.frame;"),
        // 단추를 옮기는 두 자리(대기 문구 폭 · 비킴 위↔아래) 모두 뒤따른다
        onMove: s.includes("stopView.setFrame($.NSMakeRect(0, 0, nw, lh)); placeShade(); }") &&
          s.includes("tag.setFrameOrigin($.NSMakePoint(tag.frame.origin.x, atTop ? TOPY : BOTY)); placeShade(); }") &&
          s.split("tag.setFrame").length - 1 === s.split("placeShade(); }").length - 1,
        // 단추 자리 보고·단추 창 크기·글자는 그대로
        pillKept: s.includes("  function pillRect(){ var f = tag.frame; return {x: f.origin.x, y: main.origin.y + main.size.height - (f.origin.y + f.size.height), w: f.size.width, h: f.size.height}; }") &&
          s.includes("  var tag = panel(main.origin.x + (main.size.width - lw) / 2, TOPY, lw, lh);") &&
          s.includes("label.setTextColor($.NSColor.whiteColor); label.setFont($.NSFont.boldSystemFontOfSize(13));"),
        // 회색 NSColor 의 CGColor 를 넘기지 않는다(SIGKILL 실측) — 그림자 색은 CGColorCreateSRGB
        noGrayNSColor: mac.SHADE_JS.includes("$.CGColorCreateSRGB(0, 0, 0, ") && !/NSColor/.test(mac.SHADE_JS),
        dry: dry.err === null && /"ready":1/.test(dry.so),
      };
      out.push(assert(
        "★S3 맥 도우미: 그림자 = 클릭 통과 창(클릭 받는 창은 단추 하나) · 단추 창보다 먼저 앞으로 · 단추 사각형+사방 폭 · 옮김·폭 변경마다 뒤따름 · 단추 자리 보고·크기·흰 글자 그대로 · 회색 NSColor 미사용 · 빈 연습 기동",
        Object.values(wiring).every(Boolean),
        { wiring, dry },
      ));
    }

    // ── S4 Windows 도우미 원문(실행 0 — 인계) ───────────────────────────────
    {
      const code = win.INDICATOR_CS.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");
      const fn = (head: string): string => { const i = code.indexOf(head); const j = code.indexOf("\n  }\n", i); return i < 0 || j < 0 ? "" : code.slice(i, j); };
      const place = fn("static void PlaceShade(Form tag, double k) {");
      const pix = fn("static int ShadePixel(double d, double k) {");
      const pixels = fn("static int[] ShadePixels(int w, int h, double k, int band) {");
      const probe = fn("static string ShadeProbe() {");
      const pillJson = fn("static string PillJson(Form tag, ref bool shown) {");
      const w = {
        sameValues: code.includes(`const double SHADE_W = ${String(SHADE.width)}, SHADE_A = ${String(SHADE.alpha)}, SHADE_P = ${String(SHADE.falloff)};`),
        formula: pix.includes("double t = d < 0 ? 0 : Math.Floor(d / k);") && pix.includes("if (t >= SHADE_W) return 0;") &&
          pix.includes("double a = SHADE_A * Math.Pow(1 - t / SHADE_W, SHADE_P);") && pix.includes("return (int)Math.Round(a * 255) << 24;") &&
          code.includes("static int ShadeBand(double k) { return (int)Math.Ceiling(SHADE_W * k); }"),
        // 캡슐 = Overlay.Capsule 과 같은 지름(짧은 변) · 픽셀 가운데에서 가운데 선분까지 − 반지름
        capsule: pixels.includes("double r = Math.Min(w, h) / 2.0;") &&
          pixels.includes("double dx = cx - Math.Min(Math.Max(cx, r), w - r), dy = cy - Math.Min(Math.Max(cy, r), h - r);") &&
          pixels.includes("px[y * W + x] = ShadePixel(Math.Sqrt(dx * dx + dy * dy) - r, k);"),
        // 클릭 통과(Label 만 WS_EX_TRANSPARENT 없음) · 색 키 없이 픽셀 알파 · 그림자에 클릭 처리 없음
        clickThrough: /if \(kind != Kind\.Label\) cp\.ExStyle \|= 0x00000020;/.test(code) && code.includes("public enum Kind { Glow, Label, Halo, Shade }") &&
          /if \(kind != Kind\.Glow && kind != Kind\.Shade\) \{\s*BackColor = kind == Kind\.Label \? tint : Key;/.test(code) &&
          code.includes("if (kind == Kind.Label && Clicked != null) Clicked();") && !/Shade\.Clicked/.test(code),
        // 단추 창의 실제 사각형 + 사방 band · 픽셀로 자리·크기를 한 번에 · 단추 창 **바로 아래**로(활성화 없이)
        placed: place.includes("if (!GetWindowRect(tag.Handle, out wr)) throw") &&
          place.includes("Shade.SetPixels(new Rectangle(wr.Left - band, wr.Top - band, w + 2 * band, h + 2 * band), ShadePixels(w, h, k, band));") &&
          // 단추 아래 순서를 **먼저** 확보하고(실패 = false → 그림자만 내림) 픽셀은 그 뒤에
          place.includes("if (!SetWindowPos(Shade.Handle, tag.Handle, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)) throw new InvalidOperationException(\"SetWindowPos\");") &&
          place.indexOf("SetWindowPos(Shade.Handle, tag.Handle") < place.indexOf("Shade.SetPixels(") &&
          place.includes("} catch (Exception) { HideShade(); }") && !place.includes("Fail("),
        // 단추를 띄운 뒤 · 폭이 바뀐 뒤 · 옮긴 뒤 — 세 자리 모두 뒤따름(단추를 HWND_TOPMOST 로 옮기면 단추가 맨 위)
        follows: code.split("PlaceShade(tag, shadeK);").length - 1 === 3 &&
          /tag\.Region = Overlay\.Capsule\(nw, lh\);\s*tag\.Invalidate\(\);\s*PlaceShade\(tag, shadeK\);/.test(code) &&
          /if \(!SetWindowPos\(tag\.Handle, HWND_TOPMOST, pillX, y, 0, 0, SWP_NOSIZE \| SWP_NOACTIVATE\)\) atTop = !atTop;\s*PlaceShade\(tag, shadeK\);/.test(code) &&
          code.indexOf("PlaceShade(tag, shadeK);") > code.indexOf("tag.Show();") && code.indexOf("PlaceShade(tag, shadeK);") < code.indexOf('Emit("{\\"ready\\":1,\\"pill\\":"'),
        // 생성 실패도 그림자만(Fail 없음) · 단추를 내리면 그림자도 내림 · 단추 자리 보고는 단추 창 그대로
        failLocal: code.includes('try { shadeK = ScaleOf(pb); Shade = new Overlay(new Rectangle(pillX, topY, lw, lh), Overlay.Kind.Shade, Color.Empty, ""); Shade.Show(); } catch (Exception) { HideShade(); }'),
        hideWithPill: pillJson.includes("if (shown) { tag.Hide(); shown = false; HideShade(); }") && pillJson.includes("if (shown && GetWindowRect(tag.Handle, out wr)) return"),
        // 빈 연습 표본 = 같은 픽셀 함수(창 0)
        probe: probe.includes("int band = ShadeBand(ks[i]);") && probe.includes("int[] px = ShadePixels(w, h, ks[i], band);") &&
          code.includes('Emit("{\\"ready\\":1,\\"dry\\":1,\\"glow\\":" + GlowProbe() + ",\\"shade\\":" + ShadeProbe() + "}"); return 0;'),
        // 단추 영역·글자 그대로
        pillKept: code.includes("if (kind == Kind.Label) Region = Capsule(bounds.Width, bounds.Height);") && code.includes("Color.White, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter"),
        noInterp: !/\$"/.test(code),
      };
      out.push(assert(
        "★S4 Windows 도우미(원문): 같은 SHADE 값·식 · 캡슐 = 단추 영역과 같은 모양 · 그림자 창은 클릭 통과·픽셀 알파·클릭 처리 없음 · 단추 창 사각형+사방 폭으로 단추 바로 아래 · 띄움·폭 변경·옮김 세 자리 뒤따름 · 실패는 그림자만 · 단추 내리면 같이 내림 · 빈 연습 표본이 같은 함수 · 단추 영역·흰 글자 그대로",
        Object.values(w).every(Boolean),
        w,
      ));
    }
    return out;
  },
};

export default check;
