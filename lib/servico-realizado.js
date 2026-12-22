import crypto from "node:crypto";
import { getClienteConfig } from "./config.js";
import { formatarDataHoraCurtaBrasilia } from "./movimentacao.js";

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

export async function promoverServicosAgendadosVencidos({
  ghl,
  config = getClienteConfig(),
  horasAposAgendamento = Number(process.env.SERVICO_REALIZADO_HORAS_APOS || 3),
  aplicar = false,
  agoraMs = Date.now(),
} = {}) {
  const etapas = config.ghl.etapas;
  const stageAgendado = etapas.servicoAgendado;
  const stageRealizado = etapas.servicoRealizado;
  const calId = config.ghl.calendarios?.servicoAgendado?.calendarId || null;

  if (!stageAgendado || !stageRealizado) {
    return { ok: true, executada: false, motivo: "etapa_nao_configurada" };
  }

  const limiteMs = Math.max(1, horasAposAgendamento) * 60 * 60 * 1000;
  const opps = (await ghl.getOpportunitiesByStage(config.ghl.pipelineId, stageAgendado)).filter(
    (o) => o.status === "open"
  );

  const resumo = {
    ok: true,
    executada: true,
    aplicar,
    horasAposAgendamento,
    verificados: opps.length,
    movidos: 0,
    puladosFuturos: 0,
    puladosReagendamento: 0,
    puladosSemAgenda: 0,
    erros: 0,
    detalhes: [],
  };

  for (const opp of opps) {
    const cid = opp.contactId || opp.contact?.id;
    if (!cid) continue;

    try {
      const eventos = await ghl.getContactAppointments(cid);
      const ativos = (eventos || [])
        .filter((ev) => {
          const st = String(ev.appointmentStatus || ev.status || "").toLowerCase();
          return (!calId || ev.calendarId === calId) && st !== "cancelled" && st !== "deleted";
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
      const hash = crypto
        .createHash("sha1")
        .update(`realizado:${opp.id}:${ultimo.startTime}`)
        .digest("hex")
        .slice(0, 10);
      const chaveNota = `[IA-REALIZADO:${hash}]`;
      const textoNota = `Serviço agendado (${dataCurta}) já passou do horário — movido automaticamente para Serviço Realizado. Conferir recebimento do pagamento e mudar status de Aberto para Ganho (✅).\n${chaveNota}`;

      if (aplicar) {
        const notas = await ghl.getContactNotes(cid);
        if (!notas.some((n) => String(n.body || "").includes(chaveNota))) {
          await ghl.createContactNote(cid, textoNota);
        }
        await ghl.updateOpportunity(opp.id, { pipelineStageId: stageRealizado });
      }

      resumo.movidos++;
      resumo.detalhes.push({ acao: "movido_servico_realizado", nome: opp.name, dataAgenda: dataCurta });
    } catch (err) {
      resumo.erros++;
      console.error(`[servico-realizado] Erro em ${opp.name} (${opp.id}):`, err.message);
    }
  }

  return resumo;
}
