// Stop before the immutable revision reaches the real storage adapter.
export function interruptTopicDecision(fixture, stage) {
  fixture.fail((cmd, args) => {
    if (cmd !== 'actionWrite' || !args.path.startsWith('revisions/')) return false;
    const record = JSON.parse(args.text);
    return stage === 'receipt' ? record.review?.state === 'done' : record.entityType === 'topic';
  });
}
