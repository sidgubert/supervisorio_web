import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { Env } from '../config/env.validation';
import { Role } from '../users/role';
import { UsersService } from '../users/users.service';

export interface AuthUser {
  username: string;
  role: Role;
}

/** Validade do token. */
export const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Cookie com o token, só para o stream SSE: o EventSource não envia
 * cabeçalhos, e o token na URL (?token=) acabaria em históricos do navegador e
 * logs de proxy. HttpOnly (o JavaScript da página não lê), SameSite=Strict (não
 * vai em requisições iniciadas por outro site) e Path=/api.
 */
export const SESSION_COOKIE = 'talos_token';

/** Usuário atribuído às requisições quando a autenticação está desligada (sem restrição de perfil). */
export const ANONYMOUS: AuthUser = { username: 'anônimo', role: 'admin' };

/**
 * Autenticação por token HMAC, didaticamente simples:
 *
 *   token = base64url(JSON {user, exp, v}) + "." + base64url(HMAC-SHA256(payload, AUTH_SECRET))
 *
 * Quem não conhece AUTH_SECRET não consegue gerar uma assinatura válida, e a
 * expiração (24 h) faz parte do conteúdo assinado. Não há sessão no servidor:
 * validar é recalcular a assinatura.
 *
 * Usuários e perfis ficam no banco (senha com hash argon2, ver UsersService).
 * O token só identifica o usuário; o perfil é lido de UsersService a cada
 * validação, então desativar um usuário ou trocar seu perfil vale na hora,
 * sem esperar o token expirar. `v` é a marca da senha no momento do login
 * (UsersService.tokenStamp): trocar a senha invalida os tokens anteriores.
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly users: UsersService,
  ) {}

  isEnabled(): boolean {
    return this.config.get('AUTH_ENABLED', { infer: true });
  }

  async login(username: string, password: string): Promise<{ token: string; user: AuthUser }> {
    const found = await this.users.verify(username, password);
    return {
      token: this.sign(found.username, Date.now() + TOKEN_TTL_MS),
      user: { username: found.username, role: found.role },
    };
  }

  /** Usuário do token, ou null se inválido/expirado. Com auth desligada, anônimo. */
  validateToken(token: string | undefined | null): AuthUser | null {
    if (!this.isEnabled()) return ANONYMOUS;
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payload, signature] = parts;
    if (!safeEqual(signature, this.signature(payload))) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        user?: unknown;
        exp?: unknown;
        v?: unknown;
      };
      if (typeof data.user !== 'string' || typeof data.exp !== 'number') return null;
      if (data.exp < Date.now()) return null;
      if (data.v !== this.users.tokenStamp(data.user)) return null;
      const role = this.users.activeRole(data.user);
      return role ? { username: data.user, role } : null;
    } catch {
      return null;
    }
  }

  /**
   * Token do cabeçalho "Authorization: Bearer ..." ou, se não houver, do
   * cookie SESSION_COOKIE (cabeçalho Cookie; passe-o só nas rotas que aceitam
   * o cookie, ver @AllowCookieToken).
   */
  static extractToken(authorization: unknown, cookieHeader?: unknown): string | undefined {
    if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
      return authorization.slice(7);
    }
    return readCookie(cookieHeader, SESSION_COOKIE);
  }

  /**
   * Cabeçalho Set-Cookie com o token (24 h). Secure quando a requisição chegou
   * por HTTPS: em HTTP puro (laboratório) o navegador descartaria o cookie.
   */
  static sessionCookie(token: string, secure: boolean): string {
    const maxAge = Math.floor(TOKEN_TTL_MS / 1000);
    return cookie(`${SESSION_COOKIE}=${token}`, maxAge, secure);
  }

  /** Cabeçalho Set-Cookie que apaga o cookie do token. */
  static clearSessionCookie(secure: boolean): string {
    return cookie(`${SESSION_COOKIE}=`, 0, secure);
  }

  /** Token para o usuário, preso à senha atual dele. */
  sign(username: string, exp: number): string {
    const v = this.users.tokenStamp(username);
    const payload = Buffer.from(JSON.stringify({ user: username, exp, v })).toString('base64url');
    return `${payload}.${this.signature(payload)}`;
  }

  private signature(payload: string): string {
    return createHmac('sha256', this.config.get('AUTH_SECRET', { infer: true }))
      .update(payload)
      .digest('base64url');
  }
}

function cookie(pair: string, maxAge: number, secure: boolean): string {
  const attrs = [pair, 'Path=/api', `Max-Age=${maxAge}`, 'HttpOnly', 'SameSite=Strict'];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

/** Valor de um cookie no cabeçalho Cookie ("a=1; b=2"), sem dependência extra. */
export function readCookie(header: unknown, name: string): string | undefined {
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    return value || undefined;
  }
  return undefined;
}

/**
 * Comparação em tempo constante: `a === b` para no primeiro caractere
 * diferente, e o tempo de resposta revelaria quantos caracteres acertaram.
 * Os hashes têm sempre o mesmo tamanho, como o timingSafeEqual exige.
 */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
