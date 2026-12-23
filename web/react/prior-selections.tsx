import type {ReactNode} from 'react';
import {Button} from './components';
import type {FocusAction} from './focus';

export type PlanGroup = 'today' | 'toPlan' | 'yesterday' | 'earlier';
export interface PlanPage {actions:FocusAction[]; hasMore:boolean; limit:number; offset:number}
export type ChangePage = (group:PlanGroup, offset:number, limit:number)=>unknown;

const labels = {today:'今天', toPlan:'待安排', yesterday:'昨天未完成', earlier:'更早未完成'};
const maxRows = 99;

export function PlanControls({group, page, change, busy}:{
  group:PlanGroup; page:PlanPage; change:ChangePage; busy?:boolean;
}) {
  const {offset, limit, hasMore} = page;
  if (!offset && !hasMore) return null;
  if (limit < maxRows) return <Button busyOnAction disabled={busy}
    aria-label={group === 'today' ? undefined : '展开更多（' + labels[group] + '）'}
    onClick={() => change(group, 0, Math.min(maxRows, limit + 50))}>
    {group === 'today' ? '展开更多行动' : '展开更多'}
  </Button>;
  return <div className="ui-pagination" role="group" aria-label={labels[group] + '翻页'}>
    <Button busyOnAction disabled={busy || !offset} onClick={() => change(group, Math.max(0, offset - limit), limit)}>上一页</Button>
    <Button busyOnAction disabled={busy || !hasMore} onClick={() => change(group, offset + limit, limit)}>下一页</Button>
  </div>;
}

export function PriorSelections({pages, actionRow, change, busy}:{
  pages:Record<PlanGroup, PlanPage>;
  actionRow:(action:FocusAction, position:'prior'|'toPlan', showDate:boolean)=>ReactNode;
  change:ChangePage; busy?:boolean;
}) {
  return <>{(['toPlan', 'yesterday', 'earlier'] as const).map(group => {
    const page = pages[group];
    if (!page.actions.length) return null;
    return <section key={group} data-focus-section={group} aria-label={labels[group]}>
      <h2 className="ui-heading">{labels[group]}</h2>
      {page.actions.map(action => actionRow(action, group === 'toPlan' ? 'toPlan' : 'prior', group === 'earlier'))}
      <PlanControls group={group} page={page} change={change} busy={busy}/>
    </section>;
  })}</>;
}
