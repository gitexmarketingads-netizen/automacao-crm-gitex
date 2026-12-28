import crypto from "node:crypto";
import { QueueClient } from "@vercel/queue";
import { criarBanco, criarRepositorio } from "../lib/banco.js";
import { getClienteConfig, getFeatureFlags } from "../lib/config.js";
import { criarClienteGHL } from "../lib/ghl.js";
import { analisarConversaComIA } from "../lib/ia.js";
import {
  ehMensagemDaBia,
  filtrarMensagensReais,
  tratarRespostaFollowupAtivo,
} from "../lib/followup-motor.js";
import { ehMensagemDaCamila, tratarRespostaPosVendaAtivo } from "../lib/pos-venda-ia.js";
import {
  aplicarPlanoNoGHL,
  avaliarElegibilidadeContato,
  montarPlanoDeAcoes,
  selecionarOportunidadeAlvo,
} from "../lib/movimentacao.js";
import { prepararHistoricoParaIA, sanitizarDecisaoParaBanco } from "../lib/privacidade.js";
import { enriquecerMensagensComTranscricoes } from "../lib/transcricao.js";

const flagsIniciais = getFeatureFlags();
const queue = new QueueClient({ region: flagsIniciais.queueRegion });

function formatarDataAtualBrasilia(data = new Date()) {
  const partes = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "long",
    hour12: false,
  }).formatToParts(data);
  const p = Object.fromEntries(partes.map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} (${p.weekday}) GMT-03:00`;
}

function hashContato(contactId) {
  return crypto.createHash("sha256").update(String(contactId || "")).digest("hex").slice(0, 12);
}

export async function processarContato(job, { modoSomenteLeituraLocal = false } = {}) {
  const config = getClienteConfig();
  const flags = getFeatureFlags();
  const locationId = job.locationId || process.env.GHL_LOCATION_ID || config.ghl.locationId;
  const contactId = job.contactId;

  if (!contactId) {
    return { status: "ignorado", motivo: "contactId_ausente" };
  }

  const repo = criarRepositorio(criarBanco());
  await repo.garantirEstrutura();

  const leaseId = crypto.randomUUID();
  let leaseAdquirido = false;

  if (!modoSomenteLeituraLocal) {
    const estado = await repo.adquirirLease(
      locationId,
      contactId,
      job.recheck ? null : job.geracao || null,
      leaseId,
      90
    );
    if (!estado) {
      return { status: "ignorado", motivo: "substituido_por_evento_mais_novo_ou_em_execucao" };
    }
    leaseAdquirido = true;

    // Se for recheck sem nova mensagem, pula chamada à IA
    if (job.recheck && estado.ultima_mensagem_processada_id) {
      // Conferido após carregar mensagens abaixo
      job._ultimaMensagemAnterior = estado.ultima_mensagem_processada_id;
    }
  }

  try {
    const ghl = criarClienteGHL({ locationId });

    // 1. Ler contato e verificar primeiro se há pós-venda ativo (Camila - Pós-Venda)
    const contact = await ghl.getContact(contactId);

    const posVendaSessao = await repo
      .obterPosVendaAtivoPorContato(locationId, contactId)
      .catch(() => null);

    if (posVendaSessao) {
      const { messages: msgsPosVendaBrutas } = await ghl.getRecentMessages(contactId, 20);
      const { messages: msgsPosVenda } = await enriquecerMensagensComTranscricoes({
        locationId,
        messages: msgsPosVendaBrutas,
        repo,
      });
      const resPosVenda = await tratarRespostaPosVendaAtivo({
        ghl,
        repo,
        contact,
        messages: msgsPosVenda,
        config,
        flags,
        modoSomenteLeitura: modoSomenteLeituraLocal,
      });

      if (resPosVenda?.tratado) {
        if (!modoSomenteLeituraLocal) {
          const ultimaPv = msgsPosVenda[msgsPosVenda.length - 1];
          const ultimaPvId = String(ultimaPv?.id || ultimaPv?.messageId || "");
          await repo.marcarProcessado(locationId, contactId, leaseId, ultimaPvId || null);
        }
        return {
          status: "pos_venda_tratado",
          ...resPosVenda,
        };
      }
    }

    const eleg = avaliarElegibilidadeContato(contact, config);
    if (!eleg.elegivel) {
      return { status: "ignorado", motivo: eleg.motivo };
    }

    // 2. Ler oportunidades e selecionar alvo no Funil Principal
    const opps = await ghl.getOpportunitiesByContact(contactId);
    const selecao = selecionarOportunidadeAlvo(opps, config);
    if (!selecao.oportunidade) {
      return { status: "ignorado", motivo: selecao.motivo };
    }
    if (selecao.protegida) {
      return {
        status: "ignorado",
        motivo: selecao.motivo,
        opportunityId: selecao.oportunidade.id,
      };
    }

    // 3. Ler histórico de mensagens e transcrever áudios que o Stevo/Groq não transcreveu (backup)
    const { messages: messagesBrutas } = await ghl.getRecentMessages(contactId, 40);
    const { messages, estatisticas: transcricaoBackup } = await enriquecerMensagensComTranscricoes({
      locationId,
      messages: messagesBrutas,
      repo,
    });
    const historicoLinhas = prepararHistoricoParaIA(messages, 35);
    if (historicoLinhas.length === 0) {
      return { status: "ignorado", motivo: "sem_mensagens_uteis" };
    }

    const ultimaMsg = messages[messages.length - 1];
    const ultimaMsgId = String(
      ultimaMsg?.id ||
        ultimaMsg?.messageId ||
        crypto
          .createHash("sha1")
          .update(`${ultimaMsg?.direction}:${ultimaMsg?.dateAdded}:${ultimaMsg?.body || ""}`)
          .digest("hex")
    );

    if (job.recheck && job._ultimaMensagemAnterior && job._ultimaMensagemAnterior === ultimaMsgId) {
      return { status: "ignorado", motivo: "recheck_sem_nova_mensagem" };
    }

    // Não reclassificar o card quando o evento foi disparado por uma mensagem automática da Bia ou da Camila
    const reaisParaCheck = filtrarMensagensReais(messages);
    const ultimaRealCheck = reaisParaCheck[reaisParaCheck.length - 1];
    if (ehMensagemDaBia(ultimaRealCheck) || ehMensagemDaCamila(ultimaRealCheck)) {
      if (!modoSomenteLeituraLocal) {
        await repo.marcarProcessado(locationId, contactId, leaseId, ultimaMsgId);
      }
      return { status: "ignorado", motivo: "ultima_mensagem_automatica_ia" };
    }

    // 4. Montar contexto atual do card (sem PII)
    const etapaAtualChave =
      Object.entries(config.ghl.etapas).find(([, id]) => id === selecao.oportunidade.pipelineStageId)?.[0] ||
      "desconhecida";

    // 4a. Tratar resposta de follow-up ativo da Bia (4 ramos + alerta emergencial 15 min) e cancelar alertas se equipe respondeu
    let respostaFollowup = null;
    try {
      respostaFollowup = await tratarRespostaFollowupAtivo({
        ghl,
        repo,
        contact,
        oportunidade: selecao.oportunidade,
        etapaAtualChave,
        messages,
        config,
        flags,
        modoSomenteLeitura: modoSomenteLeituraLocal,
      });
    } catch (errFollowup) {
      console.error("[followup-resposta] Erro não-bloqueante:", errFollowup.message);
    }

    const contextoAtual = {
      data_atual_brasilia: formatarDataAtualBrasilia(),
      etapa_atual: etapaAtualChave,
      valor_atual: selecao.oportunidade.monetaryValue || 0,
      possui_proprietario: Boolean(selecao.oportunidade.assignedTo),
      possui_cidade: Boolean(contact.city),
    };

    // 5. Chamar IA (Gemini + fallback)
    const { decisao, provider, model } = await analisarConversaComIA({
      historicoLinhas,
      contextoAtual,
    });

    // 6. Conferir se não chegou mensagem mais nova durante a chamada da IA
    if (!modoSomenteLeituraLocal && job.geracao) {
      const aindaAtual = await repo.geracaoAindaAtual(locationId, contactId, job.geracao);
      if (!aindaAtual) {
        return { status: "descartado", motivo: "nova_mensagem_durante_analise" };
      }
    }

    // 7. Montar plano de ações e aplicar conforme feature flags
    const agendamentosContato =
      decisao.etapa_sugerida === "servicoRealizado"
        ? await ghl.getContactAppointments(contactId).catch(() => [])
        : [];

    const plano = montarPlanoDeAcoes({
      contact,
      oportunidade: selecao.oportunidade,
      decisao,
      mensagens: messages,
      agendamentos: agendamentosContato,
      config,
    });

    const flagsEfetivas = modoSomenteLeituraLocal
      ? { ...flags, escritaCamposAtiva: false, movimentacaoEtapasAtiva: false }
      : flags;

    const execucao = await aplicarPlanoNoGHL({
      ghl,
      contact,
      oportunidade: selecao.oportunidade,
      plano,
      flags: flagsEfetivas,
    });

    const aplicado = Boolean(
      execucao.contatoAtualizado ||
        execucao.camposOportunidadeAtualizados ||
        execucao.etapaMovida ||
        execucao.notaCriada ||
        execucao.agendamentoCriado ||
        execucao.agendamentoAtualizado
    );

    // 8. Salvar resumo sanitizado no Neon (sem conversa integral e sem nomes em claro)
    const registro = await repo.salvarResultado({
      locationId,
      contactId,
      opportunityId: selecao.oportunidade.id,
      modo: aplicado ? "ativo" : "preview",
      decisao: sanitizarDecisaoParaBanco(decisao),
      aplicado,
      resumoExecucao: {
        provider,
        model,
        etapaAtual: etapaAtualChave,
        etapaSugerida: decisao.etapa_sugerida,
        mudarEtapa: plano.mudarEtapa,
        atendenteSugerido: decisao.atendente_responsavel,
        camposAlterados: Object.keys(plano.oppCamposPatch),
        contatoCamposAlterados: Object.keys(plano.contactPatch),
        transcricaoBackup,
        execucao,
      },
    });

    if (!modoSomenteLeituraLocal) {
      await repo.marcarProcessado(locationId, contactId, leaseId, ultimaMsgId);
      await repo.limparExpirados();

      // Rechecagem única em 20 min se ainda estiver em Novo Lead (captura resposta via WhatsApp Web)
      if (!job.recheck && decisao.etapa_sugerida === "novoLead") {
        await queue.send(
          flags.queueTopic,
          { locationId, contactId, recheck: true },
          { delaySeconds: 1200, retentionSeconds: 86_400 }
        );
      }
    }

    console.info(
      JSON.stringify({
        event: "gitex_analise_concluida",
        contatoHash: hashContato(contactId),
        provider,
        model,
        etapaAtual: etapaAtualChave,
        etapaSugerida: decisao.etapa_sugerida,
        atendente: decisao.atendente_responsavel,
        valor: decisao.valor_orcado,
        aplicado,
      })
    );

    return {
      status: "concluido",
      previewId: registro?.id,
      provider,
      model,
      etapaAtual: etapaAtualChave,
      decisao,
      plano: {
        mudarEtapa: plano.mudarEtapa,
        camposOpp: Object.keys(plano.oppCamposPatch),
        camposContato: Object.keys(plano.contactPatch),
        temNota: Boolean(plano.nota),
        agendamento: plano.agendamento || null,
      },
      execucao,
    };
  } finally {
    if (leaseAdquirido) {
      await repo.liberarLease(locationId, contactId, leaseId).catch(() => {});
    }
  }
}

export default queue.handleNodeCallback(async (job) => processarContato(job), {
  retry: (error, metadata) => ({
    afterSeconds:
      error?.status === 429
        ? Math.min(3600, 300 * 2 ** Math.min(metadata.deliveryCount, 3))
        : Math.min(1800, 60 * 2 ** Math.min(metadata.deliveryCount, 5)),
  }),
});
