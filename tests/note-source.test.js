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

test('adjacent CR and LF stay two breaks even after deleting the character between them', () => {
  const source = noteSource('A\rX\nB', '001.md');
  const saved = source.edit(source.title, 'A\n\nB');
  assert.equal(noteSource(saved, '001.md').body, 'A\n\nB');
  assert.equal(source.edit(source.title, 'A\nX\nB', {inputType:'historyUndo'}), 'A\rX\nB');
});

test('undo and redo restore the deleted line ending even after an unrelated edit', () => {
  const prefix = '# 标题\r\n\r\n';
  const source = noteSource(prefix+'A\nB\r\nC', '001.md');
  source.edit(source.title, 'A\nB\nC!');
  assert.equal(source.edit(source.title, 'AB\nC!'), prefix+'AB\r\nC!');
  assert.equal(source.edit(source.title, 'A\nB\nC!', {inputType:'historyUndo'}), prefix+'A\nB\r\nC!');
  assert.equal(source.edit(source.title, 'AB\nC!', {inputType:'historyRedo'}), prefix+'AB\r\nC!');
  assert.equal(source.edit(source.title, 'A\nB\nC!', {inputType:'historyUndo'}), prefix+'A\nB\r\nC!');
});

test('a title after blank lines keeps its prefix, separator and later headings', () => {
  for (const prefix of ['\n', '\r\n\r\n', '  \n\t\r\n']) {
    const body = '正文\n# 另一节\n```\n# comment\n```';
    const source = noteSource(prefix+'# 正式标题\n\n'+body, '001.md');
    assert.equal(source.title,'正式标题');
    assert.equal(source.body,body);
    assert.equal(source.edit('新标题',body+'!'),prefix+'# 新标题\n\n'+body+'!');
  }
});

test('the selected breaks are removed even when untouched neighbors look identical in a textarea', () => {
  const prefix = '# 标题\r\n\r\n', raw = '甲\r\n\r\n乙\n\n丙';
  const source = noteSource(prefix+raw,'001.md');
  const after = source.edit(source.title,'甲\n\n丙',{start:1,end:4,inputType:'deleteContentBackward'});
  assert.equal(after,prefix+'甲\n\n丙');
  assert.equal(noteSource(after,'001.md').body,'甲\n\n丙');
  assert.equal(source.edit(source.title,source.body,{inputType:'historyUndo'}),prefix+raw);
  assert.equal(source.edit(source.title,'甲\n\n丙',{inputType:'historyRedo'}),after);
});

test('undoing intervening typing does not consume a previous mixed-ending replacement', () => {
  const original = 'a\r\nb\nc\r\nd\n';
  const source = noteSource(original,'001.md');
  const revised = source.edit(source.title,'a\nabcd\n',{start:2,end:6,inputType:'insertText'});
  assert.equal(revised,'a\r\nabcd\n');
  source.edit(source.title,'a\nax\n',{start:3,end:6,inputType:'insertText'});
  assert.equal(source.edit(source.title,'a\nabcd\n',{inputType:'historyUndo'}),revised);
  assert.equal(source.edit(source.title,source.body,{inputType:'historyUndo'}),original);
});

test('a single native undo can restore multiple consecutive backspaces', () => {
  const original = '# 标题\r\n\r\nA\nB\r\nC';
  const source = noteSource(original,'001.md');
  source.edit(source.title,'AB\nC',{start:2,end:2,inputType:'deleteContentBackward'});
  source.edit(source.title,'B\nC',{start:1,end:1,inputType:'deleteContentBackward'});
  assert.equal(source.edit(source.title,source.body,{inputType:'historyUndo'}),original);
});

test('one native undo restores a mixed-ending intermediate edit, then undo and redo reach both ends', () => {
  const initial = '# 标题\r\n\r\nA\nB\r\nC';
  const source = noteSource(initial,'001.md');
  const edit = (text, start, inputType) => source.edit(source.title, text, {start,end:start,inputType});
  const undo = text => source.edit(source.title,text,{inputType:'historyUndo'});
  const redo = text => source.edit(source.title,text,{inputType:'historyRedo'});
  const marked = 'A\nB\nC!';
  assert.equal(edit(marked,5,'insertText'),initial+'!');
  edit('AB\nC!',2,'deleteContentBackward');
  const deleted = edit('B\nC!',1,'deleteContentBackward');
  assert.equal(undo(marked),initial+'!');
  assert.equal(undo(source.body),initial);
  assert.equal(redo(marked),initial+'!');
  assert.equal(redo('B\nC!'),deleted);
  assert.equal(undo(marked),initial+'!');
  assert.equal(edit('A\nB\nC!?',6,'insertText'),initial+'!?');
});

test('a grouped replacement spans multiple different line endings, including redo to an edited state', () => {
  const initial = '# T\r\n\r\na\nb\r\nc\rd!';
  const source = noteSource(initial,'t.md');
  const before = source.edit(source.title,'a\nb\nc\nd!!',{start:7,end:7,inputType:'insertText'});
  let body = 'a\nb\nc\nd!!';
  for (let i=6; i>1; i--) {
    body = body.slice(0,i-1)+body.slice(i);
    source.edit(source.title,body,{start:i,end:i,inputType:'deleteContentBackward'});
  }
  assert.equal(source.edit(source.title,'a\nb\nc\nd!!',{inputType:'historyUndo'}),before);
  assert.equal(source.edit(source.title,body,{inputType:'historyRedo'}),'# T\r\n\r\nad!!');
  assert.equal(source.edit(source.title,'a\nb\nc\nd!!',{inputType:'historyUndo'}),initial+'!');
});
