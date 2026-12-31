import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

let cachedConfig = null;
let cachedPrompt = null;

export function getClienteConfig() {
  if (!cachedConfig) {
    const raw = fs.readFileSync(path.join(ROOT_DIR, "config", "cliente.json"), "utf8");
    cachedConfig = JSON.parse(raw);
  }
  return cachedConfig;
}

export function getPromptSistema() {
  if (!cachedPrompt) {
    cachedPrompt = fs.readFileSync(path.join(ROOT_DIR, "PROMPT.md"), "utf8");
  }
  return cachedPrompt;
}

function envTrue(name, defaultValue = false) {
  const val = process.env[name];
  if (val === undefined || val === "") return defaultValue;
  return ["1", "true", "sim", "yes", "on"].includes(String(val).trim().toLowerCase());
}

export function getFeatureFlags() {
  const cfg = getClienteConfig() || {};
  const cfgFollowup = cfg.followup || {};
  const cfgGarantia = cfg.garantia || {};
  const cfgPosVenda = cfg.posVenda || {};
  const followupAtivo = process.env.GITEX_OPERACAO_ATIVA !== "true" && envTrue("FOLLOWUP_ATIVO", false);
  return {
    modoPrevia: envTrue("IA_MODO_PREVIA", true),
    escritaCamposAtiva: envTrue("IA_ESCRITA_CAMPOS_ATIVA", false),
    movimentacaoEtapasAtiva: envTrue("IA_MOVIMENTACAO_ETAPAS_ATIVA", false),
    followupAtivo,
    followupMaxPorRodada: Math.max(1, Math.min(50, Number(cfgFollowup.maxPorRodada || 5))),
    alertaDelayMinutos: Math.max(5, Math.min(120, Number(cfgFollowup.alertaDelayMinutos || 20))),
    alertaPromessaMinutos: Math.max(15, Math.min(360, Number(cfgFollowup.alertaPromessaMinutos || 60))),
    alertaJanelaMaximaHoras: Math.max(6, Math.min(168, Number(cfgFollowup.alertaJanelaMaximaHoras || 48))),
    posVendaIaPausada: envTrue("POS_VENDA_IA_PAUSADA", false),
    posVendaAtivo: envTrue("POS_VENDA_ATIVO", true),
    posVendaMaxPorRodada: Math.max(1, Math.min(50, Number(cfgPosVenda.maxPorRodada || 10))),
    googleReviewUrl: String(
      process.env.GOOGLE_REVIEW_URL || cfgPosVenda.googleReviewUrlPadrao || ""
    ).trim(),
    garantiaDisparoAtivo: envTrue("GARANTIA_DISPARO_ATIVO", false),
    garantiaMaxPorRodada: Math.max(1, Math.min(50, Number(cfgGarantia.maxPorRodada || 10))),
    debounceSegundos: Math.max(
      60,
      Math.min(1800, Number(process.env.CRM_DEBOUNCE_SEGUNDOS || 360))
    ),
    queueTopic: process.env.CRM_QUEUE_TOPIC || "crm-conversas-gitex-v1",
    queueRegion: process.env.CRM_QUEUE_REGION || "iad1",
  };
}
