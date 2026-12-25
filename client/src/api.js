import { trackRequest } from './progress.js';

export const apiBase = '/api';

export class ApiError extends Error {
  constructor(message, status, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

// The server's own message wins (a failed login is a 401 that says which input was wrong);
// a bare 401 from the session guard reads as an expired login.
function failureMessage(response, data) {
  const serverMessage = data && typeof data.error === 'string' ? data.error : '';
  if (response.status === 401 && (!serverMessage || serverMessage === '未登录')) return '登录已过期，请重新登录';
  if (serverMessage) return serverMessage;
  return `请求失败（${response.status}）`;
}

// A file goes up through XMLHttpRequest, which tells how much of it has gone; fetch does not.
function sendFile(url, { method = 'POST', headers = {}, body, signal }, onSent) {
  return new Promise((resolve, reject) => {
    const call = new XMLHttpRequest();
    const giveUp = () => call.abort();
    call.open(method, url);
    for (const [name, value] of Object.entries(headers)) call.setRequestHeader(name, value);
    call.upload.onprogress = (event) => { if (event.lengthComputable) onSent(event.loaded, event.total); };
    call.upload.onload = () => onSent(null);
    call.onload = () => resolve({ ok: call.status >= 200 && call.status < 300, status: call.status, text: async () => call.responseText });
    call.onerror = () => reject(new TypeError('Failed to send'));
    call.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
    call.onloadend = () => signal?.removeEventListener('abort', giveUp);
    if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    signal?.addEventListener('abort', giveUp);
    call.send(body);
  });
}

// The ledger import says how far it is while it runs; asked for here until it is answered.
function followImport(task) {
  let on = true;
  (async () => {
    while (on) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      if (!on) return;
      const step = await fetch(`${apiBase}/import/progress/${task.id}`).then((response) => (response.ok ? response.json() : null)).catch(() => null);
      if (on && step) task.update({ step: step.stage, done: step.done || 0, total: step.total || 0 });
    }
  })();
  return () => { on = false; };
}

async function send(path, options, task) {
  const url = `${apiBase}${path}`;
  if (!(typeof FormData !== 'undefined' && options.body instanceof FormData) || typeof XMLHttpRequest === 'undefined') return fetch(url, options);
  const importing = path === '/import';
  let stop = () => {};
  try {
    return await sendFile(url, importing ? { ...options, headers: { ...options.headers, 'X-Progress-Id': task.id } } : options, (sent, total) => {
      if (sent !== null) task.update({ done: sent, total });
      else if (importing) stop = followImport(task);
      else task.update({ step: 'server' });
    });
  } finally {
    stop();
  }
}

// Fetches JSON from the API and turns network failures, non-JSON bodies and
// error statuses into an ApiError with a readable message. AbortError is rethrown unchanged.
export async function requestJson(path, options = {}) {
  const task = trackRequest(path, options);
  let answered = false;
  try {
    const data = await readJson(path, options, task);
    answered = true;
    return data;
  } finally {
    task.end(answered);
  }
}

/** A file the server makes: { blob, name }, the name being the server's own. */
export async function downloadFile(path, options = {}) {
  const task = trackRequest(path, { ...options, download: true });
  let answered = false;
  try {
    let response;
    try {
      response = await fetch(`${apiBase}${path}`, options);
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new ApiError('无法连接服务，请确认服务正在运行', 0);
    }
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new ApiError(failureMessage(response, data), response.status, data);
    }
    const total = Number(response.headers.get('content-length')) || 0;
    const chunks = [];
    let done = 0;
    task.update({ step: 'download', done, total });
    const reader = response.body.getReader();
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      chunks.push(part.value);
      done += part.value.length;
      if (total) task.update({ done, total });
    }
    const heading = response.headers.get('content-disposition') || '';
    const encoded = /filename\*=UTF-8''([^;]+)/i.exec(heading)?.[1];
    answered = true;
    return {
      blob: new Blob(chunks, { type: response.headers.get('content-type') || '' }),
      name: encoded ? decodeURIComponent(encoded) : /filename="([^"]+)"/.exec(heading)?.[1] || ''
    };
  } finally {
    task.end(answered);
  }
}

async function readJson(path, options, task) {
  let response;
  try {
    response = await send(path, options, task);
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new ApiError('无法连接服务，请确认服务正在运行', 0);
  }

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      const message = response.ok ? '接口返回格式异常，请确认服务已更新并重新启动' : failureMessage(response, null);
      throw new ApiError(message, response.status);
    }
  }

  if (!response.ok) throw new ApiError(failureMessage(response, data), response.status, data);
  return data;
}

export function jsonBody(method, body) {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  };
}

export function isAbort(error) {
  return error?.name === 'AbortError';
}
