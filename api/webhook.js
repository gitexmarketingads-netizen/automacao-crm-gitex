import crypto from "node:crypto";

function secretsMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function normalizeTags(rawTags) {
  if (Array.isArray(rawTags)) {
    return rawTags.map((t) => String(t).trim().toLowerCase()).filter(Boolean);
  }
  if (typeof rawTags === "string") {
    return rawTags
      .split(",")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
  }
  return [];
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }

  const expectedSecret = process.env.GHL_WEBHOOK_SECRET?.trim();
  const providedSecret = String(req.headers["x-webhook-secret"] || "").trim();

  if (!expectedSecret) {
    console.error("[webhook] GHL_WEBHOOK_SECRET não configurado no ambiente.");
    return res.status(500).json({ ok: false, error: "Webhook secret not configured" });
  }

  if (!secretsMatch(providedSecret, expectedSecret)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const custom = body.customData && typeof body.customData === "object" ? body.customData : {};

  const locationId =
    custom.location_id ||
    custom.locationId ||
    body.location_id ||
    body.locationId ||
    body.location?.id ||
    null;

  const expectedLocationId = process.env.GHL_LOCATION_ID;
  if (expectedLocationId && locationId && locationId !== expectedLocationId) {
    return res.status(403).json({ ok: false, error: "Invalid locationId" });
  }

  const contactId =
    custom.contact_id ||
    custom.contactId ||
    body.contact_id ||
    body.contactId ||
    body.id ||
    null;

  const tags = normalizeTags(custom.tags ?? body.tags);

  // Log sanitizado (sem PII e sem texto de mensagem)
  console.log("[webhook] Evento recebido com sucesso", {
    hasContactId: Boolean(contactId),
    locationMatch: !expectedLocationId || !locationId || locationId === expectedLocationId,
    tagsCount: tags.length,
    hasGoogleTag: tags.includes("google"),
    timestamp: new Date().toISOString(),
  });

  return res.status(200).json({
    ok: true,
    received: true,
    contactIdPresent: Boolean(contactId),
    stage: "conexao_inicial",
  });
}
