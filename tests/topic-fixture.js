export function isTopicRevision(cmd, args) {
  return cmd === 'actionWrite' && args.path.startsWith('revisions/') && JSON.parse(args.text).entityType === 'topic';
}

// Stop before the immutable revision reaches the real storage adapter.
export function interruptTopicDecision(fixture, stage) {
  fixture.fail(stage === 'target' ? isTopicRevision : (cmd, args) =>
    cmd === 'actionWrite' && args.path.startsWith('revisions/') && JSON.parse(args.text).review?.state === 'done');
}
