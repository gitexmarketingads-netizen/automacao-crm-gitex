import { getClienteConfig, getFeatureFlags } from "../lib/config.js";

export default function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }

  const config = getClienteConfig();
  const flags = getFeatureFlags();

  return res.status(200).json({
    ok: true,
    service: "automacao-crm-gitex",
    cliente: config.cliente,
    flags: {
      modoPrevia: flags.modoPrevia,
      escritaCamposAtiva: flags.escritaCamposAtiva,
      movimentacaoEtapasAtiva: flags.movimentacaoEtapasAtiva,
      alertasAtivos: flags.alertasAtivos,
      debounceSegundos: flags.debounceSegundos,
      queueTopic: flags.queueTopic,
    },
    env: {
      locationConfigured: Boolean(process.env.GHL_LOCATION_ID),
      apiKeyConfigured: Boolean(process.env.GHL_API_KEY),
      webhookSecretConfigured: Boolean(process.env.GHL_WEBHOOK_SECRET),
      databaseConfigured: Boolean(process.env.DATABASE_URL),
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      openRouterConfigured: Boolean(process.env.OPENROUTER_API_KEY),
    },
    timestamp: new Date().toISOString(),
  });
}
