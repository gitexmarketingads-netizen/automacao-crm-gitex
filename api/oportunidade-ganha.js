import crypto from "node:crypto";
import { criarBanco, criarRepositorio } from "../lib/banco.js";
import { getClienteConfig } from "../lib/config.js";
import { calcularGarantiaParaOportunidade, dataBrasiliaYYYYMMDD } from "../lib/garantia.js";
import { criarClienteGHL } from "../lib/ghl.js";
import { enriquecerMensagensComTranscricoes } from "../lib/transcricao.js";
import { calcularProximoToquePosVendaISO } from "../lib/pos-venda-ia.js";

function secretsMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseBody(body) {
  if (body && typeof body === "object" && !Array.isArray(body)) return body;
  if (typeof body !== "string") return null;
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }

  const expectedSecret = process.env.GHL_WEBHOOK_SECRET?.trim();
  const providedSecret = String(req.headers["x-webhook-secret"] || "").trim();

  if (!expectedSecret) {
    return res.status(503).json({ ok: false, error: "Webhook secret not configured" });
  }
  if (!secretsMatch(providedSecret, expectedSecret)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const body = parseBody(req.body);
  if (!body) {
    return res.status(400).json({ ok: false, error: "Invalid JSON body" });
  }

  const custom = body.customData && typeof body.customData === "object" ? body.customData : {};
  const config = getClienteConfig();

  const expectedLocationId = (process.env.GHL_LOCATION_ID || config.ghl.locationId || "").trim();
  const receivedLocationId =
    custom.location_id ||
    custom.locationId ||
    body.location_id ||
    body.locationId ||
    body.location?.id ||
    null;

  if (expectedLocationId && receivedLocationId && receivedLocationId !== expectedLocationId) {
    return res.status(200).json({ ok: true, ignored: true, reason: "location_mismatch" });
  }

  const contactId = String(
    custom.contact_id ||
      custom.contactId ||
      body.contact_id ||
      body.contactId ||
      body.contact?.id ||
      ""
  ).trim();

  const opportunityIdInput = String(
    custom.opportunity_id ||
      custom.opportunityId ||
      body.opportunity_id ||
      body.opportunityId ||
      body.opportunity?.id ||
      ""
  ).trim();

  if (!contactId && !opportunityIdInput) {
    return res.status(400).json({ ok: false, error: "contact_id ou opportunity_id obrigatório" });
  }

  const locationId = receivedLocationId || expectedLocationId;

  try {
    const ghl = criarClienteGHL({ locationId });
    const repo = criarRepositorio(criarBanco());
    await repo.garantirEstrutura();

    let oportunidade = null;
    if (opportunityIdInput) {
      oportunidade = await ghl.getOpportunity(opportunityIdInput).catch(() => null);
    }

    const resolvedContactId = contactId || oportunidade?.contactId || oportunidade?.contact?.id;
    if (!resolvedContactId) {
      return res.status(404).json({ ok: false, error: "Contato não identificado para a oportunidade" });
    }

    if (!oportunidade) {
      const opps = await ghl.getOpportunitiesByContact(resolvedContactId);
      const ganhasNoFunil = (opps || [])
        .filter((o) => o.pipelineId === config.ghl.pipelineId && o.status === "won")
        .sort((a, b) => new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0));
      oportunidade = ganhasNoFunil[0] || null;
    }

    if (!oportunidade) {
      return res.status(200).json({
        ok: true,
        ignored: true,
        reason: "nenhuma_oportunidade_ganha_encontrada",
      });
    }

    // Encerra qualquer follow-up comercial ativo desse contato no Neon
    await repo.encerrarFollowupPorContato(locationId, resolvedContactId, "ganho").catch(() => null);

    // Lê histórico de mensagens para detectar prazo de garantia citado pela atendente
    const { messages: messagesBrutas } = await ghl.getRecentMessages(resolvedContactId, 40).catch(() => ({
      messages: [],
    }));
    const { messages } = await enriquecerMensagensComTranscricoes({
      locationId,
      messages: messagesBrutas,
      repo,
    });

    const dataGanho = dataBrasiliaYYYYMMDD();
    const calculo = await calcularGarantiaParaOportunidade({
      oportunidade,
      mensagens: messages,
      dataGanho,
      config,
      usarIA: true,
    });

    const campoVencOppId = config.camposComerciais?.vencimentoGarantia?.ghlFieldId;
    const campoVencContatoId = config.camposComerciais?.vencimentoGarantia?.ghlContactFieldId;
    let campoOportunidadeAtualizado = false;
    let campoContatoAtualizado = false;

    if (calculo.elegivel && calculo.vencimentoGarantia) {
      if (!calculo.jaPreenchidoNoGhl && campoVencOppId) {
        await ghl.updateOpportunity(oportunidade.id, {
          customFields: [
            {
              id: campoVencOppId,
              field_value: calculo.vencimentoGarantia,
            },
          ],
        });
        campoOportunidadeAtualizado = true;
      }

      if (campoVencContatoId) {
        await ghl
          .updateContact(resolvedContactId, {
            customFields: [
              {
                id: campoVencContatoId,
                field_value: calculo.vencimentoGarantia,
              },
            ],
          })
          .then(() => {
            campoContatoAtualizado = true;
          })
          .catch(() => null);
      }
    }

    const statusBanco = calculo.ehContrato
      ? "cancelado_contrato"
      : calculo.elegivel
        ? "ativo"
        : "ignorado";

    await repo.salvarGarantia({
      locationId,
      opportunityId: oportunidade.id,
      contactId: resolvedContactId,
      servico: calculo.servico,
      praga: calculo.praga,
      ehContrato: calculo.ehContrato,
      prazoMeses: calculo.prazoMeses,
      origemPrazo: calculo.origemPrazo,
      dataGanho: calculo.dataGanho,
      vencimentoGarantia: calculo.vencimentoGarantia,
      avisoAgendadoPara: calculo.avisoAgendadoPara,
      status: statusBanco,
      observacao: calculo.motivo,
    });

    // Inicia sessão autônoma da *Camila - Pós-Venda:* agendada para o próximo dia útil (09:00-16:30)
    const diasParaToque1 = Number(config.posVenda?.diasUteisParaToque1 || 1);
    const proximoToquePosVenda = calcularProximoToquePosVendaISO(Date.now(), diasParaToque1);
    await repo.iniciarPosVendaEstado({
      locationId,
      opportunityId: oportunidade.id,
      contactId: resolvedContactId,
      proximoToqueEm: proximoToquePosVenda,
    });

    console.info(
      JSON.stringify({
        event: "gitex_oportunidade_ganha_processada",
        elegivelGarantia: calculo.elegivel,
        motivo: calculo.motivo,
        prazoMeses: calculo.prazoMeses,
        origemPrazo: calculo.origemPrazo,
        vencimentoGarantia: calculo.vencimentoGarantia,
        avisoAgendadoPara: calculo.avisoAgendadoPara,
        campoOportunidadeAtualizado,
        campoContatoAtualizado,
        posVendaAgendadoPara: proximoToquePosVenda,
      })
    );

    return res.status(200).json({
      ok: true,
      opportunityId: oportunidade.id,
      elegivelGarantia: calculo.elegivel,
      motivo: calculo.motivo,
      ehContrato: calculo.ehContrato,
      prazoMeses: calculo.prazoMeses,
      origemPrazo: calculo.origemPrazo,
      vencimentoGarantia: calculo.vencimentoGarantia,
      avisoAgendadoPara: calculo.avisoAgendadoPara,
      campoOportunidadeAtualizado,
      campoContatoAtualizado,
      posVendaAgendadoPara: proximoToquePosVenda,
    });
  } catch (err) {
    console.error("[oportunidade-ganha] Falha:", err.message);
    return res.status(500).json({ ok: false, error: "Falha ao processar oportunidade ganha" });
  }
}
