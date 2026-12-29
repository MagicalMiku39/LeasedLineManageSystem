import { operationsSections } from './preferences.js';

// What the address bar says: which page, which of its sub-pages, and the group or line open over
// it, as #/revenue/groups?group=8800000010. It stays in the browser (a server never sees the part
// after #), so a page can be reloaded, bookmarked and stepped back from.
export const groupTabs = [{ key: 'all', label: '全部集团' }, { key: 'prospects', label: '潜客清单' }];
export const revenueTabs = [
  { key: 'managers', label: '客户经理' },
  { key: 'groups', label: '集团' },
  { key: 'alerts', label: '收入异动' },
  { key: 'history', label: '收入导入记录' }
];

const pages = {
  ledger: { label: '台账明细' },
  imports: { label: '导入记录' },
  contracts: { label: '合同台账' },
  extensions: { label: '延伸台账' },
  groups: { label: '集团', sections: groupTabs },
  managers: { label: '客户经理' },
  revenue: { label: '集团收入', sections: revenueTabs },
  operations: { label: '运营中心', sections: operationsSections },
  settings: { label: '设置', sections: ['display', 'account', 'access', 'backup', 'log'].map((key) => ({ key })) }
};

/** Reads an address; what it does not know falls back to the ledger, or to the page's first sub-page. */
export function parseRoute(hash) {
  const [path, search = ''] = String(hash || '').replace(/^#\/?/, '').split('?');
  const [name, section] = path.split('/');
  const view = Object.hasOwn(pages, name) ? name : 'ledger';
  const params = new URLSearchParams(search);
  const line = Number(params.get('line'));
  const keys = [...params.keys()];
  return {
    view,
    section: pages[view].sections?.some((item) => item.key === section) ? section : null,
    group: params.get('group') || null,
    line: Number.isInteger(line) && line > 0 ? line : null,
    // The panel named last lies on top.
    top: keys.lastIndexOf('group') > keys.lastIndexOf('line') ? 'group' : 'line'
  };
}

export function formatRoute({ view, section, group, line, top = 'line' }) {
  const open = [group && ['group', group], line && ['line', String(line)]].filter(Boolean);
  if (top === 'group') open.reverse();
  const search = new URLSearchParams(open).toString();
  return `#/${view}${section ? `/${section}` : ''}${search ? `?${search}` : ''}`;
}

const systemName = '专线台账管理系统';
export function routeTitle({ view, section }) {
  const page = pages[view];
  const label = page.sections?.find((item) => item.key === section)?.label;
  return `${label && label !== page.label ? `${label} · ` : ''}${page.label} · ${systemName}`;
}

const place = (route) => route.split('?')[0];
const panels = (route) => [...new URLSearchParams(route.split('?')[1] || '').keys()];

/**
 * How the history follows a change of route. Closing a panel steps back to where it was opened, so
 * 后退 never opens it again; another group in the same panel takes the place of the first.
 */
export function historyStep(from, to, cameFrom) {
  if (from === to) return 'stay';
  if (place(from) !== place(to)) return 'push';
  const [before, after] = [panels(from), panels(to)];
  if (after.length < before.length) return cameFrom === to ? 'back' : 'replace';
  if (after.length === before.length && after.length > 0 && after.every((name) => before.includes(name))) return 'replace';
  return 'push';
}
