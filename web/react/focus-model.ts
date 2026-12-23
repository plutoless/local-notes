export function focusDirections(index:number, visibleCount:number, hasPrevious:boolean, hasNext:boolean) {
  return [
    ...(index > 0 || hasPrevious ? [-1] : []),
    ...(index < visibleCount - 1 || hasNext ? [1] : [])
  ];
}

export function focusReturnIndex(keys:readonly string[], key:string, previousIndex:number) {
  const match = keys.indexOf(key);
  return match >= 0 ? match : Math.min(previousIndex, keys.length - 1);
}

/** Calculate a bounded reorder without changing identity or rewriting neighbors. */
export function focusPosition(actions:readonly {focusPosition:number}[], index:number, direction:number):number {
  const neighbor=actions[index+direction];
  if(!neighbor || ![-1,1].includes(direction)) throw Error('无法移动此行动。');
  const beyond=actions[index+direction*2];
  const position=beyond?(neighbor.focusPosition+beyond.focusPosition)/2:neighbor.focusPosition+direction;
  if(!Number.isFinite(position)||position===neighbor.focusPosition||position===beyond?.focusPosition) throw Error('计划顺序过于接近，请先移出再加入此行动。');
  return position;
}

// dailyPlan has already resolved the current selection for each Action.
// The input is a local date label. Use calendar fields in a fixed zone so
// neither a UTC offset nor a daylight-saving transition can shift that label.
export function groupPriorSelections<T extends {plannedDate?:string|null}>(prior:readonly T[], day:string) {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() - 1);
  const previous = date.toISOString().slice(0, 10);
  const yesterday:T[] = [], earlier:T[] = [];
  for (const action of prior) {
    if (action.plannedDate === previous) yesterday.push(action);
    else earlier.push(action);
  }
  return {yesterday, earlier};
}
