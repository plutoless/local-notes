import {fingerprint} from './initiatives.js';

// Only compare validated suggestions from the same selection. Never combine a
// fresh analysis with a saved card, which may already have a review or draft.
export function reconcileActionDates(suggestions, noteFingerprints) {
  const groups = new Map();
  const items = suggestions.map(candidate => {
    if (candidate.candidateType !== 'action' || !candidate.sources.some(s => s.suggestedDate)) return null;
    const key = JSON.stringify([candidate.description.trim(), candidate.placement.trim()]);
    if (!groups.has(key)) groups.set(key, {dates: new Set(), sources: new Map()});
    const group = groups.get(key);
    for (const source of candidate.sources) {
      if (source.suggestedDate) group.dates.add(source.suggestedDate);
      const identity = JSON.stringify([source.path, source.start, source.end, source.fingerprint, source.quote, source.suggestedDate]);
      group.sources.set(identity, source);
    }
    return group;
  });

  return suggestions.flatMap((candidate, index) => {
    const group = items[index];
    if (!group || group.dates.size < 2) return [candidate];
    if (group.emitted) return [];
    group.emitted = true;
    // Stable source order lets a reversed selection reuse the same receipt.
    const keys = [...group.sources.keys()].sort();
    // A correction appended beyond a fragment also invalidates the comparison.
    const sources = keys.map(key => {
      const source = group.sources.get(key);
      return {...source, noteFingerprint: noteFingerprints.get(source.path)};
    });
    return [{...candidate, sources, inputFingerprint: fingerprint(JSON.stringify(keys))}];
  });
}
