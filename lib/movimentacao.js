import crypto from "node:crypto";
import { getClienteConfig, getFeatureFlags } from "./config.js";
import { normalizarNomeCliente, nomePerfilPareceEstranho } from "./privacidade.js";

export function normalizarTags(tags) {
  const lista = Array.isArray(tags) ? tags : String(tags || "").split(",");
  return lista.map((t) => String(t).trim().toLocaleLowerCase("pt-BR")).filter(Boolean);
}

export function avaliarElegibilidadeContato(contact, config = getClienteConfig()) {
  const tags = normalizarTags(contact?.tags);
  const elegiveis = config.ghl.tagsElegiveis.map((t) => t.toLocaleLowerCase("pt-BR"));
  const exclusoes = (config.ghl.tagsExclusao || []).map((t) => t.toLocaleLowerCase("pt-BR"));

  if (tags.some((t) => exclusoes.includes(t))) {
    return { elegivel: false, motivo: "tag_exclusao" };
  }
  if (!tags.some((t) => elegiveis.includes(t))) {
    return { elegivel: false, motivo: "sem_tag_elegivel" };
  }
  return { elegivel: true, motivo: "ok" };
}

export function selecionarOportunidadeAlvo(oportunidades, config = getClienteConfig()) {
  const doFunil = (oportunidades || []).filter(
    (o) => o.pipelineId === config.ghl.pipelineId
  );
  if (!doFunil.length) {
    return { oportunidade: null, motivo: "sem_oportunidade_no_funil" };
  }

  // Prioriza oportunidade aberta mais recente
  const abertas = doFunil
    .filter((o) => o.status === "open")
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

  if (!abertas.length) {
    return { oportunidade: null, motivo: "oportunidade_fechada_protegida" };
  }

  const opp = abertas[0];
  if ((config.ghl.etapasProtegidas || []).includes(opp.pipelineStageId)) {
    return { oportunidade: opp, protegida: true, motivo: "etapa_protegida_perdido" };
  }

  return { oportunidade: opp, protegida: false, motivo: "ok" };
}

export function detectarPrimeiroAtendentePorMensagens(mensagens, config = getClienteConfig()) {
  const atendentes = config.ghl.atendentes || {};
  const mapaUserIds = new Map();
  for (const [chave, info] of Object.entries(atendentes)) {
    if (info?.userId) mapaUserIds.set(info.userId, { chave, userId: info.userId });
  }

  let primeiroRodrigo = null;

  // 1. Prioriza userId de Dayane/Kauany (comercial); guarda Rodrigo apenas como último recurso
  for (const m of mensagens || []) {
    if (m.direction !== "outbound") continue;
    if (String(m.messageType || m.type || "").startsWith("TYPE_ACTIVITY_")) continue;
    if (m.userId && mapaUserIds.has(m.userId)) {
      const encontrado = mapaUserIds.get(m.userId);
      if (encontrado.chave !== "rodrigo") return encontrado;
      if (!primeiroRodrigo) primeiroRodrigo = encontrado;
    }
  }

  // 2. Fallback por assinatura/saudação no texto (WhatsApp Web sem userId) priorizando Dayane/Kauany
  for (const m of mensagens || []) {
    if (m.direction !== "outbound") continue;
    const txt = String(m.body || "").toLocaleLowerCase("pt-BR");
    if (/\b(dayane|daiane)\b/.test(txt) && atendentes.dayane?.userId) {
      return { chave: "dayane", userId: atendentes.dayane.userId };
    }
    if (/\b(kauany|kauane|kauani)\b/.test(txt) && atendentes.kauany?.userId) {
      return { chave: "kauany", userId: atendentes.kauany.userId };
    }
  }

  return primeiroRodrigo;
}

function calcularEndTimeBrasilia(startTimeIso, duracaoMinutos = 60) {
  const startMs = Date.parse(startTimeIso);
  if (!Number.isFinite(startMs)) return null;
  const endMs = startMs + duracaoMinutos * 60 * 1000;
  // Formata no fuso -03:00 (America/Sao_Paulo, sem horário de verão)
  const local = new Date(endMs - 3 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}T${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}-03:00`;
}

const MESES_CURTOS_PT = [
  "Jan", "Fev", "Mar", "Abr", "Mai", "Jun",
  "Jul", "Ago", "Set", "Out", "Nov", "Dez",
];

export function formatarDataHoraCurtaBrasilia(isoStr) {
  if (!isoStr || typeof isoStr !== "string") return null;
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return null;
  const parts = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value || "";
  const day = get("day");
  const monthIdx = Number(get("month")) - 1;
  const mes = MESES_CURTOS_PT[monthIdx];
  const hour = get("hour");
  const minute = get("minute");
  if (!day || !mes || !hour || !minute) return null;
  return `${day}${mes} ${hour}:${minute}`;
}

export function extrairNomeBaseOportunidade(nome) {
  return String(nome || "")
    .replace(/\s*(?:-\s*)?\d{2}(?:\/\d{2}|\s*[A-Za-zÀ-ÿ]{3})\s*(?:-\s*)?\d{2}:\d{2}\s*$/u, "")
    .trim();
}

function parseStartTimeLocalBrasilia(startTime) {
  if (!startTime || typeof startTime !== "string") return NaN;
  const s = startTime.trim();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(s)) {
    return Date.parse(s.replace(" ", "T") + "-03:00");
  }
  return Date.parse(s);
}

export function montarPlanoDeAcoes({
  contact,
  oportunidade,
  decisao,
  mensagens = [],
  agendamentos = [],
  agoraMs = Date.now(),
  config = getClienteConfig(),
}) {
  let stageIdSugerido = config.ghl.etapas[decisao.etapa_sugerida] || null;
  const etapaAtual = oportunidade.pipelineStageId;

  if (decisao.etapa_sugerida === "servicoRealizado" && decisao.execucao_confirmada !== true) {
    stageIdSugerido = etapaAtual;
  }

  // Trava determinística: nunca mover para Serviço Realizado se existe agendamento futuro ativo no calendário
  if (decisao.etapa_sugerida === "servicoRealizado" && Array.isArray(agendamentos) && agendamentos.length > 0) {
    const calId = config.ghl.calendarios?.servicoAgendado?.calendarId || null;
    const temAgendamentoFuturo = agendamentos.some((ev) => {
      const st = String(ev?.appointmentStatus || ev?.status || "").toLowerCase();
      if (st === "cancelled" || st === "deleted") return false;
      if (calId && ev?.calendarId && ev.calendarId !== calId) return false;
      const startMs = parseStartTimeLocalBrasilia(ev?.startTime);
      return Number.isFinite(startMs) && startMs > agoraMs;
    });
    if (temAgendamentoFuturo) {
      stageIdSugerido = etapaAtual;
    }
  }

  const mudarEtapa = Boolean(stageIdSugerido && stageIdSugerido !== etapaAtual);

  // 1. Campos personalizados da oportunidade (nunca apagar com null)
  const customFieldsAtual = new Map();
  for (const cf of oportunidade.customFields || []) {
    const val = cf.fieldValueString ?? cf.fieldValue ?? cf.value;
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      customFieldsAtual.set(cf.id, val);
    }
  }

  const customFieldsPatch = [];
  const campos = config.camposComerciais;

  if (decisao.servico) {
    customFieldsPatch.push({ id: campos.servico.ghlFieldId, field_value: decisao.servico });
  }
  if (decisao.praga) {
    customFieldsPatch.push({ id: campos.praga.ghlFieldId, field_value: decisao.praga });
  }
  if (decisao.tipo_imovel) {
    customFieldsPatch.push({ id: campos.tipoImovel.ghlFieldId, field_value: decisao.tipo_imovel });
  }
  const cidadeParaOpp = decisao.cidade || (contact.city ? String(contact.city).trim() : null);
  if (cidadeParaOpp && campos.cidade?.ghlFieldId) {
    customFieldsPatch.push({ id: campos.cidade.ghlFieldId, field_value: cidadeParaOpp });
  }
  if (decisao.cliente_de_contrato) {
    customFieldsPatch.push({
      id: campos.clienteDeContrato.ghlFieldId,
      field_value: campos.clienteDeContrato.valorSim,
    });
  }
  if (decisao.motivo_perda && decisao.etapa_sugerida === "perdido") {
    customFieldsPatch.push({
      id: campos.motivoPerda.ghlFieldId,
      field_value: decisao.motivo_perda,
    });
  }

  // Limpa "Status IA: Follow-up Bia" automaticamente quando o card já avançou para etapas fora do follow-up
  const statusIaId = campos.statusIa?.ghlFieldId;
  const statusIaAtual = statusIaId ? String(customFieldsAtual.get(statusIaId) || "").trim() : "";
  const etapasSemFollowup = new Set([
    config.ghl.etapas.emAtendimento,
    config.ghl.etapas.elaborarOrcamento,
    config.ghl.etapas.conferirExecucao,
    config.ghl.etapas.visitaAgendada,
    config.ghl.etapas.servicoAgendado,
    config.ghl.etapas.revisaoHumana,
    config.ghl.etapas.servicoRealizado,
    config.ghl.etapas.perdido,
  ].filter(Boolean));
  const etapaEfetivaFinal = stageIdSugerido || etapaAtual;
  if (statusIaId && statusIaAtual === "Follow-up Bia" && etapasSemFollowup.has(etapaEfetivaFinal)) {
    customFieldsPatch.push({
      id: statusIaId,
      field_value: "",
    });
  }

  // 2. Proprietário (assignedTo) — preserva se já existir dono!
  // Prioridade 1: userId da primeira mensagem outbound humana no GHL (100% determinístico)
  // Prioridade 2: atendente identificada pela IA no texto (fallback WhatsApp Web)
  let assignedToSugerido = null;
  if (!oportunidade.assignedTo) {
    const porMensagem = detectarPrimeiroAtendentePorMensagens(mensagens, config);
    if (porMensagem?.userId) {
      assignedToSugerido = porMensagem.userId;
    } else if (decisao.atendente_responsavel) {
      const infoAtendente = config.ghl.atendentes[decisao.atendente_responsavel];
      if (infoAtendente?.userId) {
        assignedToSugerido = infoAtendente.userId;
      }
    }
  }

  // 3. Atualização de Contato (cidade + nome se perfil estranho ou incompleto + proprietário)
  const contactPatch = {};
  if (decisao.cidade && !contact.city) {
    contactPatch.city = decisao.cidade;
  }
  if (!contact.assignedTo && assignedToSugerido) {
    contactPatch.assignedTo = assignedToSugerido;
  }

  const nomeNorm = normalizarNomeCliente(
    decisao.primeiro_nome_sugerido,
    decisao.sobrenome_sugerido
  );
  let novoNomeOportunidade = null;
  if (nomeNorm && nomePerfilPareceEstranho(contact.firstName, contact.lastName)) {
    contactPatch.firstName = nomeNorm.firstName;
    if (nomeNorm.lastName) {
      contactPatch.lastName = nomeNorm.lastName;
    }
    novoNomeOportunidade = nomeNorm.lastName
      ? `${nomeNorm.firstName} ${nomeNorm.lastName}`
      : nomeNorm.firstName;
  } else if (nomePerfilPareceEstranho(extrairNomeBaseOportunidade(oportunidade.name), "")) {
    // Se a oportunidade nasceu com LID numérico (Stevo) mas o contato já recebeu o nome real, corrige o título da oportunidade
    const nomeContatoAtual = `${contact.firstName || ""} ${contact.lastName || ""}`.trim() || String(contact.name || "").trim();
    if (nomeContatoAtual && !nomePerfilPareceEstranho(nomeContatoAtual, "")) {
      novoNomeOportunidade = nomeContatoAtual;
    }
  }

  // Se houver data confirmada de serviço ou visita agendada, inclui " - DD/MM - HH:mm" no título do card (idempotente para remarcações)
  const ehEtapaAgendada =
    decisao.etapa_sugerida === "servicoAgendado" ||
    decisao.etapa_sugerida === "visitaAgendada";

  if (ehEtapaAgendada && decisao.data_servico_agendado) {
    const dataCurta = formatarDataHoraCurtaBrasilia(decisao.data_servico_agendado);
    if (dataCurta) {
      const baseAtual = extrairNomeBaseOportunidade(
        novoNomeOportunidade ||
          oportunidade.name ||
          `${contact.firstName || ""} ${contact.lastName || ""}`.trim() ||
          contact.name ||
          ""
      );
      if (baseAtual) {
        const tituloComData = `${baseAtual} ${dataCurta}`;
        if (tituloComData !== String(oportunidade.name || "").trim()) {
          novoNomeOportunidade = tituloComData;
        }
      }
    }
  }

  // 4. Patch da Oportunidade (separando campos comerciais vs. etapa)
  const oppCamposPatch = {};
  if (decisao.valor_orcado !== null && decisao.valor_orcado > 0) {
    oppCamposPatch.monetaryValue = decisao.valor_orcado;
  }
  if (customFieldsPatch.length) {
    oppCamposPatch.customFields = customFieldsPatch;
  }
  if (assignedToSugerido) {
    oppCamposPatch.assignedTo = assignedToSugerido;
  }
  if (novoNomeOportunidade) {
    oppCamposPatch.name = novoNomeOportunidade;
  }
  if (!oportunidade.source || String(oportunidade.source).trim() === "") {
    oppCamposPatch.source = "Google";
  }

  // 5. Nota interna com chave de idempotência
  const precisaNota =
    Boolean(decisao.nota_interna) &&
    (config.ghl.etapasComNota || []).includes(stageIdSugerido);

  let nota = null;
  if (precisaNota) {
    const hash = crypto
      .createHash("sha1")
      .update(`${oportunidade.id}:${stageIdSugerido}:${decisao.motivo_perda || ""}`)
      .digest("hex")
      .slice(0, 10);
    const chave = `[IA-GITEX:${hash}]`;
    nota = {
      chave,
      body: `${decisao.nota_interna}\n${chave}`,
    };
  }

  // 6. Agendamento no calendário nativo do GHL (em servicoAgendado ou visitaAgendada com data confirmada)
  let agendamento = null;
  const calCfg = config.ghl.calendarios?.servicoAgendado;
  if (ehEtapaAgendada && decisao.data_servico_agendado && calCfg?.calendarId) {
    const endTime = calcularEndTimeBrasilia(
      decisao.data_servico_agendado,
      calCfg.duracaoMinutos || 60
    );
    if (endTime) {
      const detalheServico = [decisao.servico, decisao.praga].filter(Boolean).join(" - ");
      const tituloBase =
        decisao.etapa_sugerida === "visitaAgendada"
          ? "Visita Agendada"
          : calCfg.tituloPadrao || "Serviço Agendado";
      agendamento = {
        calendarId: calCfg.calendarId,
        startTime: decisao.data_servico_agendado,
        endTime,
        title: detalheServico ? `${tituloBase}: ${detalheServico}` : tituloBase,
      };
    }
  }

  return {
    etapaAtual,
    stageIdSugerido,
    mudarEtapa,
    contactPatch,
    oppCamposPatch,
    nota,
    agendamento,
  };
}

export async function aplicarPlanoNoGHL({ ghl, contact, oportunidade, plano, flags = getFeatureFlags() }) {
  const executado = {
    modo: flags.escritaCamposAtiva || flags.movimentacaoEtapasAtiva ? "parcial_ou_ativo" : "preview",
    contatoAtualizado: false,
    camposOportunidadeAtualizados: false,
    notaCriada: false,
    etapaMovida: false,
    agendamentoCriado: false,
    agendamentoAtualizado: false,
    agendamentoErro: null,
    verificadoAposEscrita: false,
  };

  if (flags.escritaCamposAtiva) {
    if (Object.keys(plano.contactPatch).length > 0) {
      await ghl.updateContact(contact.id, plano.contactPatch);
      executado.contatoAtualizado = true;
    }

    if (Object.keys(plano.oppCamposPatch).length > 0) {
      await ghl.updateOpportunity(oportunidade.id, plano.oppCamposPatch);
      executado.camposOportunidadeAtualizados = true;
    }

    if (plano.agendamento) {
      try {
        const eventos = await ghl.getContactAppointments(contact.id);
        const ativosNoCalendario = (eventos || []).filter((ev) => {
          const status = String(ev.appointmentStatus || ev.status || "").toLowerCase();
          return (
            ev.calendarId === plano.agendamento.calendarId &&
            status !== "cancelled" &&
            status !== "deleted"
          );
        });

        const alvoStartMs = Date.parse(plano.agendamento.startTime);
        const existente = ativosNoCalendario[ativosNoCalendario.length - 1] || null;

        if (!existente) {
          await ghl.createAppointment({
            calendarId: plano.agendamento.calendarId,
            contactId: contact.id,
            startTime: plano.agendamento.startTime,
            endTime: plano.agendamento.endTime,
            title: plano.agendamento.title,
            appointmentStatus: "confirmed",
            ignoreDateRange: true,
            ignoreFreeSlotValidation: true,
            toNotify: false,
          });
          executado.agendamentoCriado = true;
        } else {
          const existenteStartMs = Date.parse(existente.startTime);
          const mesmoHorario =
            Number.isFinite(existenteStartMs) &&
            Math.abs(existenteStartMs - alvoStartMs) < 60_000;

          if (!mesmoHorario) {
            await ghl.updateAppointment(existente.id, {
              calendarId: plano.agendamento.calendarId,
              startTime: plano.agendamento.startTime,
              endTime: plano.agendamento.endTime,
              title: plano.agendamento.title,
              appointmentStatus: "confirmed",
              ignoreDateRange: true,
              ignoreFreeSlotValidation: true,
              toNotify: false,
            });
            executado.agendamentoAtualizado = true;
          }
        }
      } catch (err) {
        executado.agendamentoErro = err?.message || String(err);
      }
    }
  }

  if (flags.movimentacaoEtapasAtiva && plano.mudarEtapa) {
    // Regra: nota precede a movimentação de etapa, com checagem de idempotência
    if (plano.nota) {
      const notasExistentes = await ghl.getContactNotes(contact.id);
      const jaExiste = notasExistentes.some((n) => String(n.body || "").includes(plano.nota.chave));
      if (!jaExiste) {
        await ghl.createContactNote(contact.id, plano.nota.body);
        executado.notaCriada = true;
      }
    }

    await ghl.updateOpportunity(oportunidade.id, {
      pipelineStageId: plano.stageIdSugerido,
    });
    executado.etapaMovida = true;
  }

  if (executado.camposOportunidadeAtualizados || executado.etapaMovida) {
    const relida = await ghl.getOpportunity(oportunidade.id);
    executado.verificadoAposEscrita = Boolean(relida?.id);
  }

  return executado;
}
