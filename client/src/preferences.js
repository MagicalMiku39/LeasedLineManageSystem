import { createContext, useContext } from 'react';
import { defaultManagers as builtInManagers } from './ledger/config.js';

// 运营中心's sub-menu in its built-in order.
export const operationsSections = [
  { key: 'warnings', label: '欠费销户预警' },
  { key: 'arrears', label: '在用欠费催缴' },
  { key: 'zero', label: '零出账核查' },
  { key: 'kpi', label: 'KPI达成' },
  { key: 'strategic', label: '战客专线渗透' },
  { key: 'share', label: '填报链接' },
  { key: 'overview', label: '导入概览' }
];

/**
 * The sub-menu as saved: its order, and which entries show. An entry added to the system since
 * then follows at the end, shown; one that no longer exists is left out.
 */
export function orderSections(saved) {
  const known = new Map(operationsSections.map((item) => [item.key, item]));
  const ordered = [];
  for (const item of Array.isArray(saved) ? saved : []) {
    if (!known.has(item?.key)) continue;
    ordered.push({ ...known.get(item.key), visible: item.visible !== false });
    known.delete(item.key);
  }
  const sections = [...ordered, ...[...known.values()].map((item) => ({ ...item, visible: true }))];
  return sections.some((item) => item.visible) ? sections : sections.map((item) => ({ ...item, visible: true }));
}

/** The settings as the pages use them, from what /settings/preferences answers (or nothing). */
export function readPreferences(data) {
  return {
    sections: orderSections(data?.operationsSections),
    defaultManagers: data?.defaultManagers?.length ? data.defaultManagers : builtInManagers,
    updated: data?.updated || {}
  };
}

export const builtInPreferences = readPreferences(null);
export const defaultManagersLabel = (names) => `指定${names.length}位客户经理`;

export const PreferencesContext = createContext(builtInPreferences);
export const useDefaultManagers = () => useContext(PreferencesContext).defaultManagers;
