export function validCandidateDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith('0000')
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function suggestedDueDate(record) {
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
    return {description: draft.description, ...(draft.dueDate !== undefined && {dueDate: draft.dueDate}), target: typeof draft.target === 'string' ? draft.target : '', showEnded: draft.showEnded === true};
  } catch { return null; }
}
export function candidateEditable(record) {
  return !record.syncState && (!record.review || (record.review.decision === 'later' && !record.review.target && record.review.state === 'done'));
}

export function candidateDestinationMessage(title, ended, pending) {
  const destination = title ? `事项「${title}」` : '所选事项';
  return `${destination}${ended ? '已结束' : '暂不可用'}，无法新增行动。${pending ? '决定仍待恢复，事项可用后可重试。' : '请选择其他事项后再关联。'}`;
}
