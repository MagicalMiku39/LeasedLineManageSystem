import React, { useEffect, useState } from 'react';
import { Copy, DatabaseBackup, Download, FilePlus2, Fingerprint, History, KeyRound, ScrollText, ShieldCheck, ShieldOff, SlidersHorizontal, Trash2, UserRound } from 'lucide-react';
import { downloadFile, isAbort, jsonBody, requestJson } from './api.js';
import { InlineError } from './components/Feedback.jsx';
import PageFrame from './components/PageHead.jsx';
import { ManagersSetting, SectionsSetting } from './DisplaySettings.jsx';
import OffsiteBackup from './OffsiteBackup.jsx';
import { describeSource, isAlertEvent, securityEventLabels, securityLogCategories } from './securityLog.js';
import { beijingTime } from './utils.js';
import { saveFile } from './saveFile.js';
import { addPasskey, deviceName, passkeyErrorMessage, passkeySupported } from './passkey.js';
import './settings.css';

const certPath = '/settings/client-certs';
const categoryStorageKey = 'ledger-settings-category';

// The settings page's left-hand menu; each entry shows only its own sections.
const settingsCategories = [
  { key: 'display', label: '显示设置', icon: SlidersHorizontal, description: '运营中心的子菜单，以及各页面默认统计哪些客户经理。保存后对所有设备生效。' },
  { key: 'account', label: '账号与登录', icon: UserRound, description: '通行密钥：用指纹、面容或锁屏密码一步登录，登录页优先使用。修改密码：需要当前密码和 Google Authenticator 验证码，修改后其他设备上的登录会退出。' },
  { key: 'access', label: '访问控制', icon: KeyRound, description: '设备证书：让 IP 不固定的手机安全访问系统，不用逐个开放 IP 白名单。填报端口：让客户经理在外网打开填报链接（用域名对外部署时不需要）。' },
  { key: 'backup', label: '备份与恢复', icon: DatabaseBackup, description: '导入前和每周自动备份整个数据库，还可以每天加密后传到另一台服务器；导错文件时回退台账类数据、战客清单或全量集团清单，回退也可以撤销。' },
  { key: 'log', label: '安全日志', icon: ScrollText, description: '登录、修改密码、通行密钥、设置页验证码、证书和端口、备份下载与回退的操作记录。' }
];

function savedCategory() {
  try {
    const saved = localStorage.getItem(categoryStorageKey);
    return settingsCategories.some((item) => item.key === saved) ? saved : settingsCategories[0].key;
  } catch {
    return settingsCategories[0].key;
  }
}
const stateLabels = { active: '有效', expired: '已过期', revoked: '已吊销' };
const stateClasses = { active: 'net-positive', expired: 'net-zero', revoked: 'net-negative' };

function day(value) {
  return value ? value.slice(0, 10) : '—';
}

// Backups and device certificates are saved like every other file made in the page.
const saveBlob = (blob, fileName) => saveFile(blob, fileName);

function downloadP12(issued) {
  const bytes = Uint8Array.from(atob(issued.p12), (char) => char.charCodeAt(0));
  saveBlob(new Blob([bytes], { type: 'application/x-pkcs12' }), `${issued.certificate.name.replaceAll(' ', '_')}.p12`);
}

function megabytes(bytes) {
  if (bytes == null) return '—';
  return bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(1)} GB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

// What a rollback would undo, in words; the table above it has the row counts.
function restoreNotes(scope, preview) {
  const notes = [];
  const imports = preview.imports || [];
  const shown = imports.slice(0, 5).map((item) => `${item.fileName || '未命名'}（${beijingTime(item.importedAt)}）`).join('、');
  const what = { strategic: '战客清单导入', groups: '全量集团清单导入', revenue: '集团收入报表导入' }[scope] || '台账导入';
  notes.push(imports.length ? `撤销备份之后的 ${imports.length} 次${what}：${shown}${imports.length > 5 ? ' 等' : ''}。` : `备份之后没有新的${what}。`);
  if (scope === 'ledger') {
    if (preview.linesAdded) notes.push(`备份之后新出现的 ${preview.linesAdded} 条专线会消失。`);
    if (preview.linesChanged) notes.push(`${preview.linesChanged} 条专线恢复为备份时的内容。`);
    if (preview.linesRemoved) notes.push(`${preview.linesRemoved} 条备份里有、现在没有的专线会回来。`);
    if (preview.manualEdits) notes.push(`备份之后的 ${preview.manualEdits} 处手工修改会撤销。`);
    if (preview.forecastsChanged) notes.push(`${preview.forecastsChanged} 条 KPI 预计任务恢复为备份时的状态，包括落地确认和进展记录。`);
  }
  return notes;
}

function RestoreDialog({ backup, label, scopes, initialScope, onClose, onRestored }) {
  const [scope, setScope] = useState(initialScope || 'ledger');
  const [preview, setPreview] = useState({ data: null, loading: true, error: '' });
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setPreview({ data: null, loading: true, error: '' });
    requestJson(`/settings/backups/${backup.name}/restore-preview`, { ...jsonBody('POST', { scope }), signal: controller.signal })
      .then((data) => setPreview({ data, loading: false, error: '' }))
      .catch((err) => {
        if (!isAbort(err)) setPreview({ data: null, loading: false, error: `比对失败：${err.message}` });
      });
    return () => controller.abort();
  }, [backup.name, scope]);

  const changedTables = (preview.data?.tables || []).filter((row) => row.current !== row.backup);
  const sameTables = (preview.data?.tables || []).filter((row) => row.current === row.backup);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      onRestored(await requestJson(`/settings/backups/${backup.name}/restore`, jsonBody('POST', { scope, code })));
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <div className="modal-mask" onKeyDown={(event) => { if (event.key === 'Escape' && !busy) onClose(); }}>
      <form className="modal settings-dialog settings-restore" role="dialog" aria-modal="true" aria-label="回退数据" onSubmit={submit}>
        <h3>回退到 {beijingTime(backup.createdAt)} 的备份</h3>
        <p>{label}{backup.detail ? ` · ${backup.detail}` : ''}</p>
        <fieldset className="settings-scope" disabled={busy}>
          <legend>回退哪些数据</legend>
          {scopes.map((item) => (
            <label key={item.key} className="settings-scope-option">
              <input type="radio" name="restore-scope" value={item.key} checked={scope === item.key} onChange={() => setScope(item.key)} />
              <span><strong>{item.label}</strong><small>{item.tables.join('、')}</small></span>
            </label>
          ))}
        </fieldset>
        {preview.loading && <p className="subtle" role="status">正在比对当前数据和备份…</p>}
        <InlineError message={preview.error} />
        {preview.data && (
          <>
            {changedTables.length > 0 && (
              <div className="table-scroll settings-restore-scroll">
                <table className="settings-table">
                  <thead><tr><th>条数有变化的内容</th><th className="numeric">当前</th><th className="numeric">回退后</th></tr></thead>
                  <tbody>
                    {changedTables.map((row) => (
                      <tr key={row.table}>
                        <td>{row.label}</td>
                        <td className="numeric">{row.current.toLocaleString('zh-CN')}</td>
                        <td className="numeric settings-changed">{row.backup.toLocaleString('zh-CN')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {sameTables.length > 0 && <p className="subtle settings-restore-same">条数不变：{sameTables.map((row) => row.label).join('、')}</p>}
            <ul className="settings-restore-notes">
              {restoreNotes(scope, preview.data).map((note) => <li key={note}>{note}</li>)}
              <li>回退前会先自动备份当前数据，之后可以在列表里回退到那份“回退前”备份，撤销这次回退。账号、安全日志、收入数据、KPI 目标不受影响。</li>
            </ul>
          </>
        )}
        <label>
          Google Authenticator 验证码
          <input
            required
            value={code}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            pattern="\d{6}"
            disabled={busy}
            onChange={(event) => setCode(event.target.value)}
          />
        </label>
        <InlineError message={error} />
        <div className="settings-actions">
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="settings-danger" disabled={busy || !preview.data}>{busy ? '正在回退…' : '确认回退'}</button>
        </div>
      </form>
    </div>
  );
}

function Backups({ reloadKey, onCode, onDataRestored }) {
  const [state, setState] = useState({ data: null, loading: true, error: '' });
  const [retry, setRetry] = useState(0);
  const [creating, setCreating] = useState(false);
  const [message, setMessage] = useState('');
  const [restoring, setRestoring] = useState(null);
  const [restored, setRestored] = useState(null);
  // Until when deleting needs no code: the server allows 5 minutes after a correct one.
  const [codeFreeUntil, setCodeFreeUntil] = useState(0);
  const noteCodeFree = (ms) => setCodeFreeUntil(ms > 0 ? Date.now() + ms - 2000 : 0);

  useEffect(() => {
    const controller = new AbortController();
    setState((current) => ({ ...current, loading: true, error: '' }));
    requestJson('/settings/backups', { signal: controller.signal })
      .then((data) => { setState({ data, loading: false, error: '' }); noteCodeFree(data.deleteCodeFreeMs || 0); })
      .catch((err) => {
        if (!isAbort(err)) setState((current) => ({ ...current, loading: false, error: `备份列表读取失败：${err.message}` }));
      });
    return () => controller.abort();
  }, [reloadKey, retry]);

  async function createNow() {
    setCreating(true);
    setMessage('');
    try {
      const meta = await requestJson('/settings/backups', jsonBody('POST', {}));
      setMessage(`已备份（${beijingTime(meta.createdAt)}，${megabytes(meta.size)}）`);
      setRetry((value) => value + 1);
    } catch (err) {
      setState((current) => ({ ...current, error: `备份失败：${err.message}` }));
    } finally {
      setCreating(false);
    }
  }

  function download(item) {
    onCode({
      title: `下载备份：${beijingTime(item.createdAt)}`,
      detail: '备份是整个数据库，包含账号和 Google Authenticator 密钥。请存放在安全的位置，不要通过聊天工具转发。',
      confirm: '下载',
      run: async (code) => {
        const { blob } = await downloadFile(`/settings/backups/${item.name}/download`, jsonBody('POST', { code }));
        await saveBlob(blob, item.name);
      }
    });
  }

  function remove(item) {
    const codeFree = codeFreeUntil > Date.now();
    onCode({
      title: `删除备份：${beijingTime(item.createdAt)}`,
      detail: `将永久删除这份备份（${labels[item.reason] || item.reason}${item.detail ? `，${item.detail}` : ''}），删除后无法恢复，也不能再回退到它。${codeFree ? '5 分钟内已验证过，这次不用再输入验证码。' : '验证一次后，5 分钟内再删除备份不用重复输入。'}`,
      confirm: '删除',
      noCode: codeFree,
      run: async (code) => {
        const result = await requestJson(`/settings/backups/${item.name}`, jsonBody('DELETE', codeFree ? {} : { code }));
        noteCodeFree(result.deleteCodeFreeMs || 0);
        if (restored?.before?.name === item.name) setRestored(null);
        setMessage(`已删除 ${beijingTime(item.createdAt)} 的备份`);
        setRetry((value) => value + 1);
      }
    });
  }

  const data = state.data;
  const labels = Object.fromEntries((data?.reasons || []).map((item) => [item.key, item.label]));
  const scopeLabels = Object.fromEntries((data?.scopes || []).map((item) => [item.key, item.label]));

  function finishRestore(result) {
    setRestoring(null);
    setRestored(result);
    setMessage('');
    setRetry((value) => value + 1);
    onDataRestored();
  }

  return (
    <>
      {restored && (
        <div className="settings-restored" role="status">
          <span>
            已把{scopeLabels[restored.scope]}回退到 {beijingTime(restored.restored.createdAt)} 的备份。回退前的数据已另存为 {beijingTime(restored.before.createdAt)} 的“回退前”备份。
          </span>
          <button type="button" onClick={() => setRestoring({ backup: restored.before, scope: restored.scope })}>撤销这次回退</button>
        </div>
      )}
      <InlineError message={state.error} onRetry={() => setRetry((value) => value + 1)} />
      {data && (
        <dl className="settings-facts">
          <dt>保存位置</dt>
          <dd>{data.dir}</dd>
          <dt>剩余空间</dt>
          <dd>{megabytes(data.freeBytes)}（当前数据库 {megabytes(data.databaseSize)}）</dd>
          <dt>每周备份</dt>
          <dd>{data.lastWeeklyAt ? `上次 ${beijingTime(data.lastWeeklyAt)}，下次约 ${beijingTime(data.nextWeeklyAt)}` : '还没有，服务启动约 2 分钟后自动进行'}</dd>
          <dt>保留份数</dt>
          <dd>{data.reasons.map((item) => `${item.label} ${item.keep} 份`).join('；')}</dd>
        </dl>
      )}
      <div className="settings-actions">
        {message && <span className="subtle" role="status">{message}</span>}
        <button type="button" disabled={creating || !data} onClick={createNow}><DatabaseBackup size={16} /> {creating ? '正在备份…' : '立即备份'}</button>
      </div>
      <div className="table-scroll settings-backup-scroll">
        <table className="settings-table">
          <thead>
            <tr>
              <th>时间（北京时间）</th>
              <th>原因</th>
              <th>说明</th>
              <th className="numeric">台账专线</th>
              <th className="numeric">大小</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {(data?.backups || []).map((item) => (
              <tr key={item.name}>
                <td>{beijingTime(item.createdAt)}</td>
                <td>{labels[item.reason] || item.reason}</td>
                <td className="settings-wrap-cell">{item.detail || '—'}</td>
                <td className="numeric">{item.counts?.leasedLines ?? '—'}</td>
                <td className="numeric">{megabytes(item.size)}</td>
                <td>
                  <div className="settings-row-actions">
                    <button type="button" onClick={() => setRestoring({ backup: item })}><History size={14} /> 回退</button>
                    <button type="button" onClick={() => download(item)}><Download size={14} /> 下载</button>
                    <button type="button" className="settings-danger" onClick={() => remove(item)}><Trash2 size={14} /> 删除</button>
                  </div>
                </td>
              </tr>
            ))}
            {!data?.backups.length && (
              <tr className="state-row">
                <td colSpan="6" className="empty">{state.loading ? '正在读取…' : state.error ? '读取失败，请重试' : '还没有备份'}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {restoring && data && (
        <RestoreDialog
          backup={restoring.backup}
          label={labels[restoring.backup.reason] || restoring.backup.reason}
          scopes={data.scopes}
          initialScope={restoring.scope}
          onClose={() => setRestoring(null)}
          onRestored={finishRestore}
        />
      )}
    </>
  );
}

function Section({ title, description, children }) {
  return (
    <section className="settings-section">
      <div className="settings-label">
        <h4>{title}</h4>
        {description}
      </div>
      <div className="settings-panel">{children}</div>
    </section>
  );
}

function SecurityLog({ reloadKey, certificates }) {
  const [category, setCategory] = useState('');
  const [log, setLog] = useState({ rows: [], hasMore: false, retentionDays: null, loading: true, error: '' });
  const [retry, setRetry] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setLog((current) => ({ ...current, loading: true, error: '' }));
    requestJson(`/settings/security-log?${new URLSearchParams({ category })}`, { signal: controller.signal })
      .then((value) => setLog({ ...value, loading: false, error: '' }))
      .catch((err) => {
        if (!isAbort(err)) setLog((current) => ({ ...current, loading: false, error: `安全日志读取失败：${err.message}` }));
      });
    return () => controller.abort();
  }, [category, reloadKey, retry]);

  async function loadMore() {
    setLoadingMore(true);
    try {
      const before = log.rows[log.rows.length - 1].id;
      const more = await requestJson(`/settings/security-log?${new URLSearchParams({ category, before })}`);
      setLog((current) => ({ ...current, rows: [...current.rows, ...more.rows], hasMore: more.hasMore, error: '' }));
    } catch (err) {
      setLog((current) => ({ ...current, error: `安全日志读取失败：${err.message}` }));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <>
      <div className="settings-log-head">
        <label className="select-field">
          事件类型
          <select value={category} onChange={(event) => setCategory(event.target.value)}>
            {securityLogCategories.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </label>
        {log.loading && <span className="subtle" role="status">加载中</span>}
      </div>
      <InlineError message={log.error} onRetry={() => setRetry((value) => value + 1)} />
      <div className="table-scroll settings-log-scroll">
        <table className="settings-table">
          <thead>
            <tr>
              <th>时间（北京时间）</th>
              <th>事件</th>
              <th>账号</th>
              <th>来源</th>
              <th>详情</th>
            </tr>
          </thead>
          <tbody>
            {log.rows.map((row) => (
              <tr key={row.id}>
                <td>{beijingTime(row.at)}</td>
                <td className={isAlertEvent(row.event) ? 'net-negative' : undefined}>{securityEventLabels[row.event] || row.event}</td>
                <td>{row.username || '—'}</td>
                <td>{describeSource(row.source, certificates)}</td>
                <td>{row.detail || '—'}</td>
              </tr>
            ))}
            {log.rows.length === 0 && (
              <tr className="state-row">
                <td colSpan="5" className="empty">{log.loading ? '正在读取…' : log.error ? '读取失败，请重试' : '暂无符合条件的记录'}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {log.hasMore && (
        <div className="settings-actions">
          <button type="button" disabled={loadingMore} onClick={loadMore}>{loadingMore ? '加载中…' : '加载更多'}</button>
        </div>
      )}
    </>
  );
}

// Sensitive actions ask for the authenticator code again, on top of the login session.
function CodeDialog({ action, onClose }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await action.run(code);
      onClose();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <div className="modal-mask" onKeyDown={(event) => { if (event.key === 'Escape' && !busy) onClose(); }}>
      <form className="modal settings-dialog" role="dialog" aria-modal="true" aria-label={action.title} onSubmit={submit}>
        <h3>{action.title}</h3>
        <p>{action.detail}</p>
        {!action.noCode && (
          <label>
            Google Authenticator 验证码
            <input
              autoFocus
              required
              value={code}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              pattern="\d{6}"
              onChange={(event) => setCode(event.target.value)}
            />
          </label>
        )}
        <InlineError message={error} />
        <div className="settings-actions">
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="primary" disabled={busy}>{busy ? '处理中…' : action.confirm}</button>
        </div>
      </form>
    </div>
  );
}

// 填报端口: the outside port that serves fill links and nothing else.
function FillPortSection({ reloadKey, onCode }) {
  const [data, setData] = useState(null);
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    requestJson('/settings/fill-port', { signal: controller.signal })
      .then((value) => {
        setData(value);
        setDraft({ enabled: value.settings.enabled, port: String(value.settings.port), publicUrl: value.settings.publicUrl });
      })
      .catch((err) => { if (!isAbort(err)) setError(`填报端口设置读取失败：${err.message}`); });
    return () => controller.abort();
  }, [reloadKey, revision]);

  function save(event) {
    event.preventDefault();
    setSaved('');
    onCode({
      title: draft.enabled ? `开启填报端口 ${draft.port}` : '关闭填报端口',
      detail: draft.enabled
        ? '保存后端口立即开启，无需重启服务。这个端口对外开放，但只提供填报链接的页面。'
        : data?.openOutside
          ? '保存后端口立即关闭，填报链接改回通过系统地址打开，外网同样能打开；用填报端口地址发出的旧链接需要重新生成。'
          : '保存后端口立即关闭，外网将打不开填报链接；公司网络内仍可通过系统地址打开。',
      confirm: '保存',
      run: async (code) => {
        await requestJson('/settings/fill-port', jsonBody('PUT', { code, enabled: draft.enabled, port: Number(draft.port), publicUrl: draft.publicUrl.trim() }));
        setSaved('已保存');
        setRevision((value) => value + 1);
      }
    });
  }

  const readOnly = Boolean(data?.readOnly);
  const listener = data?.listener;
  const status = !data ? null
    : listener.running ? { text: `运行中，端口 ${listener.port}${listener.secure ? '' : '（当前服务未启用 HTTPS，连接不加密）'}`, className: 'net-positive' }
      : data.settings.enabled ? { text: `已设为开启但没有运行，请查看服务日志（端口 ${data.settings.port}）`, className: 'net-negative' }
        : { text: '未开启', className: 'net-zero' };

  return (
    <Section
      title="填报端口"
      description={(
        <>
          <p>让客户经理在公司网络外（比如手机上）也能打开填报链接。这个端口对外开放，但上面只有填报页：没有登录页、台账和设置，没有有效链接什么也看不到。</p>
          <p>防火墙和云平台安全组需要另外放行这个端口，这里改不了。</p>
          {data?.openOutside && <p className="net-negative">本系统已通过域名对外提供访问，外网可以直接通过系统地址打开填报链接，不需要开启这个端口。开启后，系统地址将不再响应填报链接，已发出的链接会失效。</p>}
        </>
      )}
    >
      <InlineError message={error} onRetry={() => setRevision((value) => value + 1)} />
      {!data && !error && <p className="subtle settings-first" role="status">正在读取…</p>}
      {data && draft && (
        <form onSubmit={save}>
          <p className="settings-status">当前状态：<span className={status.className}>{status.text}</span></p>
          <label className={`kpi-mode-toggle settings-toggle${draft.enabled ? ' active' : ''}`}>
            <span>开启填报端口</span>
            <input type="checkbox" checked={draft.enabled} disabled={readOnly} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />
            <span className="kpi-toggle-track" aria-hidden="true"><span className="kpi-toggle-thumb" /></span>
          </label>
          <div className="settings-fields">
            <label>
              端口
              <input type="number" min="1024" max="65535" required disabled={readOnly} value={draft.port} onChange={(event) => setDraft({ ...draft, port: event.target.value })} />
            </label>
            <label>
              对外填报地址
              <input type="url" required={draft.enabled} disabled={readOnly} placeholder={`https://公网IP或域名:${draft.port || '端口'}`} value={draft.publicUrl} onChange={(event) => setDraft({ ...draft, publicUrl: event.target.value })} />
            </label>
          </div>
          <p className="subtle">开启后，生成的填报链接和邮件里的链接都以“对外填报地址”开头，请填写客户经理在外网能访问到的地址，后面不带路径。</p>
          <div className="settings-actions">
            {saved && <span className="subtle" role="status">{saved}</span>}
            <button type="submit" disabled={readOnly}>保存</button>
          </div>
          {readOnly && <p className="subtle">通过设备证书端口登录时只能查看，请从公司网络访问后修改。</p>}
        </form>
      )}
    </Section>
  );
}

// The signed-in account's passkeys. Adding one on this device needs nothing more within ten
// minutes of signing in, the authenticator code after that. Removing one asks for a second click.
function PasskeyPanel() {
  const supported = passkeySupported();
  const [state, setState] = useState({ loading: true, data: null, error: '' });
  const [form, setForm] = useState({ name: deviceName(), code: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [confirming, setConfirming] = useState(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    requestJson('/auth/passkeys/list', jsonBody('POST', {}))
      .then((data) => active && setState({ loading: false, data, error: '' }))
      .catch((failure) => active && setState({ loading: false, data: null, error: failure.message }));
    return () => { active = false; };
  }, [reload]);

  async function add(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setDone('');
    try {
      const added = await addPasskey({ name: form.name, code: state.data?.codeRequired ? form.code : '' });
      setDone(`已添加“${added.name}”。下次在 ${added.rpId} 登录时可以直接用通行密钥。`);
      setForm({ name: '', code: '' });
      setReload((value) => value + 1);
    } catch (failure) {
      setError(passkeyErrorMessage(failure));
      setForm((current) => ({ ...current, code: '' }));
      if (failure?.data?.codeRequired) setReload((value) => value + 1);
    } finally {
      setBusy(false);
    }
  }

  async function remove(item) {
    if (confirming !== item.id) {
      setConfirming(item.id);
      return;
    }
    setBusy(true);
    setError('');
    setDone('');
    try {
      await requestJson(`/auth/passkeys/${item.id}`, { method: 'DELETE' });
      setDone(`已删除“${item.name}”。设备或密码管理器里的那一条也可以一并删掉。`);
      setConfirming(null);
      setReload((value) => value + 1);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  const data = state.data;
  const usable = supported && data?.available;
  const unavailable = !supported
    ? '当前浏览器或网址不能使用通行密钥。请用域名、通过受信任的 HTTPS 证书打开系统后再添加。'
    : data && !data.available ? data.reason : '';

  return (
    <div className="settings-password">
      {state.loading && <p className="subtle" role="status">正在读取通行密钥…</p>}
      <InlineError message={state.error} onRetry={() => setReload((value) => value + 1)} />
      {data && (data.items.length === 0 ? (
        <p className="subtle settings-first">还没有通行密钥。</p>
      ) : (
        <div className="table-scroll">
          <table className="settings-table settings-passkeys">
            <thead><tr><th>名称</th><th>网址</th><th>添加时间</th><th>最近使用</th><th aria-label="操作" /></tr></thead>
            <tbody>
              {data.items.map((item) => (
                <tr key={item.id}>
                  <td className="settings-wrap-cell">{item.name}</td>
                  <td>{item.rpId}</td>
                  <td>{beijingTime(item.createdAt)}</td>
                  <td>{item.lastUsedAt ? beijingTime(item.lastUsedAt) : '—'}</td>
                  <td>
                    <button type="button" className={confirming === item.id ? 'settings-danger' : ''} disabled={busy} onClick={() => remove(item)} onBlur={() => setConfirming(null)}>
                      <Trash2 size={14} /> {confirming === item.id ? '确认删除' : '删除'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      {unavailable && <p className="subtle">{unavailable}</p>}
      {usable && (
        <form onSubmit={add} className="settings-passkey-add">
          <div className="settings-fields">
            <label>
              名称
              <input maxLength={40} disabled={busy} placeholder="例如 我的手机" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
            </label>
            {data.codeRequired && (
              <label>
                Google Authenticator 验证码
                <input required inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="\d{6}" disabled={busy} value={form.code} onChange={(event) => setForm({ ...form, code: event.target.value })} />
              </label>
            )}
          </div>
          <InlineError message={error} />
          <div className="settings-actions">
            {done && <span className="subtle" role="status">{done}</span>}
            <button type="submit" className="primary" disabled={busy}><Fingerprint size={16} /> {busy ? '请在设备上确认…' : '在这台设备上添加通行密钥'}</button>
          </div>
        </form>
      )}
      {!usable && (error || done) && (
        <>
          <InlineError message={error} />
          {done && <p className="subtle" role="status">{done}</p>}
        </>
      )}
    </div>
  );
}

const emptyPassword = { current: '', next: '', confirm: '', code: '' };

// The signed-in account's password. The current password and the authenticator code are both
// asked for; other devices signed in to the account are signed out, this one stays.
function PasswordForm({ username }) {
  const [form, setForm] = useState(emptyPassword);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const set = (key) => (event) => { setForm({ ...form, [key]: event.target.value }); setDone(''); };

  async function submit(event) {
    event.preventDefault();
    setError('');
    setDone('');
    if (form.next.length < 8) return setError('新密码至少需要 8 个字符');
    if (form.next !== form.confirm) return setError('两次输入的新密码不一致');
    if (form.next === form.current) return setError('新密码不能与当前密码相同');
    setBusy(true);
    try {
      const result = await requestJson('/auth/password', jsonBody('POST', { currentPassword: form.current, newPassword: form.next, code: form.code }));
      setForm(emptyPassword);
      setDone(result.signedOut ? `密码已修改，其他 ${result.signedOut} 个设备上的登录已退出，需要用新密码重新登录。` : '密码已修改。');
    } catch (failure) {
      setError(failure.message);
      setForm((current) => ({ ...current, code: '' }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="settings-password">
      <input type="text" name="username" autoComplete="username" value={username || ''} readOnly hidden />
      <p className="subtle settings-first">当前账号：{username || '—'}</p>
      <div className="settings-fields">
        <label>
          当前密码
          <input type="password" required autoComplete="current-password" disabled={busy} value={form.current} onChange={set('current')} />
        </label>
        <label>
          Google Authenticator 验证码
          <input required inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="\d{6}" disabled={busy} value={form.code} onChange={set('code')} />
        </label>
        <label>
          新密码
          <input type="password" required minLength={8} maxLength={128} autoComplete="new-password" disabled={busy} value={form.next} onChange={set('next')} />
        </label>
        <label>
          再次输入新密码
          <input type="password" required minLength={8} maxLength={128} autoComplete="new-password" disabled={busy} value={form.confirm} onChange={set('confirm')} />
        </label>
      </div>
      <InlineError message={error} />
      <div className="settings-actions">
        {done && <span className="subtle" role="status">{done}</span>}
        <button type="submit" className="primary" disabled={busy}><KeyRound size={16} /> {busy ? '正在修改…' : '修改密码'}</button>
      </div>
    </form>
  );
}

// Shown once: neither the file nor the password is kept on the server.
function IssuedDialog({ issued, onClose }) {
  const [downloaded, setDownloaded] = useState(false);
  const [copyState, setCopyState] = useState('');

  async function copyPassword() {
    try {
      await navigator.clipboard.writeText(issued.password);
      setCopyState('已复制');
    } catch {
      setCopyState('无法自动复制，请手动选中密码');
    }
  }

  return (
    <div className="modal-mask">
      <div className="modal settings-dialog" role="dialog" aria-modal="true" aria-label="证书已签发">
        <h3>证书已签发：{issued.certificate.name}</h3>
        <p>文件和密码都<strong>只在这里出现一次</strong>，服务器不保存。关闭后如果丢失，只能吊销并重新签发。</p>
        <dl className="settings-issued">
          <dt>有效至</dt>
          <dd>{day(issued.certificate.expiresAt)}</dd>
          <dt>导入密码</dt>
          <dd><code>{issued.password}</code></dd>
        </dl>
        <div className="settings-issued-actions">
          <button type="button" onClick={() => { downloadP12(issued); setDownloaded(true); }}>
            <Download size={16} /> 下载证书文件
          </button>
          <button type="button" onClick={copyPassword}><Copy size={16} /> 复制密码</button>
          {copyState && <span className="subtle" role="status">{copyState}</span>}
        </div>
        <p className="subtle">把文件和密码分两条渠道发给使用人，不要放在同一条消息里。手机导入后请删除文件。</p>
        <div className="settings-actions">
          <button type="button" className="primary" disabled={!downloaded} onClick={onClose}>
            {downloaded ? '已保存，关闭' : '请先下载证书文件'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function Settings({ refreshToken, username, category: chosenCategory, onCategoryChange, preferences, onPreferencesSaved, onDataRestored = () => {} }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [draft, setDraft] = useState(null);
  const [device, setDevice] = useState({ name: '', days: '' });
  const [codeAction, setCodeAction] = useState(null);
  const [issued, setIssued] = useState(null);
  const [saved, setSaved] = useState('');
  const [confirmRevoke, setConfirmRevoke] = useState(null);
  const [revoking, setRevoking] = useState(false);
  const [lastCategory] = useState(savedCategory);
  const category = chosenCategory || lastCategory;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    requestJson(certPath, { signal: controller.signal })
      .then((value) => {
        setData(value);
        setDraft({ enabled: value.settings.enabled, port: String(value.settings.port), defaultDays: String(value.settings.defaultDays) });
        setLoading(false);
      })
      .catch((err) => {
        if (isAbort(err)) return;
        setError(`设置读取失败：${err.message}`);
        setLoading(false);
      });
    return () => controller.abort();
  }, [refreshToken, revision]);

  const reload = () => setRevision((value) => value + 1);
  const readOnly = Boolean(data?.readOnly);
  const hasCa = Boolean(data?.ca.exists);
  const certificates = data?.certificates || [];
  const activeCount = certificates.filter((item) => item.state === 'active').length;

  function createCa() {
    setCodeAction({
      title: '创建证书机构',
      detail: `将在服务器上创建用于签发设备证书的证书机构，保存在 ${data.ca.dir}。只需要做一次。`,
      confirm: '创建',
      run: async (code) => {
        await requestJson(`${certPath}/ca`, jsonBody('POST', { code }));
        reload();
      }
    });
  }

  function savePort(event) {
    event.preventDefault();
    setSaved('');
    setCodeAction({
      title: draft.enabled ? `开启设备证书端口 ${draft.port}` : '保存端口设置',
      detail: draft.enabled ? '保存后端口立即开启，无需重启服务。' : '保存后端口立即关闭，已导入证书的手机将无法连接。',
      confirm: '保存',
      run: async (code) => {
        await requestJson(`${certPath}/settings`, jsonBody('PUT', {
          code,
          enabled: draft.enabled,
          port: Number(draft.port),
          defaultDays: Number(draft.defaultDays)
        }));
        setSaved('已保存');
        reload();
      }
    });
  }

  function issueCert(event) {
    event.preventDefault();
    setCodeAction({
      title: `为“${device.name.trim()}”签发证书`,
      detail: '持有这张证书的手机可以打开设备证书端口的登录页，仍需账号、密码和验证码才能登录。',
      confirm: '签发',
      run: async (code) => {
        const result = await requestJson(`${certPath}/certificates`, jsonBody('POST', { code, name: device.name, days: device.days }));
        setIssued(result);
        setDevice({ name: '', days: '' });
        reload();
      }
    });
  }

  async function revoke(item) {
    setRevoking(true);
    setError('');
    try {
      await requestJson(`${certPath}/certificates/${item.serial}/revoke`, jsonBody('POST', {}));
      setConfirmRevoke(null);
      reload();
    } catch (err) {
      setError(`吊销失败：${err.message}`);
    } finally {
      setRevoking(false);
    }
  }

  function portStatus() {
    const { listener, settings } = data;
    if (!listener.available) return { text: '当前服务未启用 HTTPS，无法开启', className: 'net-zero' };
    if (listener.running) return { text: `运行中，端口 ${listener.port}`, className: 'net-positive' };
    if (settings.enabled) return { text: `已设为开启但没有运行，请查看服务日志（端口 ${settings.port}）`, className: 'net-negative' };
    return { text: '未开启', className: 'net-zero' };
  }

  const status = data ? portStatus() : null;
  const current = settingsCategories.find((item) => item.key === category);

  function chooseCategory(key) {
    onCategoryChange(key);
    try {
      localStorage.setItem(categoryStorageKey, key);
    } catch {
      // Remembering the last category is a convenience; without storage it starts at the first.
    }
  }

  return (
    <PageFrame title="设置">
    <main className="page settings-page">
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分类">
          {settingsCategories.map((item) => {
            const Icon = item.icon;
            return (
              <button key={item.key} type="button" aria-current={category === item.key ? 'page' : undefined} onClick={() => chooseCategory(item.key)}>
                <Icon size={16} aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="settings-content">
          <div className="settings-content-heading">
            <h3>{current.label}</h3>
            <p>{current.description}</p>
          </div>

          <InlineError message={error} onRetry={reload} />
          {category === 'display' && (
            <>
              <Section title="运营中心子菜单" description={<p>拖动调整先后。隐藏只影响菜单，数据照常统计。</p>}>
                <SectionsSetting sections={preferences.sections} updated={preferences.updated.operationsSections} onSaved={onPreferencesSaved} />
              </Section>
              <Section title="默认客户经理" description={<p>各页面“指定客户经理”对应的名单，人数按勾选的来。只决定默认显示谁，不改变专线归属和统计口径。</p>}>
                <ManagersSetting names={preferences.defaultManagers} updated={preferences.updated.defaultManagers} onSaved={onPreferencesSaved} />
              </Section>
            </>
          )}
          {category === 'account' && (
            <Section
              title="通行密钥"
              description={(
                <>
                  <p>添加后，登录页优先使用通行密钥：验证指纹、面容或锁屏密码即可登录，不用再输入账号、密码和验证码。</p>
                  <p>通行密钥只在添加它的网址上有效。用 IP 地址打开系统时仍用账号密码登录。</p>
                  <p>手机丢失或换设备时，请在这里删除对应的通行密钥。</p>
                </>
              )}
            >
              <PasskeyPanel />
            </Section>
          )}
          {category === 'account' && (
            <Section
              title="修改密码"
              description={(
                <>
                  <p>新密码至少 8 个字符。登录时仍然需要 Google Authenticator 验证码，验证码不变。</p>
                  <p>连续输错 5 次会锁定 15 分钟，与登录共用次数。</p>
                </>
              )}
            >
              <PasswordForm username={username} />
            </Section>
          )}
          {readOnly && category === 'access' && <InlineError message="当前通过设备证书端口访问，只能查看。管理证书请从公司网络打开系统。" />}
          {loading && !data && category !== 'display' && <p className="subtle" role="status">正在读取设置…</p>}

          {data && draft && category === 'access' && (
            <>
              <Section
                title="证书机构"
                description={<p>签发和识别设备证书的根。只创建一次，请单独备份所在目录。</p>}
              >
                {hasCa ? (
                  <dl className="settings-facts">
                    <dt>状态</dt>
                    <dd className="net-positive">已创建</dd>
                    <dt>有效至</dt>
                    <dd>{day(data.ca.expiresAt)}</dd>
                    <dt>保存位置</dt>
                    <dd>{data.ca.dir}</dd>
                  </dl>
                ) : (
                  <>
                    <p className="subtle">还没有创建。创建后才能开启端口和签发证书。目录不能放在 OneDrive 等云同步文件夹内。</p>
                    <div className="settings-actions">
                      <button type="button" disabled={readOnly} onClick={createCa}><ShieldCheck size={16} /> 创建证书机构</button>
                    </div>
                  </>
                )}
              </Section>

              <Section
                title="访问端口"
                description={<p>这个端口对外开放，但没有证书连登录页都看不到。防火墙和云平台安全组需要另外放行，这里改不了。</p>}
              >
                <form onSubmit={savePort}>
                  <p className="settings-status">当前状态：<span className={status.className}>{status.text}</span></p>
                  <label className={`kpi-mode-toggle settings-toggle${draft.enabled ? ' active' : ''}`}>
                    <span>开启设备证书端口</span>
                    <input
                      type="checkbox"
                      checked={draft.enabled}
                      disabled={readOnly || !hasCa}
                      onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
                    />
                    <span className="kpi-toggle-track" aria-hidden="true"><span className="kpi-toggle-thumb" /></span>
                  </label>
                  <div className="settings-fields">
                    <label>
                      端口
                      <input type="number" min="1024" max="65535" required disabled={readOnly || !hasCa} value={draft.port} onChange={(event) => setDraft({ ...draft, port: event.target.value })} />
                    </label>
                    <label>
                      证书默认有效天数
                      <input type="number" min="1" max="3650" required disabled={readOnly || !hasCa} value={draft.defaultDays} onChange={(event) => setDraft({ ...draft, defaultDays: event.target.value })} />
                    </label>
                  </div>
                  <p className="subtle">手机上填写的地址：<code>https://{window.location.hostname}:{draft.port || '端口'}</code></p>
                  <div className="settings-actions">
                    {saved && <span className="subtle" role="status">{saved}</span>}
                    <button type="submit" disabled={readOnly || !hasCa}>保存</button>
                  </div>
                  {!hasCa && <p className="subtle">请先创建证书机构。</p>}
                </form>
              </Section>

              <Section
                title="下发证书"
                description={(
                  <ol>
                    <li>填写设备名并签发，下载 .p12 文件。</li>
                    <li>把文件和密码分两条渠道发给使用人。</li>
                    <li>对方在 App 的服务器地址页点“导入证书”，填上面的地址连接。</li>
                  </ol>
                )}
              >
                <form onSubmit={issueCert}>
                  <div className="settings-fields">
                    <label>
                      设备名
                      <input required maxLength={40} disabled={readOnly || !hasCa} placeholder="例如 张三手机" value={device.name} onChange={(event) => setDevice({ ...device, name: event.target.value })} />
                    </label>
                    <label>
                      有效天数
                      <input type="number" min="1" max="3650" disabled={readOnly || !hasCa} placeholder={`默认 ${data.settings.defaultDays}`} value={device.days} onChange={(event) => setDevice({ ...device, days: event.target.value })} />
                    </label>
                  </div>
                  <div className="settings-actions">
                    <button type="submit" disabled={readOnly || !hasCa}><FilePlus2 size={16} /> 签发证书</button>
                  </div>
                  {!hasCa && <p className="subtle">请先创建证书机构。</p>}
                </form>
              </Section>

              <Section
                title="已下发的证书"
                description={<p>有效 {activeCount} 张，共 {certificates.length} 张。手机丢失或人员离职时吊销，下一个请求起生效，无需重启。</p>}
              >
                <div className="table-scroll">
                  <table className="settings-table">
                    <thead>
                      <tr>
                        <th>设备</th>
                        <th>状态</th>
                        <th>签发日期</th>
                        <th>有效至</th>
                        <th>签发人</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {certificates.map((item) => (
                        <tr key={item.serial} className={item.state === 'active' ? undefined : 'settings-inactive'}>
                          <td title={`序列号 ${item.serial}`}>{item.name}</td>
                          <td className={stateClasses[item.state]}>{stateLabels[item.state]}</td>
                          <td>{day(item.issuedAt)}</td>
                          <td>{day(item.expiresAt)}</td>
                          <td>{item.issuedBy || '—'}</td>
                          <td>
                            {item.state === 'revoked' ? '—' : confirmRevoke === item.serial ? (
                              <div className="settings-row-actions">
                                <button type="button" className="settings-danger" disabled={revoking} onClick={() => revoke(item)}>确认吊销 {item.name}</button>
                                <button type="button" disabled={revoking} onClick={() => setConfirmRevoke(null)}>取消</button>
                              </div>
                            ) : (
                              <div className="settings-row-actions">
                                <button type="button" className="settings-danger" disabled={readOnly} onClick={() => setConfirmRevoke(item.serial)}><ShieldOff size={14} /> 吊销</button>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                      {certificates.length === 0 && (
                        <tr className="state-row">
                          <td colSpan="6" className="empty">还没有下发过证书</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </Section>
            </>
          )}

          {category === 'access' && <FillPortSection reloadKey={`${refreshToken}:${revision}`} onCode={setCodeAction} />}

          {data && category === 'backup' && (
            <Section
              title="数据备份"
              description={(
                <>
                  <p>每次导入到达日清单、替换战客清单或全量集团清单之前，以及每周一次自动备份。在列表中点“回退”，先看会撤销什么，再确认。</p>
                  <p>这些备份和数据库在同一台服务器上，防得了误操作，防不了服务器故障，服务器故障要靠下面的异地备份。</p>
                </>
              )}
            >
              {readOnly
                ? <p className="subtle settings-first">通过设备证书端口登录时不能管理备份，请从公司网络访问。</p>
                : <Backups reloadKey={`${refreshToken}:${revision}`} onCode={setCodeAction} onDataRestored={onDataRestored} />}
            </Section>
          )}
          {data && !readOnly && category === 'backup' && (
            <Section
              title="异地备份"
              description={(
                <>
                  <p>每天凌晨备份一次，加密后传到另一台服务器，并每月取回一份实际打开检查。超过一天半没有成功时，登录后页面顶部会提醒。</p>
                  <p>对方服务器只存放加密文件，看不到内容。打开备份需要恢复密钥，请另外保存。</p>
                </>
              )}
            >
              <OffsiteBackup reloadKey={`${refreshToken}:${revision}`} onCode={setCodeAction} />
            </Section>
          )}

          {data && category === 'log' && (
            <Section
              title="操作记录"
              description={<p>保留 180 天。不记录密码和验证码；握手阶段就被拒绝的连接和命令行操作不在其中。</p>}
            >
              {readOnly
                ? <p className="subtle settings-first">通过设备证书端口登录时不能查看，请从公司网络访问。</p>
                : <SecurityLog reloadKey={`${refreshToken}:${revision}`} certificates={certificates} />}
            </Section>
          )}
        </div>
      </div>

      {codeAction && <CodeDialog action={codeAction} onClose={() => setCodeAction(null)} />}
      {issued && <IssuedDialog issued={issued} onClose={() => setIssued(null)} />}
    </main>
    </PageFrame>
  );
}
