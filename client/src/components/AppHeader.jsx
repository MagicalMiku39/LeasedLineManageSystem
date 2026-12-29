import React, { useCallback, useRef, useState } from 'react';
import { ChevronDown, Download, LogOut, RefreshCw, Search, Settings, Upload } from 'lucide-react';
import { useSlidingMarker } from './motion.js';
import { useDismiss } from './useDismiss.js';

// The main menu. 导入记录 lives under 台账, and 设置 is the gear beside 退出.
export const views = [
  { key: 'ledger', label: '台账' },
  { key: 'groups', label: '集团' },
  { key: 'managers', label: '客户经理' },
  { key: 'revenue', label: '集团收入' },
  { key: 'operations', label: '运营中心' }
];
const searchKeys = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform || '') ? '⌘K' : 'Ctrl K';
export const menuOf = { imports: 'ledger', contracts: 'ledger', extensions: 'ledger' };

// "导出" with several choices: each item is { key, label, hint, run }.
function ExportMenu({ items }) {
  const container = useRef(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(container, open, close);

  return (
    <div className="export-menu-wrap" ref={container}>
      <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Download size={16} aria-hidden="true" /> 导出 <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="export-menu" role="menu">
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              onClick={() => {
                close();
                item.run();
              }}
            >
              <span>{item.label}</span>
              {item.hint && <small>{item.hint}</small>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// The arrow makes whole turns: at least one, so a quick refresh still shows, and it stops at
// the end of a turn once the page has its data.
function RefreshButton({ refreshing, title, onRefresh }) {
  const [turning, setTurning] = useState(false);
  const stop = () => { if (!refreshing) setTurning(false); };
  return (
    <button type="button" className="icon-action" title={title} aria-label="刷新" aria-busy={refreshing} onClick={() => { setTurning(true); onRefresh(); }}>
      <RefreshCw size={16} aria-hidden="true" className={turning || refreshing ? 'spin' : undefined} onAnimationIteration={stop} onAnimationEnd={stop} />
      <span className="action-label">刷新</span>
    </button>
  );
}

// The shared top bar: navigation, KPI scope and the import / export / refresh / logout
// actions. Each action is resolved by the current page (see App).
export default function AppHeader({
  activeView,
  onSelectView,
  onSearch,
  kpiMode,
  onKpiModeChange,
  importAction,
  exportAction,
  onRefresh,
  refreshing = false,
  refreshTitle,
  onLogout
}) {
  const activeMenu = menuOf[activeView] || activeView;
  const nav = useRef(null);
  const marker = useSlidingMarker(nav, activeMenu);
  return (
    <header className="app-header">
      <h1 className="app-title">专线台账</h1>
      <nav className="view-tabs" aria-label="主菜单" ref={nav}>
        {marker && <span className="tab-marker" style={marker} aria-hidden="true" />}
        {views.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            className={activeMenu === key ? 'active' : ''}
            aria-current={activeMenu === key ? 'page' : undefined}
            onClick={() => onSelectView(key)}
          >
            {label}
          </button>
        ))}
      </nav>
      <div className="header-actions">
        <button type="button" className="icon-action search-open" title={`搜索集团、专线或合同（${searchKeys}）`} aria-label="搜索" aria-haspopup="dialog" onClick={onSearch}>
          <Search size={16} aria-hidden="true" /> <span className="action-label">搜索 <kbd>{searchKeys}</kbd></span>
        </button>
        <label className={`kpi-mode-toggle${kpiMode ? ' active' : ''}`}>
          <span>KPI统计模式</span>
          <input type="checkbox" checked={kpiMode} onChange={(event) => onKpiModeChange(event.target.checked)} />
          <span className="kpi-toggle-track" aria-hidden="true">
            <span className="kpi-toggle-thumb" />
          </span>
        </label>
        {importAction.kind === 'dialog' ? (
          <button type="button" className="upload-button" title={importAction.title} onClick={importAction.open}>
            <Upload size={16} /> {importAction.label || '导入 Excel'}
          </button>
        ) : (
          <label className={`upload-button${importAction.busy ? ' busy' : ''}`} title={importAction.title}>
            <Upload size={16} />
            {importAction.busy ? '导入中…' : '导入 Excel'}
            <input type="file" accept=".xlsx,.xls" onChange={importAction.onFile} disabled={importAction.busy} />
          </label>
        )}
        {exportAction.menu ? (
          <ExportMenu items={exportAction.menu} />
        ) : (
          <button type="button" disabled={exportAction.disabled} title={exportAction.title} onClick={exportAction.run}>
            <Download size={16} /> 导出
          </button>
        )}
        <RefreshButton refreshing={refreshing} title={refreshTitle} onRefresh={onRefresh} />
        <button
          type="button"
          className="icon-button icon-action settings-button"
          title="设置"
          aria-label="设置"
          aria-pressed={activeView === 'settings'}
          onClick={() => onSelectView('settings')}
        >
          <Settings size={17} />
        </button>
        <button type="button" className="icon-action" aria-label="退出" title="退出登录" onClick={onLogout}>
          <LogOut size={16} aria-hidden="true" /> <span className="action-label">退出</span>
        </button>
      </div>
    </header>
  );
}
