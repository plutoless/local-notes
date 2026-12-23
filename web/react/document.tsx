import {createRoot} from 'react-dom/client';
import {Input} from './ui/input';
import {Button} from './components';
import {flushSync} from 'react-dom';
/** Mount-once document slots: feature views own their descendants. */
export function mountDocument(container:HTMLElement) {
  const root=createRoot(container);
  flushSync(()=>root.render(<>
    <div className="app home">
      <aside id="shell" className="shell"></aside>
      <section className="collection">
        <header>
          <div className="notes-heading">
            <h1>笔记</h1>
            <details id="notes-options">
              <summary aria-label="更多选项" title="更多选项"><span aria-hidden="true">•••</span></summary>
              <div className="notes-menu">
                <span id="notes-root"></span>
                <Button id="notes-select">批量整理笔记</Button>
                <Button data-destination="initiatives">项目与进展</Button>
                <Button data-destination="organize">AI 整理与提取待办</Button>
                <Button id="notes-sync">同步检查</Button>
                <Button id="show-workspace">完整工作区</Button>
                <Button id="notes-refresh">刷新笔记</Button>
                <Button id="notes-choose">选择本地目录</Button>
              </div>
            </details>
            <Button id="new-note" title="新建笔记 (⌘N)" aria-label="新建笔记" aria-keyshortcuts="Meta+N" aria-haspopup="dialog">
              <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M10 3v14M3 10h14"/></svg>
            </Button>
          </div>
          <h1 id="view-title">今天</h1>
          <label className="ui-field"><span>搜索</span><Input
            id="search"
            placeholder="搜索标题与正文…"
            aria-label="搜索笔记" aria-invalid="false"
          /></label>
          <div id="notes-today"/>
        </header>
        <div id="library-tools" hidden={true}></div>
        <div id="organize-tools" hidden={true}>
          <Button id="ai-review-jump" className="quiet ui-compact">跳到已保存的建议</Button>
          <div id="organization-react"></div>
          <section className="organization-stage" aria-labelledby="ai-review-title">
            <h2 id="ai-review-title" tabIndex={-1}>核对已保存的建议</h2>
            <p>建议需逐条确认。历史计划不代表当前承诺；请结合来源判断。</p>
            <div id="ai-review-feedback" className="ui-feedback" data-state="failed" role="status"></div>
            <div id="ai-results"></div>
            <div className="organization-actions ui-pagination"><Button id="ai-results-previous" className="secondary" disabled>上一页建议</Button><Button id="ai-results-next" className="secondary" disabled>下一页建议</Button></div>
          </section>
        </div>

        <div id="action-tools" hidden={true}></div>
        <div id="initiative-tools" hidden={true}></div>
        <p id="index-state" role="status">正在打开目录…</p>
        <div id="items"></div>
      </section>
      <section id="today-sidebar" aria-labelledby="today-heading"/>
      <main>
        <section id="workspace-context" aria-label="事项上下文" hidden={true}></section>
        <div id="workspace-detail">
        <div id="empty" className="empty">
          <div className="notes-placeholder">
            <svg aria-hidden="true" width="52" height="52" viewBox="0 0 52 52" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <rect x="10" y="5" width="33" height="42" rx="5"/><path d="M7 15h6M7 26h6M7 37h6M20 16h15M20 24h15M20 32h9"/>
            </svg>
            <h2>选择一篇笔记</h2>
            <p>或按 <kbd>⌘ N</kbd> 新建</p>
          </div>
          <h2>尚未打开内容</h2>
          <p>从列表选择内容，或打开「随手记」。</p>
        </div>
        <div id="editor" hidden={true}>

        </div>
        <div id="action-editor" hidden={true}></div>
        <div id="initiative-editor" hidden={true}>
          <div className="toolbar"><Button id="initiative-back">‹ 行动与资料</Button></div>

        </div>
        </div>
      </main>
    </div>
    <div id="notice" role="status" hidden={true}></div>
    <dialog id="conflict" className="ui-panel ui-modal" aria-labelledby="conflict-heading"/>
</>));
}
