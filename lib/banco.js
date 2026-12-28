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

  await sql`
    CREATE TABLE IF NOT EXISTS crm_followup_estado (
      location_id TEXT NOT NULL,
      opportunity_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      stage_chave TEXT NOT NULL,
      ancora_ms BIGINT NOT NULL,
      toques_enviados INTEGER NOT NULL DEFAULT 0,
      ultimo_toque_em TIMESTAMPTZ,
      reagendado_para TIMESTAMPTZ,
      reagendamento_motivo TEXT,
      status TEXT NOT NULL DEFAULT 'ativo',
      mensagens_ia_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      ultimo_texto_ia TEXT,
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (location_id, opportunity_id)
    )
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_crm_followup_estado_contato
    ON crm_followup_estado (location_id, contact_id, status)
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS crm_followup_log (
      id BIGSERIAL PRIMARY KEY,
      location_id TEXT NOT NULL,
      opportunity_id TEXT,
      contact_id TEXT NOT NULL,
      tipo TEXT NOT NULL,
      toque_numero INTEGER,
      modo TEXT NOT NULL DEFAULT 'dry_run',
      decisao JSONB,
      mensagem_enviada TEXT,
      ghl_message_id TEXT,
      status_execucao TEXT NOT NULL,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_crm_followup_log_contato
    ON crm_followup_log (location_id, contact_id, criado_em DESC)
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS crm_followup_alertas (
      id BIGSERIAL PRIMARY KEY,
      location_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      opportunity_id TEXT,
      tipo TEXT NOT NULL,
      resumo TEXT NOT NULL,
      chave_dedup TEXT NOT NULL,
      agendado_para TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'pendente',
      motivo_encerramento TEXT,
      enviado_em TIMESTAMPTZ,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (location_id, contact_id, chave_dedup)
    )
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_crm_followup_alertas_pendentes
    ON crm_followup_alertas (location_id, status, agendado_para)
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS crm_relatorio_diario (
      location_id TEXT NOT NULL,
      data_referencia TEXT NOT NULL,
      total_pendencias INTEGER NOT NULL DEFAULT 0,
      ghl_message_id TEXT,
      enviado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (location_id, data_referencia)
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS crm_conferencia_baixas (
      id BIGSERIAL PRIMARY KEY,
      location_id TEXT NOT NULL,
      opportunity_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      nome_cliente TEXT NOT NULL,
      valor_atual NUMERIC(12,2),
      status TEXT NOT NULL DEFAULT 'aguardando_resposta',
      ghl_msg_pergunta_id TEXT,
      ghl_msg_resposta_id TEXT,
      valor_informado NUMERIC(12,2),
      motivo_resolucao TEXT,
      enviado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      resolvido_em TIMESTAMPTZ,
      UNIQUE (location_id, opportunity_id)
    )
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_crm_conferencia_baixas_status
    ON crm_conferencia_baixas (location_id, status, enviado_em)
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS crm_garantias (
      location_id TEXT NOT NULL,
      opportunity_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      servico TEXT,
      praga TEXT,
      eh_contrato BOOLEAN NOT NULL DEFAULT FALSE,
      prazo_meses INTEGER,
      origem_prazo TEXT NOT NULL DEFAULT 'padrao_avulso',
      data_ganho DATE NOT NULL,
      vencimento_garantia DATE,
      aviso_agendado_para DATE,
      status TEXT NOT NULL DEFAULT 'ativo',
      aviso_enviado_em TIMESTAMPTZ,
      ghl_message_id TEXT,
      observacao TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (location_id, opportunity_id)
    )
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_crm_garantias_pendentes
    ON crm_garantias (location_id, status, aviso_agendado_para)
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_crm_garantias_contato
    ON crm_garantias (location_id, contact_id)
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS crm_pos_venda_log (
      id BIGSERIAL PRIMARY KEY,
      location_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      opportunity_id TEXT,
      stage INTEGER NOT NULL DEFAULT 1,
      classificacao TEXT NOT NULL,
      confianca NUMERIC(4,2),
      modelo TEXT,
      enviado BOOLEAN NOT NULL DEFAULT FALSE,
      mensagem_enviada TEXT,
      motivo TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_crm_pos_venda_log_contato
    ON crm_pos_venda_log (location_id, contact_id, criado_em DESC)
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS crm_pos_venda_estado (
      location_id TEXT NOT NULL,
      opportunity_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'aguardando_toque_1',
      toques_enviados INTEGER NOT NULL DEFAULT 0,
      proximo_toque_em TIMESTAMPTZ,
      ultimo_toque_em TIMESTAMPTZ,
      link_enviado_em TIMESTAMPTZ,
      expira_em TIMESTAMPTZ,
      mensagens_ia_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      motivo_encerramento TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (location_id, opportunity_id)
    )
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_crm_pos_venda_estado_contato
    ON crm_pos_venda_estado (location_id, contact_id, status)
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_crm_pos_venda_estado_pendentes
    ON crm_pos_venda_estado (location_id, status, proximo_toque_em)
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS crm_audio_transcricoes (
      location_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      transcricao TEXT NOT NULL,
      provedor TEXT,
      modelo TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (location_id, message_id)
    )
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

    async obterFollowupEstado(locationId, opportunityId) {
      const rows = await sql`
        SELECT *
        FROM crm_followup_estado
        WHERE location_id = ${locationId} AND opportunity_id = ${opportunityId}
      `;
      return rows[0] || null;
    },

    async obterFollowupAtivoPorContato(locationId, contactId) {
      const rows = await sql`
        SELECT *
        FROM crm_followup_estado
        WHERE location_id = ${locationId}
          AND contact_id = ${contactId}
          AND status IN ('ativo', 'reagendado')
          AND toques_enviados > 0
        ORDER BY atualizado_em DESC
        LIMIT 1
      `;
      return rows[0] || null;
    },

    async salvarFollowupEstado({
      locationId,
      opportunityId,
      contactId,
      stageChave,
      ancoraMs,
      toquesEnviados = 0,
      ultimoToqueEm = null,
      reagendadoPara = null,
      reagendamentoMotivo = null,
      status = "ativo",
      mensagensIaIds = [],
      ultimoTextoIa = null,
    }) {
      const rows = await sql`
        INSERT INTO crm_followup_estado (
          location_id, opportunity_id, contact_id, stage_chave, ancora_ms,
          toques_enviados, ultimo_toque_em, reagendado_para, reagendamento_motivo,
          status, mensagens_ia_ids, ultimo_texto_ia, atualizado_em
        )
        VALUES (
          ${locationId},
          ${opportunityId},
          ${contactId},
          ${stageChave},
          ${Math.trunc(Number(ancoraMs) || Date.now())},
          ${Number(toquesEnviados) || 0},
          ${ultimoToqueEm},
          ${reagendadoPara},
          ${reagendamentoMotivo},
          ${status},
          ${JSON.stringify(Array.isArray(mensagensIaIds) ? mensagensIaIds : [])}::jsonb,
          ${ultimoTextoIa},
          NOW()
        )
        ON CONFLICT (location_id, opportunity_id)
        DO UPDATE SET
          contact_id = EXCLUDED.contact_id,
          stage_chave = EXCLUDED.stage_chave,
          ancora_ms = EXCLUDED.ancora_ms,
          toques_enviados = EXCLUDED.toques_enviados,
          ultimo_toque_em = COALESCE(EXCLUDED.ultimo_toque_em, crm_followup_estado.ultimo_toque_em),
          reagendado_para = EXCLUDED.reagendado_para,
          reagendamento_motivo = EXCLUDED.reagendamento_motivo,
          status = EXCLUDED.status,
          mensagens_ia_ids = EXCLUDED.mensagens_ia_ids,
          ultimo_texto_ia = COALESCE(EXCLUDED.ultimo_texto_ia, crm_followup_estado.ultimo_texto_ia),
          atualizado_em = NOW()
        RETURNING *
      `;
      return rows[0];
    },

    async encerrarFollowupPorContato(locationId, contactId, status = "pausado_resposta") {
      await sql`
        UPDATE crm_followup_estado
        SET status = ${status}, reagendado_para = NULL, atualizado_em = NOW()
        WHERE location_id = ${locationId}
          AND contact_id = ${contactId}
          AND status IN ('ativo', 'reagendado')
      `;
    },

    async registrarFollowupLog({
      locationId,
      opportunityId = null,
      contactId,
      tipo,
      toqueNumero = null,
      modo = "dry_run",
      decisao = null,
      mensagemEnviada = null,
      ghlMessageId = null,
      statusExecucao,
    }) {
      const rows = await sql`
        INSERT INTO crm_followup_log (
          location_id, opportunity_id, contact_id, tipo, toque_numero,
          modo, decisao, mensagem_enviada, ghl_message_id, status_execucao
        )
        VALUES (
          ${locationId},
          ${opportunityId},
          ${contactId},
          ${tipo},
          ${toqueNumero},
          ${modo},
          ${decisao ? JSON.stringify(decisao) : null}::jsonb,
          ${mensagemEnviada},
          ${ghlMessageId},
          ${statusExecucao}
        )
        RETURNING id, criado_em
      `;
      return rows[0];
    },

    async agendarAlertaEmergencial({
      locationId,
      contactId,
      opportunityId = null,
      tipo,
      resumo,
      chaveDedup,
      delayMinutos = 15,
    }) {
      const rows = await sql`
        INSERT INTO crm_followup_alertas (
          location_id, contact_id, opportunity_id, tipo, resumo, chave_dedup, agendado_para, status
        )
        VALUES (
          ${locationId},
          ${contactId},
          ${opportunityId},
          ${tipo},
          ${String(resumo || "").slice(0, 500)},
          ${chaveDedup},
          NOW() + (${Math.max(0, Math.trunc(delayMinutos))}::text || ' minutes')::interval,
          'pendente'
        )
        ON CONFLICT (location_id, contact_id, chave_dedup) DO NOTHING
        RETURNING *
      `;
      return rows[0] || null;
    },

    async existeAlertaPorChave(locationId, contactId, chaveDedup) {
      const rows = await sql`
        SELECT id, status
        FROM crm_followup_alertas
        WHERE location_id = ${locationId}
          AND contact_id = ${contactId}
          AND chave_dedup = ${chaveDedup}
        LIMIT 1
      `;
      return rows[0] || null;
    },

    async registrarAlertaIgnorado({
      locationId,
      contactId,
      opportunityId = null,
      tipo = "avaliacao_sla",
      resumo = "",
      chaveDedup,
      motivo = "ignorado_ia",
    }) {
      const rows = await sql`
        INSERT INTO crm_followup_alertas (
          location_id, contact_id, opportunity_id, tipo, resumo, chave_dedup, agendado_para, status, motivo_encerramento
        )
        VALUES (
          ${locationId},
          ${contactId},
          ${opportunityId},
          ${tipo},
          ${String(resumo || "").slice(0, 500)},
          ${chaveDedup},
          NOW(),
          'ignorado_ia',
          ${String(motivo || "ignorado_ia").slice(0, 120)}
        )
        ON CONFLICT (location_id, contact_id, chave_dedup) DO NOTHING
        RETURNING *
      `;
      return rows[0] || null;
    },

    async cancelarAlertasPendentesContato(locationId, contactId, motivo = "equipe_respondeu") {
      await sql`
        UPDATE crm_followup_alertas
        SET status = 'cancelado', motivo_encerramento = ${motivo}
        WHERE location_id = ${locationId}
          AND contact_id = ${contactId}
          AND status = 'pendente'
      `;
    },

    async listarAlertasProntos(locationId, limite = 20) {
      return sql`
        SELECT *
        FROM crm_followup_alertas
        WHERE location_id = ${locationId}
          AND status = 'pendente'
          AND agendado_para <= NOW()
        ORDER BY agendado_para ASC
        LIMIT ${Math.max(1, Math.min(50, Number(limite) || 20))}
      `;
    },

    async marcarAlertaStatus(id, status, motivoEncerramento = null) {
      await sql`
        UPDATE crm_followup_alertas
        SET
          status = ${status},
          motivo_encerramento = ${motivoEncerramento},
          enviado_em = CASE WHEN ${status} = 'enviado' THEN NOW() ELSE enviado_em END
        WHERE id = ${id}
      `;
    },

    async salvarGarantia({
      locationId,
      opportunityId,
      contactId,
      servico = null,
      praga = null,
      ehContrato = false,
      prazoMeses = null,
      origemPrazo = "padrao_avulso",
      dataGanho,
      vencimentoGarantia = null,
      avisoAgendadoPara = null,
      status = "ativo",
      observacao = null,
    }) {
      const rows = await sql`
        INSERT INTO crm_garantias (
          location_id, opportunity_id, contact_id, servico, praga, eh_contrato,
          prazo_meses, origem_prazo, data_ganho, vencimento_garantia,
          aviso_agendado_para, status, observacao, atualizado_em
        )
        VALUES (
          ${locationId},
          ${opportunityId},
          ${contactId},
          ${servico},
          ${praga},
          ${Boolean(ehContrato)},
          ${prazoMeses},
          ${origemPrazo},
          ${dataGanho}::date,
          ${vencimentoGarantia ? vencimentoGarantia : null}::date,
          ${avisoAgendadoPara ? avisoAgendadoPara : null}::date,
          ${status},
          ${observacao ? String(observacao).slice(0, 500) : null},
          NOW()
        )
        ON CONFLICT (location_id, opportunity_id)
        DO UPDATE SET
          contact_id = EXCLUDED.contact_id,
          servico = COALESCE(EXCLUDED.servico, crm_garantias.servico),
          praga = COALESCE(EXCLUDED.praga, crm_garantias.praga),
          eh_contrato = EXCLUDED.eh_contrato,
          prazo_meses = EXCLUDED.prazo_meses,
          origem_prazo = EXCLUDED.origem_prazo,
          data_ganho = EXCLUDED.data_ganho,
          vencimento_garantia = EXCLUDED.vencimento_garantia,
          aviso_agendado_para = EXCLUDED.aviso_agendado_para,
          status = CASE
            WHEN crm_garantias.status = 'enviado' THEN 'enviado'
            ELSE EXCLUDED.status
          END,
          observacao = COALESCE(EXCLUDED.observacao, crm_garantias.observacao),
          atualizado_em = NOW()
        RETURNING *
      `;
      return rows[0];
    },

    async obterGarantia(locationId, opportunityId) {
      const rows = await sql`
        SELECT *
        FROM crm_garantias
        WHERE location_id = ${locationId} AND opportunity_id = ${opportunityId}
      `;
      return rows[0] || null;
    },

    async listarGarantiasParaAvisar(locationId, dataReferenciaYYYYMMDD, limite = 10) {
      const n = Math.max(1, Math.min(50, Number(limite) || 10));
      return sql`
        SELECT *
        FROM crm_garantias
        WHERE location_id = ${locationId}
          AND status = 'ativo'
          AND eh_contrato = FALSE
          AND vencimento_garantia IS NOT NULL
          AND aviso_agendado_para IS NOT NULL
          AND aviso_agendado_para <= ${dataReferenciaYYYYMMDD}::date
          AND vencimento_garantia >= (${dataReferenciaYYYYMMDD}::date - INTERVAL '30 days')
        ORDER BY aviso_agendado_para ASC, vencimento_garantia ASC
        LIMIT ${n}
      `;
    },

    async atualizarStatusGarantia(
      locationId,
      opportunityId,
      { status, ghlMessageId = null, observacao = null, vencimentoGarantia = null, avisoAgendadoPara = null }
    ) {
      await sql`
        UPDATE crm_garantias
        SET
          status = COALESCE(${status}, status),
          ghl_message_id = COALESCE(${ghlMessageId}, ghl_message_id),
          observacao = COALESCE(${observacao ? String(observacao).slice(0, 500) : null}, observacao),
          vencimento_garantia = COALESCE(${vencimentoGarantia ? vencimentoGarantia : null}::date, vencimento_garantia),
          aviso_agendado_para = COALESCE(${avisoAgendadoPara ? avisoAgendadoPara : null}::date, aviso_agendado_para),
          aviso_enviado_em = CASE WHEN ${status} = 'enviado' THEN NOW() ELSE aviso_enviado_em END,
          atualizado_em = NOW()
        WHERE location_id = ${locationId} AND opportunity_id = ${opportunityId}
      `;
    },

    async registrarPosVendaLog({
      locationId,
      contactId,
      opportunityId = null,
      stage = 1,
      classificacao,
      confianca = null,
      modelo = null,
      enviado = false,
      mensagemEnviada = null,
      motivo = null,
    }) {
      const rows = await sql`
        INSERT INTO crm_pos_venda_log (
          location_id, contact_id, opportunity_id, stage, classificacao,
          confianca, modelo, enviado, mensagem_enviada, motivo
        )
        VALUES (
          ${locationId},
          ${contactId},
          ${opportunityId},
          ${stage},
          ${classificacao},
          ${confianca},
          ${modelo},
          ${Boolean(enviado)},
          ${mensagemEnviada},
          ${motivo ? String(motivo).slice(0, 500) : null}
        )
        RETURNING id, criado_em
      `;
      return rows[0];
    },

    async iniciarPosVendaEstado({
      locationId,
      opportunityId,
      contactId,
      proximoToqueEm,
    }) {
      const rows = await sql`
        INSERT INTO crm_pos_venda_estado (
          location_id, opportunity_id, contact_id, status, toques_enviados,
          proximo_toque_em, atualizado_em
        )
        VALUES (
          ${locationId},
          ${opportunityId},
          ${contactId},
          'aguardando_toque_1',
          0,
          ${proximoToqueEm},
          NOW()
        )
        ON CONFLICT (location_id, opportunity_id)
        DO UPDATE SET
          contact_id = EXCLUDED.contact_id,
          proximo_toque_em = CASE
            WHEN crm_pos_venda_estado.toques_enviados = 0 THEN EXCLUDED.proximo_toque_em
            ELSE crm_pos_venda_estado.proximo_toque_em
          END,
          atualizado_em = NOW()
        RETURNING *
      `;
      return rows[0];
    },

    async obterPosVendaAtivoPorContato(locationId, contactId) {
      const rows = await sql`
        SELECT *
        FROM crm_pos_venda_estado
        WHERE location_id = ${locationId}
          AND contact_id = ${contactId}
          AND status IN ('aguardando_resposta_1', 'aguardando_resposta_2', 'link_enviado')
        ORDER BY atualizado_em DESC
        LIMIT 1
      `;
      return rows[0] || null;
    },

    async listarPosVendaProntosParaToque(locationId, limite = 10) {
      const n = Math.max(1, Math.min(50, Number(limite) || 10));
      return sql`
        SELECT *
        FROM crm_pos_venda_estado
        WHERE location_id = ${locationId}
          AND status IN ('aguardando_toque_1', 'aguardando_resposta_1', 'aguardando_resposta_2')
          AND proximo_toque_em IS NOT NULL
          AND proximo_toque_em <= NOW()
        ORDER BY proximo_toque_em ASC
        LIMIT ${n}
      `;
    },

    async expirarPosVendaAntigos(locationId) {
      const rows = await sql`
        UPDATE crm_pos_venda_estado
        SET
          status = 'expirado',
          proximo_toque_em = NULL,
          motivo_encerramento = 'sem_resposta_48h',
          atualizado_em = NOW()
        WHERE location_id = ${locationId}
          AND status = 'link_enviado'
          AND expira_em IS NOT NULL
          AND expira_em <= NOW()
        RETURNING opportunity_id
      `;
      return rows.length;
    },

    async atualizarPosVendaEstado(
      locationId,
      opportunityId,
      {
        status,
        toquesEnviados = null,
        proximoToqueEm = undefined,
        ultimoToqueEm = undefined,
        linkEnviadoEm = undefined,
        expiraEm = undefined,
        mensagensIaIds = undefined,
        motivoEncerramento = undefined,
      }
    ) {
      await sql`
        UPDATE crm_pos_venda_estado
        SET
          status = COALESCE(${status ?? null}, status),
          toques_enviados = COALESCE(${toquesEnviados}, toques_enviados),
          proximo_toque_em = CASE
            WHEN ${proximoToqueEm === undefined} THEN proximo_toque_em
            ELSE ${proximoToqueEm ?? null}::timestamptz
          END,
          ultimo_toque_em = CASE
            WHEN ${ultimoToqueEm === undefined} THEN ultimo_toque_em
            ELSE ${ultimoToqueEm ?? null}::timestamptz
          END,
          link_enviado_em = CASE
            WHEN ${linkEnviadoEm === undefined} THEN link_enviado_em
            ELSE ${linkEnviadoEm ?? null}::timestamptz
          END,
          expira_em = CASE
            WHEN ${expiraEm === undefined} THEN expira_em
            ELSE ${expiraEm ?? null}::timestamptz
          END,
          mensagens_ia_ids = CASE
            WHEN ${mensagensIaIds === undefined} THEN mensagens_ia_ids
            ELSE ${JSON.stringify(Array.isArray(mensagensIaIds) ? mensagensIaIds : [])}::jsonb
          END,
          motivo_encerramento = COALESCE(${motivoEncerramento ?? null}, motivo_encerramento),
          atualizado_em = NOW()
        WHERE location_id = ${locationId} AND opportunity_id = ${opportunityId}
      `;
    },

    async obterTranscricoesPorMensagens(locationId, messageIds = []) {
      const ids = (messageIds || []).map((id) => String(id || "").trim()).filter(Boolean);
      if (ids.length === 0) return [];
      return sql`
        SELECT message_id, transcricao, provedor, modelo
        FROM crm_audio_transcricoes
        WHERE location_id = ${locationId}
          AND message_id = ANY(${ids}::text[])
      `;
    },

    async salvarTranscricaoAudio({
      locationId,
      messageId,
      transcricao,
      provedor = "gemini",
      modelo = null,
    }) {
      if (!locationId || !messageId || !transcricao) return null;
      const rows = await sql`
        INSERT INTO crm_audio_transcricoes (
          location_id, message_id, transcricao, provedor, modelo
        )
        VALUES (
          ${locationId},
          ${String(messageId)},
          ${String(transcricao).slice(0, 2000)},
          ${provedor},
          ${modelo}
        )
        ON CONFLICT (location_id, message_id)
        DO UPDATE SET
          transcricao = EXCLUDED.transcricao,
          provedor = EXCLUDED.provedor,
          modelo = EXCLUDED.modelo
        RETURNING message_id
      `;
      return rows[0] || null;
    },

    async obterConferenciaBaixa(locationId, opportunityId) {
      const rows = await sql`
        SELECT *
        FROM crm_conferencia_baixas
        WHERE location_id = ${locationId}
          AND opportunity_id = ${opportunityId}
        LIMIT 1
      `;
      return rows[0] || null;
    },

    async criarConferenciaBaixa({
      locationId,
      opportunityId,
      contactId,
      nomeCliente,
      valorAtual = null,
    }) {
      const valorNum = Number.isFinite(Number(valorAtual)) && Number(valorAtual) > 0 ? Number(valorAtual) : null;
      const rows = await sql`
        INSERT INTO crm_conferencia_baixas (
          location_id, opportunity_id, contact_id, nome_cliente, valor_atual, status, enviado_em
        )
        VALUES (
          ${locationId},
          ${opportunityId},
          ${contactId},
          ${String(nomeCliente || "Cliente").slice(0, 120)},
          ${valorNum},
          'aguardando_resposta',
          NOW()
        )
        ON CONFLICT (location_id, opportunity_id) DO NOTHING
        RETURNING *
      `;
      return rows[0] || null;
    },

    async atualizarMsgPerguntaConferencia(id, ghlMsgPerguntaId) {
      await sql`
        UPDATE crm_conferencia_baixas
        SET ghl_msg_pergunta_id = ${ghlMsgPerguntaId || null}
        WHERE id = ${id}
      `;
    },

    async listarConferenciasAguardando(locationId, limite = 25) {
      return sql`
        SELECT *
        FROM crm_conferencia_baixas
        WHERE location_id = ${locationId}
          AND status = 'aguardando_resposta'
        ORDER BY enviado_em ASC
        LIMIT ${Math.max(1, Math.min(50, Number(limite) || 25))}
      `;
    },

    async resolverConferenciaBaixa({
      id,
      status,
      valorInformado = null,
      ghlMsgRespostaId = null,
      motivoResolucao = null,
    }) {
      const valorNum =
        valorInformado !== null && Number.isFinite(Number(valorInformado)) && Number(valorInformado) > 0
          ? Number(valorInformado)
          : null;
      await sql`
        UPDATE crm_conferencia_baixas
        SET
          status = ${status},
          valor_informado = ${valorNum},
          ghl_msg_resposta_id = ${ghlMsgRespostaId || null},
          motivo_resolucao = ${motivoResolucao ? String(motivoResolucao).slice(0, 200) : null},
          resolvido_em = NOW()
        WHERE id = ${id}
      `;
    },

    async jaEnviouRelatorioDiario(locationId, dataReferencia) {
      const rows = await sql`
        SELECT 1
        FROM crm_relatorio_diario
        WHERE location_id = ${locationId}
          AND data_referencia = ${dataReferencia}
        LIMIT 1
      `;
      return rows.length > 0;
    },

    async registrarRelatorioDiario({
      locationId,
      dataReferencia,
      totalPendencias = 0,
      ghlMessageId = null,
    }) {
      await sql`
        INSERT INTO crm_relatorio_diario (
          location_id, data_referencia, total_pendencias, ghl_message_id, enviado_em
        )
        VALUES (
          ${locationId},
          ${dataReferencia},
          ${Number(totalPendencias) || 0},
          ${ghlMessageId || null},
          NOW()
        )
        ON CONFLICT (location_id, data_referencia) DO NOTHING
      `;
    },
  };
}
