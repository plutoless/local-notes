import type {KeyboardEvent} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Button} from './components';
import {Field, FieldLabel, FieldDescription} from './ui/field';
import type {LibraryControlsModel, LibraryCallbacks, LibraryNote} from './library-model';
function Controls({model, callbacks}: {model:LibraryControlsModel; callbacks:LibraryCallbacks}) {
  const {order, archives, topic, topics, directory, count, progress, detail, refreshing, previous, next} = model;
  const recent = order === 'recent';
  const selecting = recent && model.selectionCount !== undefined;
  return <>
    {!recent && <div className="library-filter-group" role="group" aria-label="笔记筛选与管理">
      <label className="library-browse-control">排序
        <select id="library-order" aria-label="排序" value={order} onChange={event=>callbacks.filter('order',event.target.value)}>
          <option value="current">非归档优先</option><option value="path">路径</option><option value="title">标题</option>
        </select>
      </label>
      <label className="library-browse-control">归档范围
        <select id="library-archives" aria-label="归档范围" value={archives} onChange={event=>callbacks.filter('archives',event.target.value)}>
          <option value="include">包含归档</option><option value="exclude">不含归档</option><option value="only">仅归档</option>
        </select>
      </label>
      <label className="library-browse-control">主题
        <select id="library-topic" aria-label="筛选主题" value={topic} onChange={event=>callbacks.filter('topic',event.target.value)}>
          <option value="">全部主题</option><option value="uncategorized">未分类</option>
          {topics.map(item=><option key={item.entityId} value={item.entityId}>{item.description}</option>)}
        </select>
      </label>
      <div className="library-topic-actions">
        <Button id="library-create-topic" className="quiet ui-compact" onClick={event=>callbacks.createTopic(event.currentTarget)}>新建主题</Button>
        <Button id="library-rename-topic" className="quiet ui-compact" disabled={!topics.some(item=>item.entityId===topic)} onClick={event=>callbacks.renameTopic(event.currentTarget)}>重命名主题</Button>
      </div>
    </div>}
    <div className="library-location-group" role="group" aria-label="笔记库导航">
      {recent && model.showRecent && <Button id="recent-select" className="quiet ui-compact" onClick={callbacks.toggleSelection}>
        {selecting ? '取消多选' : '多选'}
      </Button>}
      {selecting && <>
        <span id="library-location" role="status">已选 {model.selectionCount} 篇</span>
        <Button id="recent-link" className="quiet ui-compact" disabled={!model.selectionCount}
          onClick={event=>callbacks.classify(event.currentTarget)}>关联到…</Button>
      </>}
      {model.showRecent && !selecting && <Button id="library-recent" className="quiet ui-compact" onClick={callbacks.toggleRecent}>
        {recent ? '返回笔记库' : '最近笔记'}
      </Button>}
      {recent ? !selecting && <span id="library-location">按创建或修改时间排列</span> : <>
        <span id="library-location">{directory==='*'?'全部目录':directory||'/'}</span>
        <Button id="library-back" className="quiet ui-compact" disabled={directory==='*'} onClick={callbacks.parent}>上一级目录</Button>
      </>}
      <Button id="library-refresh" className="quiet ui-compact" disabled={refreshing} onClick={callbacks.refresh}>刷新</Button>
    </div>
    <div className="ui-pagination" role="group" aria-label="笔记分页">
      <p id="library-page" role="status">{count}</p>
      <Button id="library-previous" className="quiet ui-compact" disabled={!previous} onClick={()=>callbacks.page(-1)}>上一页</Button>
      <Button id="library-next" className="quiet ui-compact" disabled={!next} onClick={()=>callbacks.page(1)}>下一页</Button>
    </div>
    <div id="library-progress" className={progress || detail ? 'library-progress-active' : undefined}>
      <span role="status">{progress}</span>
      {detail&&<details><summary>查看详情</summary><pre>{detail}</pre></details>}
    </div>
  </>;
}

const generatedPath = /^Notes\/note-(?:\d{13}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.md$/i;

function navigateRecent(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing) return;
  const row = event.currentTarget;
  const target = event.key === 'ArrowDown' ? row.nextElementSibling
    : event.key === 'ArrowUp' ? row.previousElementSibling
    : event.key === 'Home' ? row.parentElement?.firstElementChild
    : event.key === 'End' ? row.parentElement?.lastElementChild : null;
  if (target instanceof HTMLButtonElement) {
    event.preventDefault();
    target.focus();
  }
}

function recentTime(modified: number) {
  const date = new Date(modified * 1000);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return date.toLocaleTimeString('zh-CN', {hour: '2-digit', minute: '2-digit'});
  return date.toLocaleDateString('zh-CN', {year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric', month: 'numeric', day: 'numeric'});
}

interface RowsModel {recent?: boolean; selection?: ReadonlyMap<string, LibraryNote>|null; toggle?: (note:LibraryNote)=>void; notes:LibraryNote[]; directories:string[]; selectedPath?:string; empty:string; root:boolean; open:(path:string)=>void; browse:(path:string)=>void}
export function LibraryRows({recent,selection,toggle,notes,directories,selectedPath,empty,root,open,browse}:RowsModel) {
  return <>
    {(root || directories.length > 0) && <div className="library-directory-links" role="group" aria-label="浏览目录">
      {root&&<Button className="quiet ui-compact" busyOnAction onClick={()=>browse('')}>浏览目录</Button>}
      {directories.map(path=><Button className="quiet ui-compact" busyOnAction key={path} onClick={()=>browse(path)}>目录：{path}</Button>)}
    </div>}
    {empty&&<p className="no-items library-empty" role="status">{empty}</p>}
    {notes.map(note=>{
      const selected = !selection && note.path === selectedPath;
      const checked = selection?.has(note.path);
      return <Button key={note.path} data-path={note.path} className={`quiet ui-row card library-note-row${selected?' selected':''}`}
        title={recent ? note.path : undefined} onKeyDown={recent ? navigateRecent : undefined}
        aria-current={selected?'true':undefined} aria-pressed={checked} onClick={()=>selection ? toggle?.(note) : open(note.path)}>
        {selection && <span className="recent-check" aria-hidden="true">{checked ? '✓' : ''}</span>}
        <h3>{note.title}</h3>
        <p>{note.excerpt||'暂无正文摘要'}</p>
        <span className="library-note-meta">
          <small>{note.archived?'归档 · ':''}{recent && generatedPath.test(note.path)
            ? <>Notes/<span className="sr-only">{note.path.slice(6)}</span></> : note.path}</small>
          <small>{note.modified === undefined ? '文件修改时间未知' : recent ? recentTime(note.modified) : '修改：'+new Date(note.modified*1000).toLocaleDateString()}</small>
        </span>
      </Button>;
    })}
  </>;
}

interface LinkFields {
  notes: LibraryNote[];
  initiatives: {entityId:string; title:string}[];
  topics: LibraryControlsModel['topics'];
}
function RecentLinkFields({notes, initiatives, topics}:LinkFields) {
  return <>
    <Field>
      <FieldLabel htmlFor="recent-initiative">事项</FieldLabel>
      <select id="recent-initiative" name="initiativeId" disabled={!initiatives.length}>
        <option value="">{initiatives.length ? '不关联事项' : '暂无可关联的事项'}</option>
        {initiatives.map(item=><option value={item.entityId} key={item.entityId}>{item.title}</option>)}
      </select>
      <FieldDescription>新关联的笔记会出现在事项的「参考资料」中。</FieldDescription>
    </Field>
    <Field>
      <FieldLabel htmlFor="recent-topic">主题</FieldLabel>
      <select id="recent-topic" name="topicId" disabled={!topics.length}>
        <option value="">{topics.length ? '不关联主题' : '暂无可关联的主题'}</option>
        {topics.map(item=><option value={item.entityId} key={item.entityId}>{item.description}</option>)}
      </select>
    </Field>
    <section className="note-info-section">
      <h3>已选 {notes.length} 篇笔记</h3>
      {notes.map(note=><div className="recent-link-note" key={note.path}>
        {note.title}<div className="note-info-help">{note.path}</div>
      </div>)}
    </section>
  </>;
}

export function libraryView(container:HTMLElement, tools:HTMLElement, callbacks:LibraryCallbacks) {
  const controls=createRoot(tools); let rows:Root|null=null, fields:Root|null=null; let rowModel:RowsModel|null=null;
  return {
    controls(model:LibraryControlsModel) {
      const focused=document.activeElement instanceof HTMLElement ? document.activeElement.id : '';
      flushSync(()=>controls.render(<Controls model={model} callbacks={callbacks}/>));
      const control=focused&&tools.querySelector<HTMLButtonElement>('#'+focused);
      if(['library-previous','library-next'].includes(focused)&&control&&control.disabled) (tools.querySelector<HTMLButtonElement>('#library-previous:not(:disabled)') || tools.querySelector<HTMLButtonElement>('#library-next:not(:disabled)') || tools.querySelector<HTMLButtonElement>('#library-refresh:not(:disabled)'))?.focus({preventScroll:true});
    },
    rows(model:RowsModel) {rowModel=model; rows ||= createRoot(container); flushSync(()=>rows!.render(<LibraryRows {...model}/>));},
    selection(selection?:RowsModel['selection']) {
      if (rowModel) this.rows({...rowModel, selection});
    },
    linkFields(form:HTMLFormElement, model:LinkFields|null) {
      fields ||= createRoot(form);
      flushSync(()=>fields!.render(model && <RecentLinkFields {...model}/>));
    },
    release() {if(rows){flushSync(()=>rows!.unmount());rows=null;rowModel=null;}}
  };
}
