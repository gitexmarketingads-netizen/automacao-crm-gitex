import { criarClienteGHL } from "../lib/ghl.js";
import { executarHigieneSemResposta } from "../lib/higiene.js";

async function main() {
  const aplicar = process.argv.includes("--aplicar");
  const ghl = criarClienteGHL();
  const resumo = await executarHigieneSemResposta({ ghl, aplicar });
  console.log(JSON.stringify(resumo, null, 2));
}

main().catch((err) => {
  console.error("Erro na higiene:", err);
  process.exit(1);
});
