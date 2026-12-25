import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createGunzip } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { Router } from 'express';
import { requestSource } from './client-cert.js';
import { decryptFile, encryptFile, generateRecoveryKey } from './offsite-crypto.js';

/**
 * 异地备份: every night one backup is sealed and copied to another server over SFTP, using the
 * system's own ssh tools. The other server never sees what is inside, and the key made for it is
 * meant to be allowed file transfer only.
 */
export class OffsiteError extends Error {}

const startHour = 2; // Beijing time
const retryMs = 2 * 60 * 60 * 1000;
const verifyMs = 30 * 24 * 60 * 60 * 1000;
const lateMs = 36 * 60 * 60 * 1000;
const connectSeconds = 15;
const transferMs = 60 * 60 * 1000;
// Fetching a copy back may take as long as it likes while data keeps coming, up to a limit; what
// has arrived is kept and the next check goes on from there.
const fetchLimits = { stallMs: 3 * 60 * 1000, totalMs: 6 * 60 * 60 * 1000, pauseMs: 5000, tries: 3 };
const checkAgainMs = 3 * 24 * 60 * 60 * 1000;
const continueMs = 20 * 60 * 60 * 1000;
const staleMs = 7 * 24 * 60 * 60 * 1000;
const hostAlias = 'leased-line-offsite';
const remoteName = /^ledger-\d{8}T\d{6}Z-[a-z-]+-[0-9a-f]{6}\.db\.gz\.enc$/;
const keyTypes = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'];

export function fingerprintOf(key) {
  return `SHA256:${crypto.createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64').replace(/=+$/, '')}`;
}

// ---- the ssh tools ----

const cancelled = () => Object.assign(new OffsiteError('已取消'), { cancelled: true });
// The connection was there and then failed: worth trying again from where it stopped.
const interrupted = (message) => Object.assign(new OffsiteError(message), { interrupted: true });

/**
 * Runs one of the ssh tools. It is stopped at `timeout` (saying `late`), when `signal` aborts, or
 * when `receiving` — { size(), stallMs } — shows no new data for that long. A stop while
 * receiving can be gone on from.
 */
function run(command, args, { input = '', cwd, timeout, late, signal, receiving } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(cancelled()); return; }
    // No shell in between: arguments reach the program as they are. English messages, to be read below.
    const child = spawn(command, args, { cwd, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } });
    let stdout = '';
    let stderr = '';
    let stopped = null;
    let force;
    // sftp takes its ssh with it when asked to end; killed outright it would leave it behind.
    function stop(reason) {
      if (stopped) return;
      stopped = reason;
      child.kill('SIGTERM');
      force = setTimeout(() => { child.kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); }, 5000);
    }
    const timer = setTimeout(() => stop(receiving ? interrupted(late) : new OffsiteError(late)), timeout);
    const onAbort = () => stop(cancelled());
    signal?.addEventListener('abort', onAbort);
    let seen = receiving?.size();
    let seenAt = Date.now();
    const watch = receiving && setInterval(() => {
      const size = receiving.size();
      if (size !== seen) { seen = size; seenAt = Date.now(); }
      else if (Date.now() - seenAt >= receiving.stallMs) stop(interrupted('一直没有收到新数据'));
    }, Math.min(2000, receiving.stallMs / 4));
    const clear = () => {
      clearTimeout(timer);
      clearTimeout(force);
      clearInterval(watch);
      signal?.removeEventListener('abort', onAbort);
    };
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      clear();
      reject(new OffsiteError(error.code === 'ENOENT' ? `这台服务器上没有 ${command} 命令，请先安装 openssh-client` : `无法运行 ${command}：${error.message}`));
    });
    child.on('close', (code) => {
      clear();
      // What was finished before the stop took hold is finished.
      if (stopped && code !== 0) reject(stopped);
      else resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

const neverConnected = /connect to host .*timed out|during banner exchange|No route to host|Network is unreachable/i;
const connectionLost = /timed out|Timeout, server|Connection (reset|closed|lost)|closed by remote host|Broken pipe|Couldn't read packet/i;

const lostMessage = '和对方服务器的连接中断了';

/** What went wrong, from the ssh tools' own words; `receiving` when it was on the way here. */
export function explain(stderr, receiving = false) {
  const text = String(stderr || '');
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|No .* host key is known/i.test(text)) return '对方服务器的指纹和保存的不一致，已停止连接。确认服务器确实更换或重装过之后，再重新读取指纹';
  if (/Permission denied \(/i.test(text)) return '对方服务器拒绝了登录，请确认已在对方服务器上执行授权命令';
  if (/Could not resolve hostname/i.test(text)) return '找不到这个服务器地址';
  if (/Connection refused/i.test(text)) return '对方服务器拒绝连接，请检查 SSH 端口和防火墙';
  if (neverConnected.test(text)) return '连不上对方服务器，请检查地址、SSH 端口和防火墙';
  if (/Permission denied/i.test(text)) return `对方服务器的保存目录没有${receiving ? '读取' : '写入'}权限`;
  if (/No space left/i.test(text)) return receiving ? '这台服务器的磁盘已满，放不下取回的备份' : '对方服务器写入失败，磁盘已满';
  if (connectionLost.test(text)) return lostMessage;
  if (/Failure/i.test(text)) return receiving ? lostMessage : '对方服务器写入失败，可能磁盘已满';
  const last = text.split('\n').map((line) => line.trim()).filter((line) => line && !/^(Connected to|Warning:|\*\*)/i.test(line)).at(-1);
  return last ? `传输失败：${last.slice(0, 200)}` : '传输失败';
}

export const sshTransport = {
  /** The other server's key, for a person to compare; the strongest kind it offers. */
  async scan(host, port) {
    const { stdout } = await run('ssh-keyscan', ['-T', String(connectSeconds), '-p', String(port), '-t', 'ed25519,ecdsa,rsa', host], { timeout: 60000, late: '对方服务器没有及时回应，请检查地址、SSH 端口和防火墙' });
    const found = stdout.split('\n').filter((line) => line && !line.startsWith('#')).map((line) => line.trim().split(/\s+/))
      .filter(([, type, key]) => keyTypes.includes(type) && key).sort((a, b) => keyTypes.indexOf(a[1]) - keyTypes.indexOf(b[1]))[0];
    if (!found) throw new OffsiteError('读不到对方服务器的指纹，请检查地址、SSH 端口和防火墙');
    return { type: found[1], key: found[2] };
  },
  async keygen(path) {
    const { code, stderr } = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'leased-line-backup', '-f', path], { timeout: 30000, late: '生成密钥超时，请重试' });
    if (code !== 0) throw new OffsiteError(`生成密钥失败：${stderr.trim().slice(0, 200)}`);
  },
  /**
   * Runs a list of SFTP commands; the first that fails ends it, unless it starts with a dash.
   * With `receiving` it may go on for as long as data keeps arriving, up to its own limit.
   */
  async sftp({ host, port, user }, { keyFile, knownHosts, cwd }, commands, { signal, receiving } = {}) {
    const { code, stdout, stderr } = await run('sftp', [
      '-F', 'none', '-b', '-', '-P', String(port), '-i', keyFile,
      '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey',
      '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile="${knownHosts}"`, '-o', `HostKeyAlias=${hostAlias}`,
      '-o', `ConnectTimeout=${connectSeconds}`, '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4',
      `${user}@${host.includes(':') ? `[${host}]` : host}`
    ], {
      input: `${commands.join('\n')}\n`, cwd, signal, receiving,
      timeout: receiving?.timeoutMs ?? transferMs, late: '传输了 1 小时还没有完成，已停止。和对方服务器之间的网络可能很慢'
    });
    if (code !== 0) {
      const message = explain(stderr, Boolean(receiving));
      throw message === lostMessage ? interrupted(message) : new OffsiteError(message);
    }
    return stdout;
  }
};

// ---- settings ----

/** The connection as typed, checked: nothing in it can be taken for an option or a command. */
export function checkConnection(input = {}) {
  const host = String(input.host ?? '').trim();
  const user = String(input.user ?? '').trim();
  const dir = String(input.dir ?? '').trim().replace(/\/+$/, '');
  const port = Number(input.port);
  const keep = Number(input.keep);
  if (!/^(?!-)[A-Za-z0-9.-]{1,253}$/.test(host) && !(host.includes(':') && /^[0-9A-Fa-f:]{2,45}$/.test(host))) throw new OffsiteError('服务器地址不正确，请填写 IP 或域名');
  if (/^(localhost|127\.|0\.0\.0\.0$|::1$)/i.test(host)) throw new OffsiteError('请填写另一台服务器的地址，备份在本机没有意义');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new OffsiteError('SSH 端口须为 1–65535 的整数');
  if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/.test(user)) throw new OffsiteError('用户名不正确');
  if (dir.length > 200 || !/^\/?[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/.test(dir)) throw new OffsiteError('保存目录只能用字母、数字、点、横线、下划线和斜杠');
  if (!Number.isInteger(keep) || keep < 3 || keep > 365) throw new OffsiteError('保留份数须为 3–365 的整数');
  return { host, port, user, dir, keep };
}

/** Files in an `ls -l` answer, by name and size. */
export function parseListing(text) {
  return String(text).split('\n').flatMap((line) => {
    const match = /^[-]\S*\s+\S+\s+\S+\s+\S+\s+(\d+)\s+.*\s(\S+)$/.exec(line.trim());
    return match ? [{ name: match[2].split('/').at(-1), size: Number(match[1]) }] : [];
  });
}

const createdAtOf = (name) => name.replace(/^ledger-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z.*$/, '$1-$2-$3T$4:$5:$6.000Z');

const amount = (bytes) => (bytes / 1048576).toFixed(1);

export function createOffsiteService({ backups, dir, transport = sshTransport, now = () => new Date(), log = console, limits = fetchLimits }) {
  const partName = 'verify.part';
  const paths = { config: join(dir, 'config.json'), state: join(dir, 'state.json'), key: join(dir, 'id_ed25519'), knownHosts: join(dir, 'known_hosts'), part: join(dir, partName) };
  // What is going on: its kind, how to stop it, and how much of a copy has come back.
  let job = null;

  function read(path) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
  }
  // Written beside and renamed over, so a crash never leaves half a file.
  function write(path, value) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.tmp`, typeof value === 'string' ? value : JSON.stringify(value, null, 2), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
  const config = () => read(paths.config);
  const state = () => read(paths.state) || {};
  const note = (changes) => write(paths.state, { ...state(), ...changes });

  function requireConfig() {
    const value = config();
    if (!value) throw new OffsiteError('还没有填写异地备份的服务器');
    return value;
  }

  // Into the folder, made level by level where it is missing.
  function enter(folder) {
    const parts = folder.split('/');
    const levels = parts.map((_, index) => parts.slice(0, index + 1).join('/')).filter(Boolean);
    return [...levels.map((level) => `-mkdir ${level}`), `cd ${folder}`];
  }
  const sftp = (settings, commands, options) => transport.sftp(settings, { keyFile: paths.key, knownHosts: paths.knownHosts, cwd: dir }, [...enter(settings.dir), ...commands], options);
  const received = () => (existsSync(paths.part) ? statSync(paths.part).size : 0);

  // Copies a stopped process left behind; nothing else is running when this is called.
  function tidy() {
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      if (/^(ledger-.+\.enc|verify-[0-9a-f]{8}\.\w+|test-[0-9a-f]{8}\.txt)$/.test(name) || (name === partName && !state().fetching)) rmSync(join(dir, name), { force: true });
    }
  }
  const remoteFiles = (listing) => parseListing(listing).filter((file) => remoteName.test(file.name)).sort((a, b) => createdAtOf(b.name).localeCompare(createdAtOf(a.name)));

  async function save(input) {
    const connection = checkConnection(input);
    const before = config();
    const moved = !before || before.host !== connection.host || before.port !== connection.port;
    let hostKey = before?.hostKey;
    if (input.hostKey) {
      const { type, key } = input.hostKey;
      if (!keyTypes.includes(type) || !/^[A-Za-z0-9+/]{40,2000}={0,2}$/.test(String(key))) throw new OffsiteError('服务器指纹不正确，请重新读取');
      hostKey = { type, key };
    } else if (moved) throw new OffsiteError('请先读取并核对对方服务器的指纹');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!existsSync(paths.key)) await transport.keygen(paths.key);
    const recoveryKey = before?.recoveryKey || generateRecoveryKey();
    // Another place starts over: it is tested before anything goes there every night.
    const samePlace = before && !moved && before.user === connection.user && before.dir === connection.dir && before.hostKey.key === hostKey.key;
    write(paths.knownHosts, `${hostAlias} ${hostKey.type} ${hostKey.key}\n`);
    write(paths.config, { ...connection, hostKey, recoveryKey, enabled: Boolean(samePlace && before.enabled), enabledAt: samePlace ? before.enabledAt ?? null : null });
    if (!samePlace) {
      write(paths.state, {});
      rmSync(paths.part, { force: true });
    }
    return { created: !before, recoveryKey };
  }

  /** Signs in, writes a small file and takes it away again. */
  async function test() {
    const settings = requireConfig();
    const name = `test-${crypto.randomBytes(4).toString('hex')}.txt`;
    writeFileSync(join(dir, name), 'leased-line offsite test\n');
    try {
      await sftp(settings, [`put ${name} ${name}`, `rm ${name}`]);
    } finally {
      rmSync(join(dir, name), { force: true });
    }
    note({ testedAt: now().toISOString() });
  }

  async function upload() {
    const settings = requireConfig();
    note({ attemptedAt: now().toISOString() });
    let sealed = null;
    try {
      const meta = await backups.create('daily', { detail: '异地备份' });
      const name = `${meta.name}.enc`;
      sealed = join(dir, name);
      await encryptFile(backups.file(meta.name), sealed, settings.recoveryKey);
      const size = statSync(sealed).size;
      // Under another name until it is whole, so a broken transfer never looks like a backup.
      const files = remoteFiles(await sftp(settings, ['-rm ledger-*.enc.part', `put ${name} ${name}.part`, `-rm ${name}`, `rename ${name}.part ${name}`, 'ls -l']));
      const arrived = files.find((file) => file.name === name);
      if (arrived?.size !== size) throw new OffsiteError('传到对方服务器的文件大小不对，这一份不算成功');
      note({ succeededAt: now().toISOString(), name, size, error: null, files: files.slice(0, settings.keep) });
      const old = files.slice(settings.keep);
      // Failing to clear old ones does not make the new one any less there.
      if (old.length) await sftp(settings, old.map((file) => `-rm ${file.name}`)).catch((error) => log.error(`Offsite clean-up failed: ${error.message}`));
      return { name, size };
    } catch (error) {
      note({ error: error.message, failedAt: now().toISOString() });
      throw error;
    } finally {
      if (sealed) rmSync(sealed, { force: true });
    }
  }

  // The copy a check stopped halfway goes on with, while it is there and recent; else the newest.
  function toFetch(files) {
    const begun = state().fetching;
    const same = begun && files.find((file) => file.name === begun.name && file.size === begun.size);
    if (same && received() <= same.size && new Date(createdAtOf(files[0].name)) - new Date(createdAtOf(same.name)) < staleMs) return same;
    rmSync(paths.part, { force: true });
    if (files[0]) note({ fetching: files[0] });
    return files[0];
  }

  /** Fetches one copy to the part file, going on after every break for as long as more arrives. */
  async function fetchBack(settings, file, signal) {
    const until = Date.now() + limits.totalMs;
    let fruitless = 0;
    while (received() < file.size) {
      const before = received();
      try {
        await sftp(settings, [`reget ${file.name} ${partName}`], { signal, receiving: { size: received, stallMs: limits.stallMs, timeoutMs: Math.max(1, until - Date.now()) } });
        if (received() < file.size) throw interrupted(lostMessage);
      } catch (error) {
        if (!error.interrupted) throw error;
        fruitless = received() > before ? 0 : fruitless + 1;
        const got = received();
        const soFar = `已取回 ${amount(got)} / ${amount(file.size)} MB，下次接着取`;
        if (Date.now() >= until) throw new OffsiteError(`网络很慢，这次没有取完：${soFar}`);
        if (fruitless >= limits.tries) throw new OffsiteError(got ? `取回时中断，重试后仍没有新数据：${soFar}` : `能连上对方服务器，但一直取不到数据（共 ${amount(file.size)} MB）`);
        await delay(limits.pauseMs, undefined, { signal }).catch(() => { throw cancelled(); });
      }
    }
  }

  /** Brings a copy back, opens it and reads the database in it: proof that it would serve. */
  async function verify({ signal } = {}) {
    const settings = requireConfig();
    const work = join(dir, `verify-${crypto.randomBytes(4).toString('hex')}`);
    if (job) job.kind = 'verify';
    try {
      const newest = toFetch(remoteFiles(await sftp(settings, ['ls -l'], { signal })));
      if (!newest) throw new OffsiteError('对方服务器上还没有备份');
      if (job) job.size = newest.size;
      await fetchBack(settings, newest, signal);
      renameSync(paths.part, `${work}.enc`);
      note({ fetching: null });
      await decryptFile(`${work}.enc`, `${work}.gz`, settings.recoveryKey);
      await pipeline(createReadStream(`${work}.gz`), createGunzip(), createWriteStream(`${work}.db`, { mode: 0o600 }));
      const copy = new DatabaseSync(`${work}.db`, { readOnly: true });
      let lines;
      try {
        if (Object.values(copy.prepare('PRAGMA quick_check(1)').get())[0] !== 'ok') throw new OffsiteError('取回的备份打不开：数据库检查没有通过');
        lines = copy.prepare('SELECT COUNT(*) AS n FROM leased_line').get().n;
      } finally {
        copy.close();
      }
      note({ verifiedAt: now().toISOString(), verifiedName: newest.name, verifiedLines: lines, verifyError: null });
      return { name: newest.name, lines };
    } catch (error) {
      if (!error.cancelled) note({ verifyError: error.message, verifyFailedAt: now().toISOString() });
      throw error;
    } finally {
      for (const name of existsSync(dir) ? readdirSync(dir) : []) if (join(dir, name).startsWith(work)) rmSync(join(dir, name), { force: true });
    }
  }

  // One at a time; the page asks how it went rather than waiting on the request. A backup does not
  // wait for a check, which can take hours: the check stops, and goes on after the backup.
  function start(kind, work) {
    requireConfig();
    const paused = kind === 'upload' && job?.kind === 'verify' ? job : null;
    if (job && !paused) throw new OffsiteError('正在进行异地备份或检查，请稍后再试');
    const controller = new AbortController();
    const current = { kind, stop: () => controller.abort() };
    job = current;
    paused?.stop();
    current.done = (async () => {
      // Only a check that was cut short has something left to do.
      const resume = paused ? await paused.done.then(() => false, (error) => Boolean(error.cancelled)) : false;
      tidy();
      return work({ signal: controller.signal, resume });
    })().finally(() => { if (job === current) job = null; });
    current.done.catch((error) => { if (!error.cancelled) log.error(`Offsite ${current.kind} failed: ${error.message}`); });
    return current.done;
  }

  /** Stops a check; what it has fetched is kept for the next one. */
  function cancelCheck() {
    if (job?.kind !== 'verify') throw new OffsiteError('现在没有正在进行的取回检查');
    job.stop();
  }

  const beijing = (date) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).format(date);

  /** Due once a day from 2:00 Beijing time; after a failure, again two hours later. */
  function due() {
    const settings = config();
    if (!settings?.enabled || (job && job.kind !== 'verify')) return false;
    const { succeededAt, attemptedAt } = state();
    const [today, hour] = beijing(now()).split(' ');
    if (Number(hour) < startHour && succeededAt) return false;
    if (succeededAt && beijing(new Date(succeededAt)).slice(0, 10) >= today) return false;
    return !attemptedAt || (succeededAt && attemptedAt <= succeededAt) || now() - new Date(attemptedAt) >= retryMs;
  }

  /** A month after the last good check; after a failed one in three days, or the next night when part of the copy is here. */
  function checkDue() {
    const { verifiedAt, verifyError, verifyFailedAt } = state();
    if (verifyError && verifyFailedAt) return now() - new Date(verifyFailedAt) >= (received() > 0 ? continueMs : checkAgainMs);
    return !verifiedAt || now() - new Date(verifiedAt) >= verifyMs;
  }

  async function nightly({ signal, resume } = {}) {
    await upload();
    if (resume || checkDue()) await verify({ signal });
  }

  /** A backup asked for by hand; a check it interrupted goes on afterwards. */
  async function backupNow({ signal, resume } = {}) {
    await upload();
    if (resume) await verify({ signal });
  }

  function tick() {
    if (due()) start('upload', nightly).catch(() => {});
  }

  function startDaily() {
    setTimeout(tick, 3 * 60 * 1000).unref();
    setInterval(tick, 10 * 60 * 1000).unref();
  }

  /** What to say at the top of every page when copies have stopped arriving. */
  function alert() {
    const settings = config();
    if (!settings?.enabled) return null;
    const { succeededAt, error, verifyError, verifyFailedAt, verifiedAt } = state();
    const since = succeededAt || settings.enabledAt;
    if (since && now() - new Date(since) >= lateMs) {
      const days = Math.max(1, Math.floor((now() - new Date(since)) / (24 * 60 * 60 * 1000)));
      return `异地备份已超过 ${days} 天没有成功${error ? `：${error}` : ''}`;
    }
    if (verifyError && (!verifiedAt || verifyFailedAt > verifiedAt)) return `异地备份取回检查没有通过：${verifyError}`;
    return null;
  }

  async function setEnabled(enabled) {
    const settings = requireConfig();
    if (enabled) await test();
    write(paths.config, { ...settings, enabled, enabledAt: enabled ? now().toISOString() : null });
  }

  function status() {
    const settings = config();
    const { recoveryKey, hostKey, ...shown } = settings || {};
    return {
      configured: Boolean(settings),
      settings: settings ? { ...shown, hostKey: { type: hostKey.type, fingerprint: fingerprintOf(hostKey.key) } } : null,
      publicKey: existsSync(`${paths.key}.pub`) ? readFileSync(`${paths.key}.pub`, 'utf8').trim() : null,
      running: job?.kind ?? null,
      progress: job?.kind === 'verify' && job.size ? { received: Math.min(received(), job.size), size: job.size } : null,
      state: state(), alert: alert()
    };
  }

  return { status, save, test, setEnabled, start, cancelCheck, upload, backupNow, verify, nightly, checkDue, tick, due, startDaily, alert, recoveryKey: () => requireConfig().recoveryKey, scan: (host, port) => transport.scan(host, port) };
}

/**
 * Settings page API. Where the whole database is sent every night is as sensitive as downloading
 * it: changing that, turning it on or off and showing the recovery key ask for the authenticator
 * code, and none of it works through the device certificate port.
 */
export function createOffsiteRouter({ offsite, currentUser, verifyCode, logEvent = () => {} }) {
  const router = Router();
  const username = (req) => currentUser(req)?.username || '';
  const record = (req, event, detail) => logEvent(event, { username: username(req), source: requestSource(req), detail });

  function codeAccepted(req, res) {
    try {
      if (verifyCode(username(req), req.body?.code, requestSource(req))) return true;
      res.status(403).json({ error: '验证码不正确，请输入 Google Authenticator 当前显示的 6 位数字' });
    } catch (error) {
      if (!error.status) throw error;
      res.status(error.status).json({ error: error.message });
    }
    return false;
  }
  const answer = (work) => async (req, res) => {
    try {
      await work(req, res);
    } catch (error) {
      if (!(error instanceof OffsiteError)) console.error('Offsite backup:', error);
      res.status(error instanceof OffsiteError ? 400 : 500).json({ error: error.message });
    }
  };

  // Only whether there is something to say: shown on every page.
  router.get('/alert', (_req, res) => res.json({ text: offsite.alert() }));
  router.use((req, res, next) => {
    if (!requestSource(req).startsWith('cert:')) return next();
    res.status(403).json({ error: '通过设备证书端口登录时不能管理异地备份，请从公司网络访问' });
  });

  router.get('/', (_req, res) => res.json(offsite.status()));
  router.post('/scan', answer(async (req, res) => {
    const { host, port } = checkConnection({ user: 'x', dir: 'x', keep: 30, ...req.body, host: req.body?.host, port: req.body?.port });
    const found = await offsite.scan(host, port);
    res.json({ ...found, fingerprint: fingerprintOf(found.key) });
  }));
  router.put('/', answer(async (req, res) => {
    const wanted = checkConnection(req.body);
    if (!codeAccepted(req, res)) return;
    const { created, recoveryKey } = await offsite.save(req.body);
    record(req, 'offsite_changed', `${wanted.user}@${wanted.host}:${wanted.port}，目录 ${wanted.dir}，保留 ${wanted.keep} 份`);
    res.json({ ...offsite.status(), recoveryKey: created ? recoveryKey : null });
  }));
  router.post('/test', answer(async (_req, res) => {
    await offsite.start('test', offsite.test);
    res.json(offsite.status());
  }));
  router.post('/enabled', answer(async (req, res) => {
    const enabled = req.body?.enabled === true;
    if (!codeAccepted(req, res)) return;
    if (enabled) await offsite.start('test', () => offsite.setEnabled(true));
    else await offsite.setEnabled(false);
    record(req, 'offsite_changed', enabled ? '开启每日异地备份' : '停止每日异地备份');
    if (enabled) offsite.start('upload', offsite.nightly).catch(() => {});
    res.json(offsite.status());
  }));
  router.post('/run', answer((_req, res) => {
    offsite.start('upload', offsite.backupNow).catch(() => {});
    res.status(202).json(offsite.status());
  }));
  router.post('/verify', answer((_req, res) => {
    offsite.start('verify', offsite.verify).catch(() => {});
    res.status(202).json(offsite.status());
  }));
  router.post('/verify/cancel', answer((_req, res) => {
    offsite.cancelCheck();
    res.status(202).json(offsite.status());
  }));
  router.post('/recovery-key', answer((req, res) => {
    if (!codeAccepted(req, res)) return;
    const recoveryKey = offsite.recoveryKey();
    record(req, 'offsite_key_viewed', '');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ recoveryKey });
  }));
  return router;
}
