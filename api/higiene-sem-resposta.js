import { criarClienteGHL } from "../lib/ghl.js";
import { executarHigieneSemResposta } from "../lib/higiene.js";

function envTrue(name) {
  return ["1", "true", "sim", "yes", "on"].includes(String(process.env[name] || "").trim().toLowerCase());
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }

  // Aceita Cron da Vercel (header authorization Bearer CRON_SECRET ou x-vercel-cron) ou segredo do webhook
  const cronSecret = process.env.CRON_SECRET?.trim();
  const webhookSecret = process.env.GHL_WEBHOOK_SECRET?.trim();
  const authHeader = String(req.headers["authorization"] || "").trim();
  const providedWebhook = String(req.headers["x-webhook-secret"] || "").trim();
  const isVercelCron = Boolean(req.headers["x-vercel-cron"]);

  const autorizado =
    isVercelCron ||
    (cronSecret && authHeader === `Bearer ${cronSecret}`) ||
    (webhookSecret && providedWebhook === webhookSecret);

  if (!autorizado) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const aplicar = envTrue("IA_HIGIENE_ATIVA");

  try {
    const ghl = criarClienteGHL();
    const resumo = await executarHigieneSemResposta({ ghl, aplicar });
    console.info(
      JSON.stringify({
        event: "gitex_higiene_concluida",
        aplicar,
        verificados: resumo.verificados,
        movidosNovoLead: resumo.movidosParaPerdidoNovoLead,
        movidosOrcamento: resumo.movidosParaPerdidoOrcamento,
        marcadosFollowup: resumo.marcadosFollowup,
        aguardandoEquipe: resumo.aguardandoEquipe,
        erros: resumo.erros,
      })
    );
    return res.status(200).json({ ok: true, ...resumo, detalhes: undefined });
  } catch (err) {
    console.error("[higiene] Falha:", err.message);
    return res.status(500).json({ ok: false, error: "Falha ao executar higiene" });
  }
}
