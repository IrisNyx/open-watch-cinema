import assert from 'node:assert/strict';
import test from 'node:test';
import { createRemoteAccess, REMOTE_COOKIE_NAME } from '../../src/storage/remote-access.mjs';

const baseConfig = {
  enabled: true,
  publicOrigin: 'https://cinema.example.com',
  accessToken: 'secret-token-123',
  cookieSecret: 'cookie-secret-0123456789abcdef'
};

function request(headers = {}) {
  return { headers: { host: '127.0.0.1:4182', ...headers } };
}

test('remote access recognizes public host and validates token', () => {
  const access = createRemoteAccess(baseConfig);
  assert.equal(access.enabled, true);
  assert.equal(access.isPublicRequest(request({ host: 'cinema.example.com' })), true);
  assert.equal(access.isPublicRequest(request({ host: 'cinema.example.com:443' })), true);
  assert.equal(access.isPublicRequest(request({ host: '127.0.0.1:4182' })), false);
  assert.equal(access.isPublicRequest(request({ host: 'evil.example.com' })), false);
  assert.equal(access.verifyToken('secret-token-123'), true);
  assert.equal(access.verifyToken('wrong'), false);
  assert.equal(access.verifyToken(''), false);
});

test('remote access issues signed cookie and rejects tampering or token rotation', () => {
  const access = createRemoteAccess(baseConfig);
  const setCookie = access.issueSessionCookie();
  assert.match(setCookie, new RegExp('^' + REMOTE_COOKIE_NAME + '='));
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  const value = setCookie.split(';')[0].slice(REMOTE_COOKIE_NAME.length + 1);
  assert.equal(access.isAuthenticated(request({ cookie: `${REMOTE_COOKIE_NAME}=${value}` })), true);
  assert.equal(access.isAuthenticated(request({ cookie: `${REMOTE_COOKIE_NAME}=${value}x` })), false);
  assert.equal(access.isAuthenticated(request({ cookie: '' })), false);
  const rotated = createRemoteAccess({ ...baseConfig, accessToken: 'another-token' });
  assert.equal(rotated.isAuthenticated(request({ cookie: `${REMOTE_COOKIE_NAME}=${value}` })), false);
});

test('remote access checks Origin for authenticated public writes', () => {
  const access = createRemoteAccess(baseConfig);
  assert.equal(access.verifyOrigin(request({ origin: 'https://cinema.example.com' })), true);
  assert.equal(access.verifyOrigin(request({ host: 'cinema.example.com' })), true);
  assert.equal(access.verifyOrigin(request({ origin: 'https://evil.example.com' })), false);
});

test('disabled remote access never treats requests as public or authenticated', () => {
  const access = createRemoteAccess({ ...baseConfig, enabled: false });
  assert.equal(access.enabled, false);
  assert.equal(access.isPublicRequest(request({ host: 'cinema.example.com' })), false);
  assert.equal(access.isAuthenticated(request({ cookie: `${REMOTE_COOKIE_NAME}=x` })), false);
});
