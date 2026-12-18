import crypto from "node:crypto";
import { criarBanco, criarRepositorio } from "../lib/banco.js";
import { getClienteConfig, getFeatureFlags } from "../lib/config.js";
import { criarClienteGHL } from "../lib/ghl.js";
import { enriquecerMensagensComTranscricoes } from "../lib/transcricao.js";
import {
  extrairSnapshotPosVenda,
  gerarDecisaoPosVenda,
  hasPosVendaIaTag,
  hasPosVendaStage2Tag,
  montarNotaAtencaoPosVenda,
  removerTagsPosVendaIa,
  TAGS_POS_VENDA,
  trocarParaTagStage2,
} from "../lib/pos-venda-ia.js";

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

  const flags = getFeatureFlags();
  if (flags.posVendaIaPausada) {
    return res.status(200).json({ ok: true, paused: true, reason: "pos_venda_ia_pausada" });
  }

  const expectedSecret = (process.env.POS_VENDA_WEBHOOK_SECRET || process.env.GHL_WEBHOOK_SECRET || "").trim();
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
      body.id ||
      ""
  ).trim();

  if (!contactId) {
    return res.status(400).json({ ok: false, error: "contact_id ausente" });
  }

  const locationId = receivedLocationId || expectedLocationId;

  try {
    const ghl = criarClienteGHL({ locationId });
    const repo = criarRepositorio(criarBanco());
    await repo.garantirEstrutura();

    const contact = await ghl.getContact(contactId).catch(() => null);
    if (!contact) {
      return res.status(404).json({ ok: false, error: "Contato não encontrado no CRM" });
    }

    const contactTags = Array.isArray(contact.tags) ? contact.tags : [];
    const temTag = hasPosVendaIaTag(contactTags, config) || hasPosVendaIaTag(body.tags, config);
    if (!temTag) {
      return res.status(200).json({ ok: true, ignored: true, reason: "tag_pos_venda_ia_ausente" });
    }

    const payloadMsgCandidates = [
      body?.message?.body,
      custom?.["message.body"],
      custom?.messageBody,
      custom?.message_body,
      body?.["message.body"],
      body?.message_body,
    ];
    const payloadMsg =
      payloadMsgCandidates.find((v) => typeof v === "string" && v.trim().length > 0)?.trim() || "";

    const { messages: messagesBrutas } = await ghl.getRecentMessages(contactId, 20).catch(() => ({
      messages: [],
    }));
    const { messages } = await enriquecerMensagensComTranscricoes({
      locationId,
      messages: messagesBrutas,
      repo,
    });
    const snapshot = extrairSnapshotPosVenda(messages, flags.googleReviewUrl);

    const clientMessage = snapshot.groupedInbound || payloadMsg || snapshot.latestInbound || "";
    if (!clientMessage) {
      await removerTagsPosVendaIa(ghl, contactId, contactTags, config);
      return res.status(200).json({ ok: true, ignored: true, reason: "mensagem_vazia" });
    }

    const isStage2 =
      snapshot.googleLinkAlreadySentRecently || hasPosVendaStage2Tag(contactTags, config);

    const decision = await gerarDecisaoPosVenda({
      rawMessage: clientMessage,
      isStage2,
      googleReviewUrl: flags.googleReviewUrl,
      config,
    });

    const tagPediuNf = config?.posVenda?.tagPediuNf || TAGS_POS_VENDA.PEDIU_NF;
    const tagCritica = config?.posVenda?.tagCritica || TAGS_POS_VENDA.CRITICA;

    // Modo conservador: silêncio no WhatsApp e nota interna para equipe humana
    if (!decision.enviarMensagem || !decision.resposta) {
      const reasonLabel =
        decision.classificacao === "critica_atendimento"
          ? "crítica de atendimento (silêncio no WhatsApp para resposta humana)"
          : decision.classificacao === "agendamento_futuro"
            ? "cliente informou que o serviço ainda não aconteceu (silêncio para resposta humana)"
            : decision.classificacao === "problema_ou_duvida"
              ? "dúvida técnica, retorno de praga ou garantia (silêncio para resposta humana)"
              : `classificação incerta (${decision.confianca}) — silêncio seguro para revisão humana`;

      await Promise.allSettled([
        ghl.createContactNote(contactId, montarNotaAtencaoPosVenda(clientMessage, reasonLabel, false)),
        decision.classificacao === "critica_atendimento"
          ? ghl.addContactTags(contactId, [tagCritica])
          : Promise.resolve(),
        removerTagsPosVendaIa(ghl, contactId, contactTags, config),
        repo.registrarPosVendaLog({
          locationId,
          contactId,
          stage: isStage2 ? 2 : 1,
          classificacao: decision.classificacao,
          confianca: decision.confianca,
          modelo: decision.modeloUsado,
          enviado: false,
          motivo: decision.motivo,
        }),
      ]);

      return res.status(200).json({
        ok: true,
        sent: false,
        stage: isStage2 ? 2 : 1,
        reason: "modo_conservador_silencio",
        classificacao: decision.classificacao,
        confianca: decision.confianca,
        modelo: decision.modeloUsado,
      });
    }

    // Envia mensagem via GHL
    await ghl.sendMessage({
      contactId,
      message: decision.resposta,
      type: "SMS",
    });

    const isNotaFiscal =
      decision.classificacao === "nota_fiscal" || decision.classificacao === "nota_fiscal_positivo";

    const acoesPosEnvio = [
      repo.registrarPosVendaLog({
        locationId,
        contactId,
        stage: isStage2 ? 2 : 1,
        classificacao: decision.classificacao,
        confianca: decision.confianca,
        modelo: decision.modeloUsado,
        enviado: true,
        mensagemEnviada: decision.resposta,
        motivo: decision.motivo,
      }),
    ];

    if (isNotaFiscal) {
      acoesPosEnvio.push(
        ghl.addContactTags(contactId, [tagPediuNf]),
        ghl.createContactNote(
          contactId,
          montarNotaAtencaoPosVenda(
            clientMessage,
            decision.classificacao === "nota_fiscal_positivo"
              ? "cliente elogiou e solicitou NF/certificado (tag pediu-nf adicionada e link do Google enviado)"
              : "cliente solicitou NF/certificado/boleto (tag pediu-nf adicionada)",
            decision.classificacao === "nota_fiscal_positivo" && Boolean(flags.googleReviewUrl)
          )
        )
      );
    }

    if (decision.tagAction === "swap_to_stage_2") {
      acoesPosEnvio.push(trocarParaTagStage2(ghl, contactId, contactTags, config));
    } else if (decision.tagAction === "remove") {
      acoesPosEnvio.push(removerTagsPosVendaIa(ghl, contactId, contactTags, config));
    }

    await Promise.allSettled(acoesPosEnvio);

    console.info(
      JSON.stringify({
        event: "gitex_pos_venda_ia_decision",
        stage: isStage2 ? 2 : 1,
        classificacao: decision.classificacao,
        confianca: decision.confianca,
        modelo: decision.modeloUsado,
        sent: true,
        tagPediuNfAdicionada: isNotaFiscal,
      })
    );

    return res.status(200).json({
      ok: true,
      sent: true,
      stage: isStage2 ? 2 : 1,
      classificacao: decision.classificacao,
      confianca: decision.confianca,
      modelo: decision.modeloUsado,
      tagAction: decision.tagAction,
      tagPediuNfAdicionada: isNotaFiscal,
    });
  } catch (err) {
    console.error("[pos-venda-ia] Falha:", err.message);
    return res.status(500).json({ ok: false, error: "Falha ao processar pós-venda IA" });
  }
}
