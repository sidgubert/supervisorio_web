import {
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import { AlarmsService } from '../alarms/alarms.service';
import { Env } from '../config/env.validation';
import { IngestionService } from '../ingestion/ingestion.service';
import { MeasurementsService } from '../measurements/measurements.service';
import { isAllowedOrigin, normalizeOrigin } from '../realtime/origin-io.adapter';
import { TagsService } from '../tags/tags.service';
import { createTalosMcpServer } from './talos-mcp-server';

/**
 * Endpoint MCP em /api/mcp, no transporte Streamable HTTP, sem sessão
 * (stateless): cada POST cria um servidor e um transporte, responde e os
 * descarta. Como as ferramentas só leem, não há estado a guardar entre
 * chamadas, e o endpoint funciona igual com várias instâncias da API.
 *
 * Segurança:
 * - fica atrás dos guards globais: com AUTH_ENABLED=true exige o token no
 *   cabeçalho Authorization: Bearer (qualquer perfil, a partir de viewer).
 *   O cookie de sessão não é aceito, para uma página de outro site não
 *   conseguir chamar o endpoint em nome do usuário logado (CSRF);
 * - recusa a requisição cujo Origin não seja permitido (ALLOWED_ORIGINS ou a
 *   própria origem), como pede a especificação do MCP contra DNS rebinding;
 * - desligado por padrão (MCP_ENABLED=false): responde 404.
 */
@Controller('mcp')
export class McpController {
  private readonly enabled: boolean;
  private readonly allowedOrigins: string[];

  constructor(
    config: ConfigService<Env, true>,
    private readonly tags: TagsService,
    private readonly measurements: MeasurementsService,
    private readonly alarms: AlarmsService,
    private readonly ingestion: IngestionService,
  ) {
    this.enabled = config.get('MCP_ENABLED', { infer: true });
    this.allowedOrigins = config.get('ALLOWED_ORIGINS', { infer: true }).map(normalizeOrigin);
  }

  @Post()
  async handle(@Req() req: Request, @Res() res: Response): Promise<void> {
    this.check(req);
    const server = createTalosMcpServer({
      tags: this.tags,
      measurements: this.measurements,
      alarms: this.alarms,
      ingestion: this.ingestion,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  /** Sem sessão não há fluxo de notificações (GET) nem sessão a encerrar (DELETE). */
  @Get()
  @Delete()
  notAllowed(@Req() req: Request, @Res() res: Response): void {
    this.check(req);
    res
      .status(405)
      .set('Allow', 'POST')
      .json({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST.' }, id: null });
  }

  private check(req: Request): void {
    if (!this.enabled) throw new NotFoundException('MCP desligado (MCP_ENABLED=false).');
    if (!isAllowedOrigin(req.headers.origin, req.headers.host, this.allowedOrigins)) {
      throw new ForbiddenException('Origem não permitida.');
    }
  }
}
