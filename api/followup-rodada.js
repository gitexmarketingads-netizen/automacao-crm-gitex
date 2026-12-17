import { criarBanco, criarRepositorio } from "../lib/banco.js";
import { getClienteConfig, getFeatureFlags } from "../lib/config.js";
import { executarRodadaFollowup } from "../lib/followup-motor.js";
import { criarClienteGHL } from "../lib/ghl.js";

function queryTrue(val) {
  return ["1", "true", "sim", "yes", "on"].includes(String(val || "").trim().toLowerCase());
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.method !== "GET" && req.method !== "POST") {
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

  const dryParam = queryTrue(req.query?.dry);
  const ignorarJanela = queryTrue(req.query?.ignorarJanela);
  const config = getClienteConfig();
  const flags = getFeatureFlags();

  // Roda em dry-run se passou ?dry=1 OU se FOLLOWUP_ATIVO não estiver true
  const dryRun = dryParam || !flags.followupAtivo;

  try {
    const repo = criarRepositorio(criarBanco());
    await repo.garantirEstrutura();
    const ghl = criarClienteGHL();

    const resumo = await executarRodadaFollowup({
      ghl,
      repo,
      config,
      flags,
      dryRun,
      ignorarJanelaComercial: ignorarJanela,
    });

    console.info(
      JSON.stringify({
        event: "gitex_followup_rodada",
        dryRun: resumo.dryRun,
        dentroJanela: resumo.dentroJanelaComercial,
        verificados: resumo.verificados,
        enviados: resumo.enviados,
        simuladosEnvio: resumo.simuladosEnvio,
        reagendados: resumo.reagendados,
        baixasAplicadas: resumo.baixasAplicadas,
        alertas: resumo.alertas,
        erros: resumo.erros,
      })
    );

    return res.status(200).json({ ok: true, ...resumo });
  } catch (err) {
    console.error("[followup-rodada] Falha:", err.message);
    return res.status(500).json({ ok: false, error: "Falha ao executar rodada de follow-up" });
  }
}
