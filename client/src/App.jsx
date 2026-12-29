import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './app.css';
import { jsonBody, requestJson } from './api.js';
import AppHeader, { menuOf } from './components/AppHeader.jsx';
import DateInput from './components/DateInput.jsx';
import { OpenGroupContext } from './components/openGroup.js';
import PageFrame from './components/PageHead.jsx';
import SubTabs from './components/SubTabs.jsx';
import { AuthStatusView, LoginView, SetupView } from './components/AuthViews.jsx';
import { NoticeBar } from './components/Feedback.jsx';
import ProgressCard from './components/ProgressCard.jsx';
import SearchPalette, { searchAllowed } from './components/SearchPalette.jsx';
import Toast from './components/Toast.jsx';
import ContractLedger from './ContractLedger.jsx';
import ExtensionLedger from './ExtensionLedger.jsx';
import FillPage from './FillPage.jsx';
import GroupPanel from './GroupPanel.jsx';
import GroupRevenue from './GroupRevenue.jsx';
import Groups from './Groups.jsx';
import ImportRecords from './ImportRecords.jsx';
import BatchModal from './ledger/BatchModal.jsx';
import DetailDrawer from './ledger/DetailDrawer.jsx';
import LedgerView from './ledger/LedgerView.jsx';
import { ledgerPeriodExportQuery } from './ledger/query.js';
import { useColumnSettings } from './ledger/useColumnSettings.js';
import { useLedger, useLedgerOptions, useLedgerStats } from './ledger/useLedgerData.js';
import ManagerDashboard, { useManagerPerformance } from './ManagerDashboard.jsx';
import Operations from './Operations.jsx';
import { builtInPreferences, PreferencesContext, readPreferences } from './preferences.js';
import { formatRoute, historyStep, parseRoute, routeTitle } from './route.js';
import Settings from './Settings.jsx';
import { changeSummaryText, dataFreshness } from './ledgerChanges.js';
import { saveFromServer } from './saveFile.js';
import { alertSummaryText } from './securityLog.js';
import { beijingMonth, beijingTime } from './utils.js';

const securitySeenKey = 'ledger-security-seen';

// 台账 under one menu: the ledger itself, its import history, and the extension-service projects.
const ledgerSections = [
  { key: 'ledger', label: '台账明细' },
  { key: 'imports', label: '导入记录' },
  { key: 'contracts', label: '合同台账' },
  { key: 'extensions', label: '延伸台账' }
];

const refreshTitles = {
  ledger:'重新读取台账、统计和筛选项',
  managers: '重新统计客户经理净增',
  groups: '重新读取集团',
  revenue: '重新读取收入数据',
  operations: '重新读取运营中心当前页面',
  imports: '重新读取导入记录',
  contracts: '重新读取合同台账',
  extensions: '重新读取专线延伸台账',
  settings: '重新读取设置'
};

function App() {
  const [auth, setAuth] = useState({ loading: true, configured: true, user: null, error: '' });
  const signedIn = Boolean(auth.user);
  // The page the address names, on the first visit and after a reload.
  const [arrived] = useState(() => parseRoute(window.location.hash));
  const [activeView, setActiveView] = useState(arrived.view);
  const [kpiMode, setKpiMode] = useState(true);
  const [month, setMonth] = useState(() => beijingMonth());
  const [notice, setNotice] = useState(null);
  const [toast, setToast] = useState(null);
  // 刷新 on the ledger: 'asked' by the click, 'running' until both requests are answered.
  const [refreshStep, setRefreshStep] = useState('');
  // What went wrong since the last login (failed logins, odd use of fill links); hidden once seen.
  const [securityAlert, setSecurityAlert] = useState(null);
  // Said on every page when copies to the other server have stopped arriving.
  const [offsiteAlert, setOffsiteAlert] = useState('');
  // 显示设置. They come with the sign-in state, before the pages ask for anything: a request sent
  // after theirs would only be answered once all of theirs are.
  const [preferences, setPreferences] = useState(builtInPreferences);
  // An expired session sends the user back to the login form instead of showing stale data.
  const handleUnauthorized = useCallback(() => setAuth((current) => ({ ...current, loading: false, configured: true, user: null, error: '' })), []);

  const ledger = useLedger({ enabled: signedIn, kpiMode, month, onUnauthorized: handleUnauthorized });
  const statsResource = useLedgerStats({ enabled: signedIn, month, kpiMode, onUnauthorized: handleUnauthorized });
  const { options, reload: reloadOptions } = useLedgerOptions({ enabled: signedIn, onUnauthorized: handleUnauthorized });
  const columns = useColumnSettings();
  const [showAdvanced, setShowAdvanced] = useState(false);

  const ledgerLoading = ledger.loading || statsResource.loading;
  const ledgerFailed = Boolean(ledger.error || statsResource.error);
  useEffect(() => {
    // The requests start in this same round of effects, so the next render already knows of them.
    if (refreshStep === 'asked') setRefreshStep('running');
    if (refreshStep !== 'running' || ledgerLoading) return;
    setRefreshStep('');
    if (!ledgerFailed) setToast({ text: '已刷新' });
  }, [refreshStep, ledgerLoading, ledgerFailed]);

  const [managerSelection, setManagerSelection] = useState([]);
  const [managerSort, setManagerSort] = useState('yearScaleNet');
  const managerPerformance = useManagerPerformance({
    enabled: signedIn && activeView === 'managers',
    month,
    sort: managerSort,
    selection: managerSelection,
    kpiMode
  });

  const [uploading, setUploading] = useState(false);
  const [selected, setSelected] = useState(null);
  const [showBatch, setShowBatch] = useState(false);
  const revenueActions = useRef(null);
  const operationsActions = useRef(null);
  const groupsActions = useRef(null);
  const extensionActions = useRef(null);
  const contractActions = useRef(null);
  // Which contracts a 导入概览 link points at; a new object each time.
  const [contractFocus, setContractFocus] = useState(null);
  const [groupsRevision, setGroupsRevision] = useState(0);
  // The group shown in the side panel. A line opened from the panel lies on top of it, and the
  // other way round; `topPanel` says which was opened last.
  const [groupPanel, setGroupPanel] = useState(() => (arrived.group ? { groupCode: arrived.group, revenueFirst: arrived.view === 'revenue' } : null));
  const [topPanel, setTopPanel] = useState(arrived.top);
  // A line the address names and that is still being read.
  const [lineWanted, setLineWanted] = useState(arrived.line);
  const [searching, setSearching] = useState(false);
  // A group handed from the prospect list to the KPI forecast form; a new object each time.
  const [kpiPrefill, setKpiPrefill] = useState(null);
  // Null is the first section the menu shows.
  const [operationsSection, setOperationsSection] = useState(arrived.view === 'operations' ? arrived.section : null);
  const [groupsTab, setGroupsTab] = useState((arrived.view === 'groups' && arrived.section) || 'all');
  const [revenueTab, setRevenueTab] = useState((arrived.view === 'revenue' && arrived.section) || 'managers');
  // Null is the category the settings page was last left on.
  const [settingsCategory, setSettingsCategory] = useState(arrived.view === 'settings' ? arrived.section : null);
  // The import batch a 导入概览 link points at, opened once.
  const [importsFocus, setImportsFocus] = useState(null);
  const [revenueRevision, setRevenueRevision] = useState(0);
  const [operationsRevision, setOperationsRevision] = useState(0);
  const [importsRevision, setImportsRevision] = useState(0);
  const [settingsRevision, setSettingsRevision] = useState(0);
  const [revenueExportReady, setRevenueExportReady] = useState(false);

  async function loadAuthStatus() {
    setAuth((current) => ({ ...current, loading: true, error: '' }));
    try {
      const data = await requestJson('/auth/status');
      if (data.preferences) {
        const read = readPreferences(data.preferences);
        setPreferences(read);
        setManagerSelection([...read.defaultManagers]);
      }
      setAuth({ loading: false, configured: data.configured, passkeys: Boolean(data.passkeys), user: data.user || null, error: '' });
    } catch (error) {
      setAuth((current) => ({ ...current, loading: false, error: error.message }));
    }
  }

  useEffect(() => {
    loadAuthStatus();
  }, []);

  async function logout() {
    try {
      await requestJson('/auth/logout', jsonBody('POST', {}));
      setNotice(null);
      setSelected(null);
      setLineWanted(null);
      setGroupPanel(null);
      setSearching(false);
      // Read again: a passkey added while signed in makes the login page offer it first.
      await loadAuthStatus();
    } catch (error) {
      setNotice({ tone: 'error', text: `退出失败：${error.message}` });
    }
  }

  useEffect(() => {
    if (!signedIn) {
      setSecurityAlert(null);
      return undefined;
    }
    let cancelled = false;
    requestJson('/settings/security-log/summary')
      .then((summary) => {
        if (cancelled || !summary.total) return;
        let seen = 0;
        try { seen = Number(localStorage.getItem(securitySeenKey)) || 0; } catch { /* Without storage the line simply shows again next time. */ }
        const text = alertSummaryText(summary, summary.since ? beijingTime(summary.since) : '');
        if (text && summary.latestId > seen) setSecurityAlert({ text, latestId: summary.latestId });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [signedIn]);

  useEffect(() => {
    if (!signedIn) {
      setOffsiteAlert('');
      return undefined;
    }
    let cancelled = false;
    requestJson('/settings/offsite/alert').then(({ text }) => { if (!cancelled) setOffsiteAlert(text || ''); }).catch(() => {});
    return () => { cancelled = true; };
  }, [signedIn]);

  function openBackupSettings() {
    setOffsiteAlert('');
    selectView('settings', 'backup');
  }

  function dismissSecurityAlert() {
    try { localStorage.setItem(securitySeenKey, String(securityAlert?.latestId || 0)); } catch { /* See above. */ }
    setSecurityAlert(null);
  }

  function openSecurityLog() {
    dismissSecurityAlert();
    selectView('settings', 'log');
  }

  function selectView(view, category = null) {
    // Every visit to the manager page starts from the default managers.
    if (view === 'managers' && activeView !== 'managers') setManagerSelection([...preferences.defaultManagers]);
    // A section hidden since, or opened by a link only, gives way to the first one on the menu.
    if (view === 'operations' && !preferences.sections.some((item) => item.key === operationsSection && item.visible)) setOperationsSection(null);
    // A menu click is a fresh visit: nothing left open by a 导入概览 link.
    setImportsFocus(null);
    setContractFocus(null);
    setGroupPanel(null);
    setGroupsTab('all');
    setRevenueTab('managers');
    setSettingsCategory(category);
    setActiveView(view);
  }

  // From any page: one group in the side panel, over the page it was opened from. The revenue
  // page names its month and has the revenue come first.
  function openGroup(groupCode, { month, revenueFirst = false } = {}) {
    if (!groupCode) return;
    setGroupPanel({ groupCode, month, revenueFirst });
    setTopPanel('group');
  }

  const shownSection = operationsSection || preferences.sections.find((item) => item.visible).key;

  function changeOperationsSection(section) {
    setGroupPanel(null);
    setOperationsSection(section);
  }

  // The address follows the page, and 后退 and 前进 bring the page back to an address.
  const route = formatRoute({
    view: activeView,
    section: { operations: shownSection, groups: groupsTab === 'all' ? null : groupsTab, revenue: revenueTab === 'managers' ? null : revenueTab, settings: settingsCategory }[activeView],
    group: groupPanel?.groupCode,
    line: selected?.id ?? lineWanted,
    top: topPanel
  });
  const steppingBack = useRef(false);
  useEffect(() => {
    if (!signedIn) return;
    document.title = routeTitle(parseRoute(route));
    if (steppingBack.current) return;
    const { hash } = window.location;
    if (!hash) {
      window.history.replaceState(null, '', route);
      return;
    }
    const cameFrom = window.history.state?.from;
    // An address typed or shortened by hand is put in order without a step of its own.
    // So is 运营中心 without its section, which stands for the first one on the menu.
    const named = parseRoute(hash);
    const tidy = hash !== route && (formatRoute(named) === route || (named.view === 'operations' && !named.section && activeView === 'operations'));
    const step = tidy ? 'replace' : historyStep(hash, route, cameFrom);
    if (step === 'push') window.history.pushState({ from: hash }, '', route);
    else if (step === 'replace') window.history.replaceState({ from: cameFrom }, '', route);
    else if (step === 'back') {
      steppingBack.current = true;
      window.history.back();
    }
  }, [route, signedIn]);

  const showRoute = useRef(null);
  showRoute.current = (next) => {
    if (next.view !== activeView) {
      if (next.view === 'managers') setManagerSelection([...preferences.defaultManagers]);
      setImportsFocus(null);
      setContractFocus(null);
      setShowBatch(false);
    }
    setActiveView(next.view);
    if (next.view === 'operations') setOperationsSection(next.section);
    if (next.view === 'settings') setSettingsCategory(next.section);
    setGroupsTab((next.view === 'groups' && next.section) || 'all');
    setRevenueTab((next.view === 'revenue' && next.section) || 'managers');
    if (next.group !== (groupPanel?.groupCode ?? null)) setGroupPanel(next.group ? { groupCode: next.group, revenueFirst: next.view === 'revenue' } : null);
    if (next.line !== (selected?.id ?? null)) {
      setSelected(null);
      setLineWanted(next.line);
    }
    setTopPanel(next.top);
  };
  useEffect(() => {
    const follow = () => {
      steppingBack.current = false;
      showRoute.current(parseRoute(window.location.hash));
    };
    window.addEventListener('popstate', follow);
    return () => window.removeEventListener('popstate', follow);
  }, []);

  useEffect(() => {
    if (!signedIn || !lineWanted) return undefined;
    let cancelled = false;
    requestJson(`/ledger/${lineWanted}`)
      .then((record) => { if (!cancelled) setSelected(record); })
      .catch((error) => { if (!cancelled) setNotice({ tone: 'error', text: `专线详情读取失败：${error.message}` }); })
      .finally(() => { if (!cancelled) setLineWanted(null); });
    return () => { cancelled = true; };
  }, [signedIn, lineWanted]);

  useEffect(() => {
    if (!signedIn) return undefined;
    function onKeyDown(event) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      if (searchAllowed()) setSearching(true);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [signedIn]);

  function applyStat(statFilter) {
    setActiveView('ledger');
    ledger.applyStat(statFilter);
  }

  function changeKpiMode(checked) {
    setKpiMode(checked);
    ledger.resetForScopeChange();
  }

  function reloadLedgerPage() {
    ledger.reload();
    statsResource.reload();
  }

  async function uploadLedgerExcel(event) {
    const input = event.target;
    const file = input.files?.[0];
    if (!file) return;
    setUploading(true);
    setNotice(null);
    const formData = new FormData();
    formData.append('file', file);
    try {
      const data = await requestJson('/import', { method: 'POST', body: formData });
      const changes = changeSummaryText(data.changes);
      setNotice({
        tone: data.failedRows > 0 || data.backupError ? 'error' : 'success',
        text: `${file.name} 导入完成：新增 ${data.successRows} 条，更新 ${data.updatedRows} 条，失败 ${data.failedRows} 条${data.failedRows > 0 ? '，失败原因见“导入记录”' : ''}${changes ? `。${changes}，明细见“导入记录”` : ''}${data.forecastSuggestions > 0 ? `。有 ${data.forecastSuggestions} 条专线可能对应预计任务，请到“KPI达成”确认` : ''}${data.backupError ? `。注意：导入前的自动备份没有成功（${data.backupError}），请到“设置”查看` : ''}`,
        action: { label: '查看导入概览', run: () => navigate({ view: 'operations', section: 'overview' }) }
      });
      setOperationsRevision((value) => value + 1);
      setImportsRevision((value) => value + 1);
      setGroupsRevision((value) => value + 1);
      reloadLedgerPage();
      reloadOptions();
    } catch (error) {
      setNotice({ tone: 'error', text: `${file.name} 导入失败：${error.message}` });
    } finally {
      setUploading(false);
      input.value = '';
    }
  }

  async function openDetail(id) {
    setLineWanted(null);
    try {
      setSelected(await requestJson(`/ledger/${id}`));
      setTopPanel('line');
    } catch (error) {
      setNotice({ tone: 'error', text: `专线详情读取失败：${error.message}` });
    }
  }

  async function saveExport(path) {
    try {
      await saveFromServer(path, '台账导出.xlsx');
    } catch (error) {
      setNotice({ tone: 'error', text: `导出失败：${error.message}` });
    }
  }
  const exportLedger = () => saveExport(`/ledger/export?${ledger.exportQuery}`);

  // The lines counted in the year / quarter totals; only the KPI scope applies, like those totals.
  function exportPeriodChanges(period) {
    saveExport(`/ledger/export-period?${ledgerPeriodExportQuery(period, kpiMode)}`);
  }

  const periodYear = statsResource.stats?.currentYear;
  const periodQuarter = statsResource.stats?.currentQuarter;
  const ledgerExportMenu = [
    { key: 'ledger', label: '导出当前台账', hint: '跟随当前筛选和排序', run: exportLedger },
    {
      key: 'year',
      label: periodYear ? `${periodYear} 年新增与销户` : '本年度新增与销户',
      hint: '新增、销户各一张表',
      run: () => exportPeriodChanges('year')
    },
    {
      key: 'quarter',
      label: periodQuarter ? `第 ${periodQuarter} 季度新增与销户` : '本季度新增与销户',
      hint: '新增、销户各一张表',
      run: () => exportPeriodChanges('quarter')
    }
  ];

  // What the shared top-bar actions do on each page.
  const importAction = activeView === 'revenue'
    ? { kind: 'dialog', title: '导入收入报表', open: () => revenueActions.current?.openImport() }
    : activeView === 'groups'
      ? { kind: 'dialog', title: '导入全量集团清单', open: () => groupsActions.current?.openImport() }
    : activeView === 'extensions'
      ? { kind: 'dialog', title: '录入专线延伸项目：从邮件识别或手动填写', label: '录入项目', open: () => extensionActions.current?.openImport() }
    : activeView === 'contracts'
      ? { kind: 'dialog', title: '导入合同台账', label: '导入合同', open: () => contractActions.current?.openImport() }
    : activeView === 'operations' && shownSection === 'strategic'
      ? { kind: 'dialog', title: '导入战客清单', open: () => operationsActions.current?.openImport?.() }
      : { kind: 'file', title: '导入专线台账 Excel', busy: uploading, onFile: uploadLedgerExcel };

  const exportActions = {
    operations: { title: '导出运营中心当前页面', run: () => operationsActions.current?.exportData() },
    groups: { title: '导出集团（跟随当前筛选）', run: () => groupsActions.current?.exportData() },
    contracts: { title: '导出合同台账（跟随当前筛选）', run: () => contractActions.current?.exportData() },
    extensions: { title: '导出专线延伸台账（跟随当前筛选）', run: () => extensionActions.current?.exportData() },
    revenue: { title: '导出当前收入视图', run: () => revenueActions.current?.exportData(), disabled: !revenueExportReady }
  };
  const ledgerExport = { title: '导出台账', run: exportLedger, menu: ledgerExportMenu };
  // 导入概览 has no list of its own, so 导出 there offers the ledger, as on the 台账 page.
  const exportAction = activeView === 'operations' && shownSection === 'overview'
    ? ledgerExport
    : exportActions[activeView] || ledgerExport;

  // Links from the 导入概览 (and the import notice) to the page where each item is handled.
  function navigate({ view, section, batchId, contracts, contractId, stat }) {
    if (view === 'operations') setOperationsSection(section);
    if (stat) ledger.applyStat(stat);
    setImportsFocus(view === 'imports' && batchId ? { batchId } : null);
    setContractFocus(view === 'contracts' ? { view: contracts || '', open: contractId } : null);
    setGroupPanel(null);
    setActiveView(view);
    window.scrollTo(0, 0);
  }

  // From the prospect list: open the KPI forecast form with the group filled in.
  function forecastForGroup(groupCode) {
    setKpiPrefill({ groupCode });
    setOperationsSection('kpi');
    setActiveView('operations');
  }

  function refreshCurrentView() {
    if (activeView === 'operations') {
      operationsActions.current?.refresh();
      return;
    }
    if (activeView === 'revenue') {
      revenueActions.current?.refresh();
      return;
    }
    if (activeView === 'groups') {
      groupsActions.current?.refresh();
      return;
    }
    if (activeView === 'extensions') {
      extensionActions.current?.refresh();
      return;
    }
    if (activeView === 'contracts') {
      contractActions.current?.refresh();
      return;
    }
    if (activeView === 'settings') {
      setSettingsRevision((value) => value + 1);
      return;
    }
    if (activeView === 'ledger') setRefreshStep('asked');
    reloadLedgerPage();
    reloadOptions();
    if (activeView === 'managers') managerPerformance.reload();
    if (activeView === 'imports') setImportsRevision((value) => value + 1);
  }

  if (auth.loading || auth.error) {
    return <AuthStatusView error={auth.error} onRetry={loadAuthStatus} />;
  }

  if (!auth.configured) {
    return <SetupView onReady={loadAuthStatus} />;
  }

  if (!auth.user) {
    return <LoginView passkeys={auth.passkeys} onLogin={loadAuthStatus} />;
  }

  function renderView() {
    switch (activeView) {
      case 'operations':
        return (
          <Operations
            ref={operationsActions}
            kpiMode={kpiMode}
            refreshToken={operationsRevision}
            onOpenLine={openDetail}
            section={shownSection}
            onSectionChange={changeOperationsSection}
            onNavigate={navigate}
            onOpenGroup={openGroup}
            kpiPrefill={kpiPrefill}
          />
        );
      case 'revenue':
        return (
          <GroupRevenue
            ref={revenueActions}
            onExportReady={setRevenueExportReady}
            kpiMode={kpiMode}
            refreshToken={revenueRevision}
            view={revenueTab}
            onViewChange={setRevenueTab}
            onOpenGroup={openGroup}
          />
        );
      case 'groups':
        return <Groups ref={groupsActions} tab={groupsTab} onTabChange={setGroupsTab} kpiMode={kpiMode} refreshToken={groupsRevision} onOpenGroup={openGroup} onForecast={forecastForGroup} />;
      case 'extensions':
        return <ExtensionLedger ref={extensionActions} refreshToken={importsRevision} />;
      case 'contracts':
        return <ContractLedger ref={contractActions} refreshToken={importsRevision} focus={contractFocus} onOpenLine={openDetail} onLinesChanged={() => { reloadLedgerPage(); setOperationsRevision((value) => value + 1); }} />;
      case 'imports':
        return <ImportRecords refreshToken={importsRevision} onOpenLine={openDetail} focus={importsFocus} />;
      case 'settings':
        return (
          <Settings
            refreshToken={settingsRevision}
            username={auth.user?.username}
            category={settingsCategory}
            onCategoryChange={setSettingsCategory}
            preferences={preferences}
            onPreferencesSaved={(data) => setPreferences(readPreferences(data))}
            onDataRestored={() => {
              // Every page shows data the rollback may have changed.
              reloadLedgerPage();
              reloadOptions();
              setOperationsRevision((value) => value + 1);
              setImportsRevision((value) => value + 1);
              setRevenueRevision((value) => value + 1);
              setGroupsRevision((value) => value + 1);
            }}
          />
        );
      case 'managers':
        return (
          <ManagerDashboard
            month={month}
            setMonth={setMonth}
            options={options}
            selectedManagers={managerSelection}
            setSelectedManagers={setManagerSelection}
            sort={managerSort}
            setSort={setManagerSort}
            data={managerPerformance.data}
            loading={managerPerformance.loading}
            error={managerPerformance.error}
            reload={managerPerformance.reload}
            kpiMode={kpiMode}
            onOpenLine={openDetail}
            onOpenGroup={openGroup}
          />
        );
      default:
        return (
          <LedgerView
            stats={statsResource.stats}
            statsError={statsResource.error}
            onRetryStats={statsResource.reload}
            filters={ledger.filters}
            options={options}
            onFilterChange={ledger.updateFilter}
            onClearFilters={ledger.clearFilters}
            onApplyStat={applyStat}
            showAdvanced={showAdvanced}
            onToggleAdvanced={() => setShowAdvanced(!showAdvanced)}
            ledger={ledger}
            columns={columns}
            onBatchEdit={() => setShowBatch(true)}
            onOpenRow={openDetail}
          />
        );
    }
  }

  const inLedgerMenu = (menuOf[activeView] || activeView) === 'ledger';

  return (
    <PreferencesContext.Provider value={preferences}>
    <OpenGroupContext.Provider value={groupPanel?.groupCode ?? null}>
    <div className={`app${activeView === 'ledger' ? ' app-fill' : ''}`}>
      <AppHeader
        activeView={activeView}
        onSelectView={selectView}
        onSearch={() => setSearching(true)}
        kpiMode={kpiMode}
        onKpiModeChange={changeKpiMode}
        importAction={importAction}
        exportAction={exportAction}
        onRefresh={refreshCurrentView}
        refreshing={refreshStep !== ''}
        refreshTitle={refreshTitles[activeView]}
        onLogout={logout}
      />
      <NoticeBar
        notice={securityAlert && { tone: 'error', text: securityAlert.text, action: { label: '查看安全日志', run: openSecurityLog } }}
        onClose={dismissSecurityAlert}
      />
      <NoticeBar
        notice={offsiteAlert ? { tone: 'error', text: offsiteAlert, action: { label: '查看异地备份', run: openBackupSettings } } : null}
        onClose={() => setOffsiteAlert('')}
      />
      <NoticeBar notice={notice} onClose={() => setNotice(null)} />

      {inLedgerMenu ? (
        <PageFrame
          title="台账"
          tabs={<SubTabs label="台账" items={ledgerSections} active={activeView} onChange={selectView} />}
          side={activeView === 'ledger' && (
            <>
              {statsResource.stats && <span className="subtle">{dataFreshness(statsResource.stats.lastImportAt)}</span>}
              <label className="month-field">
                统计月份
                <DateInput type="month" value={month} clearable={false} onChange={(event) => setMonth(event.target.value)} />
              </label>
            </>
          )}
        >
          {renderView()}
        </PageFrame>
      ) : renderView()}

      <OpenGroupContext.Provider value={null}>
      <GroupPanel
        target={groupPanel}
        onTop={topPanel === 'group'}
        covered={topPanel === 'line' && Boolean(selected)}
        kpiMode={kpiMode}
        refreshToken={`${groupsRevision}:${revenueRevision}`}
        onClose={() => setGroupPanel(null)}
        onOpenLine={openDetail}
        onRevenueChanged={() => setRevenueRevision((value) => value + 1)}
      />
      </OpenGroupContext.Provider>

      <DetailDrawer
        record={selected}
        onTop={topPanel === 'line'}
        covered={topPanel === 'group' && Boolean(groupPanel)}
        onClose={() => setSelected(null)}
        onOpenGroup={openGroup}
        onSaved={(record) => {
          setSelected(record);
          setToast({ text: '已保存' });
          setRevenueRevision((value) => value + 1);
          setOperationsRevision((value) => value + 1);
          setGroupsRevision((value) => value + 1);
          reloadLedgerPage();
        }}
      />

      {showBatch && (
        <BatchModal
          ids={ledger.selectedIds}
          onClose={() => setShowBatch(false)}
          onSaved={(result) => {
            setShowBatch(false);
            const count = result?.updated ?? ledger.selectedIds.length;
            setNotice({ tone: 'success', text: `批量编辑已保存（${count} 条记录）` });
            reloadLedgerPage();
          }}
        />
      )}

      {searching && (
        <SearchPalette
          onClose={() => setSearching(false)}
          onGroup={openGroup}
          onLine={openDetail}
          onContract={(contractId) => { setSelected(null); navigate({ view: 'contracts', contractId }); }}
          onLedger={(words) => { setSelected(null); navigate({ view: 'ledger' }); ledger.searchFor(words); }}
        />
      )}
      <ProgressCard />
      <Toast toast={toast} />
    </div>
    </OpenGroupContext.Provider>
    </PreferencesContext.Provider>
  );
}

// A fill link opens its own page, with no login and none of the app around it.
const fillToken = /^\/fill\/([A-Za-z0-9_-]+)\/?$/.exec(window.location.pathname)?.[1];
createRoot(document.getElementById('root')).render(fillToken ? <FillPage token={fillToken} /> : <App />);
