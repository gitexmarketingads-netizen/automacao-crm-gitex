import { criarBanco, criarRepositorio } from "../lib/banco.js";

async function main() {
  const limite = Number(process.argv[2] || 20);
  const repo = criarRepositorio(criarBanco());
  const rows = await repo.listarPreviews(limite);

  if (!rows.length) {
    console.log("Nenhuma prévia registrada no Neon ainda.");
    return;
  }

  for (const r of rows) {
    const d = r.decisao || {};
    console.log(
      `#${r.id} | ${new Date(r.criado_em).toLocaleString("pt-BR")} | modo=${r.modo} | etapa=${d.etapa_sugerida} | atendente=${d.atendente_responsavel || "-"} | servico=${d.servico || "-"} | valor=${d.valor_orcado ?? "-"} | cidade=${d.cidade || "-"} | imovel=${d.tipo_imovel || "-"}`
    );
    if (d.resumo_curto) console.log(`   Resumo: ${d.resumo_curto}`);
    if (d.nota_interna) console.log(`   Nota:   ${d.nota_interna}`);
  }
}

main().catch((err) => {
  console.error("Erro ao listar prévias:", err.message);
  process.exit(1);
});
