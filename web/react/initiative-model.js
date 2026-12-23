// Keep all relationship rows, including multiple quotes and unavailable paths.
export function initiativeSources(sources, role, notes = []) {
  const links = sources.filter(source => source.role === role);
  if (role !== 'working-note' || !notes.length) return links;
  const times = new Map(notes.map(note => [note.path, note.modified]));
  return links.sort((a, b) => (times.get(b.path) ?? -Infinity) - (times.get(a.path) ?? -Infinity));
}
export function initiativeEnding(actions, initiatives, currentId, decisions = {}) {
  const unfinished = actions.filter(action => action.initiativeId === currentId && !['completed', 'canceled'].includes(action.status));
  return {
    choices: unfinished.map(action => {
      const decision = decisions[action.entityId];
      if (action.syncState || !decision?.kind || !decision.revision || decision.revision !== action.revision) return {action, value: ''};
      return {action, value: decision.kind === 'move' ? `move:${decision.target}` : decision.kind};
    }),
    targets: initiatives.filter(item => item.entityId !== currentId && item.status !== 'ended')
  };
}
