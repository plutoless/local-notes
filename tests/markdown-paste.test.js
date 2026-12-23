import test from 'node:test';
import assert from 'node:assert/strict';
import {pastedMarkdown} from '../web/react/markdown-paste.ts';
import {renderMarkdown, tasksOf} from '../web/core.js';

test('one pasted web address round-trips punctuation and escaped link labels', () => {
  const url = 'https://example.org/a(b)?ref=x&tags[]=one#part';
  const source = pastedMarkdown(url);
  assert.equal(source, '[https://example.org/a(b)?ref=x&tags\\[\\]=one#part](https://example.org/a%28b%29?ref=x&tags[]=one#part)');
  assert.match(renderMarkdown(source), /href="https:\/\/example.org\/a%28b%29\?ref=x&amp;tags\[\]=one#part"/);
  assert.match(renderMarkdown(source), />https:\/\/example.org\/a\(b\)\?ref=x&amp;tags\[\]=one#part<\/a>/);
  for (const raw of ['javascript:alert(1)', 'file:///tmp/test', 'data:text/html,test', 'notes://local/index.html',
    'https://', 'https://user:secret@example.org', 'https://example.org/ one', 'before https://example.org', 'https://example.org\nmore']) {
    assert.equal(pastedMarkdown(raw), raw);
    assert.doesNotMatch(renderMarkdown(pastedMarkdown(raw)), /<a /);
  }
});

test('pasted source preserves indentation and empty lines; literal code never creates tasks or links', () => {
  const code = '  start\n\n\n\t<tag>\n```\n- [ ] sample\n[link](https://example.org)\n~~~\n';
  assert.equal(pastedMarkdown(code.replaceAll('\n', '\r\n')), code);
  const source = '````\n' + code + '````\n- [ ] real';
  assert.deepEqual(tasksOf(source).map(task => task.text), ['real']);
  const html = renderMarkdown(source, {sourceLines:true});
  assert.ok(html.includes('<pre data-source-line="0"><code>' + code.replace('<tag>', '&lt;tag&gt;') + '</code></pre>'));
  assert.doesNotMatch(html, /<a |<tag>/);
});

test('escaped clipboard text is inert while intentional emphasis and linked text remain readable', () => {
  const html = renderMarkdown('*重点* **[网页](https://example.org)** \\[bad\\](https://example.org) \\[\\[wiki\\]\\]');
  assert.match(html, /<em>重点<\/em> <strong><a href="https:\/\/example.org"/);
  assert.equal(html.match(/<a /g).length, 1);
  assert.doesNotMatch(html, /data-wiki-target/);
});

test('emphasized attachment links keep their Note context; code and escaped labels remain literal', () => {
  const image = '![照片](../Attachments/' + 'a'.repeat(64) + '.png)';
  const pdf = '[地图](../Attachments/' + 'b'.repeat(64) + '.pdf)';
  const attachments = [];
  const html = renderMarkdown([
    '**' + image + '** *' + pdf + '* ' + pastedMarkdown('https://example.org/map'),
    '`' + pdf + '`', '```', image, '```', image.replace('[', '\\[')
  ].join('\n'), {notePath:'Notes/field.md', attachments});
  assert.equal(attachments.length, 2);
  assert.match(attachments[0], /data-image/);
  assert.doesNotMatch(attachments[1], /data-image/);
  assert.equal(html.match(/data-attachment=/g).length, 2);
  assert.equal(html.match(/<a href=/g).length, 1);
  assert.ok(html.includes('<strong>' + attachments[0] + '</strong> <em>' + attachments[1] + '</em>'));
});
