import { getClienteConfig, getFeatureFlags } from "./config.js";
import { executarComFallbackGemini } from "./followup.js";
import { alertasEstaoPausados, estaDentroJanelaComercial } from "./followup-relogio.js";
import { filtrarMensagensReais } from "./followup-motor.js";
import { avaliarElegibilidadeContato, normalizarTags } from "./movimentacao.js";

const TAGS_EXCLUSAO = new Set(["ignorar", "equipe", "vaga-emprego"]);

const RE_PREFIXO_BOT_GRUPO =
  /^\s*\*?(?:ALERTA GITEX|CONFER[ÊE]NCIA DE BAIXA|Baixa aplicada)\b/i;

const RE_REPLY_STEVO = /Reply message:\s*([\s\S]*?)\s*(?:➡️|->|Message:)\s*(?:Message:\s*)?([\s\S]*)/i;

const RE_GANHO =
  /\b(ganho|ganhou|pago|pagou|quitado|quitou|efetuou\s+o\s+pagamento|j[aá]\s+pagou|pode\s+dar\s+baixa|dar\s+baixa\s+como\s+ganho|fechou\s+e\s+pagou|recebido|recebemos)\b/i;

const RE_PERDIDO =
  /\b(perdido|perdeu|cancelou|cancelado|desistiu|n[aã]o\s+fez|nao\s+fez|n[aã]o\s+fechou|nao\s+fechou|n[aã]o\s+realizou|nao\s+realizou|n[aã]o\s+quis|nao\s+quis)\b/i;

const RE_NAO_BAIXAR_AINDA =
  /\b(ainda\s+n[aã]o|ainda\s+nao|n[aã]o\s+pagou|nao\s+pagou|falta\s+pagar|pendente|espera|aguard|vou\s+confirmar|vou\s+ver|reagend|remarc)\b/i;

export function ehMensagemDoProprioBotNoGrupo(msg) {
  const body = String(msg?.body || "").trim();
  if (!body) return true;
  return RE_PREFIXO_BOT_GRUPO.test(body);
}

/**
 * Extrai valor monetário em reais (ex.: "R$ 480", "480,00", "1.250,50", "ganho 450")
 * ignorando o código #12 e números de telefone.
 */
export function extrairValorMonetarioTexto(texto) {
  const limpo = String(texto || "")
    .replace(/#\d+/g, " ")
    .replace(/\b\d{8,}\b/g, " ")
    .replace(/\(\d{2}\)\s*\d{4,5}-?\d{4}/g, " ");

  const mReais = limpo.match(/r\$\s*(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)/i);
  const mSolto =
    mReais ||
    limpo.match(/(?:ganho|pago|pagou|valor|pix|dinheiro|cart[aã]o|por)\s+(?:de\s+)?(\d{2,5}(?:[.,]\d{1,2})?)\b/i) ||
    limpo.match(/\b(\d{2,5}(?:[.,]\d{1,2})?)\s*reais\b/i);

  if (!mSolto?.[1]) return null;
  const raw = mSolto[1];
  const normalizado = raw.includes(",")
    ? raw.replace(/\./g, "").replace(",", ".")
    : raw.replace(/\.(?=\d{3}\b)/g, "");
  const num = Number(normalizado);
  if (!Number.isFinite(num) || num < 20 || num > 100_000) return null;
  return Math.round(num * 100) / 100;
}

function formatarReais(valor) {
  const num = Number(valor);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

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

export function montarMensagemPerguntaBaixa({ codigo, nomeCliente, phone = null, valorAtual, horasEmEtapa }) {
  const dias = Math.max(1, Math.floor((Number(horasEmEtapa) || 24) / 24));
  const tempoTxt = dias === 1 ? "mais de 1 dia" : `${dias} dias`;
  const valorFmt = formatarReais(valorAtual);
  const detalheValor = valorFmt ? ` (valor atual: ${valorFmt})` : "";
  const telLegivel = formatarTelefoneLegivel(phone);
  const waLink = formatarLinkWaMe(phone);

  return [
    `*CONFERÊNCIA DE BAIXA #${codigo} — SERVIÇO REALIZADO*`,
    "",
    `*Cliente:* ${nomeCliente}`,
    `*Status:* Está em Serviço Realizado há ${tempoTxt}${detalheValor}.`,
    `*Ação:* Esse cliente já efetuou o pagamento? *Responda esta mensagem* informando se já pagou (e o valor, se mudou) ou se não fechou para darmos baixa automática no CRM.`,
    telLegivel ? `*Telefone:* ${telLegivel}` : null,
    waLink ? `*WhatsApp:* ${waLink}` : null,
  ]
    .filter((l) => l !== null)
    .join("\n");
}

export function montarMensagemConfirmacaoBaixa({ codigo, nomeCliente, acao, valorFinal = null }) {
  const valorFmt = acao === "ganho" ? formatarReais(valorFinal) : null;
  const sufixoValor = valorFmt ? ` (${valorFmt})` : "";
  const acaoFeita =
    acao === "ganho"
      ? `Oportunidade marcada como *Ganho* no CRM${sufixoValor} e nota interna registrada.`
      : `Oportunidade marcada como *Perdido* no CRM (movida para a coluna Perdido) e nota interna registrada.`;
  return [
    `*Baixa aplicada (#${codigo})*`,
    `*Cliente:* ${nomeCliente}`,
    `*O que foi feito:* ${acaoFeita}`,
  ].join("\n");
}

/**
 * Extrai código e texto real SOMENTE quando a mensagem usa a função "Responder" (Reply)
 * do WhatsApp em cima de uma mensagem de *CONFERÊNCIA DE BAIXA #codigo*.
 */
export function extrairReplyConferencia(textoBruto, conferenciasAguardando = []) {
  const texto = String(textoBruto || "").trim();
  if (!texto || conferenciasAguardando.length === 0) return null;

  const mReply = texto.match(RE_REPLY_STEVO);
  if (!mReply) return null;

  const citado = mReply[1] || "";
  const corpoResposta = (mReply[2] || "").trim();
  if (!corpoResposta) return null;

  const mCodCitado = citado.match(/CONFER[ÊE]NCIA DE BAIXA\s*#(\d+)/i);
  if (!mCodCitado) return null;

  const codigo = Number(mCodCitado[1]);
  const porCodigo = new Map(conferenciasAguardando.map((c) => [Number(c.id), c]));
  if (!porCodigo.has(codigo)) return null;

  return { codigo, corpoResposta, conferencia: porCodigo.get(codigo) };
}

/**
 * Resolve de forma determinística (custo zero) uma resposta feita via Reply do WhatsApp
 * em cima da mensagem "*CONFERÊNCIA DE BAIXA #codigo*".
 */
export function detectarComandoBaixaDeterministico(textoBruto, conferenciasAguardando = []) {
  const reply = extrairReplyConferencia(textoBruto, conferenciasAguardando);
  if (!reply) return null;

  const { codigo, corpoResposta } = reply;

  // Se disse explicitamente que ainda não pagou / vai confirmar / reagendou, não dá baixa!
  if (RE_NAO_BAIXAR_AINDA.test(corpoResposta)) return null;

  const ehPerdido = RE_PERDIDO.test(corpoResposta);
  const ehGanho = RE_GANHO.test(corpoResposta) || /^\s*sim[\s!.,]*$/i.test(corpoResposta);

  if (ehPerdido && !ehGanho) {
    return {
      codigo,
      acao: "perdido",
      valor: null,
      origem: "deterministico",
      motivo: corpoResposta.slice(0, 140),
    };
  }

  if (ehGanho && !ehPerdido) {
    return {
      codigo,
      acao: "ganho",
      valor: extrairValorMonetarioTexto(corpoResposta),
      origem: "deterministico",
      motivo: corpoResposta.slice(0, 140),
    };
  }

  return null;
}

const PROMPT_INTERPRETAR_BAIXA_GRUPO = `# Interpretador de Baixas no Grupo Interno — GITEX Limeira

Você lê mensagens recentes enviadas pela equipe ou proprietário no grupo interno de WhatsApp (GITEX avisos GRUPO) para identificar se houve confirmação CLARA de baixa (Ganho/Pago ou Perdido/Cancelado) para algum dos clientes listados em "conferencias_aguardando".

Regras rígidas de segurança:
- Só retorne uma decisão quando houver CERTEZA (>= 0.90) de QUAL cliente da lista está sendo respondido E se a equipe confirmou "ganho" (pagou / pode dar baixa / concluído e pago) ou "perdido" (cancelou / não fez / desistiu).
- Se a mensagem disser que o cliente AINDA NÃO pagou, que está pendente, que vai verificar, que reagendou, ou for conversa genérica ("a blz", "ok", "respondido", "bom dia"), NÃO inclua na lista de decisões!
- Se houver valor pago mencionado (ex.: "pagou 480", "R$ 520 no pix"), retorne o número em "valor" (ex.: 480); caso contrário, null.
- Nunca invente um código que não esteja em "conferencias_aguardando".

Retorne EXCLUSIVAMENTE JSON válido:
{
  "decisoes": [
    {
      "codigo": 1,
      "acao": "ganho",
      "valor": 480,
      "confianca": 0.96,
      "msg_id": "id_da_mensagem",
      "motivo": "Atendente confirmou que João pagou R$ 480 e liberou a baixa."
    }
  ]
}`;

export async function interpretarRespostasBaixaComIA({
  mensagensHumanas = [],
  conferenciasAguardando = [],
}) {
  if (!process.env.GEMINI_API_KEY) return [];
  if (mensagensHumanas.length === 0 || conferenciasAguardando.length === 0) return [];

  try {
    const userPrompt = JSON.stringify(
      {
        conferencias_aguardando: conferenciasAguardando.map((c) => ({
          codigo: Number(c.id),
          nome_cliente: c.nome_cliente,
          valor_atual: c.valor_atual ? Number(c.valor_atual) : null,
          enviado_em: c.enviado_em,
        })),
        mensagens_recentes_grupo: mensagensHumanas.slice(-15).map((m) => ({
          msg_id: String(m.id || ""),
          data: m.dateAdded || null,
          texto: String(m.body || "").replace(/\s+/g, " ").trim().slice(0, 400),
        })),
      },
      null,
      2
    );

    const res = await executarComFallbackGemini({
      systemPrompt: PROMPT_INTERPRETAR_BAIXA_GRUPO,
      userPrompt,
      temperature: 0.1,
    });

    const codigosValidos = new Set(conferenciasAguardando.map((c) => Number(c.id)));
    const lista = Array.isArray(res.parsed?.decisoes) ? res.parsed.decisoes : [];
    return lista
      .filter((d) => {
        const cod = Number(d?.codigo);
        const conf = Number(d?.confianca || 0);
        return (
          codigosValidos.has(cod) &&
          (d?.acao === "ganho" || d?.acao === "perdido") &&
          conf >= 0.9
        );
      })
      .map((d) => {
        const v = Number(d.valor);
        return {
          codigo: Number(d.codigo),
          acao: d.acao,
          valor: Number.isFinite(v) && v >= 20 && v <= 100_000 ? Math.round(v * 100) / 100 : null,
          msgId: d.msg_id ? String(d.msg_id) : null,
          origem: "ia",
          motivo: String(d.motivo || "Confirmado no grupo").slice(0, 180),
        };
      });
  } catch (err) {
    console.warn(`[conferencia-baixa] Falha na interpretação IA: ${err.message}`);
    return [];
  }
}

/**
 * Executa a rotina bidirecional de Conferência de Baixa no GITEX avisos GRUPO:
 * 1) Lê respostas da equipe/proprietário no grupo e dá baixa automática (Won/Lost) no GHL.
 * 2) Envia novas perguntas para cards em Serviço Realizado abertos há mais de 24h (dentro do expediente).
 */
export async function executarConferenciaBaixaGrupo({
  ghl,
  repo,
  config = getClienteConfig(),
  flags = getFeatureFlags(),
  dryRun = true,
  agora = new Date(),
  ignorarJanelaComercial = false,
  interpretarIaFn = interpretarRespostasBaixaComIA,
} = {}) {
  const cfgBaixa = config?.followup?.conferenciaBaixa || {};
  const grupoContactId = config?.ghl?.grupoAvisos?.contactId;
  const stageRealizado = config?.ghl?.etapas?.servicoRealizado;
  const stagePerdido = config?.ghl?.etapas?.perdido;

  const resumo = {
    ok: true,
    executada: false,
    dryRun,
    aguardandoAtivas: 0,
    resolvidosManualmente: 0,
    baixasGanho: 0,
    baixasPerdido: 0,
    perguntasEnviadas: 0,
    perguntasSimuladas: 0,
    erros: 0,
    detalhes: [],
  };

  if (cfgBaixa.ativa === false || !grupoContactId || !stageRealizado) {
    return resumo;
  }
  resumo.executada = true;

  const agoraMs = agora.getTime();
  const podeEscrever = !dryRun && flags.followupAtivo;

  // ── FASE 1: Revalidar conferências aguardando e ler respostas no grupo (roda 24/7!) ──
  const aguardandoBruto = await repo.listarConferenciasAguardando(ghl.locationId, 25);
  const aguardandoAtivas = [];

  for (const conf of aguardandoBruto) {
    try {
      const opp =
        typeof ghl.getOpportunity === "function"
          ? await ghl.getOpportunity(conf.opportunity_id).catch(() => null)
          : null;
      const statusOpp = String(opp?.status || "open").toLowerCase();
      if (opp && statusOpp !== "open") {
        if (podeEscrever) {
          await repo.resolverConferenciaBaixa({
            id: conf.id,
            status: "resolvido_manual",
            motivoResolucao: `Status já alterado manualmente no CRM (${statusOpp})`,
          });
        }
        resumo.resolvidosManualmente++;
        continue;
      }
      aguardandoAtivas.push(conf);
    } catch (err) {
      resumo.erros++;
      console.error(`[conferencia-baixa] Erro ao revalidar #${conf.id}:`, err.message);
    }
  }

  resumo.aguardandoAtivas = aguardandoAtivas.length;

  if (aguardandoAtivas.length > 0) {
    const maisAntigaMs = Math.min(
      ...aguardandoAtivas
        .map((c) => Date.parse(c.enviado_em || 0))
        .filter((ms) => Number.isFinite(ms))
    );

    const { messages } = await ghl.getRecentMessages(grupoContactId, 25).catch(() => ({ messages: [] }));
    const reaisGrupo = filtrarMensagensReais(messages);
    const mensagensHumanas = reaisGrupo.filter((m) => {
      if (ehMensagemDoProprioBotNoGrupo(m)) return false;
      const msgMs = Date.parse(m.dateAdded || 0);
      if (Number.isFinite(maisAntigaMs) && Number.isFinite(msgMs) && msgMs < maisAntigaMs) {
        return false;
      }
      return true;
    });

    const decisoesPorCodigo = new Map();
    const repliesParaIa = [];

    // 1a. Considera APENAS mensagens que usaram a função "Responder" (Reply) do WhatsApp na pergunta de conferência!
    for (const msg of mensagensHumanas) {
      const reply = extrairReplyConferencia(msg.body, aguardandoAtivas);
      if (!reply) continue;

      const det = detectarComandoBaixaDeterministico(msg.body, aguardandoAtivas);
      if (det) {
        decisoesPorCodigo.set(det.codigo, { ...det, msgId: String(msg.id || "") });
      } else {
        repliesParaIa.push({
          ...msg,
          body: `[Reply da Conferência #${reply.codigo} — ${reply.conferencia.nome_cliente}] ${reply.corpoResposta}`,
          _codigoReply: reply.codigo,
        });
      }
    }

    // 1b. Interpretação IA apenas para Replies em linguagem livre (ex.: "fez o pix hoje cedo de 480")
    const codigosReplyPendentes = new Set(
      repliesParaIa.map((m) => m._codigoReply).filter((c) => !decisoesPorCodigo.has(c))
    );
    const restantes = aguardandoAtivas.filter((c) => codigosReplyPendentes.has(Number(c.id)));
    if (restantes.length > 0 && repliesParaIa.length > 0 && typeof interpretarIaFn === "function") {
      const decisoesIa = await interpretarIaFn({
        mensagensHumanas: repliesParaIa.filter((m) => codigosReplyPendentes.has(m._codigoReply)),
        conferenciasAguardando: restantes,
      });
      for (const dec of decisoesIa || []) {
        if (!decisoesPorCodigo.has(dec.codigo)) {
          decisoesPorCodigo.set(dec.codigo, dec);
        }
      }
    }

    // 1c. Aplicar baixas confirmadas no GHL + confirmar no grupo
    const mapaConf = new Map(aguardandoAtivas.map((c) => [Number(c.id), c]));
    for (const [codigo, dec] of decisoesPorCodigo.entries()) {
      const conf = mapaConf.get(codigo);
      if (!conf) continue;

      try {
        const valorFinal = dec.valor || (conf.valor_atual ? Number(conf.valor_atual) : null);

        if (podeEscrever) {
          if (dec.acao === "ganho") {
            const payloadOpp = { status: "won" };
            if (dec.valor) payloadOpp.monetaryValue = dec.valor;
            await ghl.updateOpportunity(conf.opportunity_id, payloadOpp);
            await ghl
              .createContactNote(
                conf.contact_id,
                `[IA-BAIXA-GRUPO #${codigo}] Marcado como Ganho após confirmação no GITEX avisos GRUPO. (${dec.motivo})`
              )
              .catch(() => {});
            await repo.resolverConferenciaBaixa({
              id: conf.id,
              status: "baixado_ganho",
              valorInformado: dec.valor,
              ghlMsgRespostaId: dec.msgId,
              motivoResolucao: dec.motivo,
            });
          } else {
            const payloadOpp = { status: "lost" };
            if (stagePerdido) payloadOpp.pipelineStageId = stagePerdido;
            await ghl.updateOpportunity(conf.opportunity_id, payloadOpp);
            await ghl
              .createContactNote(
                conf.contact_id,
                `[IA-BAIXA-GRUPO #${codigo}] Marcado como Perdido após confirmação no GITEX avisos GRUPO. (${dec.motivo})`
              )
              .catch(() => {});
            await repo.resolverConferenciaBaixa({
              id: conf.id,
              status: "baixado_perdido",
              ghlMsgRespostaId: dec.msgId,
              motivoResolucao: dec.motivo,
            });
          }

          const msgConfirm = montarMensagemConfirmacaoBaixa({
            codigo,
            nomeCliente: conf.nome_cliente,
            acao: dec.acao,
            valorFinal,
          });
          try {
            await ghl.sendMessage({
              contactId: grupoContactId,
              message: msgConfirm,
              type: "SMS",
              replyMessageId: dec.msgId || null,
            });
          } catch {
            // Fallback seguro caso o provedor rejeite replyMessageId
            await ghl.sendMessage({ contactId: grupoContactId, message: msgConfirm, type: "SMS" });
          }
        }

        if (dec.acao === "ganho") resumo.baixasGanho++;
        else resumo.baixasPerdido++;

        resumo.detalhes.push({
          acao: podeEscrever ? `baixa_${dec.acao}` : `simular_baixa_${dec.acao}`,
          codigo,
          opportunityId: conf.opportunity_id,
          nome: conf.nome_cliente,
          valor: valorFinal,
          origem: dec.origem,
        });
      } catch (err) {
        resumo.erros++;
        console.error(`[conferencia-baixa] Erro ao aplicar baixa #${codigo}:`, err.message);
      }
    }
  }

  // ── FASE 2: Enviar novas perguntas para cards em Serviço Realizado há > 24h (só no expediente e fora de recesso!) ──
  const dentroJanela = estaDentroJanelaComercial(agoraMs, config);
  if ((!dentroJanela && !ignorarJanelaComercial) || alertasEstaoPausados(agoraMs, config)) {
    return resumo;
  }

  const horasMin = Math.max(1, Number(cfgBaixa.horasMinimasEmServicoRealizado || 24));
  const maxPerguntas = Math.max(1, Math.min(10, Number(cfgBaixa.maxPerguntasPorRodada || 3)));
  const limiteMs = horasMin * 60 * 60 * 1000;

  const oppsRealizado = (await ghl.getOpportunitiesByStage(config.ghl.pipelineId, stageRealizado)).filter(
    (o) => String(o.status || "open").toLowerCase() === "open"
  );

  let perguntasNestaRodada = 0;

  for (const opp of oppsRealizado) {
    if (perguntasNestaRodada >= maxPerguntas) break;
    const cid = opp.contactId || opp.contact?.id;
    if (!cid) continue;

    try {
      const refMs = Date.parse(opp.lastStageChangeAt || opp.updatedAt || opp.createdAt || 0);
      if (!Number.isFinite(refMs) || agoraMs - refMs < limiteMs) continue;

      const jaExiste = await repo.obterConferenciaBaixa(ghl.locationId, opp.id);
      if (jaExiste) continue;

      const contact = await ghl.getContact(cid).catch(() => null);
      if (!contact) continue;
      const tagsNorm = normalizarTags(contact.tags);
      if (tagsNorm.some((t) => TAGS_EXCLUSAO.has(t))) continue;

      const eleg = avaliarElegibilidadeContato(contact, config);
      if (!eleg.elegivel) continue;

      const nomeCliente =
        [contact?.firstName, contact?.lastName].filter(Boolean).join(" ").trim() ||
        contact?.contactName ||
        opp.name ||
        "Cliente";
      const valorAtual = Number(opp.monetaryValue || 0) > 0 ? Number(opp.monetaryValue) : null;
      const horasEmEtapa = Math.round(((agoraMs - refMs) / (60 * 60 * 1000)) * 10) / 10;

      perguntasNestaRodada++;

      if (podeEscrever) {
        const criada = await repo.criarConferenciaBaixa({
          locationId: ghl.locationId,
          opportunityId: opp.id,
          contactId: cid,
          nomeCliente,
          valorAtual,
        });
        if (!criada) continue;

        const textoPergunta = montarMensagemPerguntaBaixa({
          codigo: criada.id,
          nomeCliente,
          phone: contact?.phone,
          valorAtual,
          horasEmEtapa,
        });
        const resp = await ghl.sendMessage({
          contactId: grupoContactId,
          message: textoPergunta,
          type: "SMS",
        });
        const msgId = String(resp?.messageId || resp?.id || "");
        await repo.atualizarMsgPerguntaConferencia(criada.id, msgId);
        resumo.perguntasEnviadas++;
        resumo.detalhes.push({
          acao: "pergunta_baixa_enviada",
          codigo: Number(criada.id),
          opportunityId: opp.id,
          nome: nomeCliente,
          horasEmEtapa,
        });
      } else {
        resumo.perguntasSimuladas++;
        resumo.detalhes.push({
          acao: "simular_pergunta_baixa",
          opportunityId: opp.id,
          nome: nomeCliente,
          valorAtual,
          horasEmEtapa,
        });
      }
    } catch (err) {
      resumo.erros++;
      console.error(`[conferencia-baixa] Erro ao enviar pergunta para ${opp.id}:`, err.message);
    }
  }

  return resumo;
}
