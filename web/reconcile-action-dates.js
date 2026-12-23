import {fingerprint} from './initiatives.js';

export function sameCommitment(left, right) {
  return left.candidateType === 'action' && right.candidateType === 'action'
    && left.description.trim() === right.description.trim() && left.placement.trim() === right.placement.trim();
}

// Compare passages verbatim. A broader selection may replace a suggestion
// only when it independently supplied every passage in the narrower one.
export function coversAction(wider, narrower) {
  if (!sameCommitment(wider, narrower) || wider.sources.length <= narrower.sources.length ||
      new Set(wider.sources.map(s => s.suggestedDate).filter(Boolean)).size < 2) return false;
  return narrower.sources.every(old => wider.sources.some(source =>
    ['path', 'quote', 'fingerprint', 'start', 'end'].every(key => old[key] === source[key])
    && (!old.noteFingerprint || old.noteFingerprint === source.noteFingerprint)));
}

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
    return [{...candidate, description: candidate.description.trim(), placement: candidate.placement.trim(), sources, inputFingerprint: fingerprint(JSON.stringify(keys))}];
  });
}
