import { criarClienteGHL } from "../lib/ghl.js";
import { getClienteConfig } from "../lib/config.js";
import { processarContato } from "../api/processar-evento.js";

async function main() {
  const limite = Math.max(1, Math.min(10, Number(process.argv[2] || 3)));
  const config = getClienteConfig();
  const ghl = criarClienteGHL();

  const res = await fetch(
    `${process.env.GHL_API_BASE_URL || "https://services.leadconnectorhq.com"}/opportunities/search?location_id=${config.ghl.locationId}&pipeline_id=${config.ghl.pipelineId}&limit=30`,
    {
      headers: {
        Authorization: `Bearer ${process.env.GHL_API_KEY}`,
        Version: "2021-07-28",
        Accept: "application/json",
      },
    }
  );
  const data = await res.json();
  const elegiveis = (data.opportunities || []).filter((o) => {
    const tags = (o.contact?.tags || []).map((t) => t.toLowerCase());
    return o.status === "open" && tags.includes("google");
  });

  // Pega amostra variada (ex: leads com mais chance de ter conversa completa)
  const amostra = elegiveis.slice(0, limite);
  console.log(`Testando ${amostra.length} conversas reais em MODO SOMBRA (zero escrita no GHL)...\n`);

  for (let i = 0; i < amostra.length; i++) {
    const opp = amostra[i];
    const cid = opp.contactId || opp.contact?.id;
    const resultado = await processarContato(
      { locationId: config.ghl.locationId, contactId: cid },
      { modoSomenteLeituraLocal: true }
    );
    console.log(`=== Teste #${i + 1} (Preview ID: ${resultado.previewId ?? "-"}) ===`);
    console.log(
      JSON.stringify(
        {
          status: resultado.status,
          motivo: resultado.motivo,
          provider: resultado.provider,
          model: resultado.model,
          etapaAtual: resultado.etapaAtual,
          etapaSugerida: resultado.decisao?.etapa_sugerida,
          atendente: resultado.decisao?.atendente_responsavel,
          servico: resultado.decisao?.servico,
          valor: resultado.decisao?.valor_orcado,
          cidade: resultado.decisao?.cidade,
          tipoImovel: resultado.decisao?.tipo_imovel,
          motivoPerda: resultado.decisao?.motivo_perda,
          dataServicoAgendado: resultado.decisao?.data_servico_agendado,
          agendamentoPlanejado: resultado.plano?.agendamento,
          resumo: resultado.decisao?.resumo_curto,
          nota: resultado.decisao?.nota_interna,
          aplicadoNoGHL: resultado.execucao?.modo,
        },
        null,
        2
      )
    );
    console.log("");
  }
}

main().catch((err) => {
  console.error("Erro no teste de prévia:", err);
  process.exit(1);
});
