export default function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }

  return res.status(200).json({
    ok: true,
    service: "automacao-crm-gitex",
    mode: process.env.IA_MODO_PREVIA !== "false" ? "preview" : "live",
    config: {
      locationConfigured: Boolean(process.env.GHL_LOCATION_ID),
      apiKeyConfigured: Boolean(process.env.GHL_API_KEY),
      webhookSecretConfigured: Boolean(process.env.GHL_WEBHOOK_SECRET),
      databaseConfigured: Boolean(process.env.DATABASE_URL),
    },
    timestamp: new Date().toISOString(),
  });
}
