// 远程访问（iPad / 公网域名）认证：口令校验、签名 session cookie、公网 Host 识别。
// 只负责认证；具体哪些接口允许远程访问仍由 server 的 localLibraryRequest 权限分层决定。
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const REMOTE_COOKIE_NAME = 'owc_remote_session';
export const REMOTE_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

function normalizeHost(host, protocol = 'https:') {
  let value = String(host || '').trim().toLowerCase();
  if (!value) return '';
  const defaultPort = protocol === 'http:' ? ':80' : ':443';
  if (value.endsWith(defaultPort)) value = value.slice(0, -defaultPort.length);
  return value;
}

function parseCookie(header, name) {
  if (!header || typeof header !== 'string') return '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      return '';
    }
  }
  return '';
}

function timingSafeEqualText(left, right) {
  const leftHash = createHash('sha256').update(String(left)).digest();
  const rightHash = createHash('sha256').update(String(right)).digest();
  return timingSafeEqual(leftHash, rightHash);
}

export function createRemoteAccess(config) {
  let origin = null;
  if (config?.publicOrigin) {
    try {
      const parsed = new URL(config.publicOrigin);
      if (['http:', 'https:'].includes(parsed.protocol)) origin = parsed;
    } catch {
      origin = null;
    }
  }
  const enabled = Boolean(config?.enabled && origin
    && typeof config.accessToken === 'string' && config.accessToken
    && typeof config.cookieSecret === 'string' && config.cookieSecret);
  const publicOrigin = enabled ? origin.origin : '';
  const publicHost = enabled ? normalizeHost(origin.host, origin.protocol) : '';
  const tokenHash = enabled ? createHash('sha256').update(config.accessToken).digest() : Buffer.alloc(0);
  const tokenKey = enabled ? tokenHash.subarray(0, 8).toString('hex') : '';

  function isPublicRequest(request) {
    if (!enabled) return false;
    const host = normalizeHost(request?.headers?.host || '', origin.protocol);
    return host === publicHost;
  }

  function verifyToken(candidate) {
    if (!enabled) return false;
    return timingSafeEqualText(String(candidate ?? ''), config.accessToken);
  }

  function issueSessionCookie() {
    const payload = Buffer.from(JSON.stringify({
      exp: Date.now() + REMOTE_SESSION_MAX_AGE_SECONDS * 1000,
      k: tokenKey,
      n: randomBytes(8).toString('hex')
    })).toString('base64url');
    const signature = createHmac('sha256', config.cookieSecret).update(payload).digest('base64url');
    return `${REMOTE_COOKIE_NAME}=${payload}.${signature}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${REMOTE_SESSION_MAX_AGE_SECONDS}`;
  }

  function isAuthenticated(request) {
    if (!enabled) return false;
    const value = parseCookie(request?.headers?.cookie, REMOTE_COOKIE_NAME);
    if (!value) return false;
    const dot = value.indexOf('.');
    if (dot <= 0 || dot === value.length - 1) return false;
    const payload = value.slice(0, dot);
    const signature = value.slice(dot + 1);
    const expected = createHmac('sha256', config.cookieSecret).update(payload).digest();
    let given;
    try {
      given = Buffer.from(signature, 'base64url');
    } catch {
      return false;
    }
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
    let data;
    try {
      data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return false;
    }
    return Boolean(data && Number.isFinite(data.exp) && data.exp > Date.now() && data.k === tokenKey);
  }

  function verifyOrigin(request) {
    if (!enabled) return true;
    const originHeader = request?.headers?.origin;
    if (!originHeader) return true;
    try {
      return new URL(originHeader).origin === publicOrigin;
    } catch {
      return false;
    }
  }

  return {
    enabled,
    publicOrigin,
    publicHost,
    config: config || {},
    isPublicRequest,
    verifyToken,
    isAuthenticated,
    issueSessionCookie,
    verifyOrigin
  };
}
