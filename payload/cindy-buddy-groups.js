/* Cindy Buddy Groups patch v1 — renderer injection.
 * Adds custom buddy categories (create / rename / recolor / reorder / delete),
 * buddy assignment, collapsible grouped sidebar sections, localStorage persistence,
 * and JSON import/export. Runs on top of the stock renderer without editing its bundle.
 */
(function () {
  'use strict';

  if (window.__CINDY_BUDDY_GROUPS_LOADED__) return;
  window.__CINDY_BUDDY_GROUPS_LOADED__ = true;

  const STORAGE_KEY = 'cindy.buddyGroups.v1';
  const PATCH_VERSION = 1;
  const UNCATEGORIZED_KEY = '__uncategorized';
  const DEFAULT_COLORS = [
    '#4f8cff', '#34c759', '#ff9f0a', '#bf5af2', '#ff375f',
    '#5ac8fa', '#ffd60a', '#64d2ff', '#ac8e68', '#8e8e93'
  ];
  const DEFAULT_STATE = {
    version: PATCH_VERSION,
    categories: [
      { id: 'work', name: '工作组', color: '#4f8cff', collapsed: false },
      { id: 'life', name: '生活', color: '#34c759', collapsed: false }
    ],
    assignments: {
      'GPT': 'work',
      'Gemini': 'work',
      'Cindy': 'life',
      '包姐': 'life'
    },
    ui: { uncategorizedCollapsed: false }
  };

  let state = loadState();
  let applyTimer = 0;
  let managerEl = null;
  let managerKeyHandler = null;
  let managerStatusTimer = 0;

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function makeId() {
    return 'cat-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function isColor(value) {
    return typeof value === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(value);
  }

  function normalizeState(raw) {
    const base = clone(DEFAULT_STATE);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;

    const categories = [];
    const seenIds = new Set();
    if (Array.isArray(raw.categories)) {
      for (let i = 0; i < raw.categories.length; i++) {
        const item = raw.categories[i];
        if (!item || typeof item !== 'object') continue;
        let id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : makeId();
        if (id === UNCATEGORIZED_KEY || seenIds.has(id)) id = makeId();
        seenIds.add(id);
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 40) : ('分类 ' + (i + 1));
        const color = isColor(item.color) ? item.color : DEFAULT_COLORS[i % DEFAULT_COLORS.length];
        categories.push({ id: id, name: name, color: color, collapsed: !!item.collapsed });
      }
    }

    const validIds = new Set(categories.map(function (c) { return c.id; }));
    const assignments = {};
    if (raw.assignments && typeof raw.assignments === 'object' && !Array.isArray(raw.assignments)) {
      for (const key of Object.keys(raw.assignments)) {
        const target = raw.assignments[key];
        if (typeof key === 'string' && key && typeof target === 'string' && validIds.has(target)) {
          assignments[key] = target;
        }
      }
    }

    return {
      version: PATCH_VERSION,
      categories: categories,
      assignments: assignments,
      ui: {
        uncategorizedCollapsed: !!(raw.ui && raw.ui.uncategorizedCollapsed)
      }
    };
  }

  function loadState() {
    try {
      const text = window.localStorage.getItem(STORAGE_KEY);
      if (!text) {
        const initial = normalizeState(DEFAULT_STATE);
        saveStateValue(initial);
        return initial;
      }
      return normalizeState(JSON.parse(text));
    } catch (err) {
      console.warn('[cindy-buddy-groups] failed to load state, using defaults', err);
      return normalizeState(DEFAULT_STATE);
    }
  }

  function saveStateValue(value) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    } catch (err) {
      console.warn('[cindy-buddy-groups] failed to save state', err);
    }
  }

  function saveState() {
    saveStateValue(state);
  }

  function svgIcon(pathData, size) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size || 14));
    svg.setAttribute('height', String(size || 14));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', pathData);
    svg.appendChild(path);
    return svg;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function button(className, title, onClick) {
    const btn = el('button', className);
    btn.type = 'button';
    if (title) {
      btn.title = title;
      btn.setAttribute('aria-label', title);
    }
    if (onClick) btn.addEventListener('click', onClick);
    return btn;
  }

  function getSections() {
    return Array.prototype.slice.call(document.querySelectorAll('[data-sidebar-section="teammates"]'));
  }

  function isElementVisible(node) {
    if (!node || !node.isConnected) return false;
    const style = window.getComputedStyle(node);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }

  function findListContainer(section) {
    const timestamps = Array.prototype.slice.call(section.querySelectorAll('[data-teammate-timestamp]'))
      .filter(function (node) { return !node.closest('.cbg-overlay'); });
    if (!timestamps.length) return null;

    let container = null;
    for (const ts of timestamps) {
      let node = ts;
      while (node.parentElement && node.parentElement !== section &&
        node.parentElement.querySelectorAll('[data-teammate-timestamp]').length === 1) {
        node = node.parentElement;
      }
      if (node.parentElement && node.parentElement !== section) {
        container = node.parentElement;
        break;
      }
    }
    if (!container) {
      let node = timestamps[0];
      while (node && node !== section) {
        if (node.classList && node.classList.contains('flex-col') && node.classList.contains('gap-0.5')) {
          container = node;
          break;
        }
        node = node.parentElement;
      }
    }
    if (!container) return null;
    if (container.closest('.cbg-overlay')) return null;
    return container;
  }

  function isBuddyRow(row) {
    if (!row || row.nodeType !== 1) return false;
    if (row.classList.contains('cbg-group-header')) return false;
    if (row.matches('[data-bot-group-id]') || row.querySelector('[data-bot-group-id]')) return false;
    return !!row.querySelector('[data-teammate-timestamp]');
  }

  function extractBuddyName(row) {
    const titled = Array.prototype.slice.call(row.querySelectorAll('span[title]'));
    const nameSpan = titled.find(function (span) {
      return span.classList.contains('text-14') && (span.title || span.textContent || '').trim();
    }) || titled.find(function (span) {
      const text = (span.title || span.textContent || '').trim();
      return text && !span.hasAttribute('data-teammate-timestamp');
    });
    if (!nameSpan) return '';
    return (nameSpan.title || nameSpan.textContent || '').trim();
  }

  function discoverBuddyNames() {
    const names = [];
    const seen = new Set();
    for (const section of getSections()) {
      const container = findListContainer(section);
      if (!container) continue;
      for (const child of Array.prototype.slice.call(container.children)) {
        if (!isBuddyRow(child)) continue;
        const name = extractBuddyName(child);
        if (name && !seen.has(name)) {
          seen.add(name);
          names.push(name);
        }
      }
    }
    return names;
  }

  function ensureManageButton(section) {
    let header = section.querySelector('div[class*="sidebar-header"]');
    if (!header) {
      const titleButton = Array.prototype.slice.call(section.querySelectorAll('button')).find(function (btn) {
        const text = (btn.textContent || '').trim();
        return text === '伙伴' || text === 'Buddies' || text === 'Buddy';
      });
      if (titleButton) {
        header = titleButton.closest('div') && titleButton.closest('div').parentElement;
      }
    }
    if (!header) return;
    let actions = header.lastElementChild;
    if (!actions || actions === header) actions = header;
    if (actions.querySelector('.cbg-manage-btn')) {
      actions.querySelector('.cbg-manage-btn').style.display = '';
      return;
    }
    const btn = button('cbg-manage-btn', '管理伙伴分类', function (event) {
      event.preventDefault();
      event.stopPropagation();
      openManager();
    });
    btn.setAttribute('data-cbg-manage-btn', '1');
    btn.appendChild(svgIcon('M4 6h16M4 12h16M4 18h10', 12));
    btn.appendChild(document.createTextNode('分类'));
    actions.appendChild(btn);
  }

  function makeGroupHeader(group) {
    const header = el('div', 'cbg-group-header' + (group.collapsed ? ' cbg-collapsed' : ''));
    header.setAttribute('data-cbg-group-header', '1');
    header.setAttribute('data-cbg-group-id', group.key);
    header.style.setProperty('--cbg-color', group.color || '#8b8b94');

    const toggle = button('cbg-group-toggle', group.collapsed ? '展开分类' : '折叠分类', function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (group.key === UNCATEGORIZED_KEY) {
        state.ui = state.ui || {};
        state.ui.uncategorizedCollapsed = !state.ui.uncategorizedCollapsed;
      } else {
        const cat = state.categories.find(function (item) { return item.id === group.key; });
        if (!cat) return;
        cat.collapsed = !cat.collapsed;
      }
      saveState();
      applyGrouping();
    });
    toggle.setAttribute('aria-expanded', String(!group.collapsed));
    toggle.appendChild(svgIcon('M6 9l6 6 6-6', 10));
    toggle.lastChild.classList.add('cbg-group-chevron');
    const dot = el('span', 'cbg-group-dot');
    toggle.appendChild(dot);
    toggle.appendChild(el('span', 'cbg-group-name', group.name));
    toggle.appendChild(el('span', 'cbg-group-count', String(group.rows.length)));
    header.appendChild(toggle);

    const edit = button('cbg-group-edit', '编辑分类', function (event) {
      event.preventDefault();
      event.stopPropagation();
      openManager(group.key);
    });
    edit.appendChild(svgIcon('M4 20h4l10.5-10.5a2.12 2.12 0 0 0-3-3L5 17v3z', 12));
    header.appendChild(edit);
    header.addEventListener('dblclick', function () { openManager(group.key); });
    return header;
  }

  function applySection(section) {
    ensureManageButton(section);
    const container = findListContainer(section);
    if (!container) return;

    Array.prototype.slice.call(container.children).forEach(function (child) {
      if (child.classList && child.classList.contains('cbg-group-header')) child.remove();
    });

    const children = Array.prototype.slice.call(container.children);

    const rowInfos = [];
    const others = [];
    for (const child of children) {
      if (child.classList && child.classList.contains('cbg-row-hidden')) {
        child.classList.remove('cbg-row-hidden');
      }
      if (isBuddyRow(child)) {
        const name = extractBuddyName(child);
        if (name) {
          rowInfos.push({ el: child, name: name });
          continue;
        }
      }
      others.push(child);
    }

    const validIds = new Set(state.categories.map(function (cat) { return cat.id; }));
    const groups = state.categories.map(function (cat) {
      return {
        key: cat.id,
        name: cat.name,
        color: cat.color,
        collapsed: !!cat.collapsed,
        rows: rowInfos.filter(function (row) { return state.assignments[row.name] === cat.id; })
      };
    });
    const unassigned = rowInfos.filter(function (row) {
      return !validIds.has(state.assignments[row.name]);
    });
    if (unassigned.length > 0 || state.categories.length === 0) {
      groups.push({
        key: UNCATEGORIZED_KEY,
        name: '未分类',
        color: '#8b8b94',
        collapsed: !!(state.ui && state.ui.uncategorizedCollapsed),
        rows: unassigned
      });
    }

    groups.forEach(function (group, groupIndex) {
      const baseOrder = groupIndex * 10000;
      group.rows.forEach(function (row, rowIndex) {
        row.el.style.order = String(baseOrder + 1 + rowIndex * 2);
        row.el.classList.toggle('cbg-row-hidden', group.collapsed);
      });
      if (group.rows.length === 0 && group.key !== UNCATEGORIZED_KEY) {
        // Keep empty user-defined categories visible only when the user has no rows at all,
        // or when this category was explicitly created and still empty? Keep headers visible
        // but avoid cluttering when there are simply no matching buddies.
      }
      if (group.rows.length === 0 && group.key !== UNCATEGORIZED_KEY && rowInfos.length > 0) {
        return; // do not show empty categories in the sidebar once buddies exist
      }
      const header = makeGroupHeader(group);
      header.style.order = String(baseOrder);
      const firstRow = group.rows[0] && group.rows[0].el;
      if (firstRow && firstRow.parentElement === container) {
        container.insertBefore(header, firstRow);
      } else {
        container.appendChild(header);
      }
    });

    const otherBase = Math.max(10000, (groups.length + 1) * 10000);
    others.forEach(function (node, index) {
      if (node.style) node.style.order = String(otherBase + index * 2);
    });
  }

  function applyGrouping() {
    const sections = getSections();
    for (const section of sections) {
      try {
        applySection(section);
      } catch (err) {
        console.warn('[cindy-buddy-groups] apply section failed', err);
      }
    }
  }

  function scheduleApply() {
    if (applyTimer) return;
    applyTimer = window.setTimeout(function () {
      applyTimer = 0;
      applyGrouping();
    }, 70);
  }

  function setManagerStatus(text, isError) {
    if (!managerEl) return;
    const status = managerEl.querySelector('.cbg-status');
    if (!status) return;
    status.textContent = text || '';
    status.classList.toggle('cbg-error', !!isError);
    if (managerStatusTimer) window.clearTimeout(managerStatusTimer);
    if (text) {
      managerStatusTimer = window.setTimeout(function () {
        if (status.textContent === text) status.textContent = '';
      }, 5000);
    }
  }

  function moveCategory(id, delta) {
    const index = state.categories.findIndex(function (cat) { return cat.id === id; });
    const target = index + delta;
    if (index < 0 || target < 0 || target >= state.categories.length) return;
    const copy = state.categories.slice();
    const moved = copy.splice(index, 1)[0];
    copy.splice(target, 0, moved);
    state.categories = copy;
    saveState();
    applyGrouping();
    renderManager();
  }

  function deleteCategory(id) {
    const cat = state.categories.find(function (item) { return item.id === id; });
    if (!cat) return;
    const assigned = Object.keys(state.assignments).filter(function (name) {
      return state.assignments[name] === id;
    });
    if (assigned.length > 0 && !window.confirm('删除分类「' + cat.name + '」后，' + assigned.length + ' 位伙伴会移到未分类。确定删除吗？')) {
      return;
    }
    state.categories = state.categories.filter(function (item) { return item.id !== id; });
    for (const name of assigned) delete state.assignments[name];
    saveState();
    applyGrouping();
    renderManager();
  }

  function addCategory() {
    const used = new Set(state.categories.map(function (cat) { return cat.color; }));
    const color = DEFAULT_COLORS.find(function (item) { return !used.has(item); }) || DEFAULT_COLORS[state.categories.length % DEFAULT_COLORS.length];
    const cat = {
      id: makeId(),
      name: '新分类 ' + (state.categories.length + 1),
      color: color,
      collapsed: false
    };
    state.categories.push(cat);
    saveState();
    applyGrouping();
    renderManager(cat.id);
  }

  function exportConfig() {
    try {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'cindy-buddy-groups.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      setManagerStatus('配置已导出为 cindy-buddy-groups.json');
    } catch (err) {
      setManagerStatus('导出失败：' + (err && err.message ? err.message : String(err)), true);
    }
  }

  function importConfig() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.style.display = 'none';
    let finished = false;
    function cleanup() {
      if (finished) return;
      finished = true;
      input.remove();
      window.removeEventListener('focus', onFocus, true);
    }
    function onFocus() {
      window.setTimeout(function () {
        if (!input.files || !input.files.length) cleanup();
      }, 600);
    }
    input.addEventListener('change', function () {
      const file = input.files && input.files[0];
      if (!file) { cleanup(); return; }
      file.text().then(function (text) {
        let parsed;
        try {
          parsed = JSON.parse(text);
          if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.categories)) {
            throw new Error('文件里没有 categories 数组');
          }
        } catch (err) {
          setManagerStatus('导入失败：' + (err && err.message ? err.message : String(err)), true);
          cleanup();
          return;
        }
        state = normalizeState(parsed);
        saveState();
        applyGrouping();
        renderManager();
        setManagerStatus('已导入伙伴分类配置');
        cleanup();
      }).catch(function (err) {
        setManagerStatus('导入失败：' + (err && err.message ? err.message : String(err)), true);
        cleanup();
      });
    });
    document.body.appendChild(input);
    window.addEventListener('focus', onFocus, true);
    input.click();
  }

  function resetConfig() {
    if (!window.confirm('恢复默认分类和分组？当前自定义分类和伙伴归类会被覆盖。')) return;
    state = normalizeState(DEFAULT_STATE);
    saveState();
    applyGrouping();
    renderManager();
    setManagerStatus('已恢复默认分类配置');
  }

  function renderManager(focusCatId) {
    if (!managerEl) return;
    const body = managerEl.querySelector('.cbg-dialog-body');
    const prevScroll = body ? body.scrollTop : 0;
    if (body) body.textContent = '';

    const categorySection = el('section', 'cbg-section');
    const catHead = el('div', 'cbg-section-head');
    catHead.appendChild(el('h3', 'cbg-section-title', '分类'));
    const addBtn = button('cbg-btn cbg-ghost', null, addCategory);
    addBtn.appendChild(svgIcon('M12 5v14M5 12h14', 13));
    addBtn.appendChild(document.createTextNode('添加分类'));
    catHead.appendChild(addBtn);
    categorySection.appendChild(catHead);

    const catList = el('div', 'cbg-category-list');
    if (state.categories.length === 0) {
      catList.appendChild(el('div', 'cbg-empty', '还没有自定义分类，点击「添加分类」创建一个。'));
    }

    state.categories.forEach(function (cat, index) {
      const row = el('div', 'cbg-category-row');
      row.setAttribute('data-cbg-cat-id', cat.id);

      const color = document.createElement('input');
      color.type = 'color';
      color.className = 'cbg-color-input';
      color.value = /^#[0-9a-fA-F]{6}$/.test(cat.color) ? cat.color : '#8b8b94';
      color.setAttribute('aria-label', '分类颜色');
      color.addEventListener('input', function () {
        cat.color = color.value;
        saveState();
        applyGrouping();
      });
      row.appendChild(color);

      const name = document.createElement('input');
      name.type = 'text';
      name.className = 'cbg-input';
      name.value = cat.name;
      name.maxLength = 40;
      name.setAttribute('aria-label', '分类名称');
      name.placeholder = '分类名称';
      name.addEventListener('input', function () {
        const next = name.value.trim() || '未命名分类';
        cat.name = next;
        saveState();
        applyGrouping();
      });
      name.addEventListener('blur', function () {
        if (!name.value.trim()) {
          name.value = '未命名分类';
          cat.name = name.value;
          saveState();
          applyGrouping();
        }
      });
      row.appendChild(name);

      const count = Object.keys(state.assignments).filter(function (buddy) {
        return state.assignments[buddy] === cat.id;
      }).length;
      const countEl = el('span', 'cbg-assigned-count', String(count));
      countEl.title = '已归类伙伴数';
      row.appendChild(countEl);

      const actions = el('div', 'cbg-row-actions');
      const up = button('cbg-icon-btn', '上移分类', function () { moveCategory(cat.id, -1); });
      up.disabled = index === 0;
      up.appendChild(svgIcon('M6 15l6-6 6 6', 14));
      actions.appendChild(up);

      const down = button('cbg-icon-btn', '下移分类', function () { moveCategory(cat.id, 1); });
      down.disabled = index === state.categories.length - 1;
      down.appendChild(svgIcon('M6 9l6 6 6-6', 14));
      actions.appendChild(down);

      const del = button('cbg-icon-btn cbg-danger', '删除分类', function () { deleteCategory(cat.id); });
      del.appendChild(svgIcon('M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3', 14));
      actions.appendChild(del);
      row.appendChild(actions);

      catList.appendChild(row);
      if (focusCatId && cat.id === focusCatId) {
        window.setTimeout(function () { name.focus(); name.select(); }, 0);
      }
    });
    categorySection.appendChild(catList);
    body.appendChild(categorySection);

    const buddySection = el('section', 'cbg-section');
    const buddyHead = el('div', 'cbg-section-head');
    buddyHead.appendChild(el('h3', 'cbg-section-title', '伙伴归类'));
    buddySection.appendChild(buddyHead);

    const names = discoverBuddyNames();
    const seen = new Set(names);
    for (const assignedName of Object.keys(state.assignments)) {
      if (!seen.has(assignedName)) {
        seen.add(assignedName);
        names.push(assignedName);
      }
    }

    const buddyList = el('div', 'cbg-buddy-list');
    if (names.length === 0) {
      buddyList.appendChild(el('div', 'cbg-empty', '没发现伙伴列表；请先展开侧边栏的「伙伴」列表。'));
    }
    names.forEach(function (buddyName) {
      const row = el('div', 'cbg-buddy-row');
      row.appendChild(el('span', 'cbg-buddy-name', buddyName));
      const select = document.createElement('select');
      select.className = 'cbg-select';
      select.setAttribute('aria-label', buddyName + ' 的分类');
      const none = document.createElement('option');
      none.value = '';
      none.textContent = '未分类';
      select.appendChild(none);
      state.categories.forEach(function (cat) {
        const option = document.createElement('option');
        option.value = cat.id;
        option.textContent = cat.name;
        select.appendChild(option);
      });
      const current = state.assignments[buddyName] || '';
      select.value = state.categories.some(function (cat) { return cat.id === current; }) ? current : '';
      select.addEventListener('change', function () {
        if (select.value) state.assignments[buddyName] = select.value;
        else delete state.assignments[buddyName];
        saveState();
        applyGrouping();
        renderManager();
      });
      row.appendChild(select);
      buddyList.appendChild(row);
    });
    buddySection.appendChild(buddyList);
    body.appendChild(buddySection);

    if (body) body.scrollTop = prevScroll;
  }

  function closeManager() {
    if (!managerEl) return;
    if (managerKeyHandler) {
      document.removeEventListener('keydown', managerKeyHandler, true);
      managerKeyHandler = null;
    }
    if (managerStatusTimer) window.clearTimeout(managerStatusTimer);
    managerEl.remove();
    managerEl = null;
  }

  function openManager(focusCatId) {
    closeManager();
    const overlay = el('div', 'cbg-overlay');
    overlay.setAttribute('data-cbg-overlay', '1');
    const dialog = el('div', 'cbg-dialog');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'cbg-dialog-title');
    overlay.appendChild(dialog);

    const header = el('div', 'cbg-dialog-header');
    const titleWrap = el('div');
    const title = el('h2', 'cbg-dialog-title', '伙伴分类管理');
    title.id = 'cbg-dialog-title';
    titleWrap.appendChild(title);
    titleWrap.appendChild(el('p', 'cbg-dialog-desc', '自定义分类名称、颜色与顺序，并把伙伴归入对应分类；设置会保存在本机。'));
    header.appendChild(titleWrap);
    const closeBtn = button('cbg-icon-btn', '关闭', closeManager);
    closeBtn.appendChild(svgIcon('M6 6l12 12M18 6L6 18', 15));
    header.appendChild(closeBtn);
    dialog.appendChild(header);

    const body = el('div', 'cbg-dialog-body');
    dialog.appendChild(body);

    const status = el('p', 'cbg-status');
    status.setAttribute('role', 'status');
    dialog.appendChild(status);

    const footer = el('div', 'cbg-dialog-footer');
    const left = el('div', 'cbg-footer-group');
    const exportBtn = button('cbg-btn', null, exportConfig);
    exportBtn.appendChild(svgIcon('M12 3v12m0 0l-4-4m4 4l4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2', 13));
    exportBtn.appendChild(document.createTextNode('导出配置'));
    left.appendChild(exportBtn);
    const importBtn = button('cbg-btn', null, importConfig);
    importBtn.appendChild(svgIcon('M12 21V9m0 0L8 13m4-4l4 4M4 7V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2', 13));
    importBtn.appendChild(document.createTextNode('导入配置'));
    left.appendChild(importBtn);
    const resetBtn = button('cbg-btn cbg-ghost', null, resetConfig);
    resetBtn.textContent = '恢复默认';
    left.appendChild(resetBtn);
    footer.appendChild(left);

    const doneBtn = button('cbg-btn cbg-primary', null, closeManager);
    doneBtn.textContent = '完成';
    footer.appendChild(doneBtn);
    dialog.appendChild(footer);

    overlay.addEventListener('mousedown', function (event) {
      if (event.target === overlay) closeManager();
    });
    managerKeyHandler = function (event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeManager();
      }
    };
    document.addEventListener('keydown', managerKeyHandler, true);
    document.body.appendChild(overlay);
    managerEl = overlay;
    renderManager(focusCatId);
  }

  function observe() {
    if (!window.MutationObserver) return;
    const observer = new MutationObserver(function (mutations) {
      let relevant = false;
      for (const mutation of mutations) {
        if (mutation.type !== 'childList') continue;
        const nodes = Array.prototype.slice.call(mutation.addedNodes)
          .concat(Array.prototype.slice.call(mutation.removedNodes));
        for (const node of nodes) {
          if (node.nodeType !== 1) continue;
          if (node.classList && (node.classList.contains('cbg-overlay') ||
            node.classList.contains('cbg-group-header') ||
            node.closest && node.closest('.cbg-overlay'))) continue;
          // Ignore mutations inside our own injected headers; React rows live elsewhere.
          if (node.parentElement && node.parentElement.closest && node.parentElement.closest('.cbg-overlay')) continue;
          relevant = true;
          break;
        }
        if (relevant) break;
      }
      if (relevant) scheduleApply();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  function syncExternalChange(event) {
    if (event.key !== STORAGE_KEY) return;
    state = loadState();
    applyGrouping();
    if (managerEl) renderManager();
  }

  function init() {
    window.addEventListener('storage', syncExternalChange);
    observe();
    applyGrouping();
    window.setTimeout(applyGrouping, 400);
    window.setTimeout(applyGrouping, 1500);
  }

  window.__CBG__ = {
    version: PATCH_VERSION,
    getState: function () { return clone(state); },
    setState: function (next) {
      state = normalizeState(next);
      saveState();
      applyGrouping();
      if (managerEl) renderManager();
    },
    applyGrouping: applyGrouping,
    openManager: openManager,
    closeManager: closeManager
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
