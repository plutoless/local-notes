import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {routePackagedPage} from './packaged-page.js';
import {safePath} from '../web/core.js';

// Use the packaged web assets and a private Swift storage fixture. The browser
// substitutes only the host transport and the compare-before-write Markdown I/O.
export async function installNotePreview(page, fixture, intercept = (_request, run) => run()) {
  const {workspaceId} = await fixture.adapter('workspace');
  async function handle(request) {
    if (request.cmd !== 'read' && request.cmd !== 'save') return fixture.adapter(request.cmd, request);
    if (request.workspaceId !== workspaceId) throw Error('Workspace changed');
    if (!safePath(request.path)) throw Error('Unsafe Note path');
    const file = join(fixture.root, request.path);
    const text = await readFile(file, 'utf8');
    if (request.cmd === 'read') return {text};
    if (text !== request.expected) throw Error('CONFLICT');
    await writeFile(file, request.text);
    return {};
  }
  await page.exposeFunction('bridge', async request => {
    try { return await intercept(request, () => handle(request)); }
    catch (error) { return {error: error.message}; }
  });
  await page.addInitScript(() => {
    window.NotesNative = {request: async message => {
      const request = JSON.parse(message);
      window.nativeReply(request.id, await window.bridge(request));
    }};
  });
  await serveNoteAssets(page);
  return workspaceId;
}

export async function serveNoteAssets(page, assets = process.env.NOTE_PREVIEW_ASSETS_DIR || 'build/web') {
  await routePackagedPage(page, assets);
}

export async function openToday(page) {
  await page.locator('nav [data-view=focus]').click();
  await page.locator('.home-tools').getByRole('heading', {name: '今天', exact: true}).waitFor();
}
