import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Button} from './components';
import {ActionStatus, type ActionRecord} from './actions';

type Plan = {actions:ActionRecord[]; hasMore:boolean};
export function todayReminder(container:HTMLElement, openToday:()=>unknown) {
  const root = createRoot(container);
  return (plan?:Plan|null, failed = false) => {
    const first = plan?.actions[0]?.description;
    const count = plan && (plan.hasMore ? plan.actions.length + '+' : String(plan.actions.length));
    const preview = first || (failed ? '查看计划' : plan ? '暂无待办' : '正在读取…');
    flushSync(() => root.render(plan === null ? null :
      <Button className="quiet ui-compact" onClick={openToday} title={first || '查看今天'}>
        <span>今天</span>
        <span className="today-count">{count ?? '…'}</span>
        <span className="today-preview">{preview}</span>
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" aria-hidden="true">
          <path d="m5 2 5 5-5 5" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
      </Button>));
  };
}

export function todaySidebar(container:HTMLElement, allActions:()=>unknown, openToday:()=>unknown, retry:()=>unknown) {
  const root = createRoot(container);
  return (plan?:Plan|null, failed = false) => flushSync(() => root.render(plan === null ? null : <>
    <div className="today-heading">
      <h2 id="today-heading">今天</h2>
      <Button className="quiet ui-compact" onClick={allActions}>全部行动</Button>
    </div>
    {failed ? <div role="alert">今天的计划暂时无法读取。<Button onClick={retry}>重试</Button></div>
      : !plan ? <p role="status">正在读取计划…</p>
      : !plan.actions.length ? <p>今天还没有安排行动。</p>
      : <ol>{plan.actions.map(action => <li key={action.entityId}>
          <span>{action.description}</span>
          <ActionStatus status={action.status}/>
        </li>)}</ol>}
    {plan?.hasMore && <Button className="quiet ui-compact" onClick={openToday}>查看今天</Button>}
  </>));
}
