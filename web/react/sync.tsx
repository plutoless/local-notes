import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Button} from './components';
import {Input} from './ui/input';
import {Textarea} from './ui/textarea';
import {Feedback} from './presentation';
import {actionLabels, initiativeLabels, statusLabel} from '../presentation-labels.js';
import {canPlan} from '../actions.js';
import {syncInspectionStatus} from './sync-status';

export interface Revision {revision:string; title?:string; description?:string; modifiedAt?:string; deleted?:boolean; [key:string]:unknown}
export interface ConflictRecord {
  key:string; id:string; type:string; name:string; versions:Revision[]; rawVersions?:Revision[]; tips:Revision[];
  hasDraft?:boolean; incomplete:boolean; cyclic:boolean; selected:string; value:Revision; json:string;
  invalid:boolean; committed:boolean; message:string; detail:string; saving:boolean;
}
export interface SyncModel {cacheWarning?:string;records:ConflictRecord[]; warnings:string[]; running:boolean; checked:boolean; checkFailed?:boolean; active:string; message:string; detail:string}
export interface SyncCallbacks {close:()=>unknown; refresh:()=>unknown; jump:(key:string)=>unknown; choose:(key:string,revision:string)=>unknown; edit:(key:string,field:string,value:string)=>unknown; discard:(key:string)=>unknown; save:(key:string)=>unknown; recover:(key:string)=>unknown}
export const syncFields:Record<string,string>={description:'内容',title:'名称',status:'状态',goal:'目标',progress:'当前进展',dueDate:'截止日期',waitingOn:'等待对象或条件',initiativeId:'所属事项标识',plan:'计划安排',placement:'建议归属',reasoning:'建议理由',relevance:'当前相关性',deleted:'删除状态',sources:'来源引用',review:'已保存的审核决定',candidateType:'建议类型'};
const labels:Record<string,string>={todo:'待办',doing:'进行中',waiting:'等待中',done:'已完成',canceled:'已取消',active:'进行中',later:'以后再做',ended:'已结束',suggested:'待审核',action:'行动',initiative:'事项',progress:'进展',relationship:'关联'};
export function syncValue(key:string,value:unknown):string {
  if(value==null||value==='')return '未设置';
  if(key==='sources'&&Array.isArray(value))return value.length?value.map(s=>`${s.path}：${s.quote}${s.role?`（${s.role==='reference'?'参考资料':s.role==='working-note'?'工作笔记':s.role}）`:''}`).join('\n'):'无来源引用';
  if(key==='review'&&typeof value==='object') {const r=value as {state:string;decision:string};return `审核进度：${r.state==='done'?'已完成':'待完成'}；决定：${({confirm:'确认',ignore:'忽略',later:'以后再做',reference:'作为参考',attach:'关联'} as Record<string,string>)[r.decision]||'待核对'}`;}
  if(key==='status')return value==='suggested'?'待审核':statusLabel(value);
  if(key==='candidateType')return labels[String(value)]||String(value);
  if(key==='deleted')return value?'已删除':'保留';
  return typeof value==='object'?JSON.stringify(value,null,2):String(value);
}
function planLabel(version:Revision) {
  if (version.focusPosition == null) return '未安排';
  return `${version.plannedDate ?? '待安排'} · 排序 ${version.focusPosition}`;
}

function PlanChoice({record, disabled, edit}:{record:ConflictRecord; disabled:boolean; edit:SyncCallbacks['edit']}) {
  const {value, tips} = record;
  const choices = new Map<string, Revision[]>();
  for (const tip of tips) {
    if (!canPlan(tip) || tip.focusPosition == null) continue;
    const label = planLabel(tip);
    choices.set(label, [...(choices.get(label) ?? []), tip]);
  }
  const match = choices.get(planLabel(value))?.[0];
  // A selected historical version or an advanced JSON edit can have a different plan.
  const selected = value.focusPosition == null ? '' : match?.revision ?? 'custom';
  return <label className="ui-field">
    <span>{syncFields.plan}</span>
    <select aria-label={syncFields.plan} data-field="plan" disabled={disabled || !canPlan(value)}
      value={selected} onChange={event => edit(record.key, 'plan', event.currentTarget.value)}>
      <option value="">不安排（移出计划）</option>
      {selected === 'custom' && <option value="custom" disabled>{planLabel(value)}</option>}
      {[...choices].map(([label, branches]) => <option key={label} value={branches[0].revision}>
        {label}（版本 {branches.map(branch => record.versions.findIndex(v => v.revision === branch.revision) + 1).join('、')}）
      </option>)}
    </select>
  </label>;
}

export function ConflictComparison({record:r,callbacks:c,inert=false,stale=false}:{record:ConflictRecord;callbacks:SyncCallbacks;inert?:boolean;stale?:boolean}) {
  const blocked=r.incomplete||r.cyclic;
  const keys=r.type==='initiative'?['title','goal','progress','status']:r.type==='action'?['description','status','dueDate','waitingOn','initiativeId']:r.type==='topic'?['description']:['description','placement','reasoning','relevance'];
  const editorDisabled=stale||!r.selected||r.committed||r.saving;
  const saveDisabled=blocked||stale||!r.selected;
  const deletesRecord = Boolean(r.selected && !r.committed && !r.invalid && r.value.deleted === true);
  const statusId=`sync-resolution-${r.type}-${r.id}`;
  const tips = new Set(r.tips.map(version => version.revision));
  const fieldValue = (version:Revision, key:string) => key === 'plan' ? planLabel(version) : version[key];
  const differences = new Set(Object.keys(syncFields).filter(key =>
    r.tips.some(version => JSON.stringify(fieldValue(version,key)) !== JSON.stringify(fieldValue(r.tips[0],key)))));
  function versionDetails(version:Revision) {
    const index = r.versions.findIndex(entry => entry.revision === version.revision);
    const tip = tips.has(version.revision);
    const selected = r.selected === version.revision;
    return <details className="sync-version ui-disclosure" data-selected={selected || undefined} key={version.revision} open={tip || undefined}>
      <summary tabIndex={0}><span>版本 {index + 1}</span><span className="sync-version-kind">{selected ? '已选择' : tip ? '待解决分支' : '历史版本'}</span></summary>
      <p className="sync-version-meta">{version.modifiedAt || '时间未知'} · <span data-risk={version.deleted || undefined}>{version.deleted ? '已删除' : '保留记录'}</span></p>
      <dl>{Object.entries(syncFields).filter(([key]) => key === 'plan' ? r.type === 'action' : Object.hasOwn(version,key) || (tip && differences.has(key))).map(([key,label]) =>
        <div key={key} className="ui-comparison-row" data-different={tip && differences.has(key) || undefined}>
          <dt>{label}{tip && differences.has(key) && <span>有差异</span>}</dt><dd>{syncValue(key,fieldValue(version,key))}</dd>
        </div>)}</dl>
      <Button className="secondary" disabled={blocked || stale || r.committed || r.saving || Boolean(r.selected && !selected)}
        aria-label={`${r.name}：选择版本 ${index + 1}`} data-revision={version.revision} aria-pressed={selected}
        onClick={() => c.choose(r.key,version.revision)}>选择版本 {index + 1}</Button>
    </details>;
  }
  const history = r.versions.filter(version => !tips.has(version.revision));
  return <article aria-label={r.name} data-sync-key={r.key} data-record-id={r.id} data-entity-type={r.type} data-selected-revision={r.selected||undefined} inert={inert}>
    <h3 tabIndex={-1}>{r.name}</h3>
    <p className="sync-record-state" data-blocked={blocked || undefined}>{r.cyclic?'版本历史形成循环，暂不能保存。请从保留的副本恢复历史，再重新检查。':r.incomplete?'缺少前序版本，暂不能保存。请等待文件到达后重新检查。':'发现冲突版本，请比较后选择或合并。'}</p>
    <h4>比较版本</h4>
    <div className="sync-branches">{r.tips.map(versionDetails)}</div>
    {history.length > 0 && <div className="sync-history"><h5>历史版本</h5>{history.map(versionDetails)}</div>}
    {r.hasDraft&&!r.selected&&<Button disabled={stale} onClick={()=>c.recover(r.key)}>恢复未保存解决内容</Button>}
    <h4>审核与编辑解决内容</h4><div id={statusId} role="status" data-state={r.saving?'saving':undefined}><Feedback message={r.invalid && !r.saving ? '' : r.message} diagnostic={r.detail}/></div>
    <div className="sync-editor grid min-w-0">{keys.map(key=><label className="ui-field" key={key}><span>{syncFields[key]}</span>{key==='status'?<select aria-label={syncFields[key]} data-field={key} value={String(r.value[key]??'')} disabled={editorDisabled||r.invalid} onChange={e=>c.edit(r.key,key,e.currentTarget.value)}>{Object.entries(r.type==='initiative'?initiativeLabels:actionLabels).map(([value,label])=><option value={value} key={value}>{label}</option>)}</select>:key==='dueDate'?<Input aria-label={syncFields[key]} type="date" data-field={key} value={String(r.value[key]??'')} disabled={editorDisabled||r.invalid} onInput={e=>c.edit(r.key,key,e.currentTarget.value)} onChange={()=>{}}/>:<Textarea rows={2} aria-label={syncFields[key]} data-field={key} value={String(r.value[key]??'')} disabled={editorDisabled||r.invalid} onInput={e=>c.edit(r.key,key,e.currentTarget.value)} onChange={()=>{}}/>}</label>)}
      {r.type === 'action' && <PlanChoice record={r} disabled={editorDisabled || r.invalid} edit={c.edit}/>}
    </div>
    <details className="ui-disclosure" data-sync-json>
      <summary tabIndex={0}>高级：完整 JSON 与版本诊断{r.invalid && ' · JSON 格式无效'}</summary>
      <pre>{JSON.stringify({entityId:r.id,tips:r.tips.map(t=>t.revision),versions:r.rawVersions ?? r.versions},null,2)}</pre>
      <Textarea className="sync-json" rows={8} aria-label="合并版本 JSON"
        aria-describedby={r.invalid ? `${statusId}-json-error` : statusId} aria-invalid={r.invalid} disabled={editorDisabled}
        value={r.json} onInput={e=>c.edit(r.key,'json',e.currentTarget.value)} onChange={()=>{}}/>
      <div id={`${statusId}-json-error`} className="sync-json-error" role="status">
        {r.invalid && 'JSON 格式无效。请修正后保存，编辑仍保留。'}
      </div>
    </details>
    <footer className="sync-resolution-actions">
      {deletesRecord && <p id={`${statusId}-risk`} className="sync-risk">保存后，此记录将标记为已删除。原始版本仍保留。</p>}
      <p>{r.committed
        ? '重试会恢复已保留的本机版本。'
        : '保存会创建引用全部待解决分支的新版本，原始历史和来源笔记均保留。请在高级详情核对删除状态、来源引用和审核决定。'}</p>
      <div className="sync-controls">
        <Button className="quiet sync-discard" disabled={stale||!r.selected||r.saving} onClick={()=>c.discard(r.key)}>放弃编辑</Button>
        <Button className={deletesRecord ? 'danger' : 'primary ui-compact'} disabled={saveDisabled}
          aria-disabled={r.saving || undefined} aria-describedby={deletesRecord ? `${statusId}-risk` : undefined}
          onClick={()=>c.save(r.key)}>{r.committed ? '重试本地恢复' : deletesRecord ? '标记删除并保存到本地' : '保存解决结果到本地'}</Button>
      </div>
    </footer>
  </article>;
}
const inspectionLabels = {
  unchecked:'等待检查', checking:'正在检查', failed:'检查未完成',
  partial:'部分版本需要核对', conflicts:'有待解决的冲突', clear:'无待处理冲突',
};
export function SyncContent({model:m,callbacks:c}:{model:SyncModel;callbacks:SyncCallbacks}) {
  const status = syncInspectionStatus(m);
  return <>
  <header className="sync-header">
    <div><h2 id="sync-title" className="ui-heading">同步检查</h2><p>这里只检查本地版本；无法确认其他设备是否收到。</p></div>
    <div className="sync-controls"><Button className="quiet ui-compact" onClick={c.close}>关闭检查</Button><Button className="secondary ui-compact" data-sync-refresh disabled={m.running || Boolean(m.active)} onClick={c.refresh}>重新检查</Button></div>
  </header>
  <div className="sync-body">
  <div className="sync-inspection" data-state={status}>
    <div role="status" data-sync-status>
      <p className="sync-inspection-label">{inspectionLabels[status]}{status === 'conflicts' && ` · ${m.records.length} 条`}</p>
      <Feedback message={m.message} diagnostic={m.detail}/>
      {status === 'failed' && m.records.length > 0 && <p>下方为上次检查的结果。请重新检查后再选择版本。</p>}
    </div>
    {m.cacheWarning&&<p role="status" className="sync-risk">{m.cacheWarning}</p>}
    {m.warnings.length>0&&<Feedback message="部分版本需要核对；原文件和历史均保留。缺失历史请等待文件到达后重新检查；损坏文件请从保留的副本恢复。" diagnostic={m.warnings.join('\n')}/>}
    {!m.records.length && (status === 'clear' || status === 'partial') && <p>{status === 'partial' ? '未发现可解决的冲突，请先核对上方异常详情。' : '现有版本中未发现待处理冲突。'}</p>}
  </div>
  {m.records.length > 0 && <nav className="sync-records" aria-label="冲突记录"><h3>冲突记录</h3>
    {m.records.map(r => <Button key={r.key} className="quiet ui-row" aria-current={m.active === r.key || undefined}
      disabled={m.running || Boolean(m.active && m.active !== r.key) || r.saving} onClick={() => c.jump(r.key)}>{r.name}</Button>)}
  </nav>}
  {m.records.map(r=><ConflictComparison key={r.key} record={r} callbacks={c} stale={status === 'failed'} inert={m.running||Boolean(m.active&&m.active!==r.key)}/>)}
  </div>
</>;}
export function syncView(container:HTMLElement,callbacks:SyncCallbacks) {const root=createRoot(container);return {render(model:SyncModel){flushSync(()=>root.render(<SyncContent model={model} callbacks={callbacks}/>));}};}
export function FileConflictContent({copy,reload}:{copy:()=>unknown;reload:()=>unknown}) {
  return <><h2 id="conflict-heading">文件已在外部修改</h2>
    <p>当前编辑仍保留。可以另存一份，或载入磁盘版本。</p>
    <div id="file-conflict-status" role="status"/>
    <div className="sync-controls">
      <Button busyOnAction id="copy" className="primary" onClick={copy}>将我的编辑另存为副本</Button>
      <Button busyOnAction id="reload" onClick={reload}>载入磁盘版本（放弃当前编辑）</Button>
    </div></>;
}
export function fileConflictView(container:HTMLElement,copy:()=>unknown,reload:()=>unknown) {
  const root=createRoot(container);
  flushSync(()=>root.render(<FileConflictContent copy={copy} reload={reload}/>));
}
