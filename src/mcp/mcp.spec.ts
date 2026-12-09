import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { AlarmsService, AlarmView } from '../alarms/alarms.service';
import { AuthGuard } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { RolesGuard } from '../auth/roles.guard';
import { IngestionService, SourceStatus } from '../ingestion/ingestion.service';
import { HistoryPoint, MeasurementsService } from '../measurements/measurements.service';
import { Tag } from '../tags/tag.entity';
import { TagsService } from '../tags/tags.service';
import { UsersService } from '../users/users.service';
import { compactSeries, diagnose, DiagnosisInput, qualityLabel, summarize } from './diagnosis';
import { McpController } from './mcp.controller';
import { createTalosMcpServer, MAX_SERIES_POINTS, TalosMcpDeps } from './talos-mcp-server';

const NOW = new Date('2026-12-09T12:00:00Z');
const MIN = 60_000;

const point = (minutesAgo: number, avg: number, count = 1, min = avg, max = avg): HistoryPoint => ({
  time: new Date(NOW.getTime() - minutesAgo * MIN),
  avg,
  min,
  max,
  count,
});

const TAG = {
  tag: 'TIC-101.PV',
  description: 'Temperatura do reator',
  unit: '°C',
  engMin: 0,
  engMax: 150,
  alarmLL: 10,
  alarmL: 20,
  alarmH: 80,
  alarmHH: 90,
  alarmDeadband: null,
  synopticKind: null,
  synopticX: null,
  synopticY: null,
  source: 'sim',
  address: 'segredo-interno',
  enabled: true,
  createdAt: NOW,
  updatedAt: NOW,
} as Tag;

describe('diagnosis: funções puras', () => {
  it('qualityLabel segue as faixas do byte de qualidade OPC DA', () => {
    expect([192, 255, 64, 191, 63, 0].map(qualityLabel)).toEqual([
      'Good',
      'Good',
      'Uncertain',
      'Uncertain',
      'Bad',
      'Bad',
    ]);
  });

  it('compactSeries junta pontos vizinhos sem perder média, mínimo e máximo', () => {
    const pts = [point(4, 10, 1, 9, 11), point(3, 20, 3, 15, 25), point(2, 30), point(1, 40)];
    const out = compactSeries(pts, 2);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ avg: 17.5, min: 9, max: 25, count: 4 });
    expect(out[1]).toMatchObject({ avg: 35, min: 30, max: 40, count: 2 });
    expect(compactSeries(pts, 10)).toBe(pts);
  });

  it('summarize calcula a tendência por minuto', () => {
    const s = summarize([point(10, 50), point(5, 55), point(0, 60)]);
    expect(s).toMatchObject({ samples: 3, min: 50, max: 60, first: 50, last: 60, spanMin: 10 });
    expect(s!.trendPerMin).toBeCloseTo(1);
    expect(summarize([])).toBeNull();
  });
});

describe('diagnose', () => {
  const base = (over: Partial<DiagnosisInput> = {}): DiagnosisInput => ({
    tag: TAG,
    latest: { time: new Date(NOW.getTime() - 5000), value: 50, quality: 192 },
    openAlarms: [],
    source: { name: 'sim', startError: null },
    series: summarize([point(10, 50), point(5, 50.2), point(0, 50)]),
    now: NOW,
    staleAfterMs: 2 * MIN,
    trendHorizonMin: 30,
    ...over,
  });
  const codes = (i: DiagnosisInput) => diagnose(i).achados.map((f) => f.codigo);

  it('valor normal, recente e Good: status info, achado NORMAL', () => {
    expect(diagnose(base())).toEqual({
      status: 'info',
      achados: [expect.objectContaining({ codigo: 'NORMAL' })],
    });
  });

  it('sem amostra: crítico SEM_DADOS', () => {
    const d = diagnose(base({ latest: null, series: null }));
    expect(d.status).toBe('critico');
    expect(d.achados.map((f) => f.codigo)).toEqual(['SEM_DADOS']);
  });

  it('acusa qualidade Bad, dado antigo e fonte desconectada', () => {
    const d = diagnose(
      base({
        latest: { time: new Date(NOW.getTime() - 10 * MIN), value: 50, quality: 0 },
        source: { name: 'modbus', connected: false, startError: null },
      }),
    );
    expect(d.status).toBe('critico');
    expect(d.achados.map((f) => f.codigo)).toEqual([
      'FONTE_DESCONECTADA',
      'DADO_ANTIGO',
      'QUALIDADE_RUIM',
    ]);
  });

  it('compara com os limites: HH é crítico, L é atenção; fora da faixa também', () => {
    expect(codes(base({ latest: { time: NOW, value: 95, quality: 192 } }))).toContain('ACIMA_HH');
    expect(codes(base({ latest: { time: NOW, value: 85, quality: 192 } }))).toContain('ACIMA_H');
    expect(codes(base({ latest: { time: NOW, value: 15, quality: 192 } }))).toContain('ABAIXO_L');
    expect(codes(base({ latest: { time: NOW, value: 200, quality: 192 } }))).toEqual(
      expect.arrayContaining(['FORA_DA_FAIXA', 'ACIMA_HH']),
    );
  });

  it('projeta a tendência até o limite dentro do horizonte', () => {
    // sobe 2 °C/min a partir de 60: atinge H (80) em 10 min
    const series = summarize([point(10, 40), point(5, 50), point(0, 60)]);
    const d = diagnose(base({ latest: { time: NOW, value: 60, quality: 192 }, series }));
    const f = d.achados.find((a) => a.codigo === 'TENDENCIA_ALTA');
    expect(f?.mensagem).toContain('em cerca de 10 min');
    // a 0,1 °C/min levaria 200 min: fora do horizonte de 30 min
    // a mesma subida em só 1 min de dados não basta para projetar
    const short = summarize([point(1, 58), point(0, 60)]);
    expect(codes(base({ latest: { time: NOW, value: 60, quality: 192 }, series: short }))).toEqual([
      'NORMAL',
    ]);
    const slow = summarize([point(10, 59), point(0, 60)]);
    expect(codes(base({ latest: { time: NOW, value: 60, quality: 192 }, series: slow }))).toEqual([
      'NORMAL',
    ]);
  });

  it('sem H, projeta até o HH', () => {
    const series = summarize([point(10, 40), point(0, 60)]);
    const d = diagnose(
      base({
        tag: { ...TAG, alarmH: null },
        latest: { time: NOW, value: 60, quality: 192 },
        series,
      }),
    );
    expect(d.achados.find((a) => a.codigo === 'TENDENCIA_ALTA')?.mensagem).toContain('limite HH');
  });

  it('valor idêntico em muitas amostras: VALOR_CONGELADO', () => {
    const series = summarize([point(10, 50, 300), point(0, 50, 300)]);
    expect(codes(base({ series }))).toEqual(['VALOR_CONGELADO']);
  });

  it('alarme aberto sem reconhecimento vira achado de atenção', () => {
    const d = diagnose(base({ openAlarms: [{ level: 'H', clearedAt: NOW, ackedAt: null }] }));
    expect(d.achados.map((f) => f.codigo)).toEqual(['ALARME_NAO_RECONHECIDO']);
  });
});

/** Serviços falsos com uma tag, uma série que sobe e um alarme aberto. */
function fakeDeps(): TalosMcpDeps & { history: jest.Mock } {
  const alarm = {
    id: '00000000-0000-0000-0000-000000000001',
    tag: TAG.tag,
    level: 'H',
    limitValue: 80,
    raisedAt: NOW,
    raisedValue: 81,
    clearedAt: null,
    clearedValue: null,
    ackedAt: null,
    ackedBy: null,
    state: 'ACTIVE_UNACKED',
    priority: 1,
  } as AlarmView;
  const history = jest.fn((_tag: string) =>
    Promise.resolve(Array.from({ length: 1000 }, (_, i) => point((1000 - i) / 100, 70 + i / 100))),
  );
  const source: SourceStatus = {
    name: 'sim',
    samples: 10,
    rejected: 0,
    lastSampleAt: NOW,
    startError: null,
  };
  return {
    now: () => NOW,
    history,
    tags: {
      findAll: () => Promise.resolve([TAG]),
      findOne: (tag: string) =>
        tag === TAG.tag
          ? Promise.resolve(TAG)
          : Promise.reject(new Error(`Tag "${tag}" não cadastrada`)),
    },
    measurements: {
      latest: () =>
        Promise.resolve([
          { tag: TAG.tag, time: NOW, value: 81, quality: 192, source: 'sim', receivedAt: NOW },
        ]),
      latestPerTag: () =>
        Promise.resolve([{ tag: TAG.tag, time: NOW, value: 81, quality: 192, source: 'sim' }]),
      history,
    },
    alarms: {
      list: () => [alarm],
      history: () => Promise.resolve([alarm]),
    },
    ingestion: { status: () => [source] },
  };
}

const parse = (r: unknown) => {
  const [first] = (r as CallToolResult).content;
  if (first.type !== 'text') throw new Error(`esperava texto, veio ${first.type}`);
  return JSON.parse(first.text);
};

describe('createTalosMcpServer', () => {
  let client: Client;
  let deps: ReturnType<typeof fakeDeps>;

  beforeEach(async () => {
    deps = fakeDeps();
    const server = createTalosMcpServer(deps);
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'teste', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
  });
  afterEach(() => client.close());

  it('expõe só ferramentas de leitura', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'alarmes_ativos',
      'diagnosticar_tag',
      'historico',
      'historico_alarmes',
      'listar_tags',
      'status_fontes',
      'ultima_leitura',
    ]);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
    expect(client.getInstructions()).toContain('somente leitura');
  });

  it('listar_tags não expõe o endereço no protocolo', async () => {
    const [tag] = parse(await client.callTool({ name: 'listar_tags', arguments: {} }));
    expect(tag).toMatchObject({ tag: TAG.tag, unit: '°C', alarmH: 80 });
    expect(tag.address).toBeUndefined();
  });

  it('ultima_leitura traz qualidade em texto e idade', async () => {
    const r = parse(await client.callTool({ name: 'ultima_leitura', arguments: { tag: TAG.tag } }));
    expect(r).toMatchObject({ value: 81, qualityLabel: 'Good', ageSeconds: 0 });
  });

  it(`historico devolve no máximo ${MAX_SERIES_POINTS} pontos e o resumo`, async () => {
    const r = parse(
      await client.callTool({ name: 'historico', arguments: { tag: TAG.tag, minutos: 10 } }),
    );
    expect(r.bucket).toBe('raw');
    expect(r.pontos.length).toBeLessThanOrEqual(MAX_SERIES_POINTS);
    expect(r.resumo.samples).toBe(1000);
    expect(r.resumo.trendPerMin).toBeCloseTo(1, 1);
  });

  it('historico recusa janela longa demais para a resolução', async () => {
    const r = (await client.callTool({
      name: 'historico',
      arguments: { tag: TAG.tag, minutos: 60 * 24 * 10, resolucao: 'raw' },
    })) as CallToolResult;
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain('período longo demais');
  });

  it('tag desconhecida vira erro da ferramenta, não falha do servidor', async () => {
    const r = (await client.callTool({
      name: 'diagnosticar_tag',
      arguments: { tag: 'XYZ' },
    })) as CallToolResult;
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain('não cadastrada');
  });

  it('diagnosticar_tag consolida limites, alarmes e fonte', async () => {
    const r = parse(
      await client.callTool({ name: 'diagnosticar_tag', arguments: { tag: TAG.tag } }),
    );
    expect(r.status).toBe('atencao');
    expect(r.achados.map((f: { codigo: string }) => f.codigo)).toEqual([
      'ACIMA_H',
      'ALARME_NAO_RECONHECIDO',
    ]);
    expect(r.alarmesAbertos).toHaveLength(1);
    expect(r.fonte.name).toBe('sim');
    expect(deps.history).toHaveBeenCalledWith(TAG.tag, expect.objectContaining({ bucket: 'raw' }));
  });
});

describe('McpController (HTTP)', () => {
  const SECRET = 'x'.repeat(40);
  let app: INestApplication;
  let url: string;
  let auth: AuthService;

  async function start(env: { enabled?: boolean; auth?: boolean }) {
    const values: Record<string, unknown> = {
      MCP_ENABLED: env.enabled ?? true,
      ALLOWED_ORIGINS: [],
      AUTH_ENABLED: env.auth ?? false,
      AUTH_SECRET: SECRET,
    };
    const deps = fakeDeps();
    const moduleRef = await Test.createTestingModule({
      controllers: [McpController],
      providers: [
        AuthService,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        {
          provide: UsersService,
          useValue: {
            activeRole: (u: string) => (u === 'leitor' ? 'viewer' : null),
            tokenStamp: (u: string) => (u === 'leitor' ? 'v1' : null),
          },
        },
        { provide: ConfigService, useValue: { get: (k: string) => values[k] } },
        { provide: TagsService, useValue: deps.tags },
        { provide: MeasurementsService, useValue: deps.measurements },
        { provide: AlarmsService, useValue: deps.alarms },
        { provide: IngestionService, useValue: deps.ingestion },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    await app.listen(0);
    url = (await app.getUrl()).replace('[::1]', 'localhost') + '/api/mcp';
    auth = moduleRef.get(AuthService);
  }

  afterEach(() => app?.close());

  async function connect(headers: Record<string, string> = {}) {
    const client = new Client({ name: 'teste', version: '0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }),
    );
    return client;
  }

  it('um cliente MCP de verdade lista e chama ferramentas pelo HTTP', async () => {
    await start({});
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(7);
    const r = parse(await client.callTool({ name: 'alarmes_ativos', arguments: {} }));
    expect(r[0]).toMatchObject({ tag: TAG.tag, state: 'ACTIVE_UNACKED' });
    await client.close();
  });

  it('desligado (MCP_ENABLED=false): 404', async () => {
    await start({ enabled: false });
    const res = await fetch(url, { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('recusa Origin de outro site (403) e GET (405)', async () => {
    await start({});
    const foreign = await fetch(url, {
      method: 'POST',
      headers: { origin: 'https://malicioso.example', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(foreign.status).toBe(403);
    const get = await fetch(url);
    expect(get.status).toBe(405);
  });

  it('com login ligado exige Bearer; o perfil viewer basta', async () => {
    await start({ auth: true });
    await expect(connect()).rejects.toThrow();
    const token = auth.sign('leitor', Date.now() + 60_000);
    const client = await connect({ authorization: `Bearer ${token}` });
    expect((await client.listTools()).tools).toHaveLength(7);
    await client.close();
  });
});
