import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Subject } from 'rxjs';
import { io, Socket } from 'socket.io-client';
import { AlarmEvent, AlarmsService } from '../alarms/alarms.service';
import { AuthService } from '../auth/auth.service';
import { IngestionService } from '../ingestion/ingestion.service';
import { Sample } from '../ingestion/sample';
import { MetricsCollectorService } from '../metrics/metrics-collector.service';
import { TagsService } from '../tags/tags.service';
import { UsersService } from '../users/users.service';
import { LiveFeedService } from './live-feed.service';
import { LiveGateway, SubscribeAck } from './live.gateway';
import { isAllowedOrigin, OriginCheckedIoAdapter } from './origin-io.adapter';

/**
 * Sobe o gateway com socket.io de verdade (servidor numa porta livre e
 * clientes socket.io-client), com o LiveFeedService real e a ingestão e os
 * alarmes trocados por Subjects.
 */

const SECRET = 'x'.repeat(40);

const sample = (tag: string, value: number): Sample => ({
  time: new Date(),
  tag,
  value,
  quality: 192,
  source: 'sim',
  receivedAt: new Date(),
});

async function startApp(env: {
  flushMs: number;
  maxPerTag?: number;
  auth?: boolean;
  /** Liga o adaptador que confere a origem (como em main.ts), com esta lista. */
  origins?: string[];
}) {
  const feed = new Subject<Sample[]>();
  const alarmFeed = new Subject<AlarmEvent>();
  const values: Record<string, unknown> = {
    LIVE_FLUSH_MS: env.flushMs,
    LIVE_MAX_SAMPLES_PER_TAG: env.maxPerTag ?? 100,
    AUTH_ENABLED: env.auth ?? false,
    AUTH_USER: 'op',
    AUTH_PASSWORD: 'senha',
    AUTH_SECRET: SECRET,
  };
  const metrics = {
    wsConnected: jest.fn(),
    wsDisconnected: jest.fn(),
    wsSent: jest.fn(),
  };
  const moduleRef = await Test.createTestingModule({
    providers: [
      LiveGateway,
      LiveFeedService,
      AuthService,
      {
        provide: UsersService,
        useValue: {
          activeRole: (u: string) => (u === 'op' ? 'operator' : null),
          tokenStamp: (u: string) => (u === 'op' ? 'v1' : null),
          verify: (u: string) => Promise.resolve({ username: u, role: 'operator' }),
        },
      },
      { provide: ConfigService, useValue: { get: (k: string) => values[k] } },
      { provide: IngestionService, useValue: { samples$: feed } },
      {
        provide: TagsService,
        useValue: {
          findAll: () => Promise.resolve(['A', 'B', 'C', 'D'].map((tag) => ({ tag }))),
          changes$: new Subject(),
        },
      },
      { provide: AlarmsService, useValue: { events$: alarmFeed } },
      { provide: MetricsCollectorService, useValue: metrics },
    ],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  if (env.origins) app.useWebSocketAdapter(new OriginCheckedIoAdapter(app, env.origins));
  await app.listen(0);
  const url = (await app.getUrl()).replace('[::1]', 'localhost');
  return { app, url, feed, alarmFeed, metrics, auth: moduleRef.get(AuthService) };
}

describe('LiveGateway (socket.io)', () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;
  const clients: Socket[] = [];

  async function connect(auth?: Record<string, string>): Promise<Socket> {
    const socket = io(`${ctx.url}/live`, { transports: ['websocket'], forceNew: true, auth });
    clients.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });
    return socket;
  }

  const send = (socket: Socket, event: string, body?: unknown) =>
    socket.timeout(2000).emitWithAck(event, body) as Promise<SubscribeAck>;

  /** Coleta os eventos 'samples' recebidos até agora (após um respiro de rede). */
  function collector(socket: Socket) {
    const got: Sample[][] = [];
    socket.on('samples', (s: Sample[]) => got.push(s));
    return async () => {
      await new Promise((r) => setTimeout(r, 150));
      return got;
    };
  }

  beforeAll(async () => {
    Logger.overrideLogger(false);
    ctx = await startApp({ flushMs: 0 });
  });

  afterEach(() => {
    while (clients.length) clients.pop()!.disconnect();
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  it('entrega só as tags assinadas', async () => {
    const c = await connect();
    const got = collector(c);
    await expect(send(c, 'subscribe', { tags: ['A'] })).resolves.toMatchObject({ ok: true });
    ctx.feed.next([sample('A', 1), sample('B', 2), sample('A', 3)]);
    const batches = await got();
    expect(batches).toHaveLength(1);
    expect(batches[0].map((s) => s.value)).toEqual([1, 3]);
  });

  it('sem tags assina todas, sem duplicar para quem também assinou a tag', async () => {
    const c = await connect();
    const got = collector(c);
    await send(c, 'subscribe', { tags: ['A'] });
    await send(c, 'subscribe');
    ctx.feed.next([sample('A', 1), sample('B', 2)]);
    const tags = (await got()).flat().map((s) => s.tag);
    expect(tags.sort()).toEqual(['A', 'B']);
  });

  it('no ack, devolve o último valor conhecido das tags assinadas', async () => {
    ctx.feed.next([sample('C', 10), sample('C', 11), sample('D', 20)]);
    const c = await connect();
    const ack = await send(c, 'subscribe', { tags: ['C', 'X'] });
    expect(ack).toMatchObject({ ok: true, tags: ['C', 'X'] });
    expect(ack.ok && ack.last.map((s) => s.value)).toEqual([11]);
  });

  it('sem clientes conectados, não transmite nem conta eventos', async () => {
    await new Promise((r) => setTimeout(r, 150)); // desconexões dos testes anteriores
    ctx.metrics.wsSent.mockClear();
    ctx.feed.next([sample('A', 1)]);
    ctx.alarmFeed.next({ type: 'raised', alarm: {} } as unknown as AlarmEvent);
    expect(ctx.metrics.wsSent).not.toHaveBeenCalled();
  });

  it('unsubscribe para a entrega', async () => {
    const c = await connect();
    const got = collector(c);
    await send(c, 'subscribe', { tags: ['A'] });
    await send(c, 'unsubscribe', { tags: ['A'] });
    ctx.feed.next([sample('A', 1)]);
    expect(await got()).toHaveLength(0);
  });

  it('envia os eventos de alarme a todos os clientes, mesmo sem assinatura', async () => {
    const c1 = await connect();
    const c2 = await connect();
    await send(c1, 'subscribe', { tags: ['OUTRA'] });
    const got: AlarmEvent[][] = [[], []];
    c1.on('alarm', (e: AlarmEvent) => got[0].push(e));
    c2.on('alarm', (e: AlarmEvent) => got[1].push(e));
    const event = {
      type: 'raised',
      alarm: { id: 'x', tag: 'A', level: 'H', state: 'ACTIVE_UNACKED' },
    } as unknown as AlarmEvent;
    ctx.alarmFeed.next(event);
    await new Promise((r) => setTimeout(r, 150));
    expect(got.map((g) => g.map((e) => e.type))).toEqual([['raised'], ['raised']]);
  });

  it('conta clientes para as métricas', async () => {
    // Espera o servidor registrar as desconexões dos testes anteriores.
    await new Promise((r) => setTimeout(r, 150));
    ctx.metrics.wsConnected.mockClear();
    ctx.metrics.wsDisconnected.mockClear();
    const c = await connect();
    expect(ctx.metrics.wsConnected).toHaveBeenCalledTimes(1);
    c.disconnect();
    await new Promise((r) => setTimeout(r, 100));
    expect(ctx.metrics.wsDisconnected).toHaveBeenCalledTimes(1);
  });

  it.each([[{ tags: 'A' }], [{ tags: [1, 2] }], [{ tags: [''] }], ['texto']])(
    'rejeita payload inválido %j',
    async (body) => {
      const c = await connect();
      await expect(send(c, 'subscribe', body)).resolves.toMatchObject({ ok: false });
    },
  );
});

describe('LiveGateway: envio agrupado (LIVE_FLUSH_MS)', () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;
  const socks: Socket[] = [];

  beforeAll(async () => {
    Logger.overrideLogger(false);
    ctx = await startApp({ flushMs: 100, maxPerTag: 3 });
  });

  afterAll(async () => {
    while (socks.length) socks.pop()!.disconnect();
    await ctx.app.close();
  });

  async function subscribedClient(tags?: string[]) {
    const socket = io(`${ctx.url}/live`, { transports: ['websocket'], forceNew: true });
    socks.push(socket);
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    const ack = (await socket
      .timeout(2000)
      .emitWithAck('subscribe', tags ? { tags } : {})) as SubscribeAck;
    const got: Sample[][] = [];
    socket.on('samples', (s: Sample[]) => got.push(s));
    return { got, ack };
  }

  it('lotes que chegam dentro da janela saem num único evento por tag', async () => {
    const { got } = await subscribedClient();
    ctx.feed.next([sample('A', 1)]);
    ctx.feed.next([sample('A', 2), sample('B', 10)]);
    ctx.feed.next([sample('A', 3)]);
    await new Promise((r) => setTimeout(r, 50));
    expect(got).toEqual([]); // ainda dentro da janela
    await new Promise((r) => setTimeout(r, 200));
    const byTag = Object.fromEntries(got.map((b) => [b[0].tag, b.map((s) => s.value)]));
    expect(got).toHaveLength(2);
    expect(byTag).toEqual({ A: [1, 2, 3], B: [10] });
  });

  it('acima do teto por tag, mantém só as amostras mais recentes', async () => {
    const { got } = await subscribedClient();
    ctx.feed.next([1, 2, 3, 4, 5].map((v) => sample('C', v)));
    await new Promise((r) => setTimeout(r, 250));
    expect(got.map((b) => b.map((s) => s.value))).toEqual([[3, 4, 5]]);
  });

  it('o ack da assinatura já traz o último valor, sem esperar a janela', async () => {
    ctx.feed.next([sample('D', 7)]);
    const { ack } = await subscribedClient(['D']);
    expect(ack.ok && ack.last.map((s) => s.value)).toEqual([7]);
  });
});

describe('LiveGateway com autenticação', () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;
  const socks: Socket[] = [];

  beforeAll(async () => {
    Logger.overrideLogger(false);
    ctx = await startApp({ flushMs: 0, auth: true });
  });

  afterAll(async () => {
    while (socks.length) socks.pop()!.disconnect();
    await ctx.app.close();
  });

  /** true se a conexão sobrevive; false se o servidor a derruba. */
  async function connects(auth?: Record<string, string>): Promise<boolean> {
    const socket = io(`${ctx.url}/live`, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      auth,
    });
    socks.push(socket);
    return new Promise<boolean>((resolve) => {
      socket.once('disconnect', () => resolve(false));
      socket.once('connect', () => setTimeout(() => resolve(socket.connected), 200));
    });
  }

  it('recusa conexão sem token, com token inválido ou expirado', async () => {
    expect(await connects()).toBe(false);
    expect(await connects({ token: 'lixo.lixo' })).toBe(false);
    expect(await connects({ token: ctx.auth.sign('op', Date.now() - 1000) })).toBe(false);
  });

  it('derruba a conexão aberta quando o token deixa de valer', async () => {
    const socket = io(`${ctx.url}/live`, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      auth: { token: ctx.auth.sign('op', Date.now() + 300) },
    });
    socks.push(socket);
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    const gone = new Promise<void>((resolve) => socket.once('disconnect', () => resolve()));

    ctx.app.get(LiveGateway).dropInvalid();
    expect(socket.connected).toBe(true); // token ainda válido: fica
    await new Promise((r) => setTimeout(r, 400));
    ctx.app.get(LiveGateway).dropInvalid();
    await gone;
    expect(socket.connected).toBe(false);
  });

  it('aceita conexão com token válido', async () => {
    const { token } = await ctx.auth.login('op', 'senha');
    expect(await connects({ token })).toBe(true);
  });
});

describe('isAllowedOrigin', () => {
  it('lista vazia: só a mesma origem da API (host igual ao Host)', () => {
    expect(isAllowedOrigin('http://localhost:3000', 'localhost:3000', [])).toBe(true);
    expect(isAllowedOrigin('https://TALOS.local', 'talos.local', [])).toBe(true);
    expect(isAllowedOrigin('http://localhost:3001', 'localhost:3000', [])).toBe(false);
    expect(isAllowedOrigin('https://malicioso.com', 'localhost:3000', [])).toBe(false);
    expect(isAllowedOrigin('http://localhost:3000', undefined, [])).toBe(false);
  });

  it('com lista, só as origens listadas (o Host não importa)', () => {
    const allowed = ['https://painel.exemplo.com'];
    expect(isAllowedOrigin('https://painel.exemplo.com', 'api:3000', allowed)).toBe(true);
    expect(isAllowedOrigin('HTTPS://Painel.Exemplo.com:443', 'api:3000', allowed)).toBe(true);
    expect(isAllowedOrigin('http://painel.exemplo.com', 'api:3000', allowed)).toBe(false);
    expect(isAllowedOrigin('http://api:3000', 'api:3000', allowed)).toBe(false);
  });

  it('Origin "null" ou inválida é recusada; sem Origin (fora do navegador) passa', () => {
    expect(isAllowedOrigin('null', 'localhost:3000', [])).toBe(false);
    expect(isAllowedOrigin('lixo', 'localhost:3000', ['lixo'])).toBe(false);
    expect(isAllowedOrigin(undefined, 'localhost:3000', [])).toBe(true);
  });
});

describe('LiveGateway: origem da conexão', () => {
  const socks: Socket[] = [];

  afterEach(() => {
    while (socks.length) socks.pop()!.disconnect();
  });

  /** true se o handshake é aceito; false se o servidor o recusa. */
  function connects(url: string, origin?: string): Promise<boolean> {
    const socket = io(`${url}/live`, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: origin ? { origin } : {},
    });
    socks.push(socket);
    return new Promise<boolean>((resolve) => {
      socket.once('connect', () => resolve(true));
      socket.once('connect_error', () => resolve(false));
    });
  }

  describe('sem ALLOWED_ORIGINS (padrão: a própria origem)', () => {
    let ctx: Awaited<ReturnType<typeof startApp>>;

    beforeAll(async () => {
      Logger.overrideLogger(false);
      ctx = await startApp({ flushMs: 0, origins: [] });
    });

    afterAll(async () => {
      while (socks.length) socks.pop()!.disconnect();
      await ctx.app.close();
    });

    it('recusa uma página de outro site', async () => {
      expect(await connects(ctx.url, 'https://malicioso.com')).toBe(false);
      expect(await connects(ctx.url, 'null')).toBe(false);
    });

    it('aceita a própria origem e clientes sem Origin', async () => {
      expect(await connects(ctx.url, ctx.url)).toBe(true);
      expect(await connects(ctx.url)).toBe(true);
    });

    it('recusa antes de o cliente receber qualquer evento', async () => {
      ctx.metrics.wsConnected.mockClear();
      const got: unknown[] = [];
      const socket = io(`${ctx.url}/live`, {
        transports: ['websocket'],
        forceNew: true,
        reconnection: false,
        extraHeaders: { origin: 'https://malicioso.com' },
      });
      socks.push(socket);
      socket.onAny((...args) => got.push(args));
      await new Promise((resolve) => socket.once('connect_error', resolve));
      ctx.feed.next([sample('A', 1)]);
      await new Promise((r) => setTimeout(r, 100));
      expect(got).toEqual([]);
      expect(ctx.metrics.wsConnected).not.toHaveBeenCalled();
    });
  });

  describe('com ALLOWED_ORIGINS', () => {
    let ctx: Awaited<ReturnType<typeof startApp>>;

    beforeAll(async () => {
      Logger.overrideLogger(false);
      ctx = await startApp({ flushMs: 0, origins: ['https://painel.exemplo.com'] });
    });

    afterAll(async () => {
      while (socks.length) socks.pop()!.disconnect();
      await ctx.app.close();
    });

    it('aceita só as origens da lista', async () => {
      expect(await connects(ctx.url, 'https://painel.exemplo.com')).toBe(true);
      expect(await connects(ctx.url, ctx.url)).toBe(false);
      expect(await connects(ctx.url, 'https://malicioso.com')).toBe(false);
    });
  });
});
