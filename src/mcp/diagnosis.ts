/**
 * Regras de diagnóstico de uma tag em funções puras (recebem `now`), para
 * serem testadas sem banco nem relógio. Usadas pela ferramenta MCP
 * `diagnosticar_tag`: transformam o estado da tag (cadastro, última amostra,
 * alarmes, fonte e tendência) em achados legíveis para o assistente.
 *
 * O diagnóstico só descreve o que os dados mostram: não sugere nem executa
 * nenhuma ação no processo.
 */
import { QUALITY_GOOD, QUALITY_UNCERTAIN } from '../ingestion/sample';
import { HistoryPoint } from '../measurements/measurements.service';

export type QualityLabel = 'Good' | 'Uncertain' | 'Bad';

/** Byte de qualidade (estilo OPC DA) em texto: 192+ Good, 64–191 Uncertain, <64 Bad. */
export function qualityLabel(quality: number): QualityLabel {
  if (quality >= QUALITY_GOOD) return 'Good';
  if (quality >= QUALITY_UNCERTAIN) return 'Uncertain';
  return 'Bad';
}

/**
 * Reduz uma série a no máximo `max` pontos, juntando pontos vizinhos (média
 * ponderada pela contagem, mínimo e máximo do grupo). Protege o contexto do
 * modelo de linguagem: milhares de pontos custam caro e não ajudam a resposta.
 */
export function compactSeries(points: HistoryPoint[], max: number): HistoryPoint[] {
  if (max < 1) throw new Error('max deve ser positivo');
  if (points.length <= max) return points;
  const size = Math.ceil(points.length / max);
  const out: HistoryPoint[] = [];
  for (let i = 0; i < points.length; i += size) {
    const group = points.slice(i, i + size);
    const count = group.reduce((s, p) => s + p.count, 0);
    out.push({
      time: group[0].time,
      avg: group.reduce((s, p) => s + p.avg * p.count, 0) / count,
      min: Math.min(...group.map((p) => p.min)),
      max: Math.max(...group.map((p) => p.max)),
      count,
    });
  }
  return out;
}

export interface SeriesSummary {
  /** Amostras representadas (soma das contagens dos pontos). */
  samples: number;
  min: number;
  max: number;
  avg: number;
  first: number;
  last: number;
  /** Inclinação da reta de tendência (mínimos quadrados), na unidade da tag por minuto. */
  trendPerMin: number;
  /** Minutos entre o primeiro e o último ponto. */
  spanMin: number;
}

/** Resumo estatístico de uma série; null se não houver pontos. */
export function summarize(points: HistoryPoint[]): SeriesSummary | null {
  if (points.length === 0) return null;
  const samples = points.reduce((s, p) => s + p.count, 0);
  const avg = points.reduce((s, p) => s + p.avg * p.count, 0) / samples;
  return {
    samples,
    min: Math.min(...points.map((p) => p.min)),
    max: Math.max(...points.map((p) => p.max)),
    avg,
    first: points[0].avg,
    last: points[points.length - 1].avg,
    trendPerMin: slopePerMinute(points),
    spanMin:
      (new Date(points[points.length - 1].time).getTime() - new Date(points[0].time).getTime()) /
      60_000,
  };
}

function slopePerMinute(points: HistoryPoint[]): number {
  if (points.length < 2) return 0;
  const t0 = new Date(points[0].time).getTime();
  const xs = points.map((p) => (new Date(p.time).getTime() - t0) / 60_000);
  const ys = points.map((p) => p.avg);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return den === 0 ? 0 : num / den;
}

export type Severity = 'info' | 'atencao' | 'critico';
const SEVERITY_ORDER: Severity[] = ['info', 'atencao', 'critico'];

export interface Finding {
  severidade: Severity;
  /** Identificador estável do achado, para o cliente tratar sem ler o texto. */
  codigo: string;
  mensagem: string;
}

/** O que o diagnóstico precisa saber da tag (campos do cadastro). */
export interface DiagnosisTag {
  tag: string;
  unit: string | null;
  enabled: boolean;
  engMin: number | null;
  engMax: number | null;
  alarmLL: number | null;
  alarmL: number | null;
  alarmH: number | null;
  alarmHH: number | null;
}

export interface DiagnosisInput {
  tag: DiagnosisTag;
  latest: { time: Date; value: number; quality: number } | null;
  /** Alarmes abertos desta tag. */
  openAlarms: { level: string; clearedAt: Date | null; ackedAt: Date | null }[];
  /** Estado da fonte da tag; undefined se a fonte não estiver registrada. */
  source?: { name: string; connected?: boolean; startError: string | null };
  /** Resumo da janela recente; null sem dados. */
  series: SeriesSummary | null;
  now: Date;
  /** A partir de quanto tempo sem amostra o dado é considerado velho. */
  staleAfterMs: number;
  /** Horizonte da projeção de tendência até um limite de alarme. */
  trendHorizonMin: number;
}

export interface Diagnosis {
  /** Pior severidade entre os achados. */
  status: Severity;
  achados: Finding[];
}

/** Amostras mínimas na janela para chamar um valor constante de congelado. */
const FROZEN_MIN_SAMPLES = 10;
/**
 * Dados mínimos, em minutos, para projetar a tendência. Com menos, a reta
 * pega só um trecho de uma oscilação normal e acusa limites que não virão.
 */
export const TREND_MIN_SPAN_MIN = 5;

export function diagnose(input: DiagnosisInput): Diagnosis {
  const { tag, latest, now } = input;
  const unit = tag.unit ? ` ${tag.unit}` : '';
  const fmt = (v: number) => `${round(v)}${unit}`;
  const out: Finding[] = [];
  const add = (severidade: Severity, codigo: string, mensagem: string) =>
    out.push({ severidade, codigo, mensagem });

  if (!tag.enabled) add('info', 'TAG_DESABILITADA', 'A tag está desabilitada no cadastro.');

  if (input.source === undefined) {
    add('atencao', 'FONTE_NAO_REGISTRADA', 'A fonte de aquisição da tag não está ativa na API.');
  } else if (input.source.startError) {
    add(
      'critico',
      'FONTE_COM_ERRO',
      `A fonte ${input.source.name} falhou ao iniciar: ${input.source.startError}`,
    );
  } else if (input.source.connected === false) {
    add(
      'critico',
      'FONTE_DESCONECTADA',
      `A fonte ${input.source.name} está desconectada do equipamento ou broker.`,
    );
  }

  if (!latest) {
    add('critico', 'SEM_DADOS', 'Não há nenhuma amostra gravada desta tag.');
    return result(out);
  }

  const ageMs = now.getTime() - new Date(latest.time).getTime();
  if (ageMs > input.staleAfterMs) {
    add(
      'atencao',
      'DADO_ANTIGO',
      `A última amostra tem ${Math.round(ageMs / 1000)} s: o valor pode não refletir o processo.`,
    );
  }

  const q = qualityLabel(latest.quality);
  if (q === 'Bad') {
    add(
      'critico',
      'QUALIDADE_RUIM',
      'A qualidade da última amostra é Bad: o valor não é confiável e os alarmes não a avaliam.',
    );
  } else if (q === 'Uncertain') {
    add('atencao', 'QUALIDADE_INCERTA', 'A qualidade da última amostra é Uncertain.');
  }

  const v = latest.value;
  if ((tag.engMin !== null && v < tag.engMin) || (tag.engMax !== null && v > tag.engMax)) {
    add(
      'atencao',
      'FORA_DA_FAIXA',
      `O valor ${fmt(v)} está fora da faixa do instrumento ` +
        `(${tag.engMin ?? '−∞'} a ${tag.engMax ?? '+∞'}): possível falha ou erro de calibração.`,
    );
  }

  if (tag.alarmHH !== null && v >= tag.alarmHH) {
    add(
      'critico',
      'ACIMA_HH',
      `O valor ${fmt(v)} está no limite muito alto (HH = ${fmt(tag.alarmHH)}).`,
    );
  } else if (tag.alarmH !== null && v >= tag.alarmH) {
    add(
      'atencao',
      'ACIMA_H',
      `O valor ${fmt(v)} está acima do limite alto (H = ${fmt(tag.alarmH)}).`,
    );
  }
  if (tag.alarmLL !== null && v <= tag.alarmLL) {
    add(
      'critico',
      'ABAIXO_LL',
      `O valor ${fmt(v)} está no limite muito baixo (LL = ${fmt(tag.alarmLL)}).`,
    );
  } else if (tag.alarmL !== null && v <= tag.alarmL) {
    add(
      'atencao',
      'ABAIXO_L',
      `O valor ${fmt(v)} está abaixo do limite baixo (L = ${fmt(tag.alarmL)}).`,
    );
  }

  const unacked = input.openAlarms.filter((a) => !a.ackedAt);
  if (unacked.length > 0) {
    add(
      'atencao',
      'ALARME_NAO_RECONHECIDO',
      `${unacked.length} alarme(s) desta tag aguardam reconhecimento do operador ` +
        `(${unacked.map((a) => a.level).join(', ')}).`,
    );
  }

  const s = input.series;
  if (s) {
    if (s.samples >= FROZEN_MIN_SAMPLES && s.min === s.max && q === 'Good') {
      add(
        'atencao',
        'VALOR_CONGELADO',
        `As ${s.samples} amostras recentes têm exatamente o mesmo valor: ` +
          'o instrumento ou a comunicação pode estar travado.',
      );
    }
    const projected =
      s.spanMin >= TREND_MIN_SPAN_MIN ? projectToLimit(v, s.trendPerMin, tag) : null;
    if (projected && projected.minutes <= input.trendHorizonMin) {
      add(
        'atencao',
        projected.rising ? 'TENDENCIA_ALTA' : 'TENDENCIA_BAIXA',
        `No ritmo atual (${round(s.trendPerMin)}${unit}/min), o valor atinge o limite ` +
          `${projected.level} (${fmt(projected.limit)}) em cerca de ${Math.ceil(projected.minutes)} min.`,
      );
    }
  }

  if (out.length === 0) {
    add('info', 'NORMAL', `Valor ${fmt(v)} dentro dos limites, com qualidade Good e dado recente.`);
  }
  return result(out);
}

/**
 * Minutos até cruzar o primeiro limite no sentido da tendência (H, ou HH sem H,
 * subindo; L, ou LL sem L, descendo), se o valor ainda não passou dele.
 */
function projectToLimit(
  value: number,
  slope: number,
  tag: DiagnosisTag,
): { level: string; limit: number; minutes: number; rising: boolean } | null {
  if (slope > 0) {
    const [level, limit]: [string, number | null] =
      tag.alarmH !== null ? ['H', tag.alarmH] : ['HH', tag.alarmHH];
    if (limit !== null && value < limit) {
      return { level, limit, minutes: (limit - value) / slope, rising: true };
    }
  } else if (slope < 0) {
    const [level, limit]: [string, number | null] =
      tag.alarmL !== null ? ['L', tag.alarmL] : ['LL', tag.alarmLL];
    if (limit !== null && value > limit) {
      return { level, limit, minutes: (value - limit) / -slope, rising: false };
    }
  }
  return null;
}

function result(achados: Finding[]): Diagnosis {
  const status = achados.reduce<Severity>(
    (worst, f) =>
      SEVERITY_ORDER.indexOf(f.severidade) > SEVERITY_ORDER.indexOf(worst) ? f.severidade : worst,
    'info',
  );
  return { status, achados };
}

/** Arredonda para 4 algarismos significativos (texto legível, sem 21.499999999). */
export function round(v: number): number {
  return Number.isFinite(v) ? Number(v.toPrecision(4)) : v;
}
