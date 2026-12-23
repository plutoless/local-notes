import {useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Textarea} from './ui/textarea';

// Keep marker widths in the line box. The underlying textarea still owns every
// click, selection, wrapped line, composition underline and undo operation.
function inline(text: string) {
  const parts: React.ReactNode[] = [];
  const tokens = /\\.|(`+)(.+?)\1|(\*\*|__|\*|_)(?!\s)(.+?)(?<!\s)\3/g;
  let end = 0;
  for (const match of text.matchAll(tokens)) {
    const [whole, ticks, literal, marker, value] = match;
    if (!ticks && !marker) continue;
    if (marker?.startsWith('_') && /\w/.test(text[match.index - 1] || '')) continue;
    parts.push(text.slice(end, match.index));
    const Tag = ticks ? 'code' : marker.length === 2 ? 'strong' : 'em';
    parts.push(<span key={match.index}><span className="md-marker">{ticks || marker}</span>
      <Tag>{literal || value}</Tag><span className="md-marker">{ticks || marker}</span></span>);
    end = match.index + whole.length;
  }
  if (!parts.length) return null;
  parts.push(text.slice(end));
  return parts;
}

function paragraphs(text: string) {
  let start = 0, fence = '';
  return text.split('\n').map(line => {
    const from = start, to = from + line.length;
    start = to + 1;
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence || marker) {
      if (!fence) fence = marker![1];
      else if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
      return {from, to, line};
    }
    const heading = line.match(/^(#{1,6} )(.+)$/);
    const formatted = heading
      ? <span className="md-heading">
          <span className="md-marker">{heading[1]}</span><span>{inline(heading[2]) || heading[2]}</span>
        </span>
      : inline(line);
    return {from, to, line, formatted};
  });
}

export function ParagraphEditor({text, hidden, input}: {text: string; hidden: boolean; input: (value: string) => void}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => hidden ? [] : paragraphs(text), [text, hidden]);
  const [[first, last], select] = useState([-1, -1]);
  useLayoutEffect(() => {
    if (hidden) return;
    const node = field.current!, preview = layer.current!;
    const sync = () => {
      preview.scrollTop = node.scrollTop;
      preview.scrollLeft = node.scrollLeft;
      const focused = node === document.activeElement;
      // Changes within one paragraph need no new presentation.
      const start = focused ? (node.selectionStart ? text.lastIndexOf('\n', node.selectionStart - 1) + 1 : 0) : -1;
      const nextBreak = text.indexOf('\n', node.selectionEnd);
      const end = focused ? (nextBreak < 0 ? text.length : nextBreak) : -1;
      select(previous => previous[0] === start && previous[1] === end ? previous : [start, end]);
    };
    sync();
    const events = ['focus', 'blur', 'scroll', 'select', 'selectionchange'];
    for (const event of events) node.addEventListener(event, sync);
    document.addEventListener('selectionchange', sync);
    return () => {
      for (const event of events) node.removeEventListener(event, sync);
      document.removeEventListener('selectionchange', sync);
    };
  }, [hidden, text]);
  return <div className="markdown-editor" hidden={hidden}>
    <Textarea ref={field} id="body" aria-label="笔记正文" placeholder="输入笔记正文…" spellCheck={false}
      hidden={hidden} value={text} onInput={e=>input(e.currentTarget.value)} onChange={()=>{}}/>
    <div ref={layer} aria-hidden="true" className="paragraph-preview">
      {rows.map(({from, to, line, formatted}) => {
        const show = formatted && (to < first || from > last);
        return <div key={from} className={show ? 'md-preview' : undefined}>{show ? formatted : line || <br/>}</div>;
      })}
    </div>
  </div>;
}
