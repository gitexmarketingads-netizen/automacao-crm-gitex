import { criarBanco, garantirEstrutura } from "../lib/banco.js";

async function main() {
  const sql = criarBanco();
  const [info] = await sql`SELECT current_database() AS db, NOW() AS now`;
  await garantirEstrutura(sql);

  const tables = await sql`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name IN ('crm_preview_estado', 'crm_preview_resultados')
    ORDER BY table_name
  `;

  console.log("Neon conectado:", {
    database: info.db,
    serverTime: info.now,
    tables: tables.map((t) => t.table_name),
  });
}

main().catch((err) => {
  console.error("Erro ao inicializar banco Neon:", err.message);
  process.exit(1);
});
