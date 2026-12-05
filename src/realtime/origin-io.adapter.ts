import { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import type { IncomingMessage } from 'http';
import type { ServerOptions } from 'socket.io';

/**
 * Adaptador socket.io que confere a origem no handshake.
 *
 * A checagem de CORS do navegador não vale para WebSocket: uma página de outro
 * site consegue abrir uma conexão com a API e, com o login desligado, ler o
 * tempo real. Aqui o handshake (allowRequest, antes de qualquer evento) é
 * recusado quando o cabeçalho Origin não está em `allowed`; com a lista vazia,
 * só a própria origem da API (Origin com o mesmo host do cabeçalho Host).
 *
 * Clientes sem Origin (scripts, outros serviços) passam: o cabeçalho é posto
 * pelo navegador, e é contra páginas no navegador que a checagem protege.
 */
export class OriginCheckedIoAdapter extends IoAdapter {
  private readonly allowed: string[];

  constructor(app: INestApplicationContext, allowed: string[]) {
    super(app);
    this.allowed = allowed.map(normalizeOrigin);
  }

  createIOServer(port: number, options?: ServerOptions): unknown {
    return super.createIOServer(port, {
      ...options,
      allowRequest: (
        req: IncomingMessage,
        callback: (err: string | null | undefined, ok: boolean) => void,
      ) => callback(null, isAllowedOrigin(req.headers.origin, req.headers.host, this.allowed)),
    });
  }
}

/** Se a origem pode conectar. `allowed` vazio = só a mesma origem (host igual ao Host). */
export function isAllowedOrigin(
  origin: string | undefined,
  host: string | undefined,
  allowed: string[],
): boolean {
  if (origin === undefined) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false; // inclui Origin "null" (arquivo local, iframe sandbox)
  }
  if (allowed.length > 0) return allowed.includes(normalizeOrigin(origin));
  return !!host && parsed.host === host.toLowerCase();
}

/** "HTTPS://Exemplo.com:443/" -> "https://exemplo.com" (como o navegador envia). */
export function normalizeOrigin(origin: string): string {
  try {
    return new URL(origin).origin;
  } catch {
    return origin;
  }
}
