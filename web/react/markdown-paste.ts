import {nextCodeFence} from '../core.js';

// Only absolute web destinations survive conversion. Escape Markdown delimiters
// without double-encoding percent escapes, query strings or fragments.
function destination(raw: string) {
  if (!/^https?:\/\//i.test(raw) || /[\s\\\u0000-\u001f\u007f]/.test(raw)) return '';
  try {
    const url = new URL(raw);
    if (!url.hostname || url.username || url.password) return '';
    return raw.replace(/[()<>"]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  } catch { return ''; }
}

function literal(text: string) {
  return text.replace(/[\\[\]*`]/g, '\\$&');
}

function codeBlock(text: string) {
  const longest = Array.from(text.matchAll(/`+/g), match => match[0].length)
    .reduce((max, length) => Math.max(max, length), 2);
  const fence = '`'.repeat(longest + 1);
  return fence + '\n' + text + (text.endsWith('\n') ? '' : '\n') + fence;
}

// A template has an inert owner document. Never attach clipboard nodes to a
// document or use resolved URLs, computed styles or attributes as markup.
function fromHTML(html: string, plain: string) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const content = template.content;
  for (const node of content.querySelectorAll('script, style, template, noscript, iframe, object, embed, svg, math, [hidden]')) node.remove();
  const pre = content.querySelector('pre');
  if (pre && plain && pre.textContent?.trim() === content.textContent?.trim()) {
    return codeBlock(plain);
  }
  let formatted = false;
  function children(parent: Node): string {
    let result = '', afterBlock = false;
    for (const node of parent.childNodes) {
      const block = node instanceof Element && /^(h[1-6]|ul|ol|p|div|section|article|blockquote|pre|tr)$/.test(node.localName);
      const part = convert(node);
      if (!part || (afterBlock && !part.trim())) continue;
      if (block || afterBlock) result = result.trimEnd() + (result.trim() ? '\n\n' : '');
      result += part;
      afterBlock = block;
    }
    return result;
  }
  function convert(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) return literal(node.textContent!.replace(/[\t\n\r ]+/g, ' '));
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const element = node as HTMLElement;
    const tag = element.localName;
    if (tag === 'br') return '\n';
    if (tag === 'img') return literal(element.getAttribute('alt') || '');
    if (tag === 'pre' || (tag === 'code' && element.textContent?.includes('\n'))) {
      formatted = true;
      for (const br of element.querySelectorAll('br')) br.replaceWith('\n');
      return codeBlock(element.textContent || '');
    }
    if (tag === 'ul' || tag === 'ol') {
      let index = Number.parseInt(element.getAttribute('start') || '1', 10);
      if (!Number.isSafeInteger(index) || index < 0) index = 1;
      const rows = Array.from(element.children).filter(item => item.localName === 'li')
        .map(item => (tag === 'ol' ? index++ + '. ' : '- ') + children(item).trim());
      if (rows.length) formatted = true;
      return rows.join('\n');
    }
    if (tag === 'a') {
      const url = destination(element.getAttribute('href') || '');
      if (!url) return children(element);
      formatted = true;
      return '[' + literal(element.textContent || url) + '](' + url + ')';
    }
    let value = children(element);
    if (!value) return '';
    if (/^h[1-6]$/.test(tag)) {
      formatted = true;
      return '#'.repeat(Number(tag[1])) + ' ' + value.trim();
    }
    if (tag === 'code' && !/[`\n]/.test(element.textContent || '')) {
      formatted = true;
      return '`' + element.textContent + '`';
    }
    const weight = element.style?.fontWeight;
    const bold = tag === 'strong' || tag === 'b' || weight === 'bold' || Number(weight) >= 600;
    const italic = tag === 'em' || tag === 'i' || element.style?.fontStyle === 'italic';
    if ((bold || italic) && value.trim()) {
      formatted = true;
      const marker = bold ? '**' : '*';
      value = value.replace(/^(\s*)([\s\S]*?)(\s*)$/, (_, before, text, after) => before + marker + text + marker + after);
    }
    if (tag === 'td' || tag === 'th') return value + '\t';
    return value;
  }
  const result = children(content).trim();
  return formatted || !plain ? result : '';
}

export function pastedMarkdown(plain: string, html = '') {
  plain = plain.replace(/\r\n?/g, '\n');
  const rich = html && fromHTML(html, plain);
  if (rich) return rich;
  const url = destination(plain);
  return url ? '[' + literal(plain) + '](' + url + ')' : plain;
}

export function bindMarkdownPaste(container: HTMLElement, composing: (event: ClipboardEvent) => boolean) {
  container.addEventListener('paste', event => {
    const field = event.target, data = event.clipboardData;
    if (event.defaultPrevented || !data || data.files.length || !(field instanceof HTMLTextAreaElement)
        || !field.matches('#body, #capture-body') || field.readOnly || field.disabled || field.closest('[inert]')) return;
    if (composing(event)) { event.preventDefault(); return; }
    const plain = data.getData('text/plain');
    // Inside a fenced example even a standalone URL is literal code.
    const prefix = field.value.slice(0, field.selectionStart);
    if (plain && /(?:```|~~~)/.test(prefix) && prefix.split('\n').reduce(nextCodeFence, '')) return;
    const uri = data.getData('text/uri-list').split(/\r?\n/).find(line => destination(line));
    let markdown = pastedMarkdown(plain || uri || '', data.getData('text/html'));
    // Leave unchanged text to the native editor, including its undo history.
    if (!markdown || markdown === plain) return;
    if (/^(?:#{1,6} |\d+\. |- |`{3,})/.test(markdown)) {
      if (prefix && !prefix.endsWith('\n')) markdown = '\n' + markdown;
      const suffix = field.value.slice(field.selectionEnd);
      if (suffix && !suffix.startsWith('\n')) markdown += '\n';
    }
    event.preventDefault();
    field.setRangeText(markdown, field.selectionStart, field.selectionEnd, 'end');
    field.dispatchEvent(new Event('input', {bubbles:true}));
  });
}
