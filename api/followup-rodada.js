import { criarBanco, criarRepositorio } from "../lib/banco.js";
import { getClienteConfig, getFeatureFlags } from "../lib/config.js";
import { executarConferenciaBaixaGrupo } from "../lib/conferencia-baixa.js";
import { executarRodadaFollowup } from "../lib/followup-motor.js";
import { criarClienteGHL } from "../lib/ghl.js";
import { executarReconciliacaoLid } from "../lib/reconciliar-lid.js";
import { executarRelatorioDiarioGrupo } from "../lib/relatorio-diario.js";
import { promoverServicosAgendadosVencidos } from "../lib/servico-realizado.js";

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
    // 0. Higiene de contatos +1800555 (WhatsApp LID no Stevo) via uazapiGO / Orkesio em modo somente leitura (roda 24/7)
    const lidFlagRaw = String(process.env.CRM_RECONCILIAR_LID_ATIVO ?? "true").trim().toLowerCase();
    const lidAtivo =
      !["0", "false", "off", "nao", "não"].includes(lidFlagRaw) &&
      Boolean(process.env.UAZAPI_URL && process.env.UAZAPI_TOKEN);

    const reconciliacaoLid = lidAtivo
      ? await executarReconciliacaoLid({
          dry: dryParam,
          excluirDuplicado: true,
          limit: 8,
          maxChats: 50,
          limiteTempoMs: 15_000,
          inicioMs: Date.now(),
        }).catch((err) => ({ ok: false, erro: String(err?.message || err).slice(0, 180) }))
      : { ok: true, executada: false, motivo: "uazapi_desativada" };

    const repo = criarRepositorio(criarBanco());
    await repo.garantirEstrutura();
    const ghl = criarClienteGHL();

    // Promove automaticamente cards em Serviço Agendado cuja data já passou há +3h para Serviço Realizado (sem alterar status open -> won)
    const servicosRealizados = await promoverServicosAgendadosVencidos({
      ghl,
      config,
      aplicar: !dryParam && flags.movimentacaoEtapasAtiva,
    }).catch((err) => ({ ok: false, erro: String(err?.message || err).slice(0, 180) }));

    const resumo = await executarRodadaFollowup({
      ghl,
      repo,
      config,
      flags,
      dryRun,
      ignorarJanelaComercial: ignorarJanela,
    });

    // Conferência interativa de baixa no GITEX avisos GRUPO (lê respostas de pagamento e pergunta sobre cards > 24h em Serviço Realizado)
    const conferenciaBaixa = await executarConferenciaBaixaGrupo({
      ghl,
      repo,
      config,
      flags,
      dryRun,
      ignorarJanelaComercial: ignorarJanela,
    }).catch((err) => ({ ok: false, erro: String(err?.message || err).slice(0, 180) }));

    // Relatório consolidado de fim de dia no GITEX avisos GRUPO (1x/dia às 17h: Visitas vencidas + Serviços Realizados > 24h + Revisão Humana)
    const relatorioDiario = await executarRelatorioDiarioGrupo({
      ghl,
      repo,
      config,
      flags,
      dryRun,
      ignorarJanelaComercial: ignorarJanela,
    }).catch((err) => ({ ok: false, erro: String(err?.message || err).slice(0, 180) }));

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
        conferenciaBaixa: conferenciaBaixa?.executada
          ? {
              aguardando: conferenciaBaixa.aguardandoAtivas,
              ganho: conferenciaBaixa.baixasGanho,
              perdido: conferenciaBaixa.baixasPerdido,
              perguntas: conferenciaBaixa.perguntasEnviadas,
            }
          : conferenciaBaixa?.erro || null,
        erros: resumo.erros,
        reconciliacaoLid: reconciliacaoLid?.contadores || reconciliacaoLid?.motivo || null,
      })
    );

    return res.status(200).json({ ok: true, reconciliacaoLid, servicosRealizados, conferenciaBaixa, relatorioDiario, ...resumo });
  } catch (err) {
    console.error("[followup-rodada] Falha:", err.message);
    return res.status(500).json({ ok: false, error: "Falha ao executar rodada de follow-up" });
  }
}
