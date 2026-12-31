import { getClienteConfig, getFeatureFlags } from "./config.js";
import { alertasEstaoPausados, decomporBrasilia } from "./followup-relogio.js";
import { avaliarElegibilidadeContato, extrairNomeBaseOportunidade, formatarDataHoraCurtaBrasilia } from "./movimentacao.js";
import { parseStartTimeBrasilia } from "./servico-realizado.js";

function parseMinutos(hhmm, padrao) {
  const m = String(hhmm || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return padrao;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function obterDataReferenciaBrasilia(agoraMs = Date.now()) {
  const p = decomporBrasilia(agoraMs);
  return `${p.ano}-${String(p.mes).padStart(2, "0")}-${String(p.dia).padStart(2, "0")}`;
}

export function estaNoHorarioRelatorioDiario(agoraMs = Date.now(), config = getClienteConfig()) {
  const p = decomporBrasilia(agoraMs);
  // Apenas segunda (1) a sexta (5)
  if (p.diaSemana === 0 || p.diaSemana === 6) return false;
  const cfg = config?.followup?.relatorioDiario || {};
  const inicioMin = parseMinutos(cfg.horarioInicio || "17:00", 17 * 60);
  const fimMin = parseMinutos(cfg.horarioFim || "18:30", 18 * 60 + 30);
  return p.minutosDoDia >= inicioMin && p.minutosDoDia <= fimMin;
}

function nomeResponsavelCurto(assignedTo, config) {
  if (!assignedTo) return "Sem dono";
  for (const [, info] of Object.entries(config?.ghl?.atendentes || {})) {
    if (info?.userId === assignedTo) {
      return String(info.nome || "").split(" ")[0] || "Equipe";
    }
  }
  return "Equipe";
}

function formatarReaisCurto(valor) {
  const n = Number(valor);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n.toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
}

export function telefoneVisita(telefone) {
  const numero = String(telefone || "").replace(/[\s()+-]/g, "");
  const partes = numero.match(/^55([1-9]\d)(9\d{4}|[2-5]\d{3})(\d{4})$/);
  if (!partes) return "Telefone a confirmar";
  return `(${partes[1]}) ${partes[2]}-${partes[3]}`;
}

function formatarAtrasoCurto(horas) {
  const h = Math.max(1, Math.round(Number(horas) || 0));
  if (h < 24) return `há ${h}h`;
  const d = Math.floor(h / 24);
  return d === 1 ? "há 1 dia" : `há ${d} dias`;
}

export function montarMensagemRelatorioDiario({
  dataLabel,
  visitasVencidas = [],
  servicosSemBaixa = [],
  revisaoHumana = [],
}) {
  const linhas = [
    `*RESUMO DO DIA — PENDÊNCIAS NO CRM (${dataLabel})*`,
    "",
  ];

  if (visitasVencidas.length > 0) {
    linhas.push(`*📅 Visitas já vencidas (${visitasVencidas.length})*`);
    linhas.push("_Confirmar se a visita foi feita, se já enviaram o orçamento ou se foi reagendada:_");
    for (const item of visitasVencidas) {
      const detalhe = item.dataAgenda ? `visita ${item.dataAgenda}` : formatarAtrasoCurto(item.horasAtraso);
      linhas.push(`• *${item.nome}* (${item.dono}) — ${detalhe}`);
      linhas.push(`  📱 ${telefoneVisita(item.telefone)}`);
    }
    linhas.push("");
  }

  if (servicosSemBaixa.length > 0) {
    linhas.push(`*🥇 Serviços Realizados aguardando baixa (${servicosSemBaixa.length})*`);
    linhas.push("_Conferir o serviço e registrar Ganho manualmente no CRM._");
    for (const item of servicosSemBaixa) {
      const val = formatarReaisCurto(item.valor);
      const valTxt = val ? ` — ${val}` : "";
      linhas.push(`• *${item.nome}* (${item.dono})${valTxt} — ${formatarAtrasoCurto(item.horasAtraso)}`);
    }
    linhas.push("");
  }

  if (revisaoHumana.length > 0) {
    linhas.push(`*🔍 Revisão Humana pendente (${revisaoHumana.length})*`);
    for (const item of revisaoHumana) {
      linhas.push(`• *${item.nome}* (${item.dono}) — ${formatarAtrasoCurto(item.horasAtraso)}`);
    }
    linhas.push("");
  }

  linhas.push("Por favor, respondam aqui no grupo ou atualizem os cards no CRM antes de encerrar o expediente. ✅");
  return linhas.join("\n").trim();
}

export async function executarRelatorioDiarioGrupo({
  ghl,
  repo,
  config = getClienteConfig(),
  flags = getFeatureFlags(),
  dryRun = false,
  ignorarJanelaComercial = false,
  agoraMs = Date.now(),
} = {}) {
  const cfg = config?.followup?.relatorioDiario || {};
  const dataRef = obterDataReferenciaBrasilia(agoraMs);
  const resumo = {
    ok: true,
    executada: true,
    ativa: cfg.ativa !== false,
    dryRun,
    dataRef,
    enviado: false,
    motivo: null,
    visitasVencidas: 0,
    servicosSemBaixa: 0,
    revisaoHumana: 0,
    previewMensagem: null,
  };

  if (cfg.ativa === false) {
    resumo.motivo = "desativado_config";
    return resumo;
  }

  const grupoContactId = config?.ghl?.grupoAvisos?.contactId;
  if (!grupoContactId) {
    resumo.motivo = "grupo_nao_configurado";
    return resumo;
  }

  if (alertasEstaoPausados(agoraMs, config) && !ignorarJanelaComercial) {
    resumo.motivo = "alertas_pausados_recesso";
    return resumo;
  }

  if (!estaNoHorarioRelatorioDiario(agoraMs, config) && !ignorarJanelaComercial) {
    resumo.motivo = "fora_horario_relatorio";
    return resumo;
  }

  if (!dryRun && repo?.jaEnviouRelatorioDiario) {
    const jaFoi = await repo.jaEnviouRelatorioDiario(ghl.locationId, dataRef);
    if (jaFoi) {
      resumo.motivo = "ja_enviado_hoje";
      return resumo;
    }
  }

  const etapas = config.ghl.etapas;
  const calId = config.ghl.calendarios?.servicoAgendado?.calendarId || null;
  const horasVisitaVencida = Math.max(1, Number(cfg.horasAposVisita || 4));
  const horasRealizadoSemBaixa = Math.max(1, Number(cfg.horasEmServicoRealizado || 24));
  const maxItensPorBloco = Math.max(3, Math.min(20, Number(cfg.maxItensPorBloco || 12)));

  const [oppsVisita, oppsRealizado, oppsRevisao] = await Promise.all([
    etapas.visitaAgendada
      ? ghl.getOpportunitiesByStage(config.ghl.pipelineId, etapas.visitaAgendada).catch(() => [])
      : [],
    etapas.servicoRealizado
      ? ghl.getOpportunitiesByStage(config.ghl.pipelineId, etapas.servicoRealizado).catch(() => [])
      : [],
    etapas.revisaoHumana
      ? ghl.getOpportunitiesByStage(config.ghl.pipelineId, etapas.revisaoHumana).catch(() => [])
      : [],
  ]);

  const visitasVencidas = [];
  for (const opp of (oppsVisita || []).filter((o) => String(o.status || "open").toLowerCase() === "open")) {
    const eleg = avaliarElegibilidadeContato(opp.contact || { tags: opp.contact?.tags || [] }, config);
    if (!eleg.elegivel) continue;

    const cid = opp.contactId || opp.contact?.id;
    let startMs = NaN;
    let dataAgenda = null;

    if (cid) {
      const eventos = await ghl.getContactAppointments(cid).catch(() => []);
      const ativos = (eventos || [])
        .filter((ev) => {
          const st = String(ev.appointmentStatus || ev.status || "").toLowerCase();
          return (!calId || !ev.calendarId || ev.calendarId === calId) && st !== "cancelled" && st !== "deleted";
        })
        .sort((a, b) => parseStartTimeBrasilia(a.startTime) - parseStartTimeBrasilia(b.startTime));
      const ultimo = ativos[ativos.length - 1];
      if (ultimo?.startTime) {
        startMs = parseStartTimeBrasilia(ultimo.startTime);
        if (Number.isFinite(startMs)) {
          dataAgenda = formatarDataHoraCurtaBrasilia(new Date(startMs).toISOString());
        }
      }
    }

    const refMs = Number.isFinite(startMs)
      ? startMs
      : Date.parse(opp.lastStageChangeAt || opp.updatedAt || opp.createdAt || 0);
    const horasPassadas = Number.isFinite(refMs) ? (agoraMs - refMs) / (60 * 60 * 1000) : 0;
    const limiteHoras = Number.isFinite(startMs) ? horasVisitaVencida : 48;

    if (horasPassadas >= limiteHoras) {
      visitasVencidas.push({
        telefone: opp.contact?.phone,
        nome: extrairNomeBaseOportunidade(opp.name) || opp.name || "Cliente",
        dono: nomeResponsavelCurto(opp.assignedTo, config),
        dataAgenda,
        horasAtraso: horasPassadas,
      });
    }
  }

  const servicosSemBaixa = [];
  for (const opp of (oppsRealizado || []).filter((o) => String(o.status || "open").toLowerCase() === "open")) {
    const eleg = avaliarElegibilidadeContato(opp.contact || { tags: opp.contact?.tags || [] }, config);
    if (!eleg.elegivel) continue;

    const refMs = Date.parse(opp.lastStageChangeAt || opp.updatedAt || opp.createdAt || 0);
    const horasPassadas = Number.isFinite(refMs) ? (agoraMs - refMs) / (60 * 60 * 1000) : 0;
    if (horasPassadas >= horasRealizadoSemBaixa) {
      servicosSemBaixa.push({
        nome: extrairNomeBaseOportunidade(opp.name) || opp.name || "Cliente",
        dono: nomeResponsavelCurto(opp.assignedTo, config),
        valor: Number(opp.monetaryValue || 0) || null,
        horasAtraso: horasPassadas,
      });
    }
  }

  const revisaoHumana = [];
  for (const opp of (oppsRevisao || []).filter((o) => String(o.status || "open").toLowerCase() === "open")) {
    const eleg = avaliarElegibilidadeContato(opp.contact || { tags: opp.contact?.tags || [] }, config);
    if (!eleg.elegivel) continue;

    const refMs = Date.parse(opp.lastStageChangeAt || opp.updatedAt || opp.createdAt || 0);
    const horasPassadas = Number.isFinite(refMs) ? Math.max(1, (agoraMs - refMs) / (60 * 60 * 1000)) : 1;
    revisaoHumana.push({
      nome: extrairNomeBaseOportunidade(opp.name) || opp.name || "Cliente",
      dono: nomeResponsavelCurto(opp.assignedTo, config),
      horasAtraso: horasPassadas,
    });
  }

  visitasVencidas.sort((a, b) => b.horasAtraso - a.horasAtraso);
  servicosSemBaixa.sort((a, b) => b.horasAtraso - a.horasAtraso);
  revisaoHumana.sort((a, b) => b.horasAtraso - a.horasAtraso);

  resumo.visitasVencidas = visitasVencidas.length;
  resumo.servicosSemBaixa = servicosSemBaixa.length;
  resumo.revisaoHumana = revisaoHumana.length;

  const totalPendencias = visitasVencidas.length + servicosSemBaixa.length + revisaoHumana.length;
  if (totalPendencias === 0) {
    resumo.motivo = "sem_pendencias";
    return resumo;
  }

  const [, mes, dia] = dataRef.split("-");
  const mensagem = montarMensagemRelatorioDiario({
    dataLabel: `${dia}/${mes}`,
    visitasVencidas: visitasVencidas.slice(0, maxItensPorBloco),
    servicosSemBaixa: servicosSemBaixa.slice(0, maxItensPorBloco),
    revisaoHumana: revisaoHumana.slice(0, maxItensPorBloco),
  });
  resumo.previewMensagem = mensagem;

  const podeEnviar = !dryRun && Boolean(flags?.followupAtivo);
  if (!podeEnviar) {
    resumo.motivo = "dry_run";
    return resumo;
  }

  const resp = await ghl.sendMessage({
    contactId: grupoContactId,
    message: mensagem,
    type: "SMS",
  });
  const msgId = String(resp?.messageId || resp?.id || "");

  if (repo?.registrarRelatorioDiario) {
    await repo.registrarRelatorioDiario({
      locationId: ghl.locationId,
      dataReferencia: dataRef,
      totalPendencias,
      ghlMessageId: msgId || null,
    });
  }

  resumo.enviado = true;
  resumo.motivo = "enviado";
  return resumo;
}
