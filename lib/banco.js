import { neon } from "@neondatabase/serverless";

export function criarBanco(connectionString = process.env.DATABASE_URL) {
  if (!connectionString || !connectionString.trim()) {
    throw new Error("DATABASE_URL não configurada.");
  }
  return neon(connectionString.trim());
}

export async function garantirEstrutura(sql = criarBanco()) {
  await sql`
    CREATE TABLE IF NOT EXISTS crm_preview_estado (
      location_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      geracao_pendente TEXT,
      agendado_para TIMESTAMPTZ,
      lease_id TEXT,
      lease_expira_em TIMESTAMPTZ,
      ultima_mensagem_processada_id TEXT,
      ultima_mensagem_processada_em TIMESTAMPTZ,
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (location_id, contact_id)
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS crm_preview_resultados (
      id BIGSERIAL PRIMARY KEY,
      location_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      opportunity_id TEXT,
      modo TEXT NOT NULL DEFAULT 'preview',
      decisao JSONB NOT NULL,
      aplicado BOOLEAN NOT NULL DEFAULT FALSE,
      resumo_execucao JSONB,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expira_em TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days')
    )
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_crm_preview_resultados_contato
    ON crm_preview_resultados (location_id, contact_id, criado_em DESC)
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_crm_preview_resultados_expira
    ON crm_preview_resultados (expira_em)
  `;
}
