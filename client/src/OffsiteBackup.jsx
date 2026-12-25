import React, { useEffect, useState } from 'react';
import { Copy, Fingerprint, KeyRound, Play, SearchCheck, Server, X } from 'lucide-react';
import { isAbort, jsonBody, requestJson } from './api.js';
import { InlineError } from './components/Feedback.jsx';
import { authorizeCommands, fingerprintCommand } from './offsiteCommands.js';
import { beijingTime } from './utils.js';

const path = '/settings/offsite';
const empty = { host: '', port: '22', user: 'ledger-backup', dir: 'backups', keep: '30' };
const runningText = { test: '正在测试连接…', upload: '正在备份并上传…', verify: '正在取回并检查…' };
const megabytes = (bytes) => (bytes == null ? '—' : `${(bytes / 1048576).toFixed(1)} MB`);

function CopyBlock({ label, text }) {
  const [copied, setCopied] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied('已复制');
    } catch {
      setCopied('无法自动复制，请手动选中');
    }
  }
  return (
    <div className="offsite-copy">
      <div><span>{label}</span>{copied && <span className="subtle" role="status">{copied}</span>}<button type="button" onClick={copy}><Copy size={14} /> 复制</button></div>
      <pre>{text}</pre>
    </div>
  );
}

/**
 * 异地备份: where the nightly copy goes, set up step by step — the server, its fingerprint, the
 * key it is to allow, a try, and on.
 */
export default function OffsiteBackup({ reloadKey, onCode }) {
  const [data, setData] = useState(null);
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(empty);
  const [scanned, setScanned] = useState(null);
  const [compared, setCompared] = useState(false);
  const [busy, setBusy] = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const reload = () => setRevision((value) => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError('');
    requestJson(path, { signal: controller.signal })
      .then(setData)
      .catch((failure) => { if (!isAbort(failure)) setLoadError(`异地备份设置读取失败：${failure.message}`); });
    return () => controller.abort();
  }, [reloadKey, revision]);

  // While something runs, look again until it is done.
  useEffect(() => {
    if (!data?.running) return undefined;
    const timer = setTimeout(reload, 2500);
    return () => clearTimeout(timer);
  }, [data]);

  if (!data) return loadError ? <InlineError message={loadError} onRetry={reload} /> : <p className="subtle settings-first" role="status">正在读取…</p>;

  const { settings, state, running, progress } = data;
  const form = editing || !data.configured;
  const change = (field) => (event) => {
    setDraft({ ...draft, [field]: event.target.value });
    // Another address is another server: its fingerprint has to be read and compared again.
    if (field === 'host' || field === 'port') { setScanned(null); setCompared(false); }
  };
  const samePlace = data.configured && settings.host === draft.host.trim() && String(settings.port) === String(draft.port).trim();

  async function act(name, work) {
    setBusy(name);
    setError('');
    setMessage('');
    try { await work(); } catch (failure) { setError(failure.message); } finally { setBusy(''); }
  }
  const scan = () => act('scan', async () => {
    setCompared(false);
    setScanned(null);
    setScanned(await requestJson(`${path}/scan`, jsonBody('POST', { host: draft.host.trim(), port: Number(draft.port) })));
  });
  const test = () => act('test', async () => {
    setData(await requestJson(`${path}/test`, jsonBody('POST', {})));
    setMessage('连接成功，可以写入和删除文件');
  });
  const start = (kind) => act(kind, async () => setData(await requestJson(`${path}/${kind}`, jsonBody('POST', {}))));

  function save(event) {
    event.preventDefault();
    setError('');
    setMessage('');
    onCode({
      title: '保存异地备份服务器',
      detail: `每天的备份将传到 ${draft.user.trim()}@${draft.host.trim()}。备份是整个数据库，上传前会加密。`,
      confirm: '保存',
      run: async (code) => {
        const saved = await requestJson(path, jsonBody('PUT', {
          host: draft.host.trim(), port: Number(draft.port), user: draft.user.trim(), dir: draft.dir.trim(), keep: Number(draft.keep), code,
          ...(scanned ? { hostKey: { type: scanned.type, key: scanned.key } } : {})
        }));
        setData(saved);
        setEditing(false);
        setScanned(null);
        setCompared(false);
        if (saved.recoveryKey) setRecoveryKey(saved.recoveryKey);
        setMessage('已保存');
      }
    });
  }

  function setEnabled(enabled) {
    setError('');
    setMessage('');
    onCode({
      title: enabled ? '开启每日异地备份' : '停止每日异地备份',
      detail: enabled ? '会先测试一次连接，成功后立即上传第一份，之后每天凌晨 2 点（北京时间）以后自动进行。' : '停止后不再上传新的备份，对方服务器上已有的备份会保留。',
      confirm: enabled ? '测试并开启' : '停止',
      run: async (code) => {
        setData(await requestJson(`${path}/enabled`, jsonBody('POST', { enabled, code })));
        setMessage(enabled ? '已开启' : '已停止');
      }
    });
  }

  function showKey() {
    onCode({
      title: '查看恢复密钥',
      detail: '有了恢复密钥，才能打开对方服务器上的备份。请不要通过聊天工具转发。',
      confirm: '查看',
      run: async (code) => setRecoveryKey((await requestJson(`${path}/recovery-key`, jsonBody('POST', { code }))).recoveryKey)
    });
  }

  const status = !data.configured ? { text: '未设置', className: 'net-zero' }
    : running ? { text: `${runningText[running]}${progress ? `已取回 ${(progress.received / 1048576).toFixed(1)} / ${megabytes(progress.size)}` : ''}`, className: 'net-zero' }
      : !settings.enabled ? { text: '已保存，还没有开启', className: 'net-zero' }
        : data.alert || state.error ? { text: data.alert || `上次没有成功：${state.error}`, className: 'net-negative' }
          : { text: '每日自动进行', className: 'net-positive' };
  const locked = Boolean(busy || running);
  const checking = running === 'verify';

  return (
    <>
      <InlineError message={loadError} onRetry={reload} />
      <p className="settings-status">当前状态：<span className={status.className}>{status.text}</span></p>
      {recoveryKey && (
        <div className="offsite-key">
          <CopyBlock label="恢复密钥" text={recoveryKey} />
          <p>请现在把它保存到这台服务器以外的地方，比如密码管理器。这台服务器损坏后，没有它就打不开异地备份，也没有别的办法找回。</p>
          <div className="settings-actions"><button type="button" onClick={() => setRecoveryKey('')}>已保存好</button></div>
        </div>
      )}
      {data.configured && !form && (
        <dl className="settings-facts offsite-facts">
          <dt>服务器</dt><dd>{settings.user}@{settings.host}:{settings.port}，目录 {settings.dir}</dd>
          <dt>服务器指纹</dt><dd><code>{settings.hostKey.fingerprint}</code></dd>
          <dt>保留份数</dt><dd>{settings.keep} 份{state.files ? `，对方现有 ${state.files.length} 份` : ''}</dd>
          <dt>上次成功</dt><dd>{state.succeededAt ? `${beijingTime(state.succeededAt)}，${megabytes(state.size)}` : '还没有'}</dd>
          <dt>取回检查</dt><dd>{state.verifiedAt ? `${beijingTime(state.verifiedAt)} 取回并打开成功，台账专线 ${state.verifiedLines} 条` : '还没有'}{state.verifyError ? <span className="net-negative">；最近一次没有通过：{state.verifyError}</span> : ''}</dd>
          {settings.enabled && state.error && <><dt>最近错误</dt><dd className="net-negative">{beijingTime(state.failedAt)} {state.error}</dd></>}
        </dl>
      )}
      {form && (
        <form onSubmit={save}>
          <div className="settings-fields">
            <label>服务器地址<input required maxLength={253} autoCapitalize="off" spellCheck={false} placeholder="IP 或域名" value={draft.host} disabled={locked} onChange={change('host')} /></label>
            <label>SSH 端口<input type="number" required min="1" max="65535" value={draft.port} disabled={locked} onChange={change('port')} /></label>
            <label>用户名<input required maxLength={32} autoCapitalize="off" spellCheck={false} value={draft.user} disabled={locked} onChange={change('user')} /></label>
            <label>保存目录<input required maxLength={200} autoCapitalize="off" spellCheck={false} value={draft.dir} disabled={locked} onChange={change('dir')} /></label>
            <label>保留份数<input type="number" required min="3" max="365" value={draft.keep} disabled={locked} onChange={change('keep')} /></label>
          </div>
          {scanned && (
            <div className="offsite-step">
              <p>读到的服务器指纹：<code>{scanned.fingerprint}</code></p>
              <CopyBlock label="在对方服务器上执行，结果应与上面一致" text={fingerprintCommand(scanned.type)} />
              <label className="offsite-check"><input type="checkbox" checked={compared} onChange={(event) => setCompared(event.target.checked)} /> 已核对，两边指纹一致</label>
            </div>
          )}
          <div className="settings-actions">
            {data.configured && <button type="button" disabled={locked} onClick={() => { setEditing(false); setScanned(null); setCompared(false); setError(''); }}>取消</button>}
            <button type="button" disabled={locked || !draft.host.trim()} onClick={scan}><Fingerprint size={16} /> {busy === 'scan' ? '正在读取…' : scanned ? '重新读取指纹' : '读取服务器指纹'}</button>
            <button type="submit" className="primary" disabled={locked || (scanned ? !compared : !samePlace)}>保存</button>
          </div>
        </form>
      )}
      {data.configured && !form && !settings.enabled && data.publicKey && (
        <div className="offsite-step">
          <CopyBlock label="在对方服务器上用 root 执行，只需一次" text={authorizeCommands(settings.user, data.publicKey)} />
          <p className="subtle">作用：建立用户 {settings.user}，并允许本系统用专用密钥传输文件；这把密钥不能登录执行命令。</p>
        </div>
      )}
      <InlineError message={error} />
      {data.configured && !form && (
        <div className="settings-actions">
          {message && <span className="subtle" role="status">{message}</span>}
          <button type="button" disabled={locked} onClick={showKey}><KeyRound size={16} /> 恢复密钥</button>
          <button type="button" disabled={locked} onClick={() => { setDraft({ host: settings.host, port: String(settings.port), user: settings.user, dir: settings.dir, keep: String(settings.keep) }); setMessage(''); setError(''); setEditing(true); }}>修改</button>
          <button type="button" disabled={locked} onClick={test}><Server size={16} /> {busy === 'test' ? '正在测试…' : '测试连接'}</button>
          {settings.enabled ? (
            <>
              {checking
                ? <button type="button" disabled={Boolean(busy)} title="已取回的部分会保留，下次接着取" onClick={() => start('verify/cancel')}><X size={16} /> 停止检查</button>
                : <button type="button" disabled={locked} onClick={() => start('verify')}><SearchCheck size={16} /> 取回检查</button>}
              <button type="button" disabled={Boolean(busy) || (locked && !checking)} title={checking ? '先备份，完成后接着检查' : undefined} onClick={() => start('run')}><Play size={16} /> 立即备份</button>
              <button type="button" disabled={locked} onClick={() => setEnabled(false)}>停止</button>
            </>
          ) : <button type="button" className="primary" disabled={locked} onClick={() => setEnabled(true)}>开启每日备份</button>}
        </div>
      )}
    </>
  );
}
