import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Button} from './components';
import {Feedback} from './presentation';
import {Field, FieldError, FieldLabel} from './ui/field';
import {Input} from './ui/input';
import {Textarea} from './ui/textarea';
import {candidateEditable, candidateDestinationMessage, mismatchedDates} from '../candidate-review-model.js';

export type CandidateDecision = 'confirm'|'attach'|'reference'|'later'|'ignore';
export interface CandidateRecord {
  entityId:string; workspaceId:string; revision:string; description:string;
  candidateType:'initiative'|'action'|'topic'|'relationship'|'progress';
  placement:string; reasoning:string; relevance:string; syncState?:string;
  sources:{path:string;quote:string;start:number;end:number;fingerprint:string;fragmentId:string;suggestedDate?:string}[];
  review?:{decision:CandidateDecision;state:'pending'|'done';suggestion:string;target?:{entityType:string;dueDate?:string|null}|null};
}
export interface CandidateCardModel {
  record:CandidateRecord; blockedAction?:boolean; error?:{message:string;diagnostic:string}; description:string; dueDate:string; target:string; showEnded?:boolean; dirty:boolean; recovered?:boolean; stale?:boolean;
  disclosures:Record<string,boolean>;
}
export interface CandidateReviewModel {
  cards:CandidateCardModel[]; destinations:{entityId:string;title:string;status:string}[]; busy:boolean;
  pendingId?:string; availability?:'loading'|'failed';
}
export interface CandidateReviewCallbacks {
  activate:(id:string)=>void;
  dueDate:(id:string,value:string)=>void;
  edit:(id:string,value:string)=>void; target:(id:string,value:string,showEnded?:boolean)=>void;
  disclosure:(id:string,label:string,open:boolean)=>void;
  source:(path:string,opener:HTMLButtonElement)=>void;
  decide:(record:CandidateRecord,decision:CandidateDecision,owner:HTMLButtonElement)=>unknown;
  recover:(record:CandidateRecord,owner:HTMLButtonElement)=>unknown;
}
const types={initiative:'事项',action:'行动',topic:'主题',relationship:'关联',progress:'进展'};
const decisions:Record<CandidateDecision,string>={confirm:'确认此建议',attach:'关联到事项',reference:'作为参考资料',later:'留待以后',ignore:'忽略'};
const receipts:Record<CandidateDecision,string>={confirm:'确认',attach:'关联事项',reference:'作为参考',later:'留待以后',ignore:'忽略'};
const emptyState = {
  loading: '正在载入已保存的建议…',
  failed: '暂无法载入已保存的建议。请重新打开整理后重试。',
  empty: '还没有保存的建议。选择笔记并分析后，在这里逐条核对。'
};
function DestinationPicker({action, destinations, target, selectedEnded, showEnded, busy, choose}:{
  action:boolean; destinations:CandidateReviewModel['destinations']; target:string; selectedEnded:boolean; showEnded:boolean;
  busy:boolean; choose:(id:string, showEnded?:boolean)=>void;
}) {
  const hasEnded = action && destinations.some(i => i.status === 'ended');
  return <>
    {hasEnded && <label className="ui-selection"><input type="checkbox" checked={showEnded} disabled={busy}
      onChange={e => choose(!e.target.checked && selectedEnded ? '' : target, e.target.checked)}/>显示已结束事项（仅作参考资料）</label>}
    <label className="ui-field ui-field-target">已有事项<select aria-label="已有事项" value={target} disabled={busy}
      onChange={e => choose(e.target.value)}>
      <option value="">选择要关联的已有事项</option>
      {target && !destinations.some(i => i.entityId === target) && <option value={target} disabled>原选事项暂不可用</option>}
      {destinations.map(i => {
        const endedActionTarget = action && i.status === 'ended';
        if (endedActionTarget && !showEnded && i.entityId !== target) return null;
        return <option key={i.entityId} value={i.entityId} disabled={endedActionTarget && !showEnded}>
          {i.title}{endedActionTarget ? '（已结束）' : ''}
        </option>;
      })}
    </select></label>
  </>;
}
export function CandidateReviewContent({model,callbacks:c}:{model:CandidateReviewModel;callbacks:CandidateReviewCallbacks}) {
  if (!model.cards.length) {
    return <p className="candidate-empty" role="status">{emptyState[model.availability||'empty']}</p>;
  }
  return <>{model.cards.map(({record:r,error:cardError,blockedAction,description,dueDate,target,dirty,recovered,stale,disclosures,showEnded=false})=>{
    const editable=candidateEditable(r);
    const dateConflict = r.candidateType === 'action' && new Set(r.sources.map(s => s.suggestedDate).filter(Boolean)).size > 1;
    const details=(label:string,children:React.ReactNode)=><details className="ui-disclosure" open={disclosures[label]??(label==='确认前编辑建议'&&dirty)} onToggle={e=>c.disclosure(r.entityId,label,e.currentTarget.open)}><summary>{label}</summary>{children}</details>;
    const mismatches = mismatchedDates(r);
    const dateHint = mismatches.length ? `candidate-date-hint-${r.entityId}` : undefined;
    const destination = model.destinations.find(i => i.entityId === target);
    const selectedEnded = destination?.status === 'ended';
    const blockedAttachment = r.candidateType === 'action' && Boolean(target) && (!destination || selectedEnded);
    const message = cardError?.message || (editable && blockedAttachment && !showEnded ? candidateDestinationMessage(destination?.title, selectedEnded, false) : '');
    return <article key={`${r.workspaceId}:${r.entityId}`} className="suggestion-card" data-candidate={r.entityId} data-workspace={r.workspaceId} tabIndex={-1} onFocus={()=>c.activate(r.entityId)} aria-label={`建议：${r.description}`}>
      <h3>{types[r.candidateType]}：{r.description}</h3>
      <div className="candidate-context" data-date-conflict={dateConflict || undefined}>
        <dl className="candidate-assessment">
          <div><dt>建议归属</dt><dd>{r.placement}</dd></div>
          <div><dt>建议理由</dt><dd>{r.reasoning}</dd></div>
          <div className="candidate-relevance"><dt>当前适用性</dt><dd>{r.relevance}</dd></div>
        </dl>
        <div className="candidate-evidence">
          <h4>{dateConflict ? '来源中的截止日期不一致' : '来源证据'}</h4>
          {dateConflict && editable && <p>请核对原文，选择一个日期，或留空确认。</p>}
          <div className="candidate-passages">
            {r.sources.map(({suggestedDate, ...source},index) => <figure key={`${source.fragmentId}:${index}`}>
              <blockquote>{source.quote}</blockquote>
              {suggestedDate && (dateConflict && editable && !mismatches.includes(suggestedDate)
                ? <Button className="quiet ui-compact candidate-date-choice" disabled={model.busy}
                    aria-pressed={dueDate === suggestedDate}
                    onClick={() => c.dueDate(r.entityId, suggestedDate)}>
                    选择 <time dateTime={suggestedDate}>{suggestedDate}</time>
                  </Button>
                : <p>建议截止日期：<time dateTime={suggestedDate}>{suggestedDate}</time></p>)}
              <figcaption>
                <span>{source.path} [{source.start}–{source.end}]</span>
                <Button className="quiet ui-compact" disabled={model.busy} aria-label={`打开来源：${source.path}，建议：${r.description}`} onClick={e => c.source(source.path,e.currentTarget)}>打开来源</Button>
              </figcaption>
            </figure>)}
          </div>
        </div>
      </div>
      <p className="candidate-receipt ui-feedback" data-state={r.syncState?'failed':r.review?.state==='done'?'saved':undefined} role="status">{model.pendingId===r.entityId?'正在保存决定…':r.syncState?'存在同步冲突，请打开「同步检查」。':r.review?`处理决定：${receipts[r.review.decision]}，${r.review.state==='done'?'已保存':'待恢复'}`:'等待你确认'}</p>
      {r.review?.suggestion&&r.review.suggestion!==r.description&&<p>保存的建议：{r.review.suggestion}</p>}
      {r.review?.target?.entityType === 'action' && <p>行动截止日期：{r.review.target.dueDate || '未设置'}</p>}
      {editable&&<div className="candidate-decisions">
        {details('确认前编辑建议', <Field>
          <FieldLabel htmlFor={`candidate-edit-${r.entityId}`}>编辑建议</FieldLabel>
          <Textarea id={`candidate-edit-${r.entityId}`} aria-label="编辑建议" aria-invalid={!description.trim()}
            aria-describedby={`candidate-edit-${r.entityId}-hint`} disabled={model.busy}
            value={description} onChange={e => c.edit(r.entityId,e.target.value)}/>
          {!description.trim()
            ? <FieldError id={`candidate-edit-${r.entityId}-hint`}>建议内容不能为空，请填写后再确认。</FieldError>
            : <p id={`candidate-edit-${r.entityId}-hint`} role="status">{stale?'建议版本已变化，请重新核对并编辑，或放弃旧草稿。':recovered?'已恢复本机编辑草稿，尚未确认。':dirty?'编辑尚未保存，选择处理方式后保存。':''}</p>}
        </Field>)}
        {r.candidateType === 'action' && <Field>
          <FieldLabel htmlFor={`candidate-date-${r.entityId}`}>截止日期（可选）</FieldLabel>
          {dateHint && <p id={dateHint} className="ui-feedback" data-state="failed" role="status">
            建议日期 {mismatches.join('、')} 与引文中的日期不符，请核对后填写或留空。
          </p>}
          <div className="flex flex-wrap items-center gap-2">
            <Input id={`candidate-date-${r.entityId}`} type="date" aria-describedby={dateHint} className="max-w-48" max="9999-12-31"
              disabled={model.busy} value={dueDate} onChange={e => c.dueDate(r.entityId, e.target.value)}/>
            <Button className="quiet ui-compact" disabled={model.busy || !dueDate}
              onClick={() => c.dueDate(r.entityId, '')}>清除日期</Button>
          </div>
        </Field>}
        <DestinationPicker action={r.candidateType === 'action'} destinations={model.destinations} target={target}
          busy={model.busy} selectedEnded={selectedEnded} showEnded={showEnded} choose={(value, show) => c.target(r.entityId, value, show)}/>
        {blockedAction && <p className="ui-feedback" role="status">此承诺已有其他复核记录，请核对合并后的来源，避免重复创建行动。</p>}
        <div className="organization-actions">{(Object.keys(decisions) as CandidateDecision[]).map(decision=><Button key={decision} className={decision==='confirm'?'primary':'quiet ui-compact'} disabled={model.busy || (decision === 'attach' && blockedAttachment) || (blockedAction && (decision === 'confirm' || decision === 'attach'))} aria-label={`${decisions[decision]}：${r.description}`} onClick={e=>c.decide(r,decision,e.currentTarget)}>{decisions[decision]}</Button>)}</div>
      </div>}
      {r.review?.state==='pending'&&!r.syncState&&<Button className="secondary" disabled={model.busy} aria-label={`恢复已确认的决定：${r.description}`} onClick={e=>c.recover(r,e.currentTarget)}>恢复已确认的决定</Button>}
      <div className="candidate-error ui-feedback" data-state="failed" role="status"><Feedback message={message} diagnostic={cardError?.diagnostic}/></div>
      {details('建议记录详情', <>
        <ul>{r.sources.map((source,index) => <li key={`${source.fragmentId}:${index}`}>{source.path} [{source.start}–{source.end}]：{source.fingerprint}</li>)}</ul>
        <pre>{JSON.stringify({entityId:r.entityId,revision:r.revision,review:r.review||null},null,2)}</pre>
      </>)}
    </article>;
  })}</>;
}
export function candidateReviewView(container:HTMLElement,callbacks:CandidateReviewCallbacks) {
  const root=createRoot(container);
  return {render(model:CandidateReviewModel){flushSync(()=>root.render(<CandidateReviewContent model={model} callbacks={callbacks}/>));}};
}
