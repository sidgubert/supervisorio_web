import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthService, AuthUser } from './auth.service';
import { IS_PUBLIC } from './public.decorator';

interface AuthRequest {
  headers: Record<string, unknown>;
  user?: AuthUser;
}

export const COOKIE_TOKEN = 'cookieToken';

/**
 * Rota que também aceita o token no cookie HttpOnly (o EventSource do SSE não
 * envia cabeçalhos). Só em rotas GET de leitura: nas demais, aceitar um
 * cookie abriria espaço para requisições forjadas por outro site (CSRF).
 */
export const AllowCookieToken = () => SetMetadata(COOKIE_TOKEN, true);

/**
 * Guard global (APP_GUARD): com AUTH_ENABLED=true, toda rota da API exige um
 * token válido, exceto as marcadas com @Public(). O token vem no cabeçalho
 * Authorization: Bearer ou, nas rotas com @AllowCookieToken(), no cookie
 * SESSION_COOKIE. O token nunca é aceito na URL.
 * Com a autenticação desligada, a requisição segue como anônima.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly auth: AuthService,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true; // WebSocket: ver LiveGateway
    const req = context.switchToHttp().getRequest<AuthRequest>();
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    const targets = [context.getHandler(), context.getClass()];
    const viaCookie = this.reflector.getAllAndOverride<boolean>(COOKIE_TOKEN, targets);
    const token = AuthService.extractToken(
      req.headers.authorization,
      viaCookie ? req.headers.cookie : undefined,
    );
    const user = this.auth.validateToken(token);
    if (user) {
      req.user = user;
      return true;
    }
    if (isPublic) return true;
    throw new UnauthorizedException('Autenticação necessária.');
  }
}

/** Usuário autenticado da requisição (ou anônimo, com a autenticação desligada). */
export const CurrentUser = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): AuthUser | undefined =>
    ctx.switchToHttp().getRequest<AuthRequest>().user,
);
