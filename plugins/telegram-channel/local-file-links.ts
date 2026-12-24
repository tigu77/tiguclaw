/**
 * 로컬 경로를 가리키는 마크다운 링크를 «이름 (`경로`)» 로 푼다(2026-12-24, 파일 메뉴 설계 §14).
 *  대시보드 대화의 비서는 파일을 `[이름](</전체 경로>)` 로 적는데, 그 답이 📤 로 텔레그램에도 가면 텔레그램은 웹 주소가 아닌 링크를 버려
 *  경로가 사라지고, 괄호가 든 경로는 글자까지 깨진다. 텔레그램에서는 누를 수 없으니 글로 남긴다. 코드 안의 글과 웹 링크는 그대로다.
 */
/** 코드(울타리·한 줄) 또는 링크. 이름 안의 대괄호는 두 겹까지 — `[공지] 안내.pdf`·`[[...slug]].tsx` 같은 파일 이름. 이름 길이를 묶어 어떤 글에서도 걸리는 시간이 글 길이에 비례한다. */
const CODE_OR_LINK = /(`{3,})[\s\S]*?(?:\1|$)|`[^`\n]*`|(?<![!\\])\[((?:\\.|`[^`\n]*`|\[(?:\\.|\[(?:\\.|[^[\]\n`\\])*\]|[^[\]\n`\\])*\]|[^[\]\n`\\]){1,300})\]\((?:<([^<>\n]+)>|([^()\s<>]+))\)/g;
const LOCAL_PATH = /^(?:\/(?!\/)|[A-Za-z]:[\\/])[^`]*$/;

export const spellOutLocalFileLinks = (markdown: string): string =>
  markdown.replace(CODE_OR_LINK, (whole: string, _fence?: string, name?: string, bracketed?: string, bare?: string) => {
    const target = bracketed ?? bare;
    if (name === undefined || target === undefined || !LOCAL_PATH.test(target)) return whole;
    const shown = name.replace(/\\([[\]()])/g, "$1");
    return shown.replace(/`/g, "") === target ? `\`${target}\`` : `${shown} (\`${target}\`)`;
  });
