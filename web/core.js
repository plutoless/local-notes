export function titleOf(text,path){return text.match(/^# (.+)$/m)?.[1] || path.split('/').pop().replace(/\.md$/i,'');}
function closesFence(line, fence) {
  const end = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  return end && end[1][0] === fence[0] && end[1].length >= fence.length;
}
export function nextCodeFence(fence, line) {
  if (fence) return closesFence(line, fence) ? '' : fence;
  return line.match(/^\s*(`{3,}|~{3,})/)?.[1] || '';
}
export function tasksOf(text) {
  let fence = '';
  return text.split(/\r\n?|\n/).flatMap((line, index) => {
    fence = nextCodeFence(fence, line);
    if (fence) return [];
    const m = line.match(/^(\s*[-*+] \[)([ xX])(\] )(.+?)(\r?)$/);
    return m ? [{line:index, done:m[2].toLowerCase()==='x', text:m[4]}] : [];
  });
}
export function toggleTask(text, index, done) {
  if (!tasksOf(text).some(task => task.line === index)) throw Error('待办位置已改变，请刷新');
  // Capturing the separators preserves every original line ending on writeback.
  const parts = text.split(/(\r\n?|\n)/);
  parts[index * 2] = parts[index * 2].replace(/^(\s*[-*+] \[)[ xX](\])/, (_, a, b) => a + (done ? 'x' : ' ') + b);
  return parts.join('');
}
export function withTitle(text,title){return /^# .+$/m.test(text)?text.replace(/^# .+$/m,()=>`# ${title}`):`# ${title}\n\n${text}`;}
export function safePath(path){return !path.startsWith('/') && !path.includes('\\') && path.split('/').every(p=>p && p!=='.' && p!=='..' && !p.startsWith('.') && !['credentials','localnotesdata'].includes(p.toLowerCase())) && /\.md$/i.test(path);}
export const escapeHTML=s=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function attachmentPrefix(path) {
  if (!safePath(path)) throw Error('无效的笔记路径。');
  return '../'.repeat(path.split('/').length - 1) + 'Attachments/';
}

export function attachmentFile(path, link) {
  if (!path || !safePath(path)) return null;
  const prefix = attachmentPrefix(path);
  const file = link.slice(prefix.length);
  return link.startsWith(prefix) && /^[a-f0-9]{64}\.[a-z0-9]{2,5}$/.test(file) ? file : null;
}

// Inline content is escaped before creating the small supported markup set.
function inlineMarkdown(text, notePath, attachments, depth = 0) {
  if (depth > 4) return escapeHTML(text);
  const tokens = /(`+)([\s\S]*?)\1|!?\[((?:\\.|[^\]\\\n])+)\]\(([^\s)]+)\)|\*\*(.+?)\*\*|(?<!\\)\[\[([^\]\n]+)\]\]|\\([\\[\]*`])|\*(?![\s*])(.+?)(?<![\s\\])\*/g;
  let html = '', end = 0;
  for (const match of text.matchAll(tokens)) {
    html += escapeHTML(text.slice(end, match.index));
    if (match[7]) html += escapeHTML(match[7]);
    else if (match[8]) html += `<em>${inlineMarkdown(match[8], notePath, attachments, depth + 1)}</em>`;
    else if (match[6]) {
      const [target, ...alias] = match[6].split('|');
      html += `<button type="button" class="wiki-link" data-wiki-target="${escapeHTML(target.trim())}" aria-label="打开本地笔记：${escapeHTML(alias.join('|') || target)}">${escapeHTML(alias.join('|') || target)}</button>`;
    } else if (match[1]) html += `<code>${escapeHTML(match[2])}</code>`;
    else if (match[3]) {
      const url = match[4];
      const file = attachmentFile(notePath, url);
      const rawLabel = match[3].replace(/\\([\\[\]*`])/g, '$1');
      const label = escapeHTML(rawLabel);
      if (file) {
        const image = match[0].startsWith('!') ? ' data-image' : '';
        const button = `<button type="button" class="note-attachment" data-attachment="${file}"${image} aria-label="打开附件：${label}">${label}</button>`;
        attachments.buttons?.push(button);
        attachments.targets?.push({file, label:rawLabel, image:Boolean(image)});
        html += button;
      } else html += (match[0].startsWith('!') ? '!' : '') + (/^(https?:\/\/|mailto:)/i.test(url)
        ? `<a href="${escapeHTML(url)}" rel="noreferrer noopener">${label}</a>` : escapeHTML(match[0].replace(/^!/, '')));
    } else html += `<strong>${inlineMarkdown(match[5], notePath, attachments, depth + 1)}</strong>`;
    end = match.index + match[0].length;
  }
  return html + escapeHTML(text.slice(end));
}

// Pipes inside escaped text or matched code spans are cell content.
function tableCells(line) {
  const cells = []; let cell = '', separators = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && i + 1 < line.length) { cell += line[i + 1] === '|' ? '|' : line.slice(i, i + 2); i++; continue; }
    if (line.slice(i, i + 2) === '[[') {
      const close = line.indexOf(']]', i + 2);
      if (close >= 0) { cell += line.slice(i, close + 2); i = close + 1; continue; }
    }
    if (line[i] === '`') {
      const run = line.slice(i).match(/^`+/)[0], close = line.indexOf(run, i + run.length);
      if (close >= 0) { cell += line.slice(i, close + run.length); i = close + run.length - 1; continue; }
    }
    if (line[i] === '|') { cells.push(cell.trim()); cell = ''; separators++; } else cell += line[i];
  }
  cells.push(cell.trim());
  if (!separators) return null;
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells;
}

// Preview and publication must follow the reader, including its literal spans.
export function markdownAttachments(text, notePath) {
  /** @type {{file:string, label:string, image:boolean}[]} */
  const targets = [];
  if (text.includes('Attachments/')) renderMarkdown(text, {notePath, targets});
  return targets;
}

export function renderMarkdown(text, {readOnly = false, sourceLines = false, notePath = '', attachments, targets} = {}) {
  const inline = line => inlineMarkdown(line, notePath, {buttons:attachments, targets});
  let list = '';
  const closeList = () => { const end = list ? `</${list}>` : ''; list = ''; return end; };
  const lines = text.split(/\r\n?|\n/), html = [];
  const push = (value, line) => html.push(sourceLines ? value.replace(/<(h[1-6]|p|li|label|blockquote|pre|div)(?=[ >])/, `<$1 data-source-line="${line}"`) : value);
  const tasks = new Map(tasksOf(text).map(task => [task.line, task]));
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index], marker = nextCodeFence('', line);
    if (marker) {
      const start = index, code = [];
      while (++index < lines.length) {
        if (closesFence(lines[index], marker)) break;
        code.push(escapeHTML(lines[index]));
      }
      if (index < lines.length && code.length) code.push('');
      push(closeList() + '<pre><code>' + code.join('\n') + '</code></pre>', start);
      continue;
    }
    const header = tableCells(line), delimiter = tableCells(lines[index + 1] || '');
    if (header?.length && delimiter?.length === header.length && delimiter.every(cell => /^:?-{3,}:?$/.test(cell))) {
      const tableStart = index;
      let table = closeList() + '<div class="markdown-table" tabindex="0" role="region" aria-label="表格"><table><thead><tr>';
      table += header.map(cell => `<th scope="col">${inline(cell)}</th>`).join('') + '</tr></thead><tbody>';
      index++;
      while (index + 1 < lines.length) {
        const row = tableCells(lines[index + 1]);
        if (!row || /^\s*(?:`{3,}|~{3,}|#{1,6}\s|[-*+]\s|\d+\.\s|>\s)/.test(lines[index + 1])) break;
        index++;
        table += `<tr${sourceLines ? ` data-source-line="${index}"` : ''}>` + header.map((_, i) => `<td>${inline(row[i] || '')}</td>`).join('') + '</tr>';
      }
      push(table + '</tbody></table></div>', tableStart); continue;
    }
    const task = tasks.get(index);
    if (task) { push(closeList() + `<label class="checkline"><input type="checkbox" aria-label="${escapeHTML(task.text)}" data-line="${index}" ${task.done ? 'checked' : ''} ${readOnly ? 'disabled' : ''}><span>${inline(task.text)}</span></label>`, index); continue; }
    const value = inline(line);
    const item = value.match(/^\s*(?:[-*+] |(\d+)\. )(.*)$/);
    if (item) { const type = item[1] ? 'ol' : 'ul'; const start = list === type ? '' : closeList() + (type === 'ol' ? `<ol start="${Number(item[1])}">` : '<ul>'); list = type; push(start + `<li>${item[2]}</li>`, index); continue; }
    const end = closeList(), heading = value.match(/^(#{1,6}) (.*)$/);
    if (heading) push(end + `<h${heading[1].length}>${heading[2]}</h${heading[1].length}>`, index);
    else if (value.startsWith('&gt; ')) push(end + `<blockquote>${value.slice(5)}</blockquote>`, index);
    else push(end + (value ? `<p>${value}</p>` : ''), index);
  }
  return html.join('\n') + closeList();
}

// Match only enumerated, guarded Markdown paths; never guess a moved basename.
export function resolveWikiTarget(target, source, paths) {
  if (!target || /[\\\x00-\x1f:#?%]/.test(target) || target.startsWith('/')) throw Error('链接路径不受支持，请返回原文检查链接。');
  function normalize(path) {
    const parts = [];
    for (const part of path.split('/')) {
      if (part === '.' || part === '') continue;
      if (part === '..') { if (!parts.length) return null; parts.pop(); }
      else parts.push(part);
    }
    const result = parts.join('/');
    return safePath(/\.md$/i.test(result) ? result : result + '.md') ? result : null;
  }
  const directory = source.includes('/') ? source.slice(0, source.lastIndexOf('/') + 1) : '';
  const candidates = [normalize(directory + target), ...(/^\.\.?\//.test(target) ? [] : [normalize(target)])];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const matches = paths.filter(path => safePath(path) && (/\.md$/i.test(candidate) ? path === candidate : path.replace(/\.md$/i, '') === candidate));
    if (matches.length > 1) throw Error('链接目标不明确，请在原文中使用完整路径。');
    if (matches.length === 1) return matches[0];
  }
  throw Error('链接目标不可用或已移动。原文已保留，请返回或修正链接后重试。');
}
