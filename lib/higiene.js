import crypto from "node:crypto";
import { getClienteConfig } from "./config.js";
import { avaliarElegibilidadeContato, normalizarTags } from "./movimentacao.js";

const MS_POR_DIA = 24 * 60 * 60 * 1000;

export async function executarHigieneSemResposta({
  ghl,
  config = getClienteConfig(),
  diasPerdidoNovoLead = Number(process.env.HIGIENE_DIAS_NOVO_LEAD || 4),
  diasFollowupOrcamento = Number(process.env.HIGIENE_DIAS_FOLLOWUP_ORCAMENTO || 2),
  diasPerdidoOrcamento = Number(process.env.HIGIENE_DIAS_PERDIDO_ORCAMENTO || 7),
  aplicar = false,
} = {}) {
  const agora = Date.now();
  const etapas = config.ghl.etapas;
  const campos = config.camposComerciais;

  const etapasAlvo = [
    { chave: "novoLead", stageId: etapas.novoLead },
    { chave: "orcamentoEnviado", stageId: etapas.orcamentoEnviado },
  ];

  const resumo = {
    aplicar,
    regras: { diasPerdidoNovoLead, diasFollowupOrcamento, diasPerdidoOrcamento },
    verificados: 0,
    ignoradosSemTag: 0,
    aguardandoEquipe: 0,
    movidosParaPerdidoNovoLead: 0,
    movidosParaPerdidoOrcamento: 0,
    marcadosFollowup: 0,
    mantidosRecentes: 0,
    erros: 0,
    detalhes: [],
  };

  for (const alvo of etapasAlvo) {
    const opps = await ghl.getOpportunitiesByStage(config.ghl.pipelineId, alvo.stageId);
    const abertas = opps.filter((o) => o.status === "open");

    for (const opp of abertas) {
      const cid = opp.contactId || opp.contact?.id;
      if (!cid) continue;

      try {
        const contact = await ghl.getContact(cid);
        const eleg = avaliarElegibilidadeContato(contact, config);
        if (!eleg.elegivel) {
          resumo.ignoradosSemTag++;
          continue;
        }

        resumo.verificados++;
        const { messages } = await ghl.getRecentMessages(cid, 30);
        const reais = messages.filter(
          (m) =>
            ["inbound", "outbound"].includes(m.direction) &&
            !String(m.messageType || m.type || "").startsWith("TYPE_ACTIVITY_")
        );

        const ultima = reais[reais.length - 1];
        const ultimaDataMs = ultima?.dateAdded
          ? Date.parse(ultima.dateAdded)
          : Date.parse(opp.updatedAt || opp.createdAt || 0);
        if (!Number.isFinite(ultimaDataMs)) continue;

        const diasSemInteracao = (agora - ultimaDataMs) / MS_POR_DIA;
        const ultimaDirecao = ultima?.direction || "outbound";

        // Regra de ouro: se a última mensagem foi do CLIENTE, NUNCA mover para Perdido!
        if (ultimaDirecao === "inbound") {
          resumo.aguardandoEquipe++;
          continue;
        }

        const tagsAtuais = normalizarTags(contact.tags);
        const devePerder =
          (alvo.chave === "novoLead" && diasSemInteracao >= diasPerdidoNovoLead) ||
          (alvo.chave === "orcamentoEnviado" && diasSemInteracao >= diasPerdidoOrcamento);

        const deveMarcarFollowup =
          alvo.chave === "orcamentoEnviado" &&
          !devePerder &&
          diasSemInteracao >= diasFollowupOrcamento &&
          !tagsAtuais.includes("precisa-followup");

        if (devePerder) {
          const diasInt = Math.floor(diasSemInteracao);
          const hash = crypto
            .createHash("sha1")
            .update(`higiene:${opp.id}:${alvo.chave}`)
            .digest("hex")
            .slice(0, 10);
          const chaveNota = `[IA-HIGIENE:${hash}]`;
          const textoNota = `Movido pela higiene automática: ${diasInt} dia(s) sem resposta do cliente após última mensagem da equipe em ${
            alvo.chave === "novoLead" ? "Novo Lead" : "Orçamento Enviado"
          }.\n${chaveNota}`;

          if (aplicar) {
            const notas = await ghl.getContactNotes(cid);
            if (!notas.some((n) => String(n.body || "").includes(chaveNota))) {
              await ghl.createContactNote(cid, textoNota);
            }
            await ghl.updateOpportunity(opp.id, {
              pipelineStageId: etapas.perdido,
              customFields: [
                {
                  id: campos.motivoPerda.ghlFieldId,
                  field_value: "Sem Resposta / Sumiu",
                },
              ],
            });
            if (tagsAtuais.includes("precisa-followup")) {
              await ghl.removeContactTags(cid, ["precisa-followup"]).catch(() => {});
            }
          }

          if (alvo.chave === "novoLead") resumo.movidosParaPerdidoNovoLead++;
          else resumo.movidosParaPerdidoOrcamento++;

          resumo.detalhes.push({
            acao: "perdido",
            etapaOrigem: alvo.chave,
            nome: opp.name,
            diasSemResposta: diasInt,
          });
        } else if (deveMarcarFollowup) {
          if (aplicar) {
            await ghl.addContactTags(cid, ["precisa-followup"]);
          }
          resumo.marcadosFollowup++;
          resumo.detalhes.push({
            acao: "precisa-followup",
            etapaOrigem: alvo.chave,
            nome: opp.name,
            diasSemResposta: Math.floor(diasSemInteracao),
          });
        } else {
          resumo.mantidosRecentes++;
        }
      } catch (err) {
        resumo.erros++;
        console.error(`[higiene] Erro em ${opp.name} (${opp.id}):`, err.message);
      }
    }
  }

  return resumo;
}
