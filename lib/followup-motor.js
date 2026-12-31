import crypto from "node:crypto";
import { getClienteConfig, getFeatureFlags } from "./config.js";
import {
  ASSINATURA_BIA,
  avaliarPendenciaEquipe,
  classificarRespostaFollowup,
  gerarFollowupComIA,
  resumirContextoAlertaGrupo,
} from "./followup.js";
import {
  ajustarDataParaJanelaComercial,
  alertasEstaoPausados,
  calcularHorasUteisEntre,
  estaDentroJanelaComercial,
} from "./followup-relogio.js";
import { avaliarElegibilidadeContato, normalizarTags } from "./movimentacao.js";
import { prepararHistoricoParaIA } from "./privacidade.js";
import { enriquecerMensagensComTranscricoes } from "./transcricao.js";

const TAGS_BLOQUEIO = new Set([
  "ignorar",
  "equipe",
  "vaga-emprego",
  "sem-follow",
  "sem-followup",
  "nao-enviar-followup",
]);

const TAGS_EXCLUSAO_ABSOLUTA = new Set(["ignorar", "equipe", "vaga-emprego"]);
export const TAG_CHAMAR_BIA = "chamar-bia";

export function temTagChamarBia(tags = []) {
  return normalizarTags(tags).includes(TAG_CHAMAR_BIA);
}

export function filtrarMensagensReais(messages = []) {
  return (messages || []).filter((m) => {
    const tipo = String(m.messageType || m.type || "");
    if (tipo.startsWith("TYPE_ACTIVITY_")) return false;
    return ["inbound", "outbound"].includes(m.direction);
  });
}

export function ehMensagemDaBia(msg, mensagensIaIds = []) {
  if (!msg || msg.direction !== "outbound") return false;
  const id = String(msg.id || msg.messageId || "");
  if (id && Array.isArray(mensagensIaIds) && mensagensIaIds.includes(id)) {
    return true;
  }
  const corpo = String(msg.body || "").trim();
  return corpo.startsWith(ASSINATURA_BIA) || /^\*?bia\s*[-–—]\s*atendimento\*?:/i.test(corpo);
}

/**
 * Calcula a âncora na última fala humana (mensagem da Bia NUNCA desloca o relógio).
 */
export function calcularAncoraHumana(mensagensReais, mensagensIaIds = [], fallbackMs = Date.now()) {
  const ultimaReal = mensagensReais[mensagensReais.length - 1] || null;
  let ultimaHumana = null;
  for (let i = mensagensReais.length - 1; i >= 0; i--) {
    if (!ehMensagemDaBia(mensagensReais[i], mensagensIaIds)) {
      ultimaHumana = mensagensReais[i];
      break;
    }
  }

  const ancoraMs = ultimaHumana?.dateAdded
    ? Date.parse(ultimaHumana.dateAdded)
    : ultimaReal?.dateAdded
      ? Date.parse(ultimaReal.dateAdded)
      : fallbackMs;

  return {
    ancoraMs: Number.isFinite(ancoraMs) ? ancoraMs : fallbackMs,
    ultimaHumana,
    ultimaReal,
    ultimaDirecaoReal: ultimaReal?.direction || "outbound",
  };
}

/**
 * Decide o próximo passo determinístico da régua para uma oportunidade.
 * Garante intervalo mínimo em horas úteis desde o último toque da Bia (evita rajada em leads antigos do backlog).
 */
export function decidirProximoPassoFollowup({
  stageChave,
  horasUteis,
  estadoAtual,
  agoraMs = Date.now(),
  config = getClienteConfig(),
}) {
  const regua = config?.followup?.reguas?.[stageChave];
  if (!regua || !regua.ativa) {
    return { acao: "regua_inativa" };
  }

  // 1. Se há reagendamento combinado pela cliente ("me chama dia 20")
  if (estadoAtual?.status === "reagendado" && estadoAtual?.reagendado_para) {
    const alvoMs = Date.parse(estadoAtual.reagendado_para);
    if (Number.isFinite(alvoMs)) {
      if (agoraMs < alvoMs) {
        return { acao: "aguardar_reagendamento", reagendadoPara: estadoAtual.reagendado_para };
      }
      return {
        acao: "enviar_reagendado",
        toqueNumero: Math.max(1, Number(estadoAtual.toques_enviados || 0) + 1),
        motivoReagendamento: estadoAtual.reagendamento_motivo || "Retorno combinado pela cliente",
      };
    }
  }

  const toques = regua.toquesHorasUteis || [];
  const enviados = Number(estadoAtual?.toques_enviados || 0);
  const ultimoToqueMs = estadoAtual?.ultimo_toque_em ? Date.parse(estadoAtual.ultimo_toque_em) : null;
  const horasDesdeUltimoToque =
    Number.isFinite(ultimoToqueMs) ? calcularHorasUteisEntre(ultimoToqueMs, agoraMs, config) : Infinity;

  // Intervalo mínimo em horas úteis entre dois toques da Bia (evita disparar T1 -> T2 em 20 min no backlog!)
  const intervaloMinimoEntreToques =
    Number(regua.intervaloMinimoEntreToquesHorasUteis) || (stageChave === "novoLead" ? 8 : 10);
  const folgaAposUltimoToqueTtl = Number(regua.folgaTtlAposUltimoToqueHorasUteis) || 6;

  // 2. Próximo toque da régua
  if (enviados < toques.length) {
    const limiteHoras = toques[enviados];
    if (enviados > 0 && horasDesdeUltimoToque < intervaloMinimoEntreToques) {
      return {
        acao: "aguardar_intervalo_toque",
        faltamHorasUteis: Math.round((intervaloMinimoEntreToques - horasDesdeUltimoToque) * 10) / 10,
      };
    }
    if (horasUteis >= limiteHoras) {
      return { acao: "enviar_toque", toqueNumero: enviados + 1, limiteHoras };
    }
    return { acao: "aguardar_tempo", proximoToqueEmHorasUteis: Math.round((limiteHoras - horasUteis) * 10) / 10 };
  }

  // 3. Todos os toques já enviados -> checa TTL de baixa automática (respeitando folga após o último toque!)
  if (enviados > 0 && horasDesdeUltimoToque < folgaAposUltimoToqueTtl) {
    return { acao: "aguardar_ttl" };
  }
  if (typeof regua.baixaHorasUteis === "number" && horasUteis >= regua.baixaHorasUteis) {
    return { acao: "baixa_ttl", limiteBaixaHoras: regua.baixaHorasUteis };
  }

  return { acao: "aguardar_ttl" };
}

const REGEX_FECHAMENTO_CURTO =
  /^(?:obg|obgd[oa]?|obrigad[oa]|muito obrigad[oa]|ok+|blz|beleza|combinado|certo|certinho|t[aá] bom|tabom|tudo bem|valeu|vlw|perfeito|show|tranquilo|beleza ent[aã]o|entendi|entendido|sim|t[aá]|joia|j[oó]ia|agradec[eo]|grato|grata)[\s!.,;:]*$/i;

export function ehFechamentoCurtoCliente(msg) {
  if (!msg || msg.direction !== "inbound") return false;
  const texto = String(msg.body || "").trim();
  if (!texto || texto.length > 45) return false;
  const semEmoji = texto
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0E\uFE0F\u200D]/gu, "")
    .trim();
  // Só emoji (ex.: 👍, 🙏) ou agradecimento/confirmação curta sem interrogação
  if (!semEmoji) return true;
  if (semEmoji.includes("?")) return false;
  return REGEX_FECHAMENTO_CURTO.test(semEmoji);
}

export function ehPerguntaCliente(msg) {
  if (!msg || msg.direction !== "inbound") return false;
  const texto = String(msg.body || "").trim();
  if (!texto || texto.length < 4) return false;
  if (ehFechamentoCurtoCliente(msg)) return false;
  return texto.includes("?");
}

const REGEX_PROMESSA_RETORNO_EQUIPE =
  /(j[aá]\s+(?:te\s+|lhe\s+)?(?:respondo|retorno|passo|verifico|confirmo|vejo|chamo|envio|mando|aviso)|vou\s+(?:ver|verificar|confirmar|consultar|falar|pedir|passar|checar|perguntar|calcular|montar)|s[oó]\s+um\s+(?:momento|instante|minutinho)|aguard[ae]\s+(?:um|s[oó])|estou\s+(?:verificando|calculando|montando|confirmando|vendo)|deixa\s+eu\s+(?:ver|confirmar|falar|checar)|assim\s+que\s+(?:tiver|confirmar|ele\s+responder|ela\s+responder|o\s+t[eé]cnico|puder)|em\s+instantes)/i;

/**
 * Pré-filtro barato para detectar quando uma atendente humana prometeu verificar/retornar
 * (em texto ou áudio transcrito) e pode ter esquecido de responder.
 */
export function parecePromessaRetornoEquipe(msg) {
  if (!msg || msg.direction !== "outbound") return false;
  if (ehMensagemDaBia(msg, [])) return false;
  const texto = String(msg.body || "").replace(/\s+/g, " ").trim();
  if (!texto || texto.length < 8) return false;
  return REGEX_PROMESSA_RETORNO_EQUIPE.test(texto);
}

const NOMES_ETAPAS = {
  novoLead: "Novo Lead",
  visitaAgendada: "Visita Agendada",
  orcamentoEnviado: "Orçamento Enviado",
  servicoAgendado: "Serviço Agendado",
  revisaoHumana: "Revisão Humana",
};

function formatarTelefoneLegivel(phone) {
  const digitos = String(phone || "").replace(/\D/g, "");
  const nacional = digitos.startsWith("55") && digitos.length >= 12 ? digitos.slice(2) : digitos;
  if (nacional.length === 11) {
    return `(${nacional.slice(0, 2)}) ${nacional.slice(2, 7)}-${nacional.slice(7)}`;
  }
  if (nacional.length === 10) {
    return `(${nacional.slice(0, 2)}) ${nacional.slice(2, 6)}-${nacional.slice(6)}`;
  }
  return phone ? String(phone).trim() : null;
}

function formatarLinkWaMe(phone) {
  const digitos = String(phone || "").replace(/\D/g, "");
  if (digitos.length < 10) return null;
  const comDdi = digitos.startsWith("55") ? digitos : `55${digitos}`;
  return `https://wa.me/${comDdi}`;
}

/**
 * Junta todas as mensagens INBOUND consecutivas no final da conversa
 * (ex.: "Já finalizei este tema" + "Muito obrigada" enviadas no mesmo minuto)
 * para a IA nunca perder o contexto por mensagens quebradas em várias bolhas.
 */
export function extrairBlocoUltimasMensagensCliente(reais = []) {
  const bloco = [];
  for (let i = reais.length - 1; i >= 0; i--) {
    const m = reais[i];
    if (m.direction !== "inbound") break;
    bloco.unshift(m);
  }
  const texto = bloco
    .map((m) => String(m?.body || "").trim())
    .filter(Boolean)
    .join("\n");
  return {
    mensagens: bloco,
    ultima: bloco[bloco.length - 1] || null,
    texto: texto || "[mídia]",
  };
}

function limparNomeAlerta(nome) {
  return String(nome || "")
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0E\uFE0F\u200D]/gu, "")
    .replace(/\s+/g, " ")
    .trim() || "Lead sem nome";
}

export function formatarTrechoUltimaMensagem(texto, maxChars = 600) {
  let limpo = String(texto || "")
    .replace(/^Audio Message\.\s*Transcription:\s*/i, "[Áudio] ")
    .replace(/\s+/g, " ")
    .trim();

  if (!limpo) return "";
  if (limpo.length <= maxChars) return limpo;

  // Em áudios/textos muito longos, prioriza o trecho final (onde costuma estar a pergunta/pedido real)
  const recorte = limpo.slice(-(maxChars - 4)).replace(/^\S*\s+/, "");
  return `... ${recorte}`;
}

function montarTextoAlertaGrupo({
  tipo,
  nomeLead,
  phone,
  resumo,
  resumoContextual = null,
  ultimaMensagemTexto,
  delayMinutos = 20,
}) {
  const titulos = {
    quer_fechar_agora: "LEAD QUERENDO FECHAR / AGENDAR",
    urgencia_real: "ATENDIMENTO URGENTE",
    reclamacao_crise: "RECLAMAÇÃO / ATENÇÃO IMEDIATA",
    duvida_sem_resposta: "DÚVIDA DO CLIENTE — AGUARDANDO RETORNO",
    cliente_aguardando_retorno: "CLIENTE AGUARDANDO RETORNO",
    promessa_equipe_pendente: "RETORNO PROMETIDO PENDENTE",
  };
  const titulo = titulos[tipo] || "ATENÇÃO COMERCIAL";
  const waLink = formatarLinkWaMe(phone);
  const telLegivel = formatarTelefoneLegivel(phone);
  const nomeLimpo = limparNomeAlerta(nomeLead);
  const resumoIa = String(resumoContextual || "").replace(/\s+/g, " ").trim();
  const trechoUltima = resumoIa ? "" : formatarTrechoUltimaMensagem(ultimaMensagemTexto, 600);
  const sufixoTempo =
    tipo === "promessa_equipe_pendente"
      ? `(sem retorno da equipe há mais de ${delayMinutos} min)`
      : `(sem resposta da equipe há mais de ${delayMinutos} min)`;

  return [
    `*ALERTA GITEX — ${titulo}*`,
    "",
    `*Cliente:* ${nomeLimpo}`,
    resumoIa ? `*Resumo:* ${resumoIa} ${sufixoTempo}` : `*Motivo:* ${resumo} ${sufixoTempo}`,
    trechoUltima ? `*Última mensagem:* "${trechoUltima}"` : null,
    telLegivel ? `*Telefone:* ${telLegivel}` : null,
    waLink ? `*WhatsApp:* ${waLink}` : null,
  ]
    .filter((l) => l !== null)
    .join("\n");
}

/**
 * Processa alertas emergenciais cuja carência já venceu.
 * Revalida no GHL se a equipe já respondeu ou se o card foi perdido; se sim, cancela silenciosamente!
 */
export async function processarAlertasEmergenciaisPendentes({
  ghl,
  repo,
  config = getClienteConfig(),
  flags = getFeatureFlags(),
  dryRun = true,
  agora = new Date(),
  resumirAlertaFn = resumirContextoAlertaGrupo,
}) {
  const resumo = {
    verificados: 0,
    enviados: 0,
    simulados: 0,
    canceladosEquipeRespondeu: 0,
    canceladosOportunidadeEncerrada: 0,
    erros: 0,
  };
  const grupoContactId = config?.ghl?.grupoAvisos?.contactId;
  if (!grupoContactId) return resumo;
  if (alertasEstaoPausados(agora, config)) {
    return { ...resumo, pausadoAte: config?.followup?.alertasPausadosAte || null };
  }

  // Só cancela por encerramento se for Perdido/lost/won (Serviço Agendado continua ativo para SLA!)
  const etapasEncerradas = new Set([config?.ghl?.etapas?.perdido].filter(Boolean));

  const pendentes = await repo.listarAlertasProntos(ghl.locationId, 20);
  for (const alerta of pendentes) {
    resumo.verificados++;
    try {
      // Se a oportunidade já foi fechada/movida para Perdido (ou won/lost/abandoned), cancela silenciosamente!
      if (alerta.opportunity_id && typeof ghl.getOpportunity === "function") {
        const opp = await ghl.getOpportunity(alerta.opportunity_id).catch(() => null);
        const statusOpp = String(opp?.status || "").toLowerCase();
        const encerradaPorStatus = statusOpp && statusOpp !== "open";
        const encerradaPorEtapa = opp?.pipelineStageId && etapasEncerradas.has(opp.pipelineStageId);
        if (encerradaPorStatus || encerradaPorEtapa) {
          if (!dryRun) await repo.marcarAlertaStatus(alerta.id, "cancelado", "oportunidade_encerrada");
          resumo.canceladosOportunidadeEncerrada++;
          continue;
        }
      }

      const { messages } = await ghl.getRecentMessages(alerta.contact_id, 15);
      const reais = filtrarMensagensReais(messages);
      const ultima = reais[reais.length - 1];

      if (alerta.tipo === "promessa_equipe_pendente") {
        // Para promessa da equipe, só cancela se a equipe enviou uma NOVA mensagem outbound depois da promessa!
        const partesChave = String(alerta.chave_dedup || "").split(":");
        const msgIdPromessa = partesChave.length >= 3 ? partesChave.slice(2).join(":") : null;
        const idxPromessa = msgIdPromessa
          ? reais.findIndex((m) => String(m.id || "") === msgIdPromessa)
          : -1;
        const criadoMs = alerta.criado_em ? Date.parse(alerta.criado_em) : NaN;

        const equipeJaVoltou = reais.some((m, idx) => {
          if (m.direction !== "outbound" || ehMensagemDaBia(m, [])) return false;
          if (idxPromessa >= 0) return idx > idxPromessa;
          if (Number.isFinite(criadoMs) && m.dateAdded) return Date.parse(m.dateAdded) > criadoMs;
          return false;
        });

        if (!ultima || equipeJaVoltou) {
          if (!dryRun) await repo.marcarAlertaStatus(alerta.id, "cancelado", "equipe_ja_respondeu");
          resumo.canceladosEquipeRespondeu++;
          continue;
        }
      } else {
        // Verifica se a equipe já respondeu DEPOIS da mensagem que originou o alerta (ex.: equipe respondeu às 13:41 e cliente só mandou "Obrigado" às 13:42!)
        const partesChave = String(alerta.chave_dedup || "").split(":");
        const msgIdOrigem = partesChave.length >= 3 ? partesChave.slice(2).join(":") : null;
        const idxOrigem = msgIdOrigem ? reais.findIndex((m) => String(m.id || "") === msgIdOrigem) : -1;
        const criadoMs = alerta.criado_em ? Date.parse(alerta.criado_em) : NaN;

        const equipeRespondeuDepois = reais.some((m, idx) => {
          if (m.direction !== "outbound" || ehMensagemDaBia(m, [])) return false;
          if (idxOrigem >= 0) return idx > idxOrigem;
          if (Number.isFinite(criadoMs) && m.dateAdded) return Date.parse(m.dateAdded) >= criadoMs - 5 * 60 * 1000;
          return false;
        });

        // Se a equipe já respondeu OU se a última fala do cliente é só fechamento curto ("Obrigado", "Ok", "👍"), cancela!
        if (!ultima || ultima.direction !== "inbound" || equipeRespondeuDepois || ehFechamentoCurtoCliente(ultima)) {
          if (!dryRun) await repo.marcarAlertaStatus(alerta.id, "cancelado", "equipe_ja_respondeu");
          resumo.canceladosEquipeRespondeu++;
          continue;
        }
      }

      const blocoCliente = extrairBlocoUltimasMensagensCliente(reais);
      const contact = await ghl.getContact(alerta.contact_id).catch(() => null);
      const nomeLead =
        [contact?.firstName, contact?.lastName].filter(Boolean).join(" ").trim() ||
        contact?.contactName ||
        "Lead";

      const deveEnviarAgora = !dryRun && (flags.alertasAtivos ?? flags.followupAtivo) && estaDentroJanelaComercial(agora, config);
      const jaTemResumoIa = /^(sla|promessa):/.test(String(alerta.chave_dedup || ""));
      const resumoContextual = jaTemResumoIa
        ? alerta.resumo
        : deveEnviarAgora && typeof resumirAlertaFn === "function"
          ? await resumirAlertaFn({
              nomeCliente: nomeLead,
              tipoAlerta: alerta.tipo,
              motivoOriginal: alerta.resumo,
              mensagensRecentes: reais,
            }).catch(() => null)
          : null;

      const delayExibicao = (alerta.tipo === "reclamacao_crise" && flags.alertaUrgenteMinutos) ||
        (alerta.tipo === "promessa_equipe_pendente" ? flags.alertaPromessaMinutos || 60 : flags.alertaDelayMinutos || 20);

      const texto = montarTextoAlertaGrupo({
        tipo: alerta.tipo,
        nomeLead,
        phone: contact?.phone,
        resumo: alerta.resumo,
        resumoContextual,
        ultimaMensagemTexto: blocoCliente.texto || ultima?.body || "[mídia/áudio]",
        delayMinutos: delayExibicao,
      });

      if (deveEnviarAgora) {
        await ghl.sendMessage({ contactId: grupoContactId, message: texto, type: "SMS" });
        await repo.marcarAlertaStatus(alerta.id, "enviado", "enviado_grupo_avisos");
        resumo.enviados++;
      } else {
        resumo.simulados++;
      }
    } catch (err) {
      resumo.erros++;
      console.error(`[followup-alertas] Erro no alerta #${alerta.id}:`, err.message);
    }
  }
  return resumo;
}

/**
 * Executa uma rodada completa de Follow-up IA da Bia + Alertas Emergenciais.
 */
export async function executarRodadaFollowup({
  ghl,
  repo,
  config = getClienteConfig(),
  flags = getFeatureFlags(),
  dryRun = true,
  agora = new Date(),
  ignorarJanelaComercial = false,
  somenteAlertas = false,
  avaliarPendenciaFn = avaliarPendenciaEquipe,
} = {}) {
  const agoraMs = agora.getTime();
  const dentroJanela = estaDentroJanelaComercial(agoraMs, config);

  const resumo = {
    dryRun,
    dentroJanelaComercial: dentroJanela,
    followupAtivo: Boolean(!dryRun && flags.followupAtivo),
    maxPorRodada: flags.followupMaxPorRodada,
    alertas: null,
    slaAgendados: 0,
    slaIgnoradosIa: 0,
    slaPromessasDetectadas: 0,
    verificados: 0,
    enviados: 0,
    simuladosEnvio: 0,
    reagendados: 0,
    baixasAplicadas: 0,
    baixasSimuladas: 0,
    aguardandoEquipe: 0,
    aguardandoTempo: 0,
    ignorados: 0,
    erros: 0,
    detalhes: [],
  };

  // Sempre processa alertas pendentes (cancela os já respondidos mesmo fora da janela)
  resumo.alertas = await processarAlertasEmergenciaisPendentes({
    ghl,
    repo,
    config,
    flags,
    dryRun,
    agora,
  });

  if (!dentroJanela && !ignorarJanelaComercial) {
    return resumo;
  }

  const etapasConfig = config.ghl.etapas;
  const reguas = config?.followup?.reguas || {};
  const etapasAutomaticas = Object.keys(reguas).filter((k) => reguas[k]?.ativa && etapasConfig[k]);
  // Etapas extras varridas para Radar de SLA (todas as abertas exceto Perdido) e acionamento manual chamar-bia
  const etapasExtrasSla = ["visitaAgendada", "servicoAgendado", "revisaoHumana", ...(somenteAlertas ? ["novoLead","orcamentoEnviado","servicoRealizado","conferirExecucao","emAtendimento","elaborarOrcamento"] : [])].filter(
    (k) => etapasConfig[k] && !etapasAutomaticas.includes(k)
  );
  const etapasSomenteManualBia = new Set(["revisaoHumana", "visitaAgendada"]);
  const alvoEtapas = [...etapasAutomaticas, ...etapasExtrasSla];

  const delayMinInbound = Number(flags.alertaDelayMinutos || 20);
  const delayMinPromessa = Number(flags.alertaPromessaMinutos || 60);
  const janelaMaxMin = Number(flags.alertaJanelaMaximaHoras || 48) * 60;
  const alertasPausados = alertasEstaoPausados(agoraMs, config);

  let disparosNestaRodada = 0;
  let avaliacoesSlaNestaRodada = 0;
  const maxAvaliacoesSlaPorRodada = 6;

  for (const stageChave of alvoEtapas) {
    const etapaPermiteBiaAuto = etapasAutomaticas.includes(stageChave);
    const etapaPermiteBiaManual = etapaPermiteBiaAuto || etapasSomenteManualBia.has(stageChave);
    const etapaNome = NOMES_ETAPAS[stageChave] || stageChave;
    const stageId = etapasConfig[stageChave];
    const opps = await ghl.getOpportunitiesByStage(config.ghl.pipelineId, stageId);
    const abertas = opps.filter((o) => o.status === "open");

    for (const opp of abertas) {
      const cid = opp.contactId || opp.contact?.id;
      if (!cid) continue;

      try {
        const contact = await ghl.getContact(cid);
        const tagsNorm = normalizarTags(contact.tags);
        const forcarBia = !somenteAlertas && etapaPermiteBiaManual && temTagChamarBia(tagsNorm);

        if (tagsNorm.some((t) => TAGS_EXCLUSAO_ABSOLUTA.has(t))) {
          resumo.ignorados++;
          continue;
        }

        const eleg = avaliarElegibilidadeContato(contact, config);
        if (!forcarBia && !eleg.elegivel) {
          resumo.ignorados++;
          continue;
        }

        const bloqueadoBiaPorTag = !forcarBia && tagsNorm.some((t) => TAGS_BLOQUEIO.has(t));
        const podeRodarBiaNesteLead =
          !somenteAlertas && !bloqueadoBiaPorTag &&
          (etapaPermiteBiaAuto || forcarBia) &&
          disparosNestaRodada < flags.followupMaxPorRodada;

        // Otimização: em etapas somente-SLA sem chamar-bia, pula se o card não teve atualização dentro da janela + folga
        const updatedMs = Date.parse(opp.updatedAt || opp.createdAt || 0);
        if (!somenteAlertas && !podeRodarBiaNesteLead && Number.isFinite(updatedMs) && agoraMs - updatedMs > (janelaMaxMin + 12 * 60) * 60 * 1000) {
          continue;
        }

        resumo.verificados++;
        const estadoAtual = await repo.obterFollowupEstado(ghl.locationId, opp.id);
        const mensagensIaIds = Array.isArray(estadoAtual?.mensagens_ia_ids)
          ? estadoAtual.mensagens_ia_ids
          : [];

        const { messages } = await ghl.getRecentMessages(cid, 30);
        const reais = filtrarMensagensReais(messages);
        if (reais.length === 0) {
          resumo.ignorados++;
          continue;
        }

        const fallbackMs = Date.parse(opp.updatedAt || opp.createdAt || agoraMs);
        const { ancoraMs, ultimaReal, ultimaDirecaoReal } = calcularAncoraHumana(reais, mensagensIaIds, fallbackMs);
        const minutosSemResp = (agoraMs - ancoraMs) / (60 * 1000);
        const nomeLead =
          [contact?.firstName, contact?.lastName].filter(Boolean).join(" ").trim() ||
          contact?.contactName ||
          "Lead";

        // ── RADAR DE SLA DA EQUIPE (todas as 5 etapas abertas, independente do limite da Bia) ──
        const fechamentoCurto = ehFechamentoCurtoCliente(ultimaReal);
        if (!forcarBia && ultimaDirecaoReal === "inbound" && !fechamentoCurto) {
          resumo.aguardandoEquipe++;

          if (!alertasPausados && minutosSemResp >= (somenteAlertas ? 5 : delayMinInbound) && minutosSemResp <= janelaMaxMin) {
            const chaveDedup = `sla:${opp.id}:${ultimaReal?.id || Math.floor(ancoraMs / 60000)}`;
            const jaAvaliado =
              typeof repo.existeAlertaPorChave === "function"
                ? await repo.existeAlertaPorChave(ghl.locationId, cid, chaveDedup)
                : null;

            if (!jaAvaliado && avaliacoesSlaNestaRodada < maxAvaliacoesSlaPorRodada) {
              avaliacoesSlaNestaRodada++;
              const { messages: reaisEnriq } = await enriquecerMensagensComTranscricoes({
                messages: reais.slice(-10),
                repo,
                locationId: ghl.locationId,
              }).catch(() => ({ messages: reais.slice(-10) }));

              const avaliacao =
                typeof avaliarPendenciaFn === "function"
                  ? await avaliarPendenciaFn({
                      nomeCliente: nomeLead,
                      etapaNome,
                      direcaoUltima: "inbound",
                      mensagensRecentes: reaisEnriq,
                    })
                  : null;

              const deveAlertar =
                avaliacao !== null ? Boolean(avaliacao.equipe_deve_responder) : ehPerguntaCliente(ultimaReal);

              if (deveAlertar) {
                const tipoFinal = avaliacao?.tipo_alerta || "duvida_sem_resposta";
                if (somenteAlertas && tipoFinal !== "reclamacao_crise" && minutosSemResp < delayMinInbound) continue;
                const resumoFinal =
                  avaliacao?.resumo_informal || `Cliente enviou mensagem em ${etapaNome} e aguarda retorno`;
                resumo.slaAgendados++;
                resumo.detalhes.push({
                  opportunityId: opp.id,
                  contactId: cid,
                  nome: nomeLead,
                  stage: stageChave,
                  acao: dryRun ? "simular_alerta_sla" : "agendar_alerta_sla",
                  tipoAlerta: tipoFinal,
                  resumoAlerta: resumoFinal,
                  minutosSemResp: Math.round(minutosSemResp),
                });
                if (!dryRun) {
                  await repo.agendarAlertaEmergencial({
                    locationId: ghl.locationId,
                    contactId: cid,
                    opportunityId: opp.id,
                    tipo: tipoFinal,
                    resumo: resumoFinal,
                    chaveDedup,
                    delayMinutos: 0,
                  });
                }
              } else if (avaliacao) {
                resumo.slaIgnoradosIa++;
                resumo.detalhes.push({
                  opportunityId: opp.id,
                  contactId: cid,
                  nome: nomeLead,
                  stage: stageChave,
                  acao: "sla_ignorado_ia",
                  motivo: avaliacao.motivo_ignorar || "encerramento_natural",
                });
                if (!dryRun && typeof repo.registrarAlertaIgnorado === "function") {
                  await repo.registrarAlertaIgnorado({
                    locationId: ghl.locationId,
                    contactId: cid,
                    opportunityId: opp.id,
                    tipo: "sla_inbound",
                    resumo: avaliacao.motivo_ignorar || "encerramento_natural",
                    chaveDedup,
                    motivo: avaliacao.motivo_ignorar || "encerramento_natural",
                  });
                }
              }
            }
          }
          continue;
        }

        // Radar de Promessa da Equipe: atendente humana mandou última msg prometendo retorno e esqueceu!
        let bloquearBiaPorPromessa = false;
        if (
          !alertasPausados &&
          !forcarBia &&
          ultimaDirecaoReal === "outbound" &&
          ultimaReal &&
          !ehMensagemDaBia(ultimaReal, mensagensIaIds) &&
          minutosSemResp >= delayMinPromessa &&
          minutosSemResp <= janelaMaxMin
        ) {
          const chavePromessa = `promessa:${opp.id}:${ultimaReal?.id || Math.floor(ancoraMs / 60000)}`;
          const jaAvaliadaPromessa =
            typeof repo.existeAlertaPorChave === "function"
              ? await repo.existeAlertaPorChave(ghl.locationId, cid, chavePromessa)
              : null;

          if (jaAvaliadaPromessa) {
            if (jaAvaliadaPromessa.status === "pendente" || jaAvaliadaPromessa.status === "enviado") {
              bloquearBiaPorPromessa = true;
            }
          } else {
            // Se a última mensagem da atendente for áudio sem transcrição, transcreve antes do pré-filtro
            let reaisParaPromessa = reais.slice(-10);
            let ultimaAvaliada = ultimaReal;
            const bodyUltima = String(ultimaReal.body || "").trim();
            const pareceAudioSemTexto =
              !bodyUltima || /^(?:mensagem de [áa]udio\.?|audio message\.?|\[audio\])$/i.test(bodyUltima);

            if (pareceAudioSemTexto) {
              const enriq = await enriquecerMensagensComTranscricoes({
                messages: reaisParaPromessa,
                repo,
                locationId: ghl.locationId,
              }).catch(() => ({ messages: reaisParaPromessa }));
              reaisParaPromessa = enriq.messages;
              ultimaAvaliada = reaisParaPromessa[reaisParaPromessa.length - 1] || ultimaReal;
            }

            if (parecePromessaRetornoEquipe(ultimaAvaliada) && avaliacoesSlaNestaRodada < maxAvaliacoesSlaPorRodada) {
              avaliacoesSlaNestaRodada++;
              const avaliacaoPromessa =
                typeof avaliarPendenciaFn === "function"
                  ? await avaliarPendenciaFn({
                      nomeCliente: nomeLead,
                      etapaNome,
                      direcaoUltima: "outbound",
                      mensagensRecentes: reaisParaPromessa,
                    })
                  : null;

              if (avaliacaoPromessa?.equipe_deve_responder) {
                bloquearBiaPorPromessa = true;
                resumo.slaPromessasDetectadas++;
                resumo.slaAgendados++;
                const resumoPromessa =
                  avaliacaoPromessa.resumo_informal ||
                  `A equipe prometeu verificar e retornar em ${etapaNome}, mas o cliente ainda está aguardando.`;
                resumo.detalhes.push({
                  opportunityId: opp.id,
                  contactId: cid,
                  nome: nomeLead,
                  stage: stageChave,
                  acao: dryRun ? "simular_alerta_promessa" : "agendar_alerta_promessa",
                  tipoAlerta: "promessa_equipe_pendente",
                  resumoAlerta: resumoPromessa,
                  minutosSemResp: Math.round(minutosSemResp),
                });
                if (!dryRun) {
                  await repo.agendarAlertaEmergencial({
                    locationId: ghl.locationId,
                    contactId: cid,
                    opportunityId: opp.id,
                    tipo: "promessa_equipe_pendente",
                    resumo: resumoPromessa,
                    chaveDedup: chavePromessa,
                    delayMinutos: 0,
                  });
                }
              } else if (avaliacaoPromessa) {
                resumo.slaIgnoradosIa++;
                if (!dryRun && typeof repo.registrarAlertaIgnorado === "function") {
                  await repo.registrarAlertaIgnorado({
                    locationId: ghl.locationId,
                    contactId: cid,
                    opportunityId: opp.id,
                    tipo: "promessa_equipe_pendente",
                    resumo: avaliacaoPromessa.motivo_ignorar || "nao_eh_promessa",
                    chaveDedup: chavePromessa,
                    motivo: avaliacaoPromessa.motivo_ignorar || "nao_eh_promessa",
                  });
                }
              }
            }
          }
        }

        // Se a equipe tem promessa pendente OU o lead não pode rodar Bia nesta rodada, encerra aqui
        if (somenteAlertas || bloquearBiaPorPromessa || !podeRodarBiaNesteLead) {
          continue;
        }
        const direcaoEfetiva = fechamentoCurto || forcarBia ? "outbound" : ultimaDirecaoReal;

        // Se a última fala humana mudou (equipe interagiu de novo), reinicia o ciclo com nova âncora
        const mudouAncora = estadoAtual && Number(estadoAtual.ancora_ms) !== ancoraMs;
        const estadoEfetivo = mudouAncora
          ? { ...estadoAtual, ancora_ms: ancoraMs, toques_enviados: 0, status: "ativo", reagendado_para: null }
          : estadoAtual;

        const horasUteis = calcularHorasUteisEntre(ancoraMs, agoraMs, config);
        // Acionamento manual pela tag chamar-bia usa sempre tom de retomada amigável (Toque 1)
        const passo = forcarBia
          ? { acao: "enviar_manual_tag", toqueNumero: 1 }
          : decidirProximoPassoFollowup({
              stageChave,
              horasUteis,
              estadoAtual: estadoEfetivo,
              agoraMs,
              config,
            });

        if (
          passo.acao === "aguardar_tempo" ||
          passo.acao === "aguardar_intervalo_toque" ||
          passo.acao === "aguardar_reagendamento" ||
          passo.acao === "aguardar_ttl"
        ) {
          resumo.aguardandoTempo++;
          continue;
        }

        if (passo.acao === "baixa_ttl") {
          const aplicarBaixa = !dryRun && flags.followupAtivo;
          if (aplicarBaixa) {
            const hash = crypto
              .createHash("sha1")
              .update(`followup-ttl:${opp.id}:${stageChave}`)
              .digest("hex")
              .slice(0, 10);
            const chaveNota = `[IA-FOLLOWUP-TTL:${hash}]`;
            const notas = await ghl.getContactNotes(cid);
            if (!notas.some((n) => String(n.body || "").includes(chaveNota))) {
              await ghl.createContactNote(
                cid,
                `Encerrado pela cadencia de follow-up (Bia) apos ${estadoEfetivo?.toques_enviados || 0} toques e ${horasUteis}h uteis sem resposta.\n${chaveNota}`
              );
            }
            await ghl.updateOpportunity(opp.id, {
              pipelineStageId: config.ghl.etapas.perdido,
              status: "lost",
              customFields: [
                {
                  id: config.camposComerciais.motivoPerda.ghlFieldId,
                  field_value: "Sem Resposta / Sumiu",
                },
              ],
            });
            await repo.salvarFollowupEstado({
              locationId: ghl.locationId,
              opportunityId: opp.id,
              contactId: cid,
              stageChave,
              ancoraMs,
              toquesEnviados: estadoEfetivo?.toques_enviados || 0,
              status: "encerrado_ttl",
              mensagensIaIds,
            });
            resumo.baixasAplicadas++;
          } else {
            resumo.baixasSimuladas++;
          }
          resumo.detalhes.push({ acao: "baixa_ttl", stageChave, oppId: opp.id, horasUteis, aplicado: aplicarBaixa });
          continue;
        }

        if (
          passo.acao === "enviar_toque" ||
          passo.acao === "enviar_reagendado" ||
          passo.acao === "enviar_manual_tag"
        ) {
          const { messages: reaisEnriquecidas } = await enriquecerMensagensComTranscricoes({
            locationId: ghl.locationId,
            messages: reais.slice(-18),
            repo,
          });
          const historicoLinhas = prepararHistoricoParaIA(reaisEnriquecidas, 18);
          const etapaParaPrompt =
            stageChave === "novoLead" || stageChave === "orcamentoEnviado"
              ? stageChave
              : "orcamentoEnviado";

          const { decisao } = await gerarFollowupComIA({
            historicoLinhas,
            contexto: {
              etapa_atual: etapaParaPrompt,
              toque_numero: passo.toqueNumero,
              nome_cliente: contact.firstName || null,
              valor_orcado: Number(opp.monetaryValue) > 0 ? Number(opp.monetaryValue) : null,
              horas_sem_resposta: Math.round(horasUteis),
              ultima_direcao: direcaoEfetiva,
              tags: tagsNorm,
              motivo_disparo:
                passo.acao === "enviar_manual_tag"
                  ? "acionamento_manual_tag_chamar_bia"
                  : passo.acao === "enviar_reagendado"
                    ? `retorno_combinado_pelo_cliente (${passo.motivoReagendamento})`
                    : "cadencia_padrao",
            },
            validarHorarioComercial: false,
            forcarManual: forcarBia,
            agora,
          });

          // Cliente pediu retorno em data futura na conversa anterior -> grava reagendamento no Neon!
          if (decisao.acao_recomendada === "aguardar_data" && decisao.retomar_em_data) {
            const reagendadoIso = ajustarDataParaJanelaComercial(decisao.retomar_em_data, 9, config);
            if (!dryRun && reagendadoIso) {
              await repo.salvarFollowupEstado({
                locationId: ghl.locationId,
                opportunityId: opp.id,
                contactId: cid,
                stageChave,
                ancoraMs,
                toquesEnviados: estadoEfetivo?.toques_enviados || 0,
                reagendadoPara: reagendadoIso,
                reagendamentoMotivo: decisao.motivo_decisao,
                status: "reagendado",
                mensagensIaIds,
              });
            }
            resumo.reagendados++;
            resumo.detalhes.push({
              acao: "reagendado",
              stageChave,
              oppId: opp.id,
              reagendadoPara: reagendadoIso,
              motivo: decisao.motivo_decisao,
            });
            continue;
          }

          if (!decisao.deve_enviar || !decisao.mensagem_sugerida) {
            resumo.ignorados++;
            resumo.detalhes.push({
              acao: decisao.acao_recomendada,
              stageChave,
              oppId: opp.id,
              motivo: decisao.motivo_decisao,
            });
            continue;
          }

          disparosNestaRodada++;
          const podeEnviarReal = !dryRun && flags.followupAtivo;
          let ghlMessageId = null;

          if (podeEnviarReal) {
            const respEnvio = await ghl.sendMessage({
              contactId: cid,
              message: decisao.mensagem_sugerida,
              type: "SMS",
            });
            ghlMessageId = String(respEnvio?.messageId || respEnvio?.id || "");
            const novosIds = ghlMessageId ? [...mensagensIaIds, ghlMessageId] : mensagensIaIds;

            // Marca no card da oportunidade que recebeu Follow-up Bia
            const statusIaFieldId = config?.camposComerciais?.statusIa?.ghlFieldId;
            if (statusIaFieldId && typeof ghl.updateOpportunity === "function") {
              await ghl
                .updateOpportunity(opp.id, {
                  customFields: [{ id: statusIaFieldId, field_value: "Follow-up Bia" }],
                })
                .catch(() => {});
            }

            // Se era retorno combinado ou acionamento manual chamar-bia, reancora o relógio para hoje
            const novaAncoraMs =
              passo.acao === "enviar_reagendado" || passo.acao === "enviar_manual_tag" ? agoraMs : ancoraMs;
            const novosToques =
              passo.acao === "enviar_reagendado" || passo.acao === "enviar_manual_tag" ? 1 : passo.toqueNumero;

            // Remove a tag chamar-bia (e sem-follow) após disparo manual para nunca repetir
            if (forcarBia) {
              const tagsRemover = [TAG_CHAMAR_BIA, "sem-follow", "sem-followup"].filter((t) =>
                tagsNorm.includes(t)
              );
              if (tagsRemover.length) {
                await ghl.removeContactTags(cid, tagsRemover).catch(() => {});
              }
            }

            await repo.salvarFollowupEstado({
              locationId: ghl.locationId,
              opportunityId: opp.id,
              contactId: cid,
              stageChave,
              ancoraMs: novaAncoraMs,
              toquesEnviados: novosToques,
              ultimoToqueEm: agora.toISOString(),
              reagendadoPara: null,
              reagendamentoMotivo: null,
              status: "ativo",
              mensagensIaIds: novosIds,
              ultimoTextoIa: decisao.mensagem_sugerida,
            });
            resumo.enviados++;
          } else {
            resumo.simuladosEnvio++;
          }

          await repo.registrarFollowupLog({
            locationId: ghl.locationId,
            opportunityId: opp.id,
            contactId: cid,
            tipo: passo.acao,
            toqueNumero: passo.toqueNumero,
            modo: podeEnviarReal ? "ativo" : "dry_run",
            decisao,
            mensagemEnviada: decisao.mensagem_sugerida,
            ghlMessageId,
            statusExecucao: podeEnviarReal ? "enviado" : "simulado",
          });

          resumo.detalhes.push({
            acao: podeEnviarReal ? "enviado" : "simulado_envio",
            stageChave,
            oppId: opp.id,
            toqueNumero: passo.toqueNumero,
            horasUteis,
            mensagem: decisao.mensagem_sugerida,
          });
        }
      } catch (err) {
        resumo.erros++;
        console.error(`[followup-rodada] Erro em opp ${opp.id}:`, err.message);
      }
    }
  }

  // Se novos alertas de SLA foram agendados nesta rodada (carência já vencida), envia imediatamente na mesma rodada!
  if (!dryRun && resumo.slaAgendados > 0) {
    const extras = await processarAlertasEmergenciaisPendentes({
      ghl,
      repo,
      config,
      flags,
      dryRun,
      agora,
    });
    if (resumo.alertas && extras) {
      resumo.alertas.verificados += extras.verificados;
      resumo.alertas.enviados += extras.enviados;
      resumo.alertas.simulados += extras.simulados;
      resumo.alertas.canceladosEquipeRespondeu += extras.canceladosEquipeRespondeu;
      resumo.alertas.canceladosOportunidadeEncerrada += extras.canceladosOportunidadeEncerrada;
      resumo.alertas.erros += extras.erros;
    }
  }

  return resumo;
}

/**
 * Trata resposta INBOUND de um cliente que estava em follow-up ativo da Bia (4 ramos + alerta 15 min).
 */
export async function tratarRespostaFollowupAtivo({
  ghl,
  repo,
  contact,
  oportunidade,
  etapaAtualChave,
  messages,
  config = getClienteConfig(),
  flags = getFeatureFlags(),
  modoSomenteLeitura = false,
}) {
  const reais = filtrarMensagensReais(messages);
  const ultima = reais[reais.length - 1];
  if (!ultima) return null;

  // Se a última mensagem foi da EQUIPE (outbound humano), cancela qualquer alerta pendente desse contato!
  if (ultima.direction === "outbound" && !ehMensagemDaBia(ultima, [])) {
    if (!modoSomenteLeitura) {
      await repo.cancelarAlertasPendentesContato(ghl.locationId, contact.id, "equipe_respondeu");
    }
    return null;
  }

  if (ultima.direction !== "inbound") return null;

  const estadoAtivo = await repo.obterFollowupAtivoPorContato(ghl.locationId, contact.id);
  if (!estadoAtivo) return null;

  const blocoCliente = extrairBlocoUltimasMensagensCliente(reais);
  const { decisao } = await classificarRespostaFollowup({
    ultimoFollowupEnviado: estadoAtivo.ultimo_texto_ia || "",
    mensagemCliente: blocoCliente.texto,
    etapaAtual: etapaAtualChave,
    nomeCliente: contact.firstName || null,
  });

  const podeEnviarReal = !modoSomenteLeitura && flags.followupAtivo;

  if (decisao.ramo === "reagendamento" && decisao.retomar_em_data) {
    const reagendadoIso = ajustarDataParaJanelaComercial(decisao.retomar_em_data, 9, config);
    if (!modoSomenteLeitura && reagendadoIso) {
      await repo.salvarFollowupEstado({
        locationId: ghl.locationId,
        opportunityId: estadoAtivo.opportunity_id,
        contactId: contact.id,
        stageChave: estadoAtivo.stage_chave,
        ancoraMs: Number(estadoAtivo.ancora_ms),
        toquesEnviados: Number(estadoAtivo.toques_enviados || 0),
        reagendadoPara: reagendadoIso,
        reagendamentoMotivo: decisao.nota_interna || "Cliente pediu nova data",
        status: "reagendado",
        mensagensIaIds: estadoAtivo.mensagens_ia_ids || [],
      });
    }
  } else if (!modoSomenteLeitura) {
    await repo.encerrarFollowupPorContato(ghl.locationId, contact.id, `respondido_${decisao.ramo}`);
  }

  // Envia resposta da Bia nos ramos A, B ou C (Ramo D = silêncio total!)
  let ghlMessageId = null;
  if (podeEnviarReal && decisao.deve_responder && decisao.mensagem_resposta) {
    const resp = await ghl.sendMessage({
      contactId: contact.id,
      message: decisao.mensagem_resposta,
      type: "SMS",
    });
    ghlMessageId = String(resp?.messageId || resp?.id || "");
  }

  // Nota interna e alerta emergencial com carência de 15 min (apenas casos críticos!)
  if (!modoSomenteLeitura) {
    if (decisao.nota_interna) {
      await ghl
        .createContactNote(
          contact.id,
          `[Bia Follow-up | Ramo: ${decisao.ramo}] ${decisao.nota_interna}`
        )
        .catch(() => {});
    }

    const tipoAlerta =
      decisao.alerta_emergencial ||
      (decisao.ramo === "duvida_humano" &&
      ehPerguntaCliente({ direction: "inbound", body: blocoCliente.texto })
        ? "duvida_sem_resposta"
        : null);

    if (tipoAlerta && !alertasEstaoPausados(Date.now(), config)) {
      const chaveDedup = `emerg:${contact.id}:${ultima.id || Date.parse(ultima.dateAdded || Date.now())}`;
      await repo.agendarAlertaEmergencial({
        locationId: ghl.locationId,
        contactId: contact.id,
        opportunityId: oportunidade?.id || estadoAtivo.opportunity_id,
        tipo: tipoAlerta,
        resumo: decisao.nota_interna || blocoCliente.texto.slice(0, 180),
        chaveDedup,
        delayMinutos: flags.alertaDelayMinutos || 20,
      });
    }

    await repo.registrarFollowupLog({
      locationId: ghl.locationId,
      opportunityId: oportunidade?.id || estadoAtivo.opportunity_id,
      contactId: contact.id,
      tipo: `resposta_${decisao.ramo}`,
      modo: podeEnviarReal ? "ativo" : "dry_run",
      decisao,
      mensagemEnviada: decisao.mensagem_resposta,
      ghlMessageId,
      statusExecucao: decisao.deve_responder ? (podeEnviarReal ? "respondido" : "simulado") : "silencio_conservador",
    });
  }

  return decisao;
}
