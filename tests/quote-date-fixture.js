import {batchesFor} from '../web/organization.js';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export const commitment = '给星河发送报价单';
export const unrelated = '给海岬发送报价单';
export const friday = {path: '初次沟通.md', quote: '周五给星河发送报价单。', date: '2026-12-25'};
export const monday = {path: '跟进记录.md', quote: '周一给星河发送报价单。', date: '2026-12-28'};
export const selected = [friday, monday];
export const notes = new Map([
  [friday.path, '# 初次沟通\n\n周五给星河发送报价单。\n'],
  [monday.path, '# 跟进记录\n\n周一给星河发送报价单。\n周一给海岬发送报价单。\n'],
  ['未选中.md', '# 第三次沟通\n\n周三给星河发送报价单。\n']
]);

export async function writeQuoteNotes(root) {
  for (const [path, text] of notes) await writeFile(join(root, path), text);
}

export function quoteAdapter(root, storage) {
  return async (cmd, args) => {
    if (cmd === 'read' && (notes.has(args.path) || args.path === 'reference.md')) return {text: await readFile(join(root, args.path), 'utf8')};
    if (cmd !== 'aiAnalyze') return storage(cmd, args);
    const batch = JSON.parse(args.messages[1].content);
    const source = selected.find(note => note.path === batch.path);
    if (!source) throw Error('Unexpected Note in analysis');
    const proposal = (content, quote) => ({
      type: 'action', content, suggestedDate: source.date, placement: '销售跟进',
      reasoning: '有明确的发送承诺', relevance: '请确认期限',
      sources: [{fragmentId: batch.fragmentId, quote}]
    });
    const candidates = [proposal(commitment, source.quote)];
    if (source === monday) candidates.push(proposal(unrelated, '周一给海岬发送报价单。'));
    return {text: JSON.stringify({candidates})};
  };
}

export function suggestion({path, quote, date}) {
  const [{fragmentId, fingerprint, start, end}] = batchesFor([{path, text: notes.get(path)}]);
  return {
    candidateType: 'action', description: commitment, placement: '销售跟进',
    relevance: '请确认期限', reasoning: '有明确的发送承诺', inputFingerprint: fingerprint,
    sources: [{path, quote, suggestedDate: date, fragmentId, fingerprint, start, end}]
  };
}
