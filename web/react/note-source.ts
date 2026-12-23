// Textarea offsets use LF even when the file contains CRLF or mixed line endings.
// Splice only the changed range so untouched line endings survive repeated edits.
export function noteSource(text: string, path: string) {
  const header = text.match(/^# ([^\r\n]+)((?:\r\n|\r(?!\n)|\n){0,2})/);
  const title = header?.[1] ?? path.split('/').at(-1)!.replace(/\.md$/i, '');
  const newline = text.match(/\r\n?|\n/)?.[0] ?? '\n';
  let raw = text.slice(header?.[0].length ?? 0);
  let body = raw.replace(/\r\n?/g, '\n');

  function offset(index: number) {
    let rawIndex = index;
    for (let i = 0; i < rawIndex; i++) {
      if (raw[i] === '\r' && raw[i + 1] === '\n') { rawIndex++; i++; }
    }
    return rawIndex;
  }

  return {
    title, body,
    hasTitle: (value: string) => !!header || value !== title,
    edit(value: string, next: string) {
      if (next !== body) {
        if (newline === '\n' && !raw.includes('\r')) raw = next;
        else {
          let from = 0, end = body.length, nextEnd = next.length;
          while (from < end && body[from] === next[from]) from++;
          while (end > from && nextEnd > from && body[end - 1] === next[nextEnd - 1]) { end--; nextEnd--; }
          raw = raw.slice(0, offset(from)) + next.slice(from, nextEnd).replaceAll('\n', newline) + raw.slice(offset(end));
        }
        body = next;
      }
      if (!header && value === title) return raw;
      const separator = header?.[2] || (raw ? newline.repeat(2) : '');
      return '# ' + (value || '无标题') + separator + raw;
    },
  };
}
