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

export function criarRepositorio(sql = criarBanco()) {
  return {
    async garantirEstrutura() {
      await garantirEstrutura(sql);
    },

    async registrarPendente(locationId, contactId, geracao, delaySegundos) {
      await sql`
        INSERT INTO crm_preview_estado (
          location_id, contact_id, geracao_pendente, agendado_para, atualizado_em
        )
        VALUES (
          ${locationId},
          ${contactId},
          ${geracao},
          NOW() + (${delaySegundos}::text || ' seconds')::interval,
          NOW()
        )
        ON CONFLICT (location_id, contact_id)
        DO UPDATE SET
          geracao_pendente = EXCLUDED.geracao_pendente,
          agendado_para = EXCLUDED.agendado_para,
          atualizado_em = NOW()
      `;
      return geracao;
    },

    async adquirirLease(locationId, contactId, geracaoEsperada, leaseId, leaseSegundos = 90) {
      const rows = await sql`
        UPDATE crm_preview_estado
        SET
          lease_id = ${leaseId},
          lease_expira_em = NOW() + (${leaseSegundos}::text || ' seconds')::interval,
          atualizado_em = NOW()
        WHERE location_id = ${locationId}
          AND contact_id = ${contactId}
          AND (${geracaoEsperada}::text IS NULL OR geracao_pendente = ${geracaoEsperada})
          AND (lease_expira_em IS NULL OR lease_expira_em < NOW())
        RETURNING *
      `;
      return rows[0] || null;
    },

    async geracaoAindaAtual(locationId, contactId, geracaoEsperada) {
      if (!geracaoEsperada) return true;
      const rows = await sql`
        SELECT geracao_pendente
        FROM crm_preview_estado
        WHERE location_id = ${locationId} AND contact_id = ${contactId}
      `;
      return rows[0]?.geracao_pendente === geracaoEsperada;
    },

    async marcarProcessado(locationId, contactId, leaseId, ultimaMensagemId) {
      await sql`
        UPDATE crm_preview_estado
        SET
          lease_id = NULL,
          lease_expira_em = NULL,
          ultima_mensagem_processada_id = COALESCE(${ultimaMensagemId}, ultima_mensagem_processada_id),
          ultima_mensagem_processada_em = NOW(),
          atualizado_em = NOW()
        WHERE location_id = ${locationId}
          AND contact_id = ${contactId}
          AND (lease_id = ${leaseId} OR lease_id IS NULL)
      `;
    },

    async liberarLease(locationId, contactId, leaseId) {
      await sql`
        UPDATE crm_preview_estado
        SET lease_id = NULL, lease_expira_em = NULL, atualizado_em = NOW()
        WHERE location_id = ${locationId}
          AND contact_id = ${contactId}
          AND lease_id = ${leaseId}
      `;
    },

    async salvarResultado({ locationId, contactId, opportunityId, modo, decisao, aplicado, resumoExecucao }) {
      const rows = await sql`
        INSERT INTO crm_preview_resultados (
          location_id, contact_id, opportunity_id, modo, decisao, aplicado, resumo_execucao
        )
        VALUES (
          ${locationId},
          ${contactId},
          ${opportunityId || null},
          ${modo},
          ${JSON.stringify(decisao)}::jsonb,
          ${Boolean(aplicado)},
          ${JSON.stringify(resumoExecucao || {})}::jsonb
        )
        RETURNING id, criado_em
      `;
      return rows[0];
    },

    async limparExpirados() {
      await sql`DELETE FROM crm_preview_resultados WHERE expira_em < NOW()`;
    },

    async listarPreviews(limite = 50) {
      const n = Math.max(1, Math.min(200, Number(limite) || 50));
      return sql`
        SELECT id, location_id, contact_id, opportunity_id, modo, decisao, aplicado, resumo_execucao, criado_em
        FROM crm_preview_resultados
        WHERE expira_em >= NOW()
        ORDER BY criado_em DESC
        LIMIT ${n}
      `;
    },
  };
}
