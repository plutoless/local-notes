export type BodyInput = {inputType?: string; start?: number; end?: number; caret?: number};
type SourceEdit = {start: number; before: string; after: string; line: number; removed: string[]; added: string[]};

function range(body: string, next: string, input: BodyInput) {
  const delta = next.length - body.length;
  let {start, end} = input;
  if (start !== undefined && end !== undefined) {
    if (start === end && delta < 0) {
      if (input.inputType?.endsWith('Backward')) start += delta;
      else end -= delta;
    }
    if (start >= 0 && end <= body.length && end + delta >= start &&
        body.slice(0, start) === next.slice(0, start) && body.slice(end) === next.slice(end + delta)) {
      // A replacement can repeat part of its selection verbatim. Trim only
      // inside the known range so identical neighboring breaks stay untouched.
      while (start < end && start < end + delta && body[start] === next[start]) start++;
      while (end > start && end + delta > start && body[end - 1] === next[end + delta - 1]) end--;
      return {start, end, nextEnd: end + delta};
    }
  }
  // Programmatic insertions can dispatch input without beforeinput. Prefer the
  // resulting caret when identical text occurs on both sides of the change.
  const limit = (input.caret ?? next.length) - Math.max(delta, 0);
  start = 0;
  while (start < limit && body[start] === next[start]) start++;
  end = body.length;
  while (end > start && end + delta > start && body[end - 1] === next[end + delta - 1]) end--;
  return {start, end, nextEnd: end + delta};
}

const breakCount = (value: string) => value.match(/\n/g)?.length ?? 0;

// Textareas expose LF offsets. Keep one original terminator per logical break,
// with a journal of changed ranges only for mixed-ending documents.
export function noteSource(text: string, path: string) {
  const header = text.match(/^((?:[ \t]*(?:\r\n|\r(?!\n)|\n))*)# ([^\r\n]+)((?:\r\n|\r(?!\n)|\n){0,2})/);
  const title = header?.[2] ?? path.split('/').at(-1)!.replace(/\.md$/i, '');
  const newline = text.match(/\r\n?|\n/)?.[0] ?? '\n';
  let raw = text.slice(header?.[0].length ?? 0);
  const initial = raw.replace(/\r\n?/g, '\n');
  const originalBreaks: string[] = raw.match(/\r\n?|\n/g) ?? [];
  const uniform = originalBreaks.every(value => value === newline);
  let body = initial, breaks = originalBreaks;
  const undo: SourceEdit[] = [], redo: SourceEdit[] = [];

  function replaceBreaks(line: number, count: number, added: string[]) {
    if (count || added.length) breaks = breaks.slice(0, line).concat(added, breaks.slice(line + count));
  }

  // One native undo can cover many edits, including ordinary characters on
  // either side of a line break. Match the browser's resulting text before
  // moving any entries, then replay all their terminators in the same order.
  function replay(next: string, backwards: boolean) {
    const history = backwards ? undo : redo;
    let candidate = body;
    for (let i = history.length - 1; i >= 0; i--) {
      const {start, before, after} = history[i];
      const from = backwards ? after : before, to = backwards ? before : after;
      if (!candidate.startsWith(from, start)) break;
      candidate = candidate.slice(0, start) + to + candidate.slice(start + from.length);
      if (candidate !== next) continue;
      while (history.length > i) {
        const edit = history.pop()!;
        if (backwards) replaceBreaks(edit.line, edit.added.length, edit.removed);
        else replaceBreaks(edit.line, edit.removed.length, edit.added);
        (backwards ? redo : undo).push(edit);
      }
      return true;
    }
    return false;
  }

  function update(next: string, input: BodyInput) {
    if (uniform) return newline === '\n' ? next : next.replaceAll('\n', newline);
    const history = input.inputType === 'historyUndo' || input.inputType === 'historyRedo';
    if (history && replay(next, input.inputType === 'historyUndo')) return serialize(next);

    // A programmatic replacement may have bypassed the browser's undo stack.
    // Do not replay stale ranges against a different document state.
    if (history) undo.length = 0;
    redo.length = 0;
    const {start, end, nextEnd} = range(body, next, history ? {} : input);
    const before = body.slice(start, end), after = next.slice(start, nextEnd);
    const count = breakCount(before), added = Array<string>(breakCount(after)).fill(newline);
    const line = count || added.length ? breakCount(body.slice(0, start)) : 0;
    const removed = breaks.slice(line, line + count);
    if (!history) undo.push({start, before, after, line, removed, added});
    replaceBreaks(line, count, added);
    if (next === initial && (history || (!input.inputType && input.caret === undefined))) breaks = originalBreaks;
    return serialize(next);
  }

  function serialize(next: string) {
    let line = 0;
    return next.replace(/\n/g, (_, index) => {
      const ending = breaks[line++];
      // Joining a lone CR to a lone LF must not collapse two logical lines.
      return ending === '\r' && next[index + 1] === '\n' && breaks[line] === '\n' ? '\r\n' : ending;
    });
  }

  return {
    title, body,
    hasTitle: (value: string) => !!header || value !== title,
    edit(value: string, next: string, input: BodyInput = {}) {
      if (next !== body) {
        raw = update(next, input);
        body = next;
      }
      if (!header && value === title) return raw;
      const separator = header?.[3] || (raw ? newline.repeat(2) : '');
      const guard = separator.endsWith('\r') && raw.startsWith('\n') ? '\n' : '';
      return (header?.[1] ?? '') + '# ' + (value || '无标题') + separator + guard + raw;
    },
  };
}
