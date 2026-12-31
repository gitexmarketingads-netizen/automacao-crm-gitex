import test from "node:test";
import assert from "node:assert/strict";
import handler, { janela, selecionarPendencias } from "../api/operacao.js";
import { getClienteConfig } from "../lib/config.js";
import { executarRodadaFollowup } from "../lib/followup-motor.js";
import { montarPlanoDeAcoes, aplicarPlanoNoGHL } from "../lib/movimentacao.js";
import { validarENormalizarDecisao } from "../lib/ia.js";
import { conferirAgenda } from "../lib/servico-realizado.js";

const config = getClienteConfig();
const etapas = config.ghl.etapas;
const agora = new Date("2027-01-04T10:00:00-03:00");

test("execução confirmada só troca a etapa e nunca dá baixa", async () => {
  for (const confirmada of [undefined, false, "true", true]) {
    const decisao = validarENormalizarDecisao({
      etapa_sugerida: "servicoRealizado", execucao_confirmada: confirmada,
    });
    const contact = { id: "c", firstName: "Teste" };
    const oportunidade = {id:"o", status:"open", pipelineStageId:etapas.servicoAgendado};
    const plano = montarPlanoDeAcoes({contact, oportunidade, decisao});
    const patches = [];
    await aplicarPlanoNoGHL({
      contact, oportunidade, plano, flags:{movimentacaoEtapasAtiva:true},
      ghl:{getOpportunity:async()=>({...oportunidade,...patches.at(-1)}), updateOpportunity: async (_, patch) => patches.push(patch)},
    });
    assert.deepEqual(patches, confirmada === true ? [{pipelineStageId:etapas.servicoRealizado}] : []);
  }
});

test("sem etapa de conferência, aguarda validação humana mesmo após três horas", async () => {
  const ghl = {
    getOpportunitiesByStage: async () => [{id:"o",status:"open",contactId:"c",name:"Cliente",contact:{tags:["google"]}}],
    getContactAppointments: async () => [{calendarId:config.ghl.calendarios.servicoAgendado.calendarId,startTime:"2027-01-04 06:00:00"}],
    getRecentMessages: async () => ({messages:[]}),
  };
  const semEtapa = structuredClone(config);
  delete semEtapa.ghl.etapas.conferirExecucao;
  const r = await conferirAgenda({ghl,config:semEtapa,aplicar:true,agoraMs:+agora});
  assert.equal(r.erros,0);
  assert.equal(r.pendencias.length,1);
  assert.equal(r.movidos,0);
});

test("relatório usa horário de Brasília, sem disparo no sábado", () => {
  const turno = hora => janela("relatorio-diario", Date.parse(hora+"-03:00"));
  assert.equal(turno("2027-01-04T09:02:00"),"lembrete");
  assert.equal(turno("2027-01-04T16:00:00"),"diario");
  assert.equal(turno("2027-01-04T17:00:00"),null);
  assert.equal(turno("2027-01-09T16:00:00"),null);
});

test("lembra apenas pendências anteriores, uma vez por agendamento", () => {
  const itens = [{chave:"a"},{chave:"b"}];
  const hist = [{dia:"2027-01-08",turno:"diario",chaves:["a","resolvido"]}];
  assert.deepEqual(selecionarPendencias(itens,hist,"lembrete","2027-01-11"),[itens[0]]);
  hist.unshift({dia:"2027-01-11",turno:"lembrete",chaves:["a"]});
  assert.deepEqual(selecionarPendencias(itens,hist,"lembrete","2027-01-12"),[]);
  assert.deepEqual(selecionarPendencias(itens,hist,"diario","2027-01-11"),[itens[1]]);
});

test("sem Bearer, o agendador não acessa as rotinas", async () => {
  let status;
  await handler({method:"GET",headers:{}},{setHeader(){},status(n){status=n;return this},end(){}});
  assert.equal(status,401);
});

test("alertas isolados respeitam 5 e 20 minutos sem acionar Bia", async () => {
  for (const [minutos,tipo,esperado] of [[4,"reclamacao_crise",0],[5,"reclamacao_crise",1],[10,"duvida_sem_resposta",0],[20,"duvida_sem_resposta",1]]) {
    const r = await executarRodadaFollowup({
      agora, somenteAlertas:true, dryRun:true,
      flags:{alertaDelayMinutos:20,followupAtivo:false},
      repo:{listarAlertasProntos:async()=>[],obterFollowupEstado:async()=>null},
      ghl:{
        getOpportunitiesByStage:async(_,id)=>id===etapas.servicoAgendado?[{id:"o",contactId:"c",status:"open"}]:[],
        getContact:async()=>({tags:["google"]}),
        getRecentMessages:async()=>({messages:[{direction:"inbound",body:"Cadê o técnico?",dateAdded:new Date(+agora-minutos*60000).toISOString()}]}),
      },
      avaliarPendenciaFn:async()=>({equipe_deve_responder:true,tipo_alerta:tipo}),
    });
    assert.equal(r.erros,0);
    assert.equal(r.slaAgendados,esperado);
    assert.equal(r.simuladosEnvio+r.baixasSimuladas,0);
  }
});
