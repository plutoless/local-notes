import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Button} from './components';
import {ActionStatus, type ActionRecord} from './actions';

type Plan = {actions:ActionRecord[]; hasMore:boolean};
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
