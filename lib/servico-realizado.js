import { getClienteConfig } from "./config.js";
import { formatarDataHoraCurtaBrasilia, avaliarElegibilidadeContato, extrairNomeBaseOportunidade } from "./movimentacao.js";

const RE_REAGENDAMENTO = /\b(reagend|remarc|adiar|adiad|cancel|outro dia|outra data|não vai dar|nao vai dar)/i;

export function parseStartTimeBrasilia(startTime) {
  if (!startTime || typeof startTime !== "string") return NaN;
  const s = startTime.trim();
  // GHL getContactAppointments frequentemente retorna "YYYY-MM-DD HH:mm:ss" sem offset (já no fuso da subconta: -03:00)
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(s)) {
    return Date.parse(s.replace(" ", "T") + "-03:00");
  }
  return Date.parse(s);
}

export async function conferirAgenda({
  ghl,
  config = getClienteConfig(),
  visita = false,
  horasAposAgendamento = visita ? 4 : 3,
  aplicar = false,
  agoraMs = Date.now(),
} = {}) {
  const etapas = config.ghl.etapas;
  const origem = visita ? etapas.visitaAgendada : etapas.servicoAgendado;
  const destino = etapas.conferirExecucao;
  const calId = config.ghl.calendarios?.servicoAgendado?.calendarId;
  const mover = aplicar && !visita && destino && destino !== etapas.servicoRealizado && destino !== origem;
  const limiteMs = Math.max(1, horasAposAgendamento) * 60 * 60 * 1000;
  const opps = (await ghl.getOpportunitiesByStage(config.ghl.pipelineId, origem)).filter(
    (o) => o.status === "open"
  );

  const resumo = {
    ok: true,
    executada: true,
    aplicar,
    horasAposAgendamento,
    verificados: opps.length,
    movidos: 0,
    pendencias: [],
    puladosFuturos: 0,
    puladosReagendamento: 0,
    puladosSemAgenda: 0,
    erros: 0,
    detalhes: [],
  };

  for (const opp of opps) {
    if (!avaliarElegibilidadeContato(opp.contact, config).elegivel) continue;
    const cid = opp.contactId || opp.contact?.id;
    if (!cid) continue;

    try {
      const eventos = await ghl.getContactAppointments(cid);
      const ativos = (eventos || [])
        .filter((ev) => {
          const st = String(ev.appointmentStatus || ev.status || "").toLowerCase();
          return (!calId || ev.calendarId === calId) && !["cancelled","canceled","deleted","noshow","no_show","invalid"].includes(st);
        })
        .sort((a, b) => parseStartTimeBrasilia(a.startTime) - parseStartTimeBrasilia(b.startTime));

      const ultimo = ativos[ativos.length - 1];
      if (!ultimo?.startTime) {
        resumo.puladosSemAgenda++;
        continue;
      }

      const startMs = parseStartTimeBrasilia(ultimo.startTime);
      if (!Number.isFinite(startMs) || agoraMs - startMs < limiteMs) {
        resumo.puladosFuturos++;
        continue;
      }

      // Proteção: se houve mensagem recente (nas últimas 24h) falando de reagendamento/cancelamento, não promove!
      const { messages } = await ghl.getRecentMessages(cid, 8);
      const recentes = (messages || [])
        .filter(
          (m) =>
            ["inbound", "outbound"].includes(m.direction) &&
            !String(m.messageType || m.type || "").startsWith("TYPE_ACTIVITY_")
        )
        .slice(-3);

      const temReagendamentoRecente = recentes.some((m) => {
        const msgMs = Date.parse(m.dateAdded || 0);
        const dentroDe48h = Number.isFinite(msgMs) && Math.abs(agoraMs - msgMs) <= 48 * 60 * 60 * 1000;
        return dentroDe48h && RE_REAGENDAMENTO.test(String(m.body || ""));
      });

      if (temReagendamentoRecente) {
        resumo.puladosReagendamento++;
        resumo.detalhes.push({ acao: "pulado_reagendamento", nome: opp.name });
        continue;
      }

      const dataCurta =
        formatarDataHoraCurtaBrasilia(new Date(startMs).toISOString()) || ultimo.startTime.slice(0, 16);
      resumo.pendencias.push({
        chave: [visita ? "visita" : "servico", opp.id, startMs].join(":"),
        visita, nome: extrairNomeBaseOportunidade(opp.name) || "Cliente",
        telefone: opp.contact?.phone, dataCurta,
      });
      if (mover) {
        const atual = await ghl.getOpportunity(opp.id);
        if (atual?.status !== "open" || atual.pipelineStageId !== origem) continue;
        await ghl.updateOpportunity(opp.id, { pipelineStageId: destino });
        resumo.movidos++;
      }
    } catch {
      resumo.erros++;
    }
  }

  return resumo;
}
