import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Button} from './components';
import {Feedback} from './presentation';
import {OfficialButton} from './ui/button';
import {Input} from './ui/input';
import {Textarea} from './ui/textarea';
import {statusLabel} from '../presentation-labels.js';
import {ActionStatus, type ActionRecord, type ActionEntryPort} from './actions';
import './initiative-workspace.css';
import {progressDialog} from './progress-review';

export interface InitiativeSource {path:string;quote:string;fingerprint:string;role:'working-note'|'reference'}
export interface InitiativeFields {title:string;goal:string;progress:string;status:'active'|'later'|'ended';sources:InitiativeSource[]}
export interface InitiativeRecord extends InitiativeFields {entityId:string;revision:string;workspaceId:string}
/** Static uncontrolled ports: controller owns properties, events and feedback slots. */
export function InitiativeEditor({example = false}: {example?:boolean} = {}){return (          <form id="initiative-form" className="document">
            <label className="ui-field ui-compact">标题<Input id="initiative-title" required aria-invalid={example || undefined} aria-describedby={example ? 'initiative-save-state' : undefined}/></label
            ><label className="ui-field ui-compact"
              >目标<Textarea id="initiative-goal" rows={3}></Textarea></label
            ><label className="ui-field ui-compact"
              >当前进展<Textarea
                id="initiative-progress"
                rows={3}
              ></Textarea></label
            ><label className="ui-field ui-compact"
              >状态<select id="initiative-status">
                <option value="active">进行中</option>
                <option value="later">以后再做</option>
                <option value="ended">已结束</option>
              </select></label
            >
            <details className="ui-disclosure" id="initiative-ending">
              <summary>结束与重新开启</summary>
              <h3>结束前处理未完成行动</h3>
              <p id="initiative-ending-help"></p>
              <p id="initiative-committed-actions" role="status" hidden></p>
              <p>完成或取消会改变行动状态。独立保留或移至其他事项会保留状态。行动逐项保存，重试时已保存的处理仍然有效。</p>
              <div id="initiative-decisions"></div>
              <Button type="button" className="quiet ui-compact" id="initiative-cancel-ending">暂不结束</Button>
            </details>
            <p id="initiative-reopening" hidden>重新开启后可添加行动。此前对行动的处理仍然有效。</p>
            <details className="ui-disclosure" id="initiative-link-details"><summary>管理笔记关联与来源引用</summary>
            <p>工作笔记记录推进过程，参考资料提供依据。移除关联不会删除原文。</p>
            <div id="initiative-sources">
              <section><h4>工作笔记</h4><div id="initiative-working-notes"></div></section>
              <section><h4>参考资料</h4><div id="initiative-references"></div></section>
            </div>
            <Button type="button" className="quiet ui-compact" id="initiative-add-link">关联已有笔记</Button></details>
            <div id="initiative-save-state" className="ui-feedback" role="status" aria-live="polite" data-state={example ? 'failed' : undefined}>{example && '请填写事项标题。'}</div>
          </form>);}
export function InitiativeSummary({record}: {record?:InitiativeRecord}) {
  return <header className="initiative-summary">
    <h1 id="workspace-title" tabIndex={-1}>{record?.title}</h1>
    <p id="workspace-state">{record && statusLabel(record.status)}</p>
    <dl>
      <dt>目标</dt><dd id="workspace-goal">{record?.goal}</dd>
      <dt>当前进展</dt><dd id="workspace-progress" tabIndex={-1}>{record?.progress}</dd>
    </dl>
    <p id="workspace-activity" role="status" />
    <div id="workspace-note-check" />
  </header>;
}
function InitiativeNoteCheck({message, diagnostic, retry}: {message?:string; diagnostic?:string; retry?:()=>Promise<void>}) {
  const [checking, setChecking] = useState(false);
  if (!message || !retry) return null;
  return <>
    <div className="ui-feedback" role="status">
      <Feedback key={diagnostic} message={message} diagnostic={diagnostic}/>
    </div>
    <Button className="quiet ui-compact" aria-disabled={checking} onClick={async () => {
      if (checking) return;
      setChecking(true);
      try { await retry(); } finally { setChecking(false); }
    }}>{checking ? '正在核对笔记…' : '重新核对笔记'}</Button>
  </>;
}
export function InitiativeContext(){return <>
          <div className="workspace-context-heading">
            <Button id="workspace-back" className="quiet ui-compact">‹ 事项列表</Button>
            <Button id="workspace-return-action" className="quiet ui-compact" hidden>‹ 返回原行动</Button>
            <Button id="workspace-overview" className="quiet ui-compact">编辑事项</Button>
          </div>
          <InitiativeSummary/>
          <Button id="progress-start" className="quiet ui-compact" hidden>拟写进展</Button>
          <div id="progress-panel"></div>
          <section className="workspace-section"><div className="section-heading"><h2>下一步行动</h2><Button className="quiet" id="initiative-new-action" aria-describedby="initiative-help">新建行动</Button></div>
            <p id="initiative-help">先保存事项，再添加行动或笔记；已结束事项不能添加行动。</p>
            <p id="initiative-actions-state" role="status"></p>
            <div id="initiative-actions"></div>
            <details className="ui-disclosure"><summary>已完成和已取消</summary><div id="initiative-retired"></div></details>
          </section>
          <div className="initiative-materials">
            <section className="workspace-section">
              <div className="section-heading"><h2>最近工作笔记</h2><Button className="quiet" id="initiative-new-note" aria-describedby="initiative-help">新建笔记</Button></div>
              <div id="workspace-notes"></div>
            </section>
            <section className="workspace-section">
              <div className="section-heading"><h2>参考资料</h2></div>
              <div id="workspace-references"></div>
            </section>
          </div>
</>;}
export function InitiativeTools() {
  return <>
    <Button id="initiative-new" className="primary ui-compact">新建事项</Button>
    <div className="ui-pagination">
      <Button id="initiative-previous" className="quiet ui-compact">上一页</Button>
      <Button id="initiative-next" className="quiet ui-compact">下一页</Button>
    </div>
    <Button id="initiative-recover" className="quiet ui-compact">恢复事项草稿</Button>
  </>;
}
export function mountInitiativeControls(body:HTMLElement,footer:HTMLElement,tools:HTMLElement,context:HTMLElement){
  const roots=[createRoot(body),createRoot(footer),createRoot(tools),createRoot(context)];
  flushSync(()=>{roots[0].render(<InitiativeEditor/>);roots[1].render(<><Button id="initiative-discard" className="quiet ui-compact">取消</Button><OfficialButton id="initiative-save" type="submit" form="initiative-form" className="ui-action primary ui-compact">保存事项</OfficialButton></>);roots[2].render(<InitiativeTools/>);roots[3].render(<InitiativeContext/>);});
  return progressDialog(context.querySelector<HTMLElement>('#progress-panel')!);
}
export function InitiativeRows({records,selected,empty,open}:{records:InitiativeRecord[];selected?:string;empty:string;open:(record:InitiativeRecord)=>unknown}){return <>{records.map(record=><Button key={record.entityId} className={`quiet ui-row card initiative-list-row${selected===record.entityId?' selected':''}`} data-initiative-id={record.entityId} aria-current={selected===record.entityId?'true':'false'} onClick={()=>open(record)}><h3>{record.title}</h3><p>{statusLabel(record.status)}</p></Button>)}{!records.length && <p className="no-items">{empty}</p>}</>;}
interface ContextLink extends InitiativeSource {warning?:string;resolvedPath?:string}
export function InitiativeLinks({sources,open,selected,empty}:{sources:ContextLink[];open:(path:string,opener:HTMLButtonElement)=>unknown;selected?:string;empty?:string}){
  const occurrences = new Map<string, number>();
  return <>{sources.map(source=>{
    const path = source.resolvedPath || source.path;
    const occurrence = occurrences.get(source.path) || 0;
    occurrences.set(source.path, occurrence + 1);
    const identity = JSON.stringify([source.role, source.path, occurrence]);
    const current = selected === identity || selected === path;
    return <Button key={identity} className={`quiet ui-row initiative-source-link${current?' selected':''}`} aria-current={current?'true':'false'} data-path={path} data-source-role={source.role} data-initiative-source={identity} aria-label={`打开${source.role==='reference'?'参考资料':'工作笔记'}：${path}`} onClick={event=>open(path,event.currentTarget)}>
      <span>{path}</span>{source.warning&&<small>{source.warning}</small>}
    </Button>;
  })}{!sources.length&&empty}</>;
}
export function InitiativeActions({actions,open,empty,selected}:{actions:ActionRecord[];open:(action:ActionRecord,opener:HTMLButtonElement)=>unknown;empty:string;selected?:string}){return <>{actions.map(action=><Button key={action.entityId} className={`quiet ui-row${selected===action.entityId?' selected':''}`} aria-current={selected===action.entityId?'true':'false'} data-action-id={action.entityId} onClick={event=>open(action,event.currentTarget)}><span>{action.description}</span><ActionStatus status={action.status}/></Button>)}{!actions.length&&empty}</>;}
export interface EndingChoice {action:ActionRecord;value:string;blocked?:boolean;unavailableTitle?:string}
export function InitiativeDecisions({choices, targets}: {choices: EndingChoice[]; targets: InitiativeRecord[]}) {
  return <>{choices.map(({action, value, blocked, unavailableTitle}) =>
    <label key={`${action.entityId}:${action.revision}:${blocked || false}:${value}`} className="ui-field">
      结束时处理：{action.description}（{statusLabel(action.status)}）
      <select data-action={action.entityId} data-revision={action.revision} data-unresolved={blocked || undefined} disabled={blocked} defaultValue={value}>
        <option value="">请选择处理方式…</option>
        <option value="completed">完成</option>
        <option value="canceled">取消</option>
        <option value="independent">保留为独立行动</option>
        {unavailableTitle && <option value={value} disabled>移至 {unavailableTitle}（不可用，请改选）</option>}
        {targets.map(target => <option key={target.entityId} value={`move:${target.entityId}`}>移至 {target.title}</option>)}
      </select>
    </label>
  )}</>;
}
/** Each view retains presentation data for metadata detours, never detached DOM. */
function view<P extends object>(container:HTMLElement,Component:(props:P)=>React.ReactNode){
  const root=createRoot(container);let current:P;
  const render=(props:P)=>{current=props;flushSync(()=>root.render(<Component {...props}/>));};
  return {render,snapshot:()=>current,restore:(props:P)=>render(props),select(selected?:string){if(current)render({...current,selected});},release(){flushSync(()=>root.unmount());}};
}
export const initiativeRows=(container:HTMLElement)=>view(container,InitiativeRows);
export function initiativeLinks(container:HTMLElement){
  const port=view(container,InitiativeLinks);
  return {...port,status(path:string,warning:string,resolvedPath?:string){const model=port.snapshot();if(model)port.render({...model,sources:model.sources.map(source=>source.path===path?{...source,warning,resolvedPath}:source)});}};
}
export const initiativeNoteCheck=(container:HTMLElement)=>view(container,InitiativeNoteCheck);
export const initiativeActions=(container:HTMLElement)=>view(container,InitiativeActions);
export const initiativeDecisions=(container:HTMLElement)=>view(container,InitiativeDecisions);
export function mountInitiativeSource(row:HTMLElement,source:InitiativeSource){
 // Whole-Note links already carry a fingerprint and have no quoted passage.
 const requiresQuote = !source.fingerprint || Boolean(source.quote);
 const root=createRoot(row);
 flushSync(()=>root.render(<><label className="ui-field">Markdown 路径<Input required defaultValue={source.path}/></label><label className="ui-field">引用原文<Textarea rows={2} required={requiresQuote} defaultValue={source.quote}/></label><label className="ui-field">用途<select defaultValue={source.role}><option value="working-note">工作笔记</option><option value="reference">参考资料</option></select></label><Button className="quiet">移除关联</Button><span className="source-state" role="status"/><Button className="quiet source-open">打开来源</Button></>));
 return ()=>flushSync(()=>root.unmount());
}
/** Consumes the delivered shared editor; there is no Initiative-owned Action form. */
export function openInitiativeAction(port:ActionEntryPort,record:ActionRecord|null,opener:HTMLElement,initiativeId?:string){return port.open({record,opener,initiativeId});}
