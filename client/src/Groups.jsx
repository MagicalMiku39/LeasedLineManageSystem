import React, { useEffect, useImperativeHandle, useState } from 'react';
import { ChevronLeft, ChevronRight, FileSpreadsheet, RefreshCw, Search, Upload, X } from 'lucide-react';
import { isAbort, jsonBody, requestJson } from './api.js';
import { GroupBadges } from './GroupProfile.jsx';
import { Loader, Metric, Notice } from './GroupRevenue.jsx';
import { useOpenGroupMark } from './components/openGroup.js';
import PageFrame from './components/PageHead.jsx';
import SubTabs from './components/SubTabs.jsx';
import Prospects from './Prospects.jsx';
import { saveFromServer } from './saveFile.js';
import { beijingTime } from './utils.js';
import './operations.css';

const lineFilters = [
  { key: '', label: '全部专线情况' },
  { key: 'active', label: '有在用专线' },
  { key: 'inactive', label: '台账中有记录，无在用专线' },
  { key: 'none', label: '未开通专线' }
];
const markFilters = [
  { key: '', label: '全部标记' },
  { key: 'strategic', label: '战客' },
  { key: 'key', label: '要客' },
  { key: 'mismatch', label: '客户经理与台账不一致' },
  { key: 'unlisted', label: '未在全量清单中' }
];
const levels = ['A', 'B', 'C', 'D'];
const views = [{ key: 'all', label: '全部集团' }, { key: 'prospects', label: '潜客清单' }];
const count = (value) => (value == null ? '—' : Number(value).toLocaleString('zh-CN'));
const dataMonth = (value) => (/^\d{6}$/.test(value || '') ? `${value.slice(0, 4)}年${Number(value.slice(4))}月` : value || '');
const revenue = (value) => (value == null ? '—' : Number(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

function useResource(path, revision) {
  const [state, setState] = useState({ loading: Boolean(path), data: null, error: '' });
  useEffect(() => {
    if (!path) {
      setState({ loading: false, data: null, error: '' });
      return undefined;
    }
    const controller = new AbortController();
    setState((current) => ({ ...current, loading: true, error: '' }));
    requestJson(path, { signal: controller.signal })
      .then((data) => setState({ loading: false, data, error: '' }))
      .catch((error) => { if (!isAbort(error)) setState({ loading: false, data: null, error: error.message }); });
    return () => controller.abort();
  }, [path, revision]);
  return state;
}

// Reading the file changes nothing; the list is replaced only after the confirmation.
function ImportPanel({ onDone, onClose }) {
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function choose(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setError('');
    setPreview(null);
    const form = new FormData();
    form.append('file', file);
    try {
      setPreview(await requestJson('/groups/preview', { method: 'POST', body: form }));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
      event.target.value = '';
    }
  }

  async function commit() {
    setBusy(true);
    setError('');
    try {
      onDone(await requestJson('/groups/commit', jsonBody('POST', { token: preview.token })));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rev-import-panel" aria-label="全量集团清单导入">
      <div className="rev-section-heading">
        <h3>导入全量集团清单</h3>
        <button title="关闭导入" aria-label="关闭导入" onClick={onClose} disabled={busy}><X size={16} /></button>
      </div>
      <div className="rev-import-file">
        <FileSpreadsheet size={28} />
        <div>
          <strong>{preview?.fileName || '全量集团清单'}</strong>
          <small>Excel · 最多 32 MB · 读取含“集团编码、集团名称、集团客户经理名称”的工作表；带“客户类别”列的工作表作为要客清单</small>
        </div>
        <label className="rev-upload">{busy ? '处理中…' : '选择文件'}<input type="file" accept=".xlsx,.xls" onChange={choose} disabled={busy} /></label>
      </div>
      {error && <Notice error>{error}</Notice>}
      {preview && (
        <>
          <dl className="strategic-preview">
            <dt>集团</dt><dd>{count(preview.rowCount)} 个（工作表“{preview.sheetName}”{preview.dataMonth ? `，数据月份 ${dataMonth(preview.dataMonth)}` : ''}）</dd>
            <dt>与现有清单相比</dt><dd>{preview.replacing ? `新增 ${count(preview.added)} 个，移出 ${count(preview.removed)} 个，客户经理变更 ${count(preview.managerChanged)} 个` : '首次导入'}</dd>
            <dt>台账中有专线</dt><dd>{count(preview.inLedger)} 个，其中 {count(preview.ledgerMismatch)} 个的客户经理与台账不一致（以台账为准）</dd>
            <dt>台账有、清单没有</dt><dd>{count(preview.ledgerUnlisted)} 个集团，仍会显示并标“未在清单”</dd>
            <dt>战客标识</dt><dd>{count(preview.strategic)} 个（未单独导入战客清单时，战客专线渗透使用这些集团）</dd>
            <dt>要客清单</dt><dd>{preview.keySheets.length ? `工作表“${preview.keySheets.join('”“')}”：${count(preview.keyMatched)} 个集团标记了客户类别${preview.keyUnmatched ? `，另有 ${count(preview.keyUnmatched)} 个不在全量清单中，未标记` : ''}` : '文件中没有带“客户类别”列的工作表'}</dd>
            {preview.ignoredSheets.length > 0 && <><dt>未读取的工作表</dt><dd>{preview.ignoredSheets.join('、')}</dd></>}
          </dl>
          {(preview.incomplete > 0 || preview.duplicates > 0) && (
            <ul className="rev-notes">
              {preview.incomplete > 0 && (
                <li>
                  {preview.incomplete} 行有缺项，不会导入：
                  {preview.incompleteRows.map((item) => `第 ${item.row} 行缺${item.missing.join('、')}`).join('；')}
                  {preview.incomplete > preview.incompleteRows.length ? ' 等' : ''}。
                </li>
              )}
              {preview.duplicates > 0 && <li>{preview.duplicates} 行集团编码重复，保留第一行。</li>}
            </ul>
          )}
          <div className="rev-actions">
            <button className="primary" disabled={busy} onClick={commit}><Upload size={16} />{busy ? '正在导入…' : preview.replacing ? '确认替换全量集团清单' : '确认导入'}</button>
            {preview.replacing && <span>整份替换：不在新清单里的集团会从清单中移出，客户经理按新清单更新。</span>}
          </div>
        </>
      )}
    </section>
  );
}

/**
 * 集团: every group on the full group list together with every group the ledger has lines for.
 * A click on one opens the group panel.
 */
export default function Groups({ ref, kpiMode, refreshToken, onOpenGroup, onForecast }) {
  const markOpen = useOpenGroupMark();
  const [revision, setRevision] = useState(0);
  // 全部集团, or the prospect list: groups with no line in service.
  const [tab, setTab] = useState('all');
  const [prospectQuery, setProspectQuery] = useState('');
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const [lines, setLines] = useState('');
  const [mark, setMark] = useState('');
  const [level, setLevel] = useState('');
  const [page, setPage] = useState(1);
  const [importing, setImporting] = useState(false);
  const [message, setMessage] = useState('');
  const [exportError, setExportError] = useState('');
  const refresh = () => setRevision((value) => value + 1);

  // Typing searches after a short pause, so each keystroke does not ask the server.
  useEffect(() => {
    const timer = setTimeout(() => { setSearch(typed.trim()); setPage(1); }, 300);
    return () => clearTimeout(timer);
  }, [typed]);

  const filterQuery = new URLSearchParams({ kpiMode: kpiMode ? '1' : '0', ...(search && { search }), ...(lines && { lines }), ...(mark && { mark }), ...(level && { level }) }).toString();
  const stamp = `${revision}:${refreshToken}`;
  const list = useResource(tab !== 'all' ? null : `/groups?${filterQuery}&page=${page}`, stamp);

  useImperativeHandle(ref, () => ({
    refresh,
    openImport: () => { setTab('all'); setImporting(true); },
    exportData: () => {
      setExportError('');
      saveFromServer(tab === 'prospects' && prospectQuery ? `/groups/prospects/export?${prospectQuery}` : `/groups/export?${filterQuery}`, '集团清单.xlsx')
        .catch((failure) => setExportError(`导出失败：${failure.message}`));
    }
  }), [filterQuery, tab, prospectQuery]);

  const data = list.data;
  const imported = data?.list;
  const summary = data?.summary;
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const pick = (setter) => (event) => { setter(event.target.value); setPage(1); };
  const failure = tab === 'all' ? list.error : '';
  function openView(next) {
    setTab(next);
    if (next === 'prospects') setImporting(false);
  }

  return (
    <PageFrame
      title="集团"
      tabs={<SubTabs label="集团" items={views} active={tab} onChange={openView} />}
      side={imported && (
        <span className="subtle" title={`全量集团清单：${imported.file_name || '未命名'}，${count(imported.row_count)} 个集团`}>
          {imported.data_month ? `全量清单 ${dataMonth(imported.data_month)} · ` : '全量清单 '}{beijingTime(imported.imported_at)} 导入
        </span>
      )}
    >
    <main className="revenue-page groups-page">
      {tab === 'all' && data && !imported && <Notice>还没有导入全量集团清单，当前只有台账中的集团。点击顶部“导入 Excel”导入。</Notice>}
      {message && <div className="rev-success" role="status">{message}<button title="关闭提示" aria-label="关闭提示" onClick={() => setMessage('')}><X size={14} /></button></div>}
      {importing && (
        <ImportPanel
          onClose={() => setImporting(false)}
          onDone={(result) => {
            setImporting(false);
            setPage(1);
            setMessage(`全量集团清单已导入：${count(result.rowCount)} 个集团。${result.backupError ? `注意：替换前的自动备份没有成功（${result.backupError}），请到“设置”查看。` : ''}`);
            refresh();
          }}
        />
      )}
      {exportError && <Notice error>{exportError}</Notice>}
      {failure && <Notice error>{failure}<button onClick={refresh}><RefreshCw size={14} />重试</button></Notice>}

      <div className="view-in" key={tab}>
      {tab === 'prospects' ? (
        <Prospects
          kpiMode={kpiMode}
          stamp={stamp}
          Badges={GroupBadges}
          onQuery={setProspectQuery}
          onOpenGroup={onOpenGroup}
          onForecast={onForecast}
        />
      ) : !data ? (list.loading ? <Loader /> : null) : (
        <>
          <section className="rev-metrics" aria-label="集团概览">
            <Metric label="集团" value={count(summary.total)} note={`全量清单 ${count(summary.listed)} 个${summary.unlisted ? ` · 清单外 ${count(summary.unlisted)} 个` : ''}`} />
            <Metric label="有在用专线" value={count(summary.withActive)} className="rev-positive" />
            <Metric label="无在用专线" value={count(summary.inactive)} note="台账中有记录，现无在用" />
            <Metric label="未开通专线" value={count(summary.noLines)} note="台账中没有专线" />
          </section>
          {(summary.mismatch > 0 || summary.unlisted > 0) && (
            <p className="group-hints">
              {summary.mismatch > 0 && <button type="button" className="text-button" onClick={() => { setMark('mismatch'); setPage(1); }}>{count(summary.mismatch)} 个集团的客户经理与台账不一致（已按台账显示）</button>}
              {summary.unlisted > 0 && <button type="button" className="text-button" onClick={() => { setMark('unlisted'); setPage(1); }}>{count(summary.unlisted)} 个台账中的集团不在全量清单中</button>}
            </p>
          )}

          <section className="rev-section">
            <div className="rev-section-heading">
              <h3>集团 <span>{count(data.total)}</span></h3>
              {data.arpuMonth && <span className="rev-caption">专线 ARPU：{data.arpuMonth}</span>}
            </div>
            <div className="rev-group-filters group-filters">
              <label className="rev-search"><Search size={16} /><input aria-label="搜索集团" placeholder="集团名称、集团编码或客户经理" value={typed} onChange={(event) => setTyped(event.target.value)} /></label>
              <select aria-label="专线情况" value={lines} onChange={pick(setLines)}>{lineFilters.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}</select>
              <select aria-label="标记" value={mark} onChange={pick(setMark)}>{markFilters.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}</select>
              <select aria-label="集团级别" value={level} onChange={pick(setLevel)}><option value="">全部级别</option>{levels.map((item) => <option key={item} value={item}>{item} 级</option>)}</select>
            </div>
            <div className={`rev-table-scroll${list.loading ? ' group-loading' : ''}`} tabIndex={0} role="region" aria-label="集团列表">
              <table className="rev-table">
                <thead><tr><th>集团</th><th>客户经理</th><th>级别</th><th className="rev-number">专线 ARPU</th><th className="rev-number">在用专线</th><th className="rev-number">已销户专线</th><th className="rev-number">台账专线合计</th></tr></thead>
                <tbody>
                  {data.rows.map((row) => (
                    <tr key={row.groupCode} aria-current={markOpen(row.groupCode)}>
                      <td>
                        <button className="rev-link rev-cell-stack rev-group-name" onClick={() => onOpenGroup(row.groupCode)}>
                          <strong>{row.groupName || '未填写集团名称'}<span className="group-badges"><GroupBadges group={row} /></span></strong>
                          <small>{row.groupCode}</small>
                        </button>
                      </td>
                      <td>{row.managerName || '—'}{row.managerMismatch && <small className="group-sub">清单：{row.directoryManager}</small>}</td>
                      <td>{row.level || '—'}</td>
                      <td className="rev-number">{row.arpu == null ? '—' : <span className="rev-arpu-cell">{revenue(row.arpu)}<small>月底 {row.arpuLineCount} 条</small></span>}</td>
                      <td className="rev-number">{row.activeLines}</td>
                      <td className="rev-number">{row.cancelledLines}</td>
                      <td className="rev-number">{row.totalLines}</td>
                    </tr>
                  ))}
                  {!data.rows.length && <tr><td colSpan="7" className="rev-empty-cell">{search || lines || mark || level ? '没有符合条件的集团' : '还没有集团'}</td></tr>}
                </tbody>
              </table>
            </div>
            {data.total > data.pageSize && (
              <div className="rev-pager">
                <span>共 {count(data.total)} 个</span>
                <button title="上一页" aria-label="上一页" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft size={16} /></button>
                <span>{page} / {count(pages)}</span>
                <button title="下一页" aria-label="下一页" disabled={page >= pages} onClick={() => setPage(page + 1)}><ChevronRight size={16} /></button>
              </div>
            )}
          </section>
          <div className="rev-footnote"><span>台账范围：{kpiMode ? 'KPI 十类产品' : '全部产品'}</span><span>客户经理以台账为准，台账没有专线的集团用清单中的客户经理</span></div>
        </>
      )}
      </div>
    </main>
    </PageFrame>
  );
}
