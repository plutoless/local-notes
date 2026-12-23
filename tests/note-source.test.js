import assert from 'node:assert/strict';
import test from 'node:test';
import {noteSource} from '../web/react/note-source.ts';

test('only the first title is editable separately, never headings or comments inside the body', () => {
  const body = '```sh\n# comment\n  echo "ok"\n```\n\n# Pasted title\n';
  for (const separator of ['\n','\n\n','\r\n\r\n']) {
    const source = noteSource('# Original  ' + separator + body, 'example.md');
    assert.equal(source.body,body);
    assert.equal(source.edit('Revised',body),'# Revised' + separator + body);
    assert.equal(source.edit('Revised','# Inserted\n'+body),'# Revised' + separator + '# Inserted' + (separator.includes('\r')?'\r\n':'\n') + body);
  }
});

test('a filename fallback is never inserted by editing a titleless Note', () => {
  for (const text of ['', '\n\nbody', 'intro\n# section', '```\n# comment\n```']) {
    const source = noteSource(text,'folder/Example.md');
    assert.equal(source.title,'Example');
    assert.equal(source.edit(source.title,source.body+'!'),text+'!');
    assert.equal(source.edit('New',source.body+'!'),'# New\n\n'+text+'!');
  }
  assert.equal(noteSource('# Only','only.md').edit('Only','body'),'# Only\n\nbody');
});

test('separate edits preserve mixed line endings, whitespace and neighbors across saves', () => {
  const text = '# Title\r\n\r\n\r\n## 原文  \r\n\n**重点**\n\n正文\r\n尾行\r';
  const source = noteSource(text,'note.md');
  const next = source.body.replace('重点','中文选词');
  assert.equal(source.edit(source.title,next),text.replace('重点','中文选词'));
  assert.equal(source.edit(source.title,next.replace('正文','正文\n行')),
    text.replace('重点','中文选词').replace('正文','正文\r\n行'));
});
