import {
  ExecutionContext,
  ForbiddenException,
  HttpException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { Env } from '../config/env.validation';
import { Role } from '../users/role';
import { UsersService } from '../users/users.service';
import { AuthController, MAX_LOGIN_ATTEMPTS } from './auth.controller';
import { AuthGuard, COOKIE_TOKEN } from './auth.guard';
import { ANONYMOUS, AuthService, readCookie, SESSION_COOKIE } from './auth.service';
import { RolesGuard } from './roles.guard';

const SECRET = 's'.repeat(40);

/** Usuários em memória no lugar do banco (senha em texto, só no teste). */
function fakeUsers(
  roles: Record<string, Role> = { operador: 'operator' },
  stamps: Record<string, string> = {},
) {
  return {
    activeRole: (u: string) => roles[u] ?? null,
    tokenStamp: (u: string) => (u in roles ? (stamps[u] ?? 'v1') : null),
    verify: (u: string, p: string) => {
      if (!(u in roles) || p !== 'senha-forte') {
        return Promise.reject(new UnauthorizedException('Usuário ou senha inválidos.'));
      }
      return Promise.resolve({ username: u, role: roles[u] });
    },
    changePassword: jest.fn(),
  } as unknown as UsersService;
}

function service(enabled = true, secret = SECRET, users = fakeUsers()) {
  const values: Partial<Env> = {
    AUTH_ENABLED: enabled,
    AUTH_SECRET: secret,
  };
  const config = {
    get: (k: keyof Env) => values[k],
  } as unknown as ConfigService<Env, true>;
  return new AuthService(config, users);
}

describe('AuthService', () => {
  afterEach(() => jest.useRealTimers());

  it('login com as credenciais certas devolve um token válido, com o perfil', async () => {
    const auth = service();
    const { token, user } = await auth.login('operador', 'senha-forte');
    expect(user).toEqual({ username: 'operador', role: 'operator' });
    expect(token).toMatch(/^[\w-]+\.[\w-]+$/);
    expect(auth.validateToken(token)).toEqual({ username: 'operador', role: 'operator' });
  });

  it.each([
    ['operador', 'errada'],
    ['outro', 'senha-forte'],
    ['', ''],
  ])('login recusa %s / %s', async (u, p) => {
    await expect(service().login(u, p)).rejects.toThrow(UnauthorizedException);
  });

  it('o token expira em 24 h', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-10-08T12:00:00Z') });
    const auth = service();
    const { token } = await auth.login('operador', 'senha-forte');
    jest.setSystemTime(Date.parse('2026-10-09T11:59:00Z'));
    expect(auth.validateToken(token)).not.toBeNull();
    jest.setSystemTime(Date.parse('2026-10-09T12:00:01Z'));
    expect(auth.validateToken(token)).toBeNull();
  });

  it('o perfil vale na hora: usuário desativado ou promovido reflete no mesmo token', async () => {
    const roles: Record<string, Role> = { operador: 'operator' };
    const auth = service(true, SECRET, fakeUsers(roles));
    const { token } = await auth.login('operador', 'senha-forte');
    roles.operador = 'engineer';
    expect(auth.validateToken(token)?.role).toBe('engineer');
    delete roles.operador;
    expect(auth.validateToken(token)).toBeNull();
  });

  it('trocar a senha invalida os tokens anteriores', async () => {
    const stamps: Record<string, string> = {};
    const auth = service(true, SECRET, fakeUsers({ operador: 'operator' }, stamps));
    const { token } = await auth.login('operador', 'senha-forte');
    stamps.operador = 'v2'; // a senha mudou
    expect(auth.validateToken(token)).toBeNull();
    const fresh = auth.sign('operador', Date.now() + 60_000);
    expect(auth.validateToken(fresh)?.username).toBe('operador');
  });

  it('recusa token adulterado, assinado com outro segredo ou malformado', async () => {
    const auth = service();
    const { token } = await auth.login('operador', 'senha-forte');
    const [payload, sig] = token.split('.');
    // Trocar o usuário no payload invalida a assinatura.
    const forged = Buffer.from(JSON.stringify({ user: 'admin', exp: Date.now() + 1e9 })).toString(
      'base64url',
    );
    expect(auth.validateToken(`${forged}.${sig}`)).toBeNull();
    expect(auth.validateToken(`${payload}.${sig.slice(0, -2)}xx`)).toBeNull();
    expect(service(true, 'o'.repeat(40)).validateToken(token)).toBeNull();
    expect(auth.validateToken('sem-ponto')).toBeNull();
    expect(auth.validateToken(undefined)).toBeNull();
  });

  it('com a autenticação desligada, qualquer requisição é anônima', () => {
    expect(service(false).validateToken(undefined)).toEqual(ANONYMOUS);
  });

  it('extrai o token do cabeçalho Bearer ou do cookie', () => {
    expect(AuthService.extractToken('Bearer abc', undefined)).toBe('abc');
    expect(AuthService.extractToken('Bearer abc', 'talos_token=xyz')).toBe('abc');
    expect(AuthService.extractToken(undefined, 'a=1; talos_token=xyz; b=2')).toBe('xyz');
    expect(AuthService.extractToken('Basic abc', 'talos_token=xyz')).toBe('xyz');
    expect(AuthService.extractToken(undefined, 'outro_talos_token=xyz')).toBeUndefined();
    expect(AuthService.extractToken(undefined, 'talos_token=')).toBeUndefined();
    expect(AuthService.extractToken(undefined, ['talos_token=xyz'])).toBeUndefined();
    expect(AuthService.extractToken(undefined)).toBeUndefined();
  });

  it('lê um cookie pelo nome exato', () => {
    expect(readCookie('a=1;b=2', 'b')).toBe('2');
    expect(readCookie(' b = 2 ', 'b')).toBe('2');
    expect(readCookie('ab=1', 'b')).toBeUndefined();
    expect(readCookie('sem-igual', 'sem-igual')).toBeUndefined();
  });

  it('o cookie da sessão é HttpOnly, SameSite=Strict, preso a /api e dura 24 h', () => {
    const c = AuthService.sessionCookie('tok', false);
    expect(c).toBe(`${SESSION_COOKIE}=tok; Path=/api; Max-Age=86400; HttpOnly; SameSite=Strict`);
    expect(AuthService.sessionCookie('tok', true)).toMatch(/; Secure$/);
    expect(AuthService.clearSessionCookie(false)).toMatch(/^talos_token=; Path=\/api; Max-Age=0;/);
  });
});

describe('AuthGuard', () => {
  function context(req: object, isPublic = false, cookieToken = false) {
    const reflector = {
      getAllAndOverride: (key: string) => (key === COOKIE_TOKEN ? cookieToken : isPublic),
    } as unknown as Reflector;
    const ctx = {
      getType: () => 'http',
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    return { reflector, ctx };
  }

  it('com a autenticação ligada, exige token válido (cabeçalho ou cookie)', async () => {
    const auth = service();
    const { token } = await auth.login('operador', 'senha-forte');

    const ok = { headers: { authorization: `Bearer ${token}` } } as { user?: unknown };
    const a = context(ok);
    expect(new AuthGuard(auth, a.reflector).canActivate(a.ctx)).toBe(true);
    expect(ok.user).toEqual({ username: 'operador', role: 'operator' });

    // O cookie só vale nas rotas marcadas com @AllowCookieToken() (o stream SSE).
    const cookie = `${SESSION_COOKIE}=${token}`;
    const viaCookie = context({ headers: { cookie } }, false, true);
    expect(new AuthGuard(auth, viaCookie.reflector).canActivate(viaCookie.ctx)).toBe(true);
    const other = context({ headers: { cookie } });
    expect(() => new AuthGuard(auth, other.reflector).canActivate(other.ctx)).toThrow(
      UnauthorizedException,
    );

    // O token na URL não vale mais em rota nenhuma.
    const viaQuery = context({ headers: {}, query: { token } }, false, true);
    expect(() => new AuthGuard(auth, viaQuery.reflector).canActivate(viaQuery.ctx)).toThrow(
      UnauthorizedException,
    );

    const none = context({ headers: {} });
    expect(() => new AuthGuard(auth, none.reflector).canActivate(none.ctx)).toThrow(
      UnauthorizedException,
    );
  });

  it('rotas @Public passam sem token', () => {
    const { reflector, ctx } = context({ headers: {} }, true);
    expect(new AuthGuard(service(), reflector).canActivate(ctx)).toBe(true);
  });

  it('com a autenticação desligada, tudo passa como anônimo', () => {
    const req = { headers: {} } as { user?: unknown };
    const { reflector, ctx } = context(req);
    expect(new AuthGuard(service(false), reflector).canActivate(ctx)).toBe(true);
    expect(req.user).toEqual(ANONYMOUS);
  });
});

describe('RolesGuard', () => {
  function check(required: Role | undefined, user: { username: string; role: Role } | undefined) {
    const reflector = { getAllAndOverride: () => required } as unknown as Reflector;
    const ctx = {
      getType: () => 'http',
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    } as unknown as ExecutionContext;
    return new RolesGuard(reflector).canActivate(ctx);
  }
  const as = (role: Role) => ({ username: 'u', role });

  it('rota sem perfil exigido passa para qualquer autenticado', () => {
    expect(check(undefined, as('viewer'))).toBe(true);
  });

  it('o perfil maior herda o que o menor pode', () => {
    expect(check('operator', as('operator'))).toBe(true);
    expect(check('operator', as('engineer'))).toBe(true);
    expect(check('engineer', as('admin'))).toBe(true);
  });

  it('perfil insuficiente ou sem usuário leva a 403', () => {
    expect(() => check('operator', as('viewer'))).toThrow(ForbiddenException);
    expect(() => check('engineer', as('operator'))).toThrow(ForbiddenException);
    expect(() => check('admin', as('engineer'))).toThrow(ForbiddenException);
    expect(() => check('operator', undefined)).toThrow(ForbiddenException);
  });

  it('com a autenticação desligada (anônimo admin), tudo passa', () => {
    expect(check('admin', ANONYMOUS)).toBe(true);
  });
});

/** Requisição e resposta Express mínimas: guardam o Set-Cookie gravado. */
function http(secure = false) {
  const headers: Record<string, string> = {};
  const req = { secure, headers: {} as Record<string, string> } as unknown as Request;
  const res = {
    setHeader: (k: string, v: string) => (headers[k.toLowerCase()] = v),
  } as unknown as Response;
  return [req, res, headers] as const;
}

/** Só a requisição e a resposta, para os testes que não olham o cookie. */
function reqRes() {
  const [req, res] = http();
  return [req, res] as const;
}

describe('AuthController', () => {
  const controller = (enabled = true) => {
    const users = fakeUsers();
    return new AuthController(service(enabled, SECRET, users), users);
  };

  it('depois de 5 senhas erradas, bloqueia aquele usuário naquele IP (429)', async () => {
    const c = controller();
    const wrong = { username: 'operador', password: 'errada' };
    const right = { username: 'operador', password: 'senha-forte' };
    for (let i = 0; i < MAX_LOGIN_ATTEMPTS; i++) {
      await expect(c.login(wrong, '10.0.0.1', ...reqRes())).rejects.toThrow(UnauthorizedException);
    }
    const blocked = await c.login(right, '10.0.0.1', ...reqRes()).catch((e: HttpException) => e);
    expect((blocked as HttpException).getStatus()).toBe(429);
    // Outro IP não é afetado.
    expect((await c.login(right, '10.0.0.2', ...reqRes())).token).toBeTruthy();
  });

  it('os erros de um usuário não bloqueiam outro no mesmo IP (proxy, Docker)', async () => {
    const users = fakeUsers({ operador: 'operator', ana: 'viewer' });
    const c = new AuthController(service(true, SECRET, users), users);
    for (let i = 0; i < MAX_LOGIN_ATTEMPTS + 2; i++) {
      await c
        .login({ username: 'operador', password: 'errada' }, 'ip', ...reqRes())
        .catch(() => undefined);
    }
    expect(
      (await c.login({ username: 'ana', password: 'senha-forte' }, 'ip', ...reqRes())).token,
    ).toBeTruthy();
  });

  it('logins certos não contam como tentativa', async () => {
    const c = controller();
    for (let i = 0; i < MAX_LOGIN_ATTEMPTS * 2; i++) {
      expect(
        (await c.login({ username: 'operador', password: 'senha-forte' }, 'ip', ...reqRes())).token,
      ).toBeTruthy();
    }
  });

  it('libera de novo depois da janela de 1 minuto', async () => {
    jest.useFakeTimers({ now: 0 });
    const c = controller();
    for (let i = 0; i <= MAX_LOGIN_ATTEMPTS; i++) {
      await c.login({ username: 'x', password: 'y' }, 'ip', ...reqRes()).catch(() => undefined);
    }
    jest.setSystemTime(61_000);
    expect(
      (await c.login({ username: 'operador', password: 'senha-forte' }, 'ip', ...reqRes())).token,
    ).toBeTruthy();
    jest.useRealTimers();
  });

  it('o login grava o token no cookie HttpOnly do stream', async () => {
    const [req, res, headers] = http();
    const { token } = await controller().login(
      { username: 'operador', password: 'senha-forte' },
      'ip',
      req,
      res,
    );
    expect(headers['set-cookie']).toBe(AuthService.sessionCookie(token, false));
    expect(headers['set-cookie']).toContain('HttpOnly');
  });

  it('sob HTTPS o cookie é Secure; com a autenticação desligada, não há cookie', async () => {
    const [req, res, headers] = http(true);
    await controller().login({ username: 'operador', password: 'senha-forte' }, 'ip', req, res);
    expect(headers['set-cookie']).toMatch(/; Secure$/);

    const [req2, res2, headers2] = http();
    await controller(false).login(
      { username: 'operador', password: 'senha-forte' },
      'ip',
      req2,
      res2,
    );
    expect(headers2['set-cookie']).toBeUndefined();
  });

  it('login recusado não grava cookie', async () => {
    const [req, res, headers] = http();
    await controller()
      .login({ username: 'operador', password: 'errada' }, 'ip', req, res)
      .catch(() => undefined);
    expect(headers['set-cookie']).toBeUndefined();
  });

  it('session regrava o cookie a partir do cabeçalho Authorization; logout apaga', () => {
    const c = controller();
    const [req, res, headers] = http();
    req.headers.authorization = 'Bearer abc.def';
    c.session(req, res);
    expect(headers['set-cookie']).toBe(AuthService.sessionCookie('abc.def', false));

    // Só o cabeçalho conta: um cookie não se renova sozinho.
    const [req2, res2, headers2] = http();
    req2.headers.cookie = 'talos_token=abc.def';
    c.session(req2, res2);
    expect(headers2['set-cookie']).toBeUndefined();

    const [req3, res3, headers3] = http();
    c.logout(req3, res3);
    expect(headers3['set-cookie']).toBe(AuthService.clearSessionCookie(false));
  });

  it('a troca de senha grava o novo token no cookie', async () => {
    const [req, res, headers] = http();
    const { token } = await controller().changePassword(
      { current: 'senha-forte', password: 'nova-senha-1' },
      'ip',
      req,
      res,
      { username: 'operador', role: 'operator' },
    );
    expect(headers['set-cookie']).toBe(AuthService.sessionCookie(token, false));
  });

  it('status informa se a autenticação está ligada', () => {
    expect(controller(true).status()).toEqual({ enabled: true });
    expect(controller(false).status()).toEqual({ enabled: false });
  });
});
