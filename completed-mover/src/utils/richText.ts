import MarkdownIt = require('markdown-it');

const renderer = new MarkdownIt({ breaks: true });
const comparable = (text: string) => text.replace(/\s+/g, ' ').trim();

export function verifiedRichTextRemoval(before: string, after: string, capturedText: string): string | undefined {
  if (before === after) return undefined;

  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }

  // TinyMCE saves each emptied paragraph as &nbsp;. Reject other insertions,
  // including unrelated edits that may have been saved at the same time.
  const replacement = after.slice(start, afterEnd);
  if (!/^(?:\s|&nbsp;)*$/.test(replacement)) return undefined;

  const removed = before.slice(start, beforeEnd);
  const template = document.createElement('template');
  template.innerHTML = renderer.render(removed);
  return comparable(template.content.textContent ?? '') === comparable(capturedText) ? removed : undefined;
}
