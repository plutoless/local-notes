import {statusLabel} from './presentation.js';
import {focusView, focusMoves, focusReturnIndex} from './assets/react-host.js';
import {planNeighbors, withRecordChange, planPage, isOverdue, leaveUnplanned, localDay, planToday} from './actions.js';
const $ = selector => document.querySelector(selector);
const planGroups = ['today', 'toPlan', 'yesterday', 'earlier'];
const sectionFor = group => group === 'today' ? 'priorities' : group;

// A removal on the last page can empty it. A later sync can remove several
// pages at once, so fall back to the first page after a single step back.
async function readPage(repository, day, group, {offset = 0, limit = 7} = {}) {
  const offsets = new Set([offset, Math.max(0, offset - limit), 0]);
  for (const start of offsets) {
    const page = await planPage(repository, group, {day, offset: start, limit});
    if (!start || page.actions.length) return {...page, offset: start, limit};
  }
}

export class FocusScreen {
  constructor(actions, initiatives, navigate, notice) {
    Object.assign(this, {actions, initiatives, navigate, notice});
    this.pageReads = new Map();
    this.waitingLimit = 50; this.initiativeLimit = 50;
  }
  run = async (operation, followsNavigation = false) => {
    const repository = this.actions.repository, owner = this.ownerGeneration || 0;
    try { return await operation(); }
    catch (error) {
      if (repository === this.actions.repository && (followsNavigation || owner === (this.ownerGeneration || 0))) this.notice(error.message);
    }
  };
  async refreshOwned(repository) {
    const request = (this.request || 0) + 1;
    return await this.show() && this.active && repository === this.actions.repository && request === this.request;
  }
  release() {
    this.pageReads.clear();
    this.ownerGeneration = (this.ownerGeneration || 0) + 1;
    this.request = (this.request || 0) + 1;
    this.view?.release(); this.view = null;
    clearTimeout(this.backgroundTimer);
    clearTimeout(this.dayTimer);
  }
  mount(list) {
    this.view ||= focusView(list, {
      status: statusLabel, overdue: isOverdue,
      openAction: (action, opener) => this.run(() => this.openAction(action, opener)),
      navigate: page => this.run(() => page === 'actions' ? this.showActions() : this.navigate(page), true),
      createInitiative: () => this.run(async () => { if (await this.navigate('initiatives')) await this.initiatives.edit(null); }, true),
      openInitiative: (record, opener) => this.run(() => this.openInitiative(record, opener), true),
      recover: () => this.run(async () => {
        const actions = this.actions.repository, initiatives = this.initiatives.repository;
        const request = this.request;
        const actionResult = await actions.serialize(() => actions.recover());
        const initiativeResult = await initiatives.serialize(() => initiatives.recover());
        if (!this.active || actions !== this.actions.repository || request !== this.request) return;
        const warnings = [...actionResult.warnings, ...initiativeResult.warnings];
        if (warnings.length) this.notice(warnings.join('\n'));
        await this.show();
      }),
      plan: (action, control) => this.run(() => this.managePriority(control, repository => planToday(repository, action))),
      remove: (action, control) => this.run(() => this.managePriority(control, repository => leaveUnplanned(repository, action))),
      move: (action, direction, control) => this.run(() => this.managePriority(control,
        repository => moveSelection(repository, action, direction))),
      page: (group, offset, limit) => this.run(() => this.pageFocus(group, offset, limit)),
      waiting: () => this.run(() => this.showActions('waiting'), true),
      resume: (entry, opener) => this.run(() => this.resumeReading(entry, this.captureRow(opener))),
      removeReading: (path, control) => this.run(() => this.manageRow(control, () => this.removeReading(path)))
    });
    return this.view;
  }
  async showActions(status = '') {
    Object.assign(this.actions, {status, offset: 0, search: '', initiativeFilter: ''});
    $('#search').value = '';
    if (await this.navigate('actions')) $('#action-filter').value = status;
  }
  async show() {
    $('.app').classList.remove('workspace'); $('#workspace-context').hidden = true; $('.app').classList.add('home'); $('#library-tools').hidden = true; $('#index-state').textContent = '正在载入今天…';
    const request = this.request = (this.request || 0) + 1;
    const repository = this.actions.repository;
    $('#view-title').textContent = '今天'; $('#search').hidden = true;
    $('#action-tools').hidden = true; $('#initiative-tools').hidden = true;
    $('#editor').hidden = true; $('#action-editor').hidden = true; $('#initiative-editor').hidden = true; $('#empty').hidden = true;
    const owns = () => this.active && repository === this.actions.repository && request === this.request;
    const day = localDay();
    const previous = this.pageRepository === repository && this.model?.day === day ? this.model.pages : {};
    let pages, waiting, initiatives;
    try {
      [pages, waiting, initiatives] = await Promise.all([
        Promise.all(planGroups.map(async group => [group, await readPage(repository, day, group, previous[group])])),
        repository.query({status: 'waiting', limit: this.waitingLimit}),
        this.initiatives.repository.query({status: 'active', limit: this.initiativeLimit})
      ]);
    } catch (error) {
      if (!owns()) return;
      throw error;
    }
    if (!owns()) return;
    $('#index-state').textContent = ''; const list = $('#items');
    const active = document.activeElement;
    const opener = active.closest('.card')?.querySelector('[data-focus-row]');
    const origin = opener && list.contains(opener) ? this.captureRow(opener) : null;
    const listScroll = list.scrollTop, collectionScroll = $('.collection').scrollTop;
    // A keyboard page change may have landed during this background refresh.
    // Keep its newer page while still publishing the other refreshed groups.
    const loaded = Object.fromEntries(pages);
    if (this.pageRepository === repository && this.model?.day === day) {
      for (const group of planGroups) {
        if (this.model.pages[group] !== previous[group]) loaded[group] = this.model.pages[group];
      }
    }
    this.pageRepository = repository;
    this.model = {day, pages: loaded, waiting, initiatives, recent: this.recentReading?.() || []};
    clearTimeout(this.dayTimer);
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    this.dayTimer = setTimeout(() => this.run(() => this.show()), day === localDay() ? midnight.getTime() - Date.now() : 0);
    this.mount(list);
    this.render();
    if (origin && document.activeElement === document.body) this.focusRow(origin, true);
    list.scrollTop = listScroll; $('.collection').scrollTop = collectionScroll;
    return true;
  }
  render() {
    this.view?.render({...this.model, priorityBusy: this.priorityMutation === this.actions.repository});
  }
  sectionOffset(section) {
    return this.model.pages[section === 'priorities' ? 'today' : section]?.offset || 0;
  }
  captureRow(opener) {
    const section = opener?.closest('[data-focus-section]');
    return {
      section: section?.dataset.focusSection,
      key: opener?.dataset.focusRow,
      index: section ? [...section.querySelectorAll('[data-focus-row]')].indexOf(opener) : 0,
      offset: this.sectionOffset(section?.dataset.focusSection),
      scroll: $('.collection').scrollTop,
      listScroll: $('#items').scrollTop
    };
  }
  focusRow(origin, preventScroll = false) {
    const section = origin.section && $(`#items [data-focus-section="${origin.section}"]`);
    const rows = section ? [...section.querySelectorAll('[data-focus-row]')] : [];
    const previousIndex = origin.offset > this.sectionOffset(origin.section) ? rows.length - 1 : origin.index;
    const index = focusReturnIndex(rows.map(row => row.dataset.focusRow), origin.key, previousIndex);
    const target = rows[index] || section?.querySelector('button:not(:disabled)') ||
      (origin.section === 'reading' && [...document.querySelectorAll('#items [data-focus-row]')].at(-1)) ||
      $('.home-tools .focus-new-action');
    target?.focus({preventScroll});
  }
  restoreRow(origin) {
    $('.collection').scrollTop = origin.scroll;
    $('#items').scrollTop = origin.listScroll;
    this.focusRow(origin);
  }
  async managePriority(control, change) {
    const repository = this.actions.repository;
    if (this.priorityMutation === repository) return;
    this.pageReads.clear();
    this.priorityMutation = repository;
    try {
      const result = this.manageRow(control, change);
      this.render();
      await result;
    } finally {
      if (this.priorityMutation === repository) {
        this.priorityMutation = null;
        this.render();
      }
    }
  }
  async manageRow(control, change) {
    const menu = control.closest('details');
    const trigger = menu.querySelector('summary');
    const origin = this.captureRow(menu.closest('.card').querySelector('[data-focus-row]'));
    if (menu.contains(document.activeElement)) trigger.focus({preventScroll: true});
    menu.open = false;
    const receiver = document.activeElement;
    const repository = this.actions.repository, owner = this.ownerGeneration;
    await change(repository);
    if (!this.active || repository !== this.actions.repository || owner !== this.ownerGeneration) return;
    if (!await this.refreshOwned(repository)) return;
    if (document.activeElement === receiver || (!receiver.isConnected && document.activeElement === document.body)) this.focusRow(origin);
  }
  async pageFocus(group, offset, limit) {
    const repository = this.actions.repository, model = this.model;
    if (this.pageRepository !== repository || model.day !== localDay()) return this.show();
    const request = Symbol();
    this.pageReads.set(group, request);
    const owns = () => this.active && repository === this.actions.repository &&
      this.pageReads.get(group) === request && this.model.day === model.day;
    const receiver = document.activeElement;
    const previous = model.pages[group];
    let page;
    try {
      page = await readPage(repository, model.day, group, {offset, limit});
    } catch (error) {
      if (owns()) this.notice(error.message);
      return;
    }
    if (!owns()) return;
    if (model.day !== localDay()) return this.show();
    this.model = {...this.model, pages: {...this.model.pages, [group]: page}};
    this.render();
    if (document.activeElement !== receiver && document.activeElement !== document.body) return;
    const expanded = limit > previous.limit && page.offset === previous.offset;
    this.focusRow({section: sectionFor(group), offset, index: expanded ? previous.actions.length : 0});
  }
  async openAction(action, opener) {
    const origin = this.captureRow(opener);
    const repository = this.actions.repository, request = (this.actions.openRequest || 0) + 1;
    const owns = () => repository === this.actions.repository && request === this.actions.openRequest;
    const returnToFocus = async () => {
      if (!owns()) return;
      if (!this.active) { if (!await this.navigate('focus')) return; }
      else if (!await this.show()) return;
      if (!owns() || !this.active) return;
      this.restoreRow(origin);
      if (this.actions.returnToFocus === returnToFocus) this.actions.returnToFocus = null;
    };
    // Install the opener-owned return before option loading so early Cancel has the correct origin.
    this.actions.returnToFocus = returnToFocus;
    await this.actions.edit(action, null, null, opener);
    if ((!owns() || !this.active || !this.actions.drawer.panel.open) && this.actions.returnToFocus === returnToFocus) this.actions.returnToFocus = null;
  }
  async openInitiative(record, opener) {
    const origin = this.captureRow(opener);
    if (!await this.navigate('initiatives')) return;
    const owner = this.actions.owner();
    const focusReturn = {
      entityId: record.entityId,
      restore: async () => { if (await this.navigate('focus')) this.restoreRow(origin); }
    };
    this.initiatives.setFocusReturn(focusReturn);
    try {
      await this.initiatives.edit(record);
    } finally {
      if (this.actions.owner() === owner && this.initiatives.focusReturn === focusReturn &&
          this.initiatives.previous?.entityId !== record.entityId) this.initiatives.setFocusReturn(null);
    }
  }
}

// Read past the visible page only if a tied group spans the neighbor range.
async function moveSelection(repository, action, direction) {
  const day = action.plannedDate;
  if (day !== localDay()) throw Error('日期已变化，请重新查看今天。');
  return withRecordChange(`daily-plan:${action.workspaceId}`, async () => {
    const range = await planNeighbors(repository, action, {day});
    const {actions} = range;
    let moves;
    while (!(moves = focusMoves(actions, range.index, direction, range.hasBefore, range.hasAfter))) {
      const [left, right] = await Promise.all([
        planPage(repository, 'today', {day, before:actions[0], limit:50}),
        planPage(repository, 'today', {day, after:actions.at(-1), limit:50}),
      ]);
      actions.unshift(...left.actions);
      actions.push(...right.actions);
      range.index += left.actions.length;
      range.hasBefore = left.hasMore;
      range.hasAfter = right.hasMore;
    }
    for (const {index, position} of moves) {
      const row = actions[index];
      const saved = await repository.save({...row, focusPosition:position}, row, null, false, async () => {
        // save() has just reconciled disk. Reject a changed anchor or gap
        // even when it is the neighbor, not the clicked row, being written.
        const current = await planNeighbors(repository, row, {day, inCommit:true});
        for (let delta = -2; delta <= 2; delta++) {
          const slot = index + delta;
          if ((slot < 0 && range.hasBefore) || (slot >= actions.length && range.hasAfter)) continue;
          if (current.actions[current.index + delta]?.revision !== actions[slot]?.revision) {
            throw Error('计划已变化，请刷新后重试。');
          }
        }
        if (Math.abs(index - range.index) > 2) {
          await planNeighbors(repository, action, {day, radius:1, inCommit:true});
        }
        if (day !== localDay()) throw Error('日期已变化，请重新查看今天。');
      });
      actions[index] = saved.record;
    }
  });
}
