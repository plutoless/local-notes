import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

// Serve only the files and MIME types shipped by the build under test.
export async function routePackagedPage(page, root = fileURLToPath(new URL('../build/web/', import.meta.url))) {
  const manifest = JSON.parse(await readFile(join(root, 'asset-manifest.json'), 'utf8'));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://notes.test') return route.abort();
    const name = url.pathname.slice(1) || 'index.html';
    if (!Object.hasOwn(manifest, name)) return route.abort();
    await route.fulfill({body: await readFile(join(root, name)), contentType: manifest[name]});
  });
}

// These journeys exercise the full workspace after the user chose that layout.
// Keep the default launch and preference round trip in notes-only-ui.mjs.
export async function openFullWorkspace(page) {
  await page.addInitScript(() => {
    if (location.origin === 'https://notes.test') localStorage.setItem('desktop-layout', 'workspace');
  });
  return page.goto('https://notes.test/');
}
