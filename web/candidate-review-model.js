export function validCandidateDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith('0000')
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

// Check only literal calendar dates. Relative language stays with the reviewer.
export function mismatchedDates(record) {
  const mismatches = new Set();
  for (const {quote, suggestedDate} of record.sources) {
    if (!suggestedDate) continue;
    const dates = [...quote.matchAll(/(?:^|[^0-9])([0-9]{4}-[0-9]{2}-[0-9]{2})(?![0-9])/g)]
      .map(match => match[1]).filter(validCandidateDate);
    if (dates.length && !dates.includes(suggestedDate)) mismatches.add(suggestedDate);
  }
  return [...mismatches];
}

export function suggestedDueDate(record) {
  if (mismatchedDates(record).length) return '';
  const dates = new Set(record.sources.map(source => source.suggestedDate).filter(Boolean));
  return dates.size === 1 ? [...dates][0] : '';
}

// Saved drafts are private edits, never decision intents or repository records.
export function readCandidateDraft(serialized, revision) {
  try {
    const draft = JSON.parse(serialized);
    if (draft?.revision !== revision || typeof draft.description !== 'string') return null;
    // An explicitly cleared date must not fall back to the service suggestion.
    if (draft.dueDate !== undefined && draft.dueDate !== '' && !validCandidateDate(draft.dueDate)) return null;
    return {description: draft.description, ...(draft.dueDate !== undefined && {dueDate: draft.dueDate}),
      ...(draft.dueDateEdited === true && {dueDateEdited: true}), target: typeof draft.target === 'string' ? draft.target : '', showEnded: draft.showEnded === true};
  } catch { return null; }
}
export function candidateEditable(record) {
  return !record.syncState && (!record.review || (record.review.decision === 'later' && !record.review.target && record.review.state === 'done'));
}

export function candidateDestinationMessage(title, ended, pending) {
  const destination = title ? `事项「${title}」` : '所选事项';
  return `${destination}${ended ? '已结束' : '暂不可用'}，无法新增行动。${pending ? '决定仍待恢复，事项可用后可重试。' : '请选择其他事项后再关联。'}`;
}
