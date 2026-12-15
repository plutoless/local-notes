export async function seedFavorites(page, workspaceId, paths, {includeLegacy = false} = {}) {
  await page.addInitScript(({workspaceId, paths, includeLegacy}) => {
    const keys = ['favorites:' + workspaceId];
    if (includeLegacy) keys.push('stars');
    for (const key of keys) {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(paths));
    }
  }, {workspaceId, paths, includeLegacy});
}
