import { executarReconciliacaoLid } from "../lib/reconciliar-lid.js";

function queryTrue(val) {
  return ["1", "true", "sim", "yes", "on"].includes(String(val || "").trim().toLowerCase());
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }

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

  const dry = queryTrue(req.query?.dry);
  const excluirDuplicado = req.query?.excluir !== "0" && req.query?.excluir !== "false";
  const limit = Math.max(1, Math.min(100, Number(req.query?.limit || 50)));

  try {
    const resultado = await executarReconciliacaoLid({
      dry,
      excluirDuplicado,
      limit,
      maxChats: 500,
      limiteTempoMs: 48_000,
    });
    return res.status(200).json(resultado);
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "gitex_reconciliar_lid_erro",
        mensagem: String(err?.message || err).slice(0, 200),
      })
    );
    return res.status(500).json({ ok: false, error: "Erro ao reconciliar contatos LID." });
  }
}
