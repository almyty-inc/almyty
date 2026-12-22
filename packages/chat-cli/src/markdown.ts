/**
 * Inline markdown, read into styled spans for the terminal.
 *
 * Agents answer in markdown, and an answer printed raw shows its syntax:
 * `*Source: the refund policy*` arrived with its asterisks, `[docs](url)`
 * as brackets. This reads the inline part (bold, italic, code, strikethrough,
 * links) into spans a renderer styles, and leaves block structure (headings,
 * lists, code fences) to the line renderer in components.tsx.
 *
 * Deliberately small and forgiving: a marker with no partner is text, so a
 * stray asterisk in "2 * 3" is printed as typed, and nothing here can throw
 * on what a model writes.
 */

export interface Span {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
  /** The address of a link; the span's text is its label. */
  href?: string;
}

interface Style {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
}

/** A delimiter that opens only before a non-space and closes only after one, as CommonMark has it. */
function closes(text: string, from: number, marker: string): number {
  let at = text.indexOf(marker, from);
  while (at !== -1) {
    const before = text[at - 1];
    if (at > from && before !== ' ' && before !== '\t') return at;
    at = text.indexOf(marker, at + 1);
  }
  return -1;
}

/** Whether `_` at `i` sits inside a word (snake_case), where it is not emphasis. */
function intraword(text: string, i: number, length: number): boolean {
  const before = text[i - 1];
  const after = text[i + length];
  return /[A-Za-z0-9]/.test(before ?? '') && /[A-Za-z0-9]/.test(after ?? '');
}

function push(out: Span[], text: string, style: Style, extra: Partial<Span> = {}): void {
  if (!text) return;
  const span: Span = { text, ...style, ...extra };
  for (const key of Object.keys(span) as Array<keyof Span>) {
    if (span[key] === undefined || span[key] === false) delete span[key];
  }
  const last = out[out.length - 1];
  const same =
    last &&
    !last.code && !span.code && !last.href && !span.href &&
    !!last.bold === !!span.bold && !!last.italic === !!span.italic && !!last.strike === !!span.strike;
  if (same) last.text += text;
  else out.push(span);
}

function parse(text: string, style: Style, out: Span[]): void {
  let plain = '';
  const flush = () => {
    push(out, plain, style);
    plain = '';
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    // A backslash makes the next marker literal.
    if (ch === '\\' && i + 1 < text.length && /[\\`*_~[\]()]/.test(text[i + 1])) {
      plain += text[i + 1];
      i += 2;
      continue;
    }

    // `code`: taken verbatim, nothing inside is markdown.
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        push(out, text.slice(i + 1, end), style, { code: true });
        i = end + 1;
        continue;
      }
    }

    // [label](address)
    if (ch === '[') {
      const close = text.indexOf(']', i + 1);
      if (close > i + 1 && text[close + 1] === '(') {
        const end = text.indexOf(')', close + 2);
        if (end > close + 2) {
          flush();
          const href = text.slice(close + 2, end).trim();
          const label: Span[] = [];
          parse(text.slice(i + 1, close), style, label);
          for (const span of label) out.push({ ...span, href });
          i = end + 1;
          continue;
        }
      }
    }

    // **bold**, __bold__, ~~strike~~
    const pair = text.slice(i, i + 2);
    if ((pair === '**' || pair === '__' || pair === '~~') && text[i + 2] && text[i + 2] !== ' ') {
      if (!(pair === '__' && intraword(text, i, 2))) {
        const end = closes(text, i + 2, pair);
        if (end !== -1) {
          flush();
          const inner = pair === '~~' ? { ...style, strike: true } : { ...style, bold: true };
          parse(text.slice(i + 2, end), inner, out);
          i = end + 2;
          continue;
        }
      }
    }

    // *italic*, _italic_
    if ((ch === '*' || ch === '_') && text[i + 1] && text[i + 1] !== ' ' && text[i + 1] !== ch) {
      if (!(ch === '_' && intraword(text, i, 1))) {
        let end = closes(text, i + 1, ch);
        // Skip a closing marker that is really half of a bold pair.
        while (end !== -1 && text[end + 1] === ch) end = closes(text, end + 2, ch);
        if (end !== -1 && !(ch === '_' && intraword(text, end, 1))) {
          flush();
          parse(text.slice(i + 1, end), { ...style, italic: true }, out);
          i = end + 1;
          continue;
        }
      }
    }

    plain += ch;
    i += 1;
  }
  flush();
}

/** One line of inline markdown as styled spans. */
export function parseInline(text: string): Span[] {
  const out: Span[] = [];
  parse(text, {}, out);
  return out;
}

/** What a terminal shows for a link: its label, then the address when that adds anything. */
export function linkSuffix(span: Span): string {
  if (!span.href) return '';
  return span.href === span.text ? '' : ` (${span.href})`;
}

/** The text of a line with its markdown removed, for places that cannot style. */
export function plainInline(text: string): string {
  return parseInline(text)
    .map((span) => span.text + linkSuffix(span))
    .join('');
}
