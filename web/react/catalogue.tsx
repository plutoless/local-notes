import {InitiativeRows, InitiativeLinks, InitiativeDecisions, InitiativeSummary, InitiativeEditor, type InitiativeRecord} from './initiatives';
import {ActionHistory, ActionRows, ActionSourceEvidence} from './actions';
import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {OrganizationContent, OrganizationSettings, type OrganizationModel, type OrganizationCallbacks} from './organization';
import {NoteFields,Classification,TaskFormActions} from './note-forms';
import {SearchContent} from './search';
import type {SearchRow, SearchScope} from './search-model';
import {Button} from './components';
import {CandidateReviewContent} from './candidate-review';
import {FileConflictContent, SyncContent, type ConflictRecord, type SyncCallbacks} from './sync';
import {ReferenceDesk} from './reader';
import {LeaveContent} from './overlays';
import {Input} from './ui/input';
import {Textarea} from './ui/textarea';
import {LibraryRows} from './library';
import {ShellContent} from './shell';
import {FocusContent, type FocusCallbacks} from './focus';
export function mountLibraryCatalogue(container:HTMLElement, icon:(name:string)=>string = ()=>'') {
  const root=createRoot(container);
  const noop=()=>{};
  const callbacks:FocusCallbacks={openAction:noop,navigate:noop,createInitiative:noop,openInitiative:noop,recover:noop,plan:noop,remove:noop,move:noop,page:noop,waiting:noop,resume:noop,removeReading:noop,status:state=>state === 'waiting' ? '等待中' : state === 'in-progress' ? '进行中' : '待办',overdue:()=>false};
  const organizationPath = '研究/中文长路径.md';
  const organizationText = '历史计划需要逐条核对，当前适用性待确认。';
  const organizationBatch = {path:organizationPath,start:0,end:organizationText.length,total:organizationText.length,text:organizationText,fragmentId:'synthetic-preview'};
  const organization:OrganizationModel = {
    search:'',directory:'*',directories:['研究/长中文目录'],
    notes:[{path:organizationPath,title:'跨目录研究资料与长中文标题'}], selected:[organizationPath],
    inventory:'本页 1 篇。来自当前本机索引。',retry:false,previous:false,next:false,
    running:false,previewing:false,configured:true,covered:0,batches:[organizationBatch],
    request:'服务地址：https://service.example/v1/chat/completions\n模型：示例模型\n\n' + JSON.stringify(organizationBatch),
    status:'预览已就绪，请核对后发送。',statusState:'idle',
    service:'已设置：示例模型',address:'https://service.example/v1/chat/completions',
    model:'示例模型',token:'',savedCredential:true,settingsPending:false,settingsError:''
  };
  const organizationCallbacks:OrganizationCallbacks={search:noop,directory:noop,select:noop,page:noop,retry:noop,preview:noop,send:noop,cancel:noop,configure:noop,setting:noop,save:noop};
  const revision={revision:'catalogue-revision',description:'逐字保留需要人工核对的长中文来源与行动内容'.repeat(3),status:'todo',modifiedAt:'2026-11-20'};
  const initiative:InitiativeRecord={entityId:'catalogue-initiative',revision:'example',workspaceId:'synthetic',title:'长期中文事项目标与进展以及下一步安排'.repeat(4),goal:'核对原文',progress:'已核对来源路径。',status:'active',sources:[]};
  const alternateRevision={...revision,revision:'catalogue-other',description:'另一个待核对的完整分支'};
  const conflict:ConflictRecord={key:'catalogue-conflict',id:'catalogue',type:'action',name:'行动：人工核对来源与版本',versions:[revision,alternateRevision],tips:[revision,alternateRevision],incomplete:false,cyclic:false,selected:revision.revision,value:revision,json:'{待修正',invalid:true,committed:false,saving:false,message:'JSON 格式无效。请修正后保存，编辑仍保留。',detail:''};
  const syncCallbacks:SyncCallbacks={close:noop,refresh:noop,jump:noop,choose:noop,edit:noop,discard:noop,save:noop,recover:noop};
  root.render(<><h2>Library and reading</h2>
    <div className="flex flex-wrap gap-2"><Button className="primary">主要操作</Button><Button className="secondary">保存笔记</Button><Button className="quiet ui-compact">次要操作</Button><Button disabled>暂不可用</Button></div>
    <h3>Reference desk</h3><ReferenceDesk path="研究/同名资料/中文长路径.md" hidden={false} collapse={noop} organize={noop}/>
    <label>笔记标题<Input aria-label="示例笔记标题" defaultValue="明确编辑与阅读"/></label><label>Markdown 正文<Textarea aria-label="示例笔记正文" defaultValue="## 保留原文"/></label>
    <LeaveContent model={{label:'笔记',failure:'保存失败，编辑仍保留。',committed:false}} choose={noop}/>
    <LibraryRows notes={[{path:'研究/中文长路径.md',title:'这是用于检查长中文标题换行与键盘选中状态的笔记标题',excerpt:'逐字保留来源摘要；生产列表不会在组件内访问存储。',modified:1000}]} directories={[]} selectedPath="研究/中文长路径.md" empty="" root={false} open={()=>{}} browse={()=>{}}/>
    <h2>Capture, location and classification</h2>
    <section className="note-task-sheet">
      <div className="ui-drawer-body">
      <form id="catalogue-note-task" className="note-task-form" onSubmit={event => event.preventDefault()}>
        <NoteFields fields={[
          {id:'catalogue-capture',label:'标题',optional:true,help:'标题或正文至少填一项。',value:'保留中文标题与文本选择'},
          {id:'catalogue-body',label:'正文',optional:true,multiline:true,value:'保留 Markdown 正文'},
          {id:'catalogue-location',label:'笔记相对路径',value:'研究/很长的中文目录/资料.md',help:'以 .md 结尾，路径相对于笔记目录。'},
          {id:'catalogue-topic',label:'主题名称',required:true,invalid:true,error:'请填写主题名称。'}
        ]}/>
      </form>
      <Classification kind="topic" items={[{id:'example',title:'跨目录研究资料归类与长中文内容',checked:true}]} create={noop} change={noop}/>
      <Classification kind="initiative" items={[{id:'example',title:'研究事项',checked:true,open:noop},{id:'other',title:'另一项研究',checked:false,disabled:true}]} change={noop}/>
      </div>
      <div className="ui-drawer-footer"><TaskFormActions formId="catalogue-note-task" cancel={noop} submitLabel="保存"/></div>
    </section>
    <h2>Actions, sources and history</h2>
    <ActionRows rows={[
      {entityId:'catalogue-action',description:'核对研究资料并记录下一步'.repeat(5),status:'waiting',dueDate:'2020-01-01',waitingOn:'等待对方确认完整的材料与研究方案',sources:[],overdue:true,initiativeName:'独立行动'},
      {entityId:'catalogue-action-done',description:'核对来源路径',status:'completed',sources:[],overdue:false,initiativeName:'研究事项'}
    ]} selected="catalogue-action" empty="" open={noop}/>
    <section className="action-source" aria-label="行动来源示例">
      <ActionSourceEvidence source={{path:'研究/长中文来源路径.md',quote:'- [ ] 核对 **原始研究资料**\n  再确认具体行动。',fingerprint:'synthetic'}}/>
    </section>
    <section aria-label="行动历史示例">
      <ActionHistory records={[{...revision,entityId:'catalogue-action',workspaceId:'synthetic',focusPosition:null,sources:[],parents:[]}]}/>
    </section>
    <h2>Navigation and Today</h2>
    <div className="app home"><aside className="shell"><ShellContent model={{page:'focus',root:'样本笔记/用于检查很长中文目录名称与路径的目录',count:''}} callbacks={{navigate:noop,capture:noop,search:noop,choose:noop,icon}}/></aside><section className="collection"><div id="items"><FocusContent model={{
      day:'2026-12-21',
      pages:{
        today:{actions:[{entityId:'catalogue-focus',description:'这是用于检查中文长描述换行、键盘焦点与管理操作的今天行动',status:'todo',plannedDate:'2026-12-21',focusPosition:1}],hasMore:false,offset:0,limit:7},
        toPlan:{actions:[{entityId:'catalogue-legacy',description:'核对旧资料的来源',status:'todo',focusPosition:2}],hasMore:false,offset:0,limit:7},
        yesterday:{actions:[{entityId:'catalogue-sunday',description:'确认校对意见',status:'todo',plannedDate:'2026-12-20',focusPosition:1}],hasMore:false,offset:0,limit:7},
        earlier:{actions:[{entityId:'catalogue-friday',description:'整理评审记录',status:'in-progress',plannedDate:'2026-12-18',dueDate:'2026-12-23',focusPosition:1}],hasMore:false,offset:0,limit:7}
      },
      waiting:{actions:[{entityId:'catalogue-waiting',description:'等待确认资料范围',status:'waiting',waitingOn:'等待对方回复',focusPosition:null}],hasMore:false},initiatives:{actions:[{entityId:'catalogue-current',title:'核对研究资料',progress:'已整理目录，下一步核对来源。'}],hasMore:false},recent:[{path:'研究/长中文路径.md',title:'保留原文身份并继续阅读',fingerprint:'demo',scroll:{}},{path:'归档/'+ '长文件名'.repeat(16)+'.md',title:'保留原文身份并继续阅读',fingerprint:'demo',scroll:{}}]}} callbacks={callbacks}/></div></section></div>
    <h2>Organization and outbound preview</h2><OrganizationContent model={organization} callbacks={organizationCallbacks}/>
    <h3>Device service settings</h3><OrganizationSettings model={organization} callbacks={organizationCallbacks}/>
    <h3>Candidate evidence review</h3><CandidateReviewContent model={{busy:false,destinations:[{entityId:'example',title:'已有的长期研究事项',status:'active'}],cards:[{record:{entityId:'catalogue-candidate',workspaceId:'synthetic',revision:'example',description:'逐条核对历史计划与长中文证据后再明确确认下一步'.repeat(3),candidateType:'action',placement:'独立行动',reasoning:'原文提到核对资料，未确认当前承诺。',relevance:'当前适用性无法确认',sources:[{path:'研究/长中文来源.md',quote:'- [ ] 历史计划仅供核对，不会自动转成行动',start:0,end:30,fingerprint:'synthetic-fingerprint',fragmentId:'synthetic'}]},description:'',dueDate:'',target:'example',dirty:true,disclosures:{'确认前编辑建议':true}}]}} callbacks={{activate:noop,edit:noop,dueDate:noop,target:noop,disclosure:noop,source:noop,decide:noop,recover:noop}}/>
    <h2>Synchronization and file conflicts</h2>
    <section className="sync-panel ui-panel"><SyncContent model={{records:[conflict],warnings:[],running:false,checked:true,active:conflict.key,message:'',detail:''}} callbacks={syncCallbacks}/></section>
    <section className="ui-panel" aria-labelledby="conflict-heading"><FileConflictContent copy={noop} reload={noop}/></section>

    <section aria-label="事项工作区示例">
      <h2>Initiative workspace</h2>
      <InitiativeRows records={[initiative]} selected={initiative.entityId} empty="" open={noop}/>
      <InitiativeSummary record={initiative}/>
      <InitiativeLinks sources={[
        {path:'研究/长中文参考资料.md',quote:'逐字保留原文',fingerprint:'example',role:'reference'},
        {path:'归档/迁移前资料.md',quote:'保留原文',fingerprint:'example',role:'reference',warning:'来源已移至 归档/迁移后资料.md，请核对后保存。',resolvedPath:'归档/迁移后资料.md'}
      ]} selected="研究/长中文参考资料.md" open={noop}/>
      <h3>Editing and lifecycle decisions</h3>
      <div className="ui-drawer-body"><InitiativeEditor example/></div>
      <InitiativeDecisions choices={[{action:{...revision,entityId:'example',workspaceId:'synthetic',focusPosition:null,sources:[]},value:''}]} targets={[]}/>
    </section>
    <h2>Global search</h2><SearchCatalogue/>
  </>);
  return ()=>root.unmount();
}

const cataloguePassage = '保留来源片段与只读任务标记 - [ ] 核对资料';
const catalogueContext = `# 研究资料\n\n${cataloguePassage}\n\n下次继续核对来源。`;
const catalogueSearchRow: SearchRow = {
  note: {
    identity:'catalogue-search', workspaceId:'synthetic', type:'note', path:'研究/中文长路径.md',
    passageStart:1, fingerprint:'synthetic', entityId:'研究/中文长路径.md',
    title:'核对长期事项与资料来源的完整中文标题以及下一步行动安排'.repeat(3),
    contextLabel:'研究/中文长路径.md · 1', passage:cataloguePassage, locator:'研究/中文长路径.md'
  },
  query:'来源', text:cataloguePassage
};

function SearchCatalogue() {
  const [scope, setScope] = useState<SearchScope>('note');
  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<'loading'|'partial'|'unavailable'|'error'>();
  const available = scope === 'all' || scope === 'note';
  const tone = state === 'partial' || state === 'unavailable' ? 'warning' : state;
  const statuses = {
    loading:'正在搜索…',
    partial:'索引未完整更新，请刷新重试',
    unavailable:'来源已改变或不可读取，请刷新重试',
    error:'搜索失败，请刷新重试'
  };
  const status = state ? statuses[state] : available ? '本页 1 条结果' : '没有匹配的内容';
  return <section className="search-dialog ui-panel" aria-label="搜索组件示例">
    <div className="search-actions" aria-label="搜索状态示例">
      <Button onClick={()=>setState(undefined)}>就绪</Button>
      <Button onClick={()=>setState('loading')}>加载中</Button>
      <Button onClick={()=>setState('partial')}>部分结果</Button>
      <Button onClick={()=>setState('error')}>失败</Button>
    </div>
    <SearchContent model={{scope, initialQuery:'来源', selected:catalogueSearchRow.note.identity, tone, status, previous:false, next:false,
      rows:available && tone!=='error' ? [{...catalogueSearchRow, expanded, text:expanded?catalogueContext:cataloguePassage}] : []}}
      callbacks={{scope:setScope, close:()=>setScope('note'), page:()=>{}, refresh:()=>setState(undefined),
        expand:(_row,toggle)=>setExpanded(value=>toggle?!value:true), copy:()=>{}, open:()=>setState('unavailable')}}/>
  </section>;
}
