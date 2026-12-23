import {planPage} from './actions.js';

// Results belong to one visit to the home view, including its workspace and day.
export function homePlan(openRepository, render) {
  let generation = 0, midnight;
  function release() {
    generation++;
    clearTimeout(midnight);
    render(null);
  }
  async function refresh() {
    clearTimeout(midnight);
    const owner = ++generation;
    const next = new Date();
    next.setHours(24, 0, 0, 0);
    midnight = setTimeout(refresh, next.getTime() - Date.now());
    render();
    try {
      const repository = await openRepository();
      if (owner !== generation) return;
      const plan = await planPage(repository, 'today', {limit: 7});
      if (owner === generation) render(plan);
    } catch {
      if (owner === generation) render(undefined, true);
    }
  }
  return {refresh, release};
}
