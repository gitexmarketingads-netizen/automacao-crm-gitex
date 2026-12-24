import { getClienteConfig } from "./config.js";

const OFFSET_SP_MS = -3 * 60 * 60 * 1000; // America/Sao_Paulo (UTC-3 fixo no Brasil)
const MS_POR_MINUTO = 60 * 1000;

function parseHoraMinuto(str, padraoMinutos) {
  if (!str || typeof str !== "string") return padraoMinutos;
  const m = str.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return padraoMinutos;
  return Number(m[1]) * 60 + Number(m[2]);
}

function obterJanelaDia(diaSemana0a6, config = getClienteConfig()) {
  const j = config?.followup?.janelaComercial || {};
  if (diaSemana0a6 === 0) {
    if (!j.domingo) return null;
    return {
      inicioMin: parseHoraMinuto(j.domingo.inicio, 8 * 60),
      fimMin: parseHoraMinuto(j.domingo.fim, 12 * 60),
    };
  }
  if (diaSemana0a6 === 6) {
    if (j.sabado === null) return null;
    return {
      inicioMin: parseHoraMinuto(j.sabado?.inicio, 8 * 60),
      fimMin: parseHoraMinuto(j.sabado?.fim, 12 * 60),
    };
  }
  return {
    inicioMin: parseHoraMinuto(j.segundaASexta?.inicio, 8 * 60),
    fimMin: parseHoraMinuto(j.segundaASexta?.fim, 18 * 60),
  };
}

/**
 * Converte timestamp UTC para componentes no fuso de Brasília (UTC-3).
 */
export function decomporBrasilia(ms) {
  const d = new Date(ms + OFFSET_SP_MS);
  return {
    ano: d.getUTCFullYear(),
    mes: d.getUTCMonth() + 1,
    dia: d.getUTCDate(),
    diaSemana: d.getUTCDay(), // 0 = dom, 6 = sáb
    hora: d.getUTCHours(),
    minuto: d.getUTCMinutes(),
    minutosDoDia: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

export function montarTimestampBrasilia(ano, mes, dia, hora = 9, minuto = 0) {
  return Date.UTC(ano, mes - 1, dia, hora, minuto, 0, 0) - OFFSET_SP_MS;
}

export function estaDentroJanelaComercial(dateOrMs = Date.now(), config = getClienteConfig()) {
  const ms = typeof dateOrMs === "number" ? dateOrMs : dateOrMs.getTime();
  const p = decomporBrasilia(ms);
  const janela = obterJanelaDia(p.diaSemana, config);
  if (!janela) return false;
  return p.minutosDoDia >= janela.inicioMin && p.minutosDoDia < janela.fimMin;
}

/**
 * Retorna true se os alertas no grupo estiverem pausados por data (ex.: recesso até "2027-01-03").
 * Pausa inclusive no dia configurado e retoma automaticamente no dia seguinte.
 */
export function alertasEstaoPausados(dateOrMs = Date.now(), config = getClienteConfig()) {
  const pausadoAte = String(config?.followup?.alertasPausadosAte || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pausadoAte)) return false;
  const ms = typeof dateOrMs === "number" ? dateOrMs : dateOrMs.getTime();
  const p = decomporBrasilia(ms);
  const hojeStr = `${p.ano}-${String(p.mes).padStart(2, "0")}-${String(p.dia).padStart(2, "0")}`;
  return hojeStr <= pausadoAte;
}

/**
 * Calcula exatamente quantas horas úteis comerciais se passaram entre inicioMs e fimMs.
 * O relógio congela fora do expediente (noites, sábado após 12h e domingo).
 */
export function calcularHorasUteisEntre(inicioMs, fimMs, config = getClienteConfig()) {
  if (!Number.isFinite(inicioMs) || !Number.isFinite(fimMs) || fimMs <= inicioMs) {
    return 0;
  }

  let minutosUteis = 0;
  let cursor = inicioMs;
  const maxIteracoes = 400; // segurança contra loop infinito (> 1 ano)
  let iter = 0;

  while (cursor < fimMs && iter < maxIteracoes) {
    iter++;
    const p = decomporBrasilia(cursor);
    const janela = obterJanelaDia(p.diaSemana, config);

    const inicioProximoDiaMs = montarTimestampBrasilia(p.ano, p.mes, p.dia + 1, 0, 0);

    if (janela) {
      const inicioJanelaMs =
        montarTimestampBrasilia(p.ano, p.mes, p.dia, 0, 0) + janela.inicioMin * MS_POR_MINUTO;
      const fimJanelaMs =
        montarTimestampBrasilia(p.ano, p.mes, p.dia, 0, 0) + janela.fimMin * MS_POR_MINUTO;

      const segInicio = Math.max(cursor, inicioJanelaMs);
      const segFim = Math.min(fimMs, fimJanelaMs);
      if (segFim > segInicio) {
        minutosUteis += (segFim - segInicio) / MS_POR_MINUTO;
      }
    }

    cursor = inicioProximoDiaMs;
  }

  return Math.round((minutosUteis / 60) * 100) / 100;
}

/**
 * Converte uma data YYYY-MM-DD (ex.: "2026-12-20") para um timestamp ISO dentro da janela comercial.
 * Se cair em domingo (ou dia sem expediente), avança para o próximo dia útil às 08:30.
 */
export function ajustarDataParaJanelaComercial(
  dataYYYYMMDD,
  horaPreferida = 9,
  config = getClienteConfig()
) {
  if (!dataYYYYMMDD || !/^\d{4}-\d{2}-\d{2}$/.test(String(dataYYYYMMDD).trim())) {
    return null;
  }
  const [ano, mes, dia] = String(dataYYYYMMDD).trim().split("-").map(Number);

  for (let offsetDia = 0; offsetDia <= 7; offsetDia++) {
    const baseMs = montarTimestampBrasilia(ano, mes, dia + offsetDia, horaPreferida, 0);
    const p = decomporBrasilia(baseMs);
    const janela = obterJanelaDia(p.diaSemana, config);
    if (!janela) continue;

    // Se teve que avançar (ex: domingo -> segunda), agenda para 08:30 (ou inicio + 30 min)
    const minAlvo =
      offsetDia > 0
        ? Math.min(janela.inicioMin + 30, janela.fimMin - 30)
        : Math.max(janela.inicioMin, Math.min(horaPreferida * 60, janela.fimMin - 30));

    const horaFinal = Math.floor(minAlvo / 60);
    const minFinal = minAlvo % 60;
    const finalMs = montarTimestampBrasilia(p.ano, p.mes, p.dia, horaFinal, minFinal);
    return new Date(finalMs).toISOString();
  }

  return null;
}
