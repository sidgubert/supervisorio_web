import { goTo } from './navigation.js';

/**
 * Sessão no navegador. Com AUTH_ENABLED=true, a API exige um token em toda
 * requisição: no cabeçalho Authorization (fetch) ou, no stream SSE, num cookie
 * HttpOnly que a própria API grava (o EventSource não envia cabeçalhos, e o
 * token na URL ficaria no histórico e em logs de proxy).
 */
const TOKEN_KEY = 'talos_token';
const USER_KEY = 'talos_user';

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

export function getUser() {
  return localStorage.getItem(USER_KEY);
}

export function setSession(token, username) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, username);
}

export function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

/**
 * Perfis, do menor para o maior privilégio (iguais aos de src/users/role.ts).
 * Quem decide é a API (403); aqui o perfil só serve para o painel não oferecer
 * o que seria recusado.
 */
const ROLES = ['viewer', 'operator', 'engineer', 'admin'];
let role;

export function setRole(value) {
  role = value;
}

/** Se o perfil atual alcança o exigido. Antes de o perfil ser conhecido, não esconde nada. */
export function can(required) {
  return !role || ROLES.indexOf(role) >= ROLES.indexOf(required);
}

let statusPromise;

/** { enabled }: se a autenticação está ligada (consultado uma vez por página). */
export function authStatus() {
  statusPromise ??= fetch('/api/auth/status').then((r) => r.json());
  return statusPromise;
}

/** fetch com o token; um 401 leva à tela de login. */
export async function apiFetch(url, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    clearSession();
    goTo('/login.html');
    throw new Error('Não autenticado');
  }
  return res;
}

/**
 * Garante o cookie do stream SSE a partir do token guardado (sessões abertas
 * antes do cookie existir, ou cujo cookie expirou antes do token).
 */
export async function ensureStreamCookie() {
  if (!getToken()) return;
  await apiFetch('/api/auth/session', { method: 'POST' }).catch(() => undefined);
}

/**
 * Encerra a sessão: esquece o token guardado e pede à API que apague o cookie
 * do stream (keepalive: o pedido segue mesmo com a página indo para o login).
 */
export function logout() {
  clearSession();
  fetch('/api/auth/logout', { method: 'POST', keepalive: true }).catch(() => undefined);
}

/** Com a autenticação ligada e sem token, vai para o login. Devolve se está ligada. */
export async function requireAuth() {
  const { enabled } = await authStatus();
  if (enabled && !getToken()) goTo('/login.html');
  return enabled;
}
