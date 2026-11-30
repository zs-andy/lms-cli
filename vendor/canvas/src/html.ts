/**
 * Lightweight HTML → plain text conversion for Canvas rich-content fields
 * (syllabus bodies, assignment descriptions, announcements, pages).
 */
const ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&mdash;": "—",
  "&ndash;": "–",
  "&hellip;": "…",
  "&rsquo;": "'",
  "&lsquo;": "'",
  "&rdquo;": '"',
  "&ldquo;": '"',
};

/**
 * Trim quoted reply chains from Canvas conversation messages. Canvas relays
 * replies sent by email, so each message often carries the entire prior thread
 * below an Outlook-style separator line.
 */
export function trimQuotedReply(body: string | null | undefined, maxLen = 2000): string {
  if (!body) return "";
  let text = body;

  const separators = [
    /\n_{10,}\s*\n/, // Outlook: a run of underscores
    /\n-{5,}\s*Original Message\s*-{5,}/i,
    /\nOn .{10,80} wrote:\s*\n/, // Gmail-style attribution
  ];
  for (const sep of separators) {
    const m = text.match(sep);
    if (m && m.index !== undefined && m.index > 40) {
      text = text.slice(0, m.index) + "\n[quoted thread trimmed]";
      break;
    }
  }

  text = text.replace(/\n{3,}/g, "\n\n").trim();
  return text.length > maxLen ? text.slice(0, maxLen) + "\n… [truncated]" : text;
}

function stripElementBlock(input: string, tagName: string): string {
  const open = `<${tagName}`;
  const close = `</${tagName}`;
  let out = input;
  for (;;) {
    const lower = out.toLowerCase();
    let start = lower.indexOf(open);
    while (start !== -1) {
      const next = lower[start + open.length];
      if (!next || /[\s/>]/.test(next)) break;
      start = lower.indexOf(open, start + open.length);
    }
    if (start === -1) return out;
    const openEnd = out.indexOf(">", start + open.length);
    if (openEnd === -1) return out.slice(0, start);
    let closeStart = lower.indexOf(close, openEnd + 1);
    while (closeStart !== -1) {
      const next = lower[closeStart + close.length];
      if (!next || /[\s>]/.test(next)) break;
      closeStart = lower.indexOf(close, closeStart + close.length);
    }
    if (closeStart === -1) return out.slice(0, start);
    const closeEnd = out.indexOf(">", closeStart + close.length);
    out = closeEnd === -1 ? out.slice(0, start) : out.slice(0, start) + out.slice(closeEnd + 1);
  }
}

export function stripMarkupTags(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const lt = input.indexOf("<", i);
    if (lt === -1) {
      out += input.slice(i);
      break;
    }
    const gt = input.indexOf(">", lt + 1);
    if (gt === -1) {
      out += input.slice(i);
      break;
    }
    if (gt === lt + 1) {
      out += input.slice(i, gt + 1);
      i = gt + 1;
      continue;
    }
    out += input.slice(i, lt);
    i = gt + 1;
  }
  return out;
}

export function htmlToText(html: string | null | undefined, maxLen = 6000): string {
  if (!html) return "";

  let text = stripElementBlock(stripElementBlock(html, "script"), "style")
    // Keep link targets: <a href="url">text</a> → text (url)
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => {
      const label = stripMarkupTags(inner).trim();
      if (!label) return href;
      return href.startsWith("http") && label !== href ? `${label} (${href})` : label;
    })
    // Structural tags → line breaks / bullets.
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|tr|table|ul|ol|blockquote)>/gi, "\n\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/t[dh]>/gi, "  ");
  // Strip all remaining tags.
  text = stripMarkupTags(text);

  for (const [entity, char] of Object.entries(ENTITIES)) {
    text = text.split(entity).join(char);
  }
  // Numeric entities.
  text = text.replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)));

  text = text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  if (text.length > maxLen) {
    text = text.slice(0, maxLen) + "\n… [truncated]";
  }
  return text;
}
