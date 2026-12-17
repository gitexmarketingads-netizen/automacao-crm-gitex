import crypto from "node:crypto";
import { QueueClient } from "@vercel/queue";
import { criarBanco, criarRepositorio } from "../lib/banco.js";
import { getClienteConfig, getFeatureFlags } from "../lib/config.js";
import { normalizarTags } from "../lib/movimentacao.js";

const MAX_MESSAGE_LENGTH = 10_000;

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
  const flags = getFeatureFlags();

  const expectedLocationId = (process.env.GHL_LOCATION_ID || config.ghl.locationId || "").trim();
  const receivedLocationId =
    custom.location_id ||
    custom.locationId ||
    body.location_id ||
    body.locationId ||
    body.location?.id ||
    null;

  if (expectedLocationId && receivedLocationId && receivedLocationId !== expectedLocationId) {
    return res.status(200).json({ ok: true, received: true, accepted: false, reason: "location_mismatch" });
  }

  const contactId =
    custom.contact_id ||
    custom.contactId ||
    body.contact_id ||
    body.contactId ||
    body.id ||
    null;

  if (!contactId || typeof contactId !== "string") {
    return res.status(400).json({ ok: false, error: "contact_id ausente" });
  }

  const tags = normalizarTags(custom.tags ?? body.tags);
  const elegiveis = config.ghl.tagsElegiveis.map((t) => t.toLocaleLowerCase("pt-BR"));
  const exclusoes = (config.ghl.tagsExclusao || []).map((t) => t.toLocaleLowerCase("pt-BR"));

  if (tags.some((t) => exclusoes.includes(t))) {
    return res.status(200).json({ ok: true, received: true, accepted: false, reason: "tag_exclusao" });
  }

  const messageBody = custom.message_body ?? body.message_body ?? body.message?.body;
  if (typeof messageBody === "string" && messageBody.length > MAX_MESSAGE_LENGTH) {
    return res.status(413).json({ ok: false, error: "Mensagem excede o limite" });
  }

  const locationId = receivedLocationId || expectedLocationId;

  try {
    const repo = criarRepositorio(criarBanco());
    await repo.garantirEstrutura();

    const posVendaAtivo = await repo
      .obterPosVendaAtivoPorContato(locationId, contactId.trim())
      .catch(() => null);

    if (!posVendaAtivo && tags.length > 0 && !tags.some((t) => elegiveis.includes(t))) {
      return res.status(200).json({ ok: true, received: true, accepted: false, reason: "sem_tag_elegivel" });
    }

    const delaySegundos = posVendaAtivo ? 30 : flags.debounceSegundos;
    const geracao = await repo.registrarPendente(
      locationId,
      contactId.trim(),
      crypto.randomUUID(),
      delaySegundos
    );

    const queue = new QueueClient({ region: flags.queueRegion });
    const { messageId } = await queue.send(
      flags.queueTopic,
      {
        locationId,
        contactId: contactId.trim(),
        geracao,
        posVenda: Boolean(posVendaAtivo),
        acceptedAt: new Date().toISOString(),
      },
      {
        delaySeconds: delaySegundos,
        retentionSeconds: 86_400,
      }
    );

    console.info(
      JSON.stringify({
        event: "gitex_webhook_enfileirado",
        topic: flags.queueTopic,
        queueMessageId: messageId,
        delaySeconds: delaySegundos,
        posVenda: Boolean(posVendaAtivo),
      })
    );

    return res.status(202).json({
      ok: true,
      received: true,
      accepted: true,
      queued: true,
      posVenda: Boolean(posVendaAtivo),
      queueMessageId: messageId,
      delaySeconds: delaySegundos,
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "gitex_webhook_erro",
        message: String(err?.message || "").slice(0, 200),
      })
    );
    return res.status(503).json({ ok: false, error: "Falha ao enfileirar evento" });
  }
}
