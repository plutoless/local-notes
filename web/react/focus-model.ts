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

type Ranked = {focusPosition:number};
type Move = {index:number; position:number};

/** A swap normally needs one write. If offline appends tied the destination
 * ranks, move the neighbor the other way. A tie on both sides can require
 * opening a gap. All preparatory writes preserve the original visible order. */
export function focusMoves(actions:readonly Ranked[], index:number, direction:number,
  hasBefore = false, hasAfter = false):Move[] | null {
  const other = index + direction;
  if (!actions[index] || !actions[other] || ![-1,1].includes(direction)) throw Error('无法移动此行动。');
  const rank = (i:number) => actions[i]?.focusPosition;
  if (rank(other) !== rank(other + direction)) {
    return [{index, position:focusPosition(actions, index, direction)}];
  }
  if (rank(index) !== rank(index - direction)) {
    return [{index:other, position:focusPosition(actions, other, -direction)}];
  }
  const a = rank(index), b = rank(other);
  if (a !== b) {
    // Two adjacent tied groups. Split the gap between them without touching
    // either group's other members.
    const near = a + (b - a) / 3, far = b + (a - b) / 3;
    if (![near,far].every(Number.isFinite) || near === a || far === b || near === far) {
      throw Error('计划顺序过于接近，请先移出再加入此行动。');
    }
    return [{index:other, position:near}, {index, position:far}];
  }

  // Inside one tied group, shift its shorter exposed end together. The
  // entity-ID tie break keeps those rows in their prior relative order.
  const left = Math.min(index, other), right = left + 1;
  let start = left, end = right;
  while (rank(start - 1) === a) start--;
  while (rank(end + 1) === a) end++;
  const before = start > 0 || !hasBefore;
  const after = end < actions.length - 1 || !hasAfter;
  if (!before && !after) return null; // Need another page to locate a boundary.
  const side = before && (!after || left - start <= end - right) ? -1 : 1;
  const edge = side < 0 ? start : end;
  const boundary = rank(edge + side);
  const outer = boundary == null ? a + side : a / 2 + boundary / 2;
  const inner = a / 2 + outer / 2;
  if (!Number.isFinite(outer) || outer === boundary || inner === outer || inner === a) {
    throw Error('计划顺序过于接近，请先移出再加入此行动。');
  }
  const moves:Move[] = [];
  for (let i = edge; i < left || i > right; i -= side) moves.push({index:i, position:outer});
  moves.push({index:side < 0 ? right : left, position:inner});
  return moves;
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
