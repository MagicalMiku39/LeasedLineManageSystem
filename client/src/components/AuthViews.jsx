import React, { useState } from 'react';
import { Fingerprint, KeyRound, RefreshCw, ShieldCheck } from 'lucide-react';
import { jsonBody, requestJson } from '../api.js';
import { addPasskey, deviceName, offerSkipped, passkeyErrorMessage, passkeySupported, signInWithPasskey, skipOffer } from '../passkey.js';

export function SetupView({ onReady }) {
  const [form, setForm] = useState({ username: '', password: '' });
  const [setupInfo, setSetupInfo] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      setSetupInfo(await requestJson('/auth/setup', jsonBody('POST', form)));
    } catch (failure) {
      setError(failure.message || '初始化失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page">
      <form className="auth-panel" onSubmit={submit}>
        <div className="auth-mark"><ShieldCheck size={28} /></div>
        <h1>初始化管理员</h1>
        <p>首次使用需要创建账号，并将密钥添加到 Google Authenticator。</p>
        <label>账号<input autoComplete="username" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} placeholder="至少 3 个字符，不建议用 admin" /></label>
        <label>密码<input type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} placeholder="至少 8 位" /></label>
        {error && <div className="auth-error" role="alert">{error}</div>}
        {!setupInfo && <button className="primary auth-submit" type="submit" disabled={busy}>{busy ? '正在生成' : '生成验证器密钥'}</button>}
        {setupInfo && (
          <div className="setup-secret">
            <span>Google Authenticator 设置密钥</span>
            <strong>{setupInfo.totpSecret}</strong>
            <small>在 Google Authenticator 中选择手动输入密钥，账号名填写 {setupInfo.username}。</small>
            <button className="primary auth-submit" type="button" onClick={onReady}>已添加，去登录</button>
          </div>
        )}
      </form>
    </div>
  );
}

// Passkey first: when this system has passkeys and the page can use them, one button signs in.
// The password form stays one click away, and starts empty so the page names no account.
export function LoginView({ onLogin, passkeys = false }) {
  const supported = passkeySupported();
  const [mode, setMode] = useState(supported && passkeys ? 'passkey' : 'password');
  const [form, setForm] = useState({ username: '', password: '', code: '' });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [offer, setOffer] = useState(null);

  async function submit(event) {
    event.preventDefault();
    setLoading(true);
    setError('');
    try {
      const data = await requestJson('/auth/login', jsonBody('POST', form));
      if (data.suggestPasskey && supported && !offerSkipped()) setOffer({ user: data.user, name: deviceName(), busy: false, error: '' });
      else onLogin(data.user);
    } catch (failure) {
      setError(failure.message || '登录失败');
      setForm((current) => ({ ...current, code: '' }));
    } finally {
      setLoading(false);
    }
  }

  async function passkeyLogin() {
    setLoading(true);
    setError('');
    try {
      const data = await signInWithPasskey();
      onLogin(data.user);
    } catch (failure) {
      setError(passkeyErrorMessage(failure));
    } finally {
      setLoading(false);
    }
  }

  async function createPasskey(event) {
    event.preventDefault();
    setOffer((current) => ({ ...current, busy: true, error: '' }));
    try {
      await addPasskey({ name: offer.name });
      onLogin(offer.user);
    } catch (failure) {
      setOffer((current) => ({ ...current, busy: false, error: passkeyErrorMessage(failure) }));
    }
  }

  function later() {
    skipOffer();
    onLogin(offer.user);
  }

  function switchMode(next) {
    setMode(next);
    setError('');
  }

  if (offer) {
    return (
      <div className="auth-page">
        <form className="auth-panel" onSubmit={createPasskey}>
          <div className="auth-mark"><Fingerprint size={28} /></div>
          <h1>添加通行密钥</h1>
          <p>下次登录不用再输账号、密码和验证码，在这台设备上验证指纹、面容或锁屏密码即可。通行密钥保存在设备或密码管理器里，别人拿不到。</p>
          <label>名称<input maxLength={40} value={offer.name} onChange={(e) => setOffer({ ...offer, name: e.target.value })} placeholder="例如 我的手机" /></label>
          {offer.error && <div className="auth-error" role="alert">{offer.error}</div>}
          <button className="primary auth-submit" type="submit" disabled={offer.busy}><Fingerprint size={16} /> {offer.busy ? '请在设备上确认' : '添加通行密钥'}</button>
          <button className="auth-link" type="button" disabled={offer.busy} onClick={later}>以后再说</button>
        </form>
      </div>
    );
  }

  if (mode === 'passkey') {
    return (
      <div className="auth-page">
        <div className="auth-panel">
          <div className="auth-mark"><Fingerprint size={28} /></div>
          <h1>登录系统</h1>
          <p>使用通行密钥登录：在这台设备上验证指纹、面容或锁屏密码。登录成功后 7 天内可自动登录。</p>
          {error && <div className="auth-error" role="alert">{error}</div>}
          <button className="primary auth-submit" type="button" disabled={loading} onClick={passkeyLogin}>
            <Fingerprint size={16} /> {loading ? '请在设备上确认' : '使用通行密钥登录'}
          </button>
          <button className="auth-link" type="button" disabled={loading} onClick={() => switchMode('password')}>改用账号、密码和验证码登录</button>
        </div>
      </div>
    );
  }

  return (
    <div className="auth-page">
      <form className="auth-panel" onSubmit={submit}>
        <div className="auth-mark"><KeyRound size={28} /></div>
        <h1>登录系统</h1>
        <p>登录成功后 7 天内可自动登录。验证码来自 Google Authenticator。</p>
        <label>账号<input autoComplete="username" autoCapitalize="none" spellCheck={false} required value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} /></label>
        <label>密码<input type="password" autoComplete="current-password" required value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></label>
        <label>验证码<input autoComplete="one-time-code" required value={form.code} inputMode="numeric" maxLength="6" onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="6 位动态验证码" /></label>
        {error && <div className="auth-error" role="alert">{error}</div>}
        <button className="primary auth-submit" type="submit" disabled={loading}>{loading ? '登录中' : '登录'}</button>
        {supported && passkeys && <button className="auth-link" type="button" disabled={loading} onClick={() => switchMode('passkey')}><Fingerprint size={14} /> 使用通行密钥登录</button>}
      </form>
    </div>
  );
}

// Shown while the session is checked, and with a retry when the service cannot be reached.
export function AuthStatusView({ error, onRetry }) {
  return (
    <div className="auth-page">
      <div className="auth-panel" role={error ? 'alert' : 'status'}>
        <h1>{error ? '无法连接系统' : '正在加载'}</h1>
        {error && (
          <>
            <p>{error}</p>
            <button className="primary auth-submit" type="button" onClick={onRetry}><RefreshCw size={16} /> 重试</button>
          </>
        )}
      </div>
    </div>
  );
}
