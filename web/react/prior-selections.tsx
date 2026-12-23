import type {ReactNode} from 'react';
import {groupPriorSelections} from './focus-model';

export function PriorSelections<T extends {plannedDate?:string|null}>({prior, day, actionRow}:{
  prior:readonly T[];
  day:string;
  actionRow:(action:T, section:'prior', showDate:boolean)=>ReactNode;
}) {
  const {yesterday, earlier} = groupPriorSelections(prior, day);
  return <>
    {yesterday.length > 0 && <section data-focus-section="yesterday" aria-label="昨天未完成">
      <h2 className="ui-heading">昨天未完成</h2>
      {yesterday.map(action => actionRow(action, 'prior', false))}
    </section>}
    {earlier.length > 0 && <section data-focus-section="earlier" aria-label="更早未完成">
      <h2 className="ui-heading">更早未完成</h2>
      {earlier.map(action => actionRow(action, 'prior', true))}
    </section>}
  </>;
}
