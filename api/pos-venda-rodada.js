import { criarBanco, criarRepositorio } from "../lib/banco.js";
import { getClienteConfig, getFeatureFlags } from "../lib/config.js";
import { criarClienteGHL } from "../lib/ghl.js";
import { executarRodadaPosVenda } from "../lib/pos-venda-ia.js";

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

  const dryRun = dryParam || !flags.posVendaAtivo || flags.posVendaIaPausada;

  try {
    const repo = criarRepositorio(criarBanco());
    await repo.garantirEstrutura();
    const ghl = criarClienteGHL();

    const resumo = await executarRodadaPosVenda({
      ghl,
      repo,
      config,
      flags,
      dryRun,
      ignorarJanelaComercial: ignorarJanela,
    });

    console.info(
      JSON.stringify({
        event: "gitex_pos_venda_rodada",
        dryRun: resumo.dryRun,
        dentroJanela: resumo.dentroJanelaComercial,
        expirados: resumo.expirados,
        verificados: resumo.verificados,
        enviados: resumo.enviados,
        simuladosEnvio: resumo.simuladosEnvio,
        encerrados: resumo.encerrados,
        erros: resumo.erros,
      })
    );

    return res.status(200).json({ ok: true, ...resumo });
  } catch (err) {
    console.error("[pos-venda-rodada] Falha:", err.message);
    return res.status(500).json({ ok: false, error: "Falha ao executar rodada de pós-venda" });
  }
}
