import test from 'node:test';
import assert from 'node:assert/strict';

test('a late creation receipt across reload settles only its own request', async () => {
  const session = new Map();
  let document = 0;
  async function openDocument() {
    let request;
    globalThis.window = {
      sessionStorage: {getItem: key => session.get(key) ?? null, setItem: (key, value) => session.set(key, value)},
      NotesNative: {request: text => { request = JSON.parse(text); }}
    };
    const {native} = await import(`../web/bridge.js?document=${++document}`);
    return {native, reply: window.nativeReply, id: () => request.id};
  }
  try {
    for (const [oldBounded, newBounded] of [[true, true], [true, false], [false, true]]) {
      for (const stale of [{}, {error: 'Stale failure'}]) {
        const original = await openDocument();
        const old = original.native('actionIndex', {}, oldBounded ? 1 : undefined);
        if (oldBounded) await assert.rejects(old, /timed out/);
        const reopened = await openDocument();
        const read = reopened.native('actionFiles', {}, newBounded ? 1000 : undefined);
        const expected = {files: {'actions/example.json': 'original contents'}};
        assert.equal(original.id() | 0, original.id());
        assert.equal(reopened.id() | 0, reopened.id());
        let settled = false;
        read.then(() => { settled = true; }, () => { settled = true; });
        reopened.reply(original.id(), stale);
        await Promise.resolve();
        assert.equal(settled, false, 'A stale reply must leave verification pending');
        reopened.reply(reopened.id(), expected);
        assert.deepEqual(await read, expected);
        if (!oldBounded) { original.reply(original.id(), {}); await old; }
      }
    }
  } finally { delete globalThis.window; }
});
