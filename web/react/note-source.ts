export type BodyInput = {inputType?: string; start?: number; end?: number; caret?: number};
type BreakChange = {start: number; before: string; after: string; removed: string[]; added: string[]};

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
// with range patches only for edits involving a line break. The browser owns undo/redo.
export function noteSource(text: string, path: string) {
  const header = text.match(/^((?:[ \t]*(?:\r\n|\r(?!\n)|\n))*)# ([^\r\n]+)((?:\r\n|\r(?!\n)|\n){0,2})/);
  const title = header?.[2] ?? path.split('/').at(-1)!.replace(/\.md$/i, '');
  const newline = text.match(/\r\n?|\n/)?.[0] ?? '\n';
  let raw = text.slice(header?.[0].length ?? 0);
  const initial = raw.replace(/\r\n?/g, '\n');
  const originalBreaks: string[] = raw.match(/\r\n?|\n/g) ?? [];
  const uniform = originalBreaks.every(value => value === newline);
  let body = initial, breaks = originalBreaks;
  const undo: BreakChange[] = [], redo: BreakChange[] = [];

  function update(next: string, input: BodyInput) {
    if (uniform) return newline === '\n' ? next : next.replaceAll('\n', newline);
    const backwards = input.inputType === 'historyUndo';
    const history = backwards ? undo : input.inputType === 'historyRedo' ? redo : undefined;
    // An undo may concern intervening typing. Only restore a patch for the
    // exact inverse replacement, including ambiguous runs of blank lines.
    const change = history?.at(-1);
    if (history && change) {
      const {start, before, after} = change;
      const from = backwards ? after : before, to = backwards ? before : after;
      if (body.startsWith(from, start) && next === body.slice(0, start) + to + body.slice(start + from.length)) {
        const line = breakCount(body.slice(0, start));
        const restore = backwards ? change.removed : change.added;
        const count = backwards ? change.added.length : change.removed.length;
        breaks = [...breaks.slice(0, line), ...restore, ...breaks.slice(line + count)];
        history.pop();
        (backwards ? redo : undo).push(change);
        return serialize(next);
      }
    }
    if (!history) redo.length = 0;
    const {start, end, nextEnd} = range(body, next, history ? {} : input);
    const before = body.slice(start, end), after = next.slice(start, nextEnd);
    const count = breakCount(before), added = Array<string>(breakCount(after)).fill(newline);
    if (count || added.length) {
      const line = breakCount(body.slice(0, start));
      const removed = breaks.slice(line, line + count);
      if (!history) undo.push({start, before, after, removed, added});
      breaks = [...breaks.slice(0, line), ...added, ...breaks.slice(line + count)];
    }
    // Native undo may coalesce several backspaces into a single replacement.
    // Restoring the loaded body must also restore its exact terminators.
    const groupedUndo = backwards && (count > 0 || added.length > 0);
    const restoredValue = !input.inputType && input.caret === undefined;
    if (next === initial && (groupedUndo || restoredValue)) breaks = originalBreaks;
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
