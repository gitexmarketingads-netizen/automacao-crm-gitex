import { criarBanco, criarRepositorio } from "../lib/banco.js";
import { getClienteConfig, getFeatureFlags } from "../lib/config.js";
import { executarRodadaFollowup } from "../lib/followup-motor.js";
import { alertasEstaoPausados, decomporBrasilia } from "../lib/followup-relogio.js";
import { criarClienteGHL } from "../lib/ghl.js";
import { obterDataReferenciaBrasilia, telefoneVisita } from "../lib/relatorio-diario.js";
import { conferirAgenda } from "../lib/servico-realizado.js";

const rotinas = ["alertas-sla", "conferencia-visitas", "conferencia-servicos", "relatorio-diario"];

export function janela(rotina, agoraMs) {
  const { diaSemana, minutosDoDia: min } = decomporBrasilia(agoraMs);
  if (!diaSemana || diaSemana === 6 || min < 450 || min > 1020) return null;
  if (rotina !== "relatorio-diario") return "expediente";
  if (min >= 540 && min < 550) return "lembrete";
  if (min >= 960 && min < 970) return "diario";
  return null;
}

export function selecionarPendencias(itens, historico, turno, hoje) {
  return itens.filter(({ chave }) => {
    const anterior = historico.find(r => r.chaves.includes(chave));
    if (turno === "diario") return !anterior;
    return anterior?.turno === "diario" && anterior.dia < hoje;
  });
}

async function relatorio({ ghl, config, agoraMs, turno, dryRun }) {
  const contactId = config.ghl.grupoAvisos?.contactId;
  if (!contactId) throw new Error("Grupo ausente");
  const hoje = obterDataReferenciaBrasilia(agoraMs);
  const sql = criarBanco();
  const local = ghl.locationId;
  const historico = await sql`SELECT dia, turno, chaves FROM gitex_avisos_agenda
    WHERE location_id = ${local} AND enviado ORDER BY dia DESC, turno DESC`;
  if (historico.some(r => r.dia === hoje && r.turno === turno)) return { motivo: "ja_processado" };

  // Revalidar a agenda no envio elimina itens resolvidos ou reagendados entre rodadas.
  const consultas = [true, false].map(visita => conferirAgenda({ ghl, config, agoraMs, visita }));
  if (config.ghl.etapas.conferirExecucao) {
    const copia = structuredClone(config);
    copia.ghl.etapas.servicoAgendado = config.ghl.etapas.conferirExecucao;
    consultas.push(conferirAgenda({ ghl, config: copia, agoraMs }));
  }
  const resultados = await Promise.all(consultas);
  if (resultados.some(r => r.erros)) throw new Error("Agenda incompleta");
  const unicos = new Map(resultados.flatMap(r => r.pendencias).map(p => [p.chave, p]));
  const itens = selecionarPendencias([...unicos.values()], historico, turno, hoje);
  const total = itens.length;
  if (!total || dryRun) return { total, enviado: false };
  const linhas = itens.map((p,i) => `${i+1}. ${p.visita ? "Visita" : "Serviço"} • ${p.nome} • ${p.dataCurta}\n${telefoneVisita(p.telefone)}`);
  const titulo = turno === "diario" ? "Conferência diária" : "Último lembrete";
  const message = [`*GITEX | ${titulo}*`, ...linhas,
    "Confiram as visitas e os serviços no CRM. Se o serviço foi feito, movam para Serviço Realizado. A baixa como Ganho é manual."].join("\n\n");
  // Reservar antes do envio. Em caso de timeout, conferir o grupo antes de liberar nova tentativa.
  const reserva = await sql`INSERT INTO gitex_avisos_agenda (location_id,dia,turno,chaves)
    VALUES (${local}, ${hoje}, ${turno}, ${JSON.stringify(itens.map(p=>p.chave))}::jsonb)
    ON CONFLICT DO NOTHING RETURNING dia`;
  if (!reserva.length) return { motivo: "ja_processado" };
  await ghl.sendMessage({contactId, message, type:"SMS"});
  await sql`UPDATE gitex_avisos_agenda SET enviado=true
    WHERE location_id=${local} AND dia=${hoje} AND turno=${turno}`;
  return { total, enviado:true };
}

export default async function handler(req,res) {
  res.setHeader("Cache-Control","no-store");
  if (!["GET","POST"].includes(req.method)) return res.status(405).end();
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || req.headers.authorization !== "Bearer " + secret) return res.status(401).end();
  const rotina = req.query?.rotina;
  if (!rotinas.includes(rotina)) return res.status(404).end();
  const agoraMs = Date.now();
  const turno = janela(rotina, agoraMs);
  const config = structuredClone(getClienteConfig());
  const simulacao = ["1","true"].includes(req.query?.dry);
  const dryRun = process.env.GITEX_OPERACAO_ATIVA !== "true" || simulacao;
  try {
    const ghl = criarClienteGHL();
    if (simulacao && req.query?.check === "1") {
      if (ghl.locationId !== config.ghl.locationId) throw new Error("Local incorreto");
      const sql = criarBanco();
      const [tabelas] = await sql`SELECT to_regclass('gitex_avisos_agenda') IS NOT NULL AS agenda,
        to_regclass('crm_followup_alertas') IS NOT NULL AS alertas`;
      if (!tabelas.agenda || !tabelas.alertas) throw new Error("Estrutura incompleta");
      return res.status(200).json({rotina, dryRun, configurado:true, ativa:process.env.GITEX_OPERACAO_ATIVA === "true"});
    }
    if (!turno || alertasEstaoPausados(agoraMs,config)) {
      return res.status(200).json({rotina,dryRun,motivo:"fora_da_janela"});
    }
    const flags = getFeatureFlags();
    let resultado;
    if (rotina === "alertas-sla") {
      const r = await executarRodadaFollowup({
        ghl, repo: criarRepositorio(criarBanco()), config, dryRun, somenteAlertas:true,
        flags:{...flags, followupAtivo:false, alertasAtivos:!dryRun,
          alertaDelayMinutos:20, alertaPromessaMinutos:20, alertaUrgenteMinutos:5},
      });
      resultado = {verificados:r.verificados, alertas:r.alertas, erros:r.erros};
    } else if (rotina === "relatorio-diario") {
      resultado = await relatorio({ ghl, config, agoraMs, turno, dryRun });
    } else {
      const visita = rotina === "conferencia-visitas";
      const r = await conferirAgenda({ ghl, config, agoraMs, visita,
        aplicar: !dryRun && flags.movimentacaoEtapasAtiva });
      resultado = {verificados:r.verificados, pendencias:r.pendencias.length, movidos:r.movidos, erros:r.erros};
    }
    return res.json({rotina,dryRun,...resultado});
  } catch {
    return res.status(500).json({rotina,erro:"Falha ao executar rotina comercial"});
  }
}
