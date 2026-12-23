import {useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Button} from './components';
import {Textarea} from './ui/textarea';
import type {InitiativeRecord} from './initiatives';
import './progress-review.css';

interface Review {
  address:string;
  sources:{kind:string; label:string; text:string}[];
  preview(excluded:Set<number>):{body:unknown; problem:string};
  send(excluded:Set<number>):Promise<string>;
  accept(text:string):Promise<InitiativeRecord>;
  cancel():Promise<void>;
}
interface Props {
  review:Review;
  close:(record?:InitiativeRecord)=>void;
}
function ProgressDialog({review, close}:Props) {
  const [excluded, setExcluded] = useState(new Set<number>());
  const [proposal, setProposal] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const comparing = proposal !== undefined;
  const {body, problem} = review.preview(excluded);
  function dismiss() {
    if (comparing && pending) return;
    void review.cancel().catch(() => {});
    close();
  }
  async function submit() {
    if (pending) return;
    setError('');
    setPending(true);
    try {
      if (comparing) {
        close(await review.accept(proposal));
      } else {
        const draft = await review.send(excluded);
        flushSync(() => {setProposal(draft); setPending(false);});
        input.current?.focus();
      }
    } catch (cause) {
      setError(cause instanceof Error && /[\u4e00-\u9fff]/.test(cause.message) ? cause.message :
        comparing ? '暂未确认保存，请重新打开事项核对进展。' : '拟稿失败。请检查服务后重试，当前进展未变。');
    } finally { setPending(false); }
  }
  return <dialog id="progress-review" className="ui-modal ui-panel" aria-labelledby="progress-heading"
    onCancel={event => {event.preventDefault(); dismiss();}}>
    <header>
      <h2 id="progress-heading">{comparing ? '核对进展草稿' : '核对拟稿资料'}</h2>
      <p>{comparing ? '确认采用后才会替换当前进展。' : '取消勾选可排除资料。参考资料和附件内容默认不发送。'}</p>
    </header>
    <div className="progress-body">
      {comparing && <>
        <h3>{excluded.has(0) ? '当前进展（未发送）' : '当前进展'}</h3><p className="progress-current">{review.sources[0].text || '尚未记录进展'}</p>
        <label className="ui-field">建议进展<Textarea ref={input} rows={4} value={proposal} disabled={pending}
          onChange={event => setProposal(event.target.value)}/></label>
        <h3>拟稿依据</h3>
      </>}
      {review.sources.map(({label, text}, index) => comparing && (index === 0 || excluded.has(index)) ? null :
        <label className="progress-source" key={index}>
          {!comparing && <input type="checkbox" checked={!excluded.has(index)} disabled={pending}
            aria-label={review.sources[index].kind === 'action' ? label + ' · ' + text : label} onChange={event => {
              const next = new Set(excluded);
              if (event.target.checked) next.delete(index); else next.add(index);
              setExcluded(next);
            }}/>}
          <span><strong>{label}</strong><span>{text || '尚未记录进展'}</span></span>
        </label>)}
      {!comparing && <section>
        <h3>实际发送内容</h3>
        <p>{review.address || '尚未配置服务'}</p>
        <pre tabIndex={0}>{JSON.stringify(body, null, 2)}</pre>
      </section>}
    </div>
    <footer>
      <div className="ui-feedback" data-state="failed" role="status">{error || (!comparing && problem)}</div>
      <Button disabled={pending && comparing} onClick={dismiss}>{comparing ? '拒绝草稿' : '取消'}</Button>
      <Button className="primary" disabled={pending || (comparing ? !proposal.trim() : !!problem)} onClick={submit}>
        {comparing ? (pending ? '保存中…' : '确认采用') : (pending ? '正在拟稿…' : '发送并拟稿')}
      </Button>
    </footer>
  </dialog>;
}

export function progressDialog(container:HTMLElement) {
  const root = createRoot(container);
  return (review:Review, accepted:(record:InitiativeRecord)=>void) => {
    const close = (record?:InitiativeRecord) => {
      container.querySelector('dialog')?.close();
      flushSync(() => root.render(null));
      if (record) accepted(record);
    };
    flushSync(() => root.render(<ProgressDialog review={review} close={close}/>));
    container.querySelector('dialog')!.showModal();
  };
}
