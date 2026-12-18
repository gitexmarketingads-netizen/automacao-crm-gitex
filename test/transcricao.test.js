import test from "node:test";
import assert from "node:assert/strict";
import {
  bodyEhPlaceholderDeAudio,
  detectarMimeTypeAudio,
  enriquecerMensagensComTranscricoes,
  extrairUrlAudioSemTranscricao,
} from "../lib/transcricao.js";
import { prepararHistoricoParaIA } from "../lib/privacidade.js";

test("bodyEhPlaceholderDeAudio reconhece placeholders do Stevo e ignora texto transcrito", () => {
  assert.equal(bodyEhPlaceholderDeAudio("[audio]"), true);
  assert.equal(bodyEhPlaceholderDeAudio("Audio Message."), true);
  assert.equal(bodyEhPlaceholderDeAudio("  "), true);
  assert.equal(bodyEhPlaceholderDeAudio(""), true);
  assert.equal(
    bodyEhPlaceholderDeAudio("[audio]\nTranscrição: Pode ser dia 18 às 14h"),
    false
  );
  assert.equal(bodyEhPlaceholderDeAudio("Olá, preciso de dedetização"), false);
});

test("extrairUrlAudioSemTranscricao detecta apenas áudios sem transcrição", () => {
  const urlOgg =
    "https://hel1.your-objectstorage.com/stevo/whatsapp/media/audio/gitex/123.ogg";
  const urlImg =
    "https://hel1.your-objectstorage.com/stevo/whatsapp/media/image/gitex/123.jpg";

  assert.equal(
    extrairUrlAudioSemTranscricao({
      id: "m1",
      body: "Audio Message.",
      attachments: [urlOgg],
    }),
    urlOgg
  );

  assert.equal(
    extrairUrlAudioSemTranscricao({
      id: "m2",
      body: "[audio]",
      attachments: [urlOgg],
    }),
    urlOgg
  );

  // Já transcrito pelo Stevo/Groq -> retorna null (custo zero!)
  assert.equal(
    extrairUrlAudioSemTranscricao({
      id: "m3",
      body: "[audio]\nTranscrição: Tudo certo!",
      attachments: [urlOgg],
    }),
    null
  );

  // Anexo imagem -> retorna null
  assert.equal(
    extrairUrlAudioSemTranscricao({
      id: "m4",
      body: "",
      attachments: [urlImg],
    }),
    null
  );
});

test("detectarMimeTypeAudio limpa codecs e deduz por extensão", () => {
  assert.equal(
    detectarMimeTypeAudio("audio/ogg; codecs=opus", "https://ex.com/a.ogg"),
    "audio/ogg"
  );
  assert.equal(
    detectarMimeTypeAudio("application/octet-stream", "https://ex.com/a.mp3"),
    "audio/mpeg"
  );
  assert.equal(detectarMimeTypeAudio("", "https://ex.com/a.m4a"), "audio/mp4");
});

test("enriquecerMensagensComTranscricoes usa cache do Neon, transcreve apenas faltantes e aplica LGPD no histórico", async () => {
  const cache = new Map([["m-cache", "Já estava no banco Neon"]]);
  const salvos = [];
  const chamadasTranscritor = [];

  const repoFake = {
    async obterTranscricoesPorMensagens(_loc, ids) {
      return ids
        .filter((id) => cache.has(id))
        .map((id) => ({ message_id: id, transcricao: cache.get(id) }));
    },
    async salvarTranscricaoAudio(item) {
      salvos.push(item);
      cache.set(item.messageId, item.transcricao);
    },
  };

  const mensagens = [
    {
      id: "m-stevo",
      direction: "outbound",
      dateAdded: "2026-12-18T10:00:00Z",
      body: "[audio]\nTranscrição: Orçamento de R$ 350 para dedetização.",
      attachments: ["https://ex.com/audio/1.ogg"],
    },
    {
      id: "m-cache",
      direction: "inbound",
      dateAdded: "2026-12-18T10:01:00Z",
      body: "Audio Message.",
      attachments: ["https://ex.com/audio/2.ogg"],
    },
    {
      id: "m-novo",
      direction: "inbound",
      dateAdded: "2026-12-18T10:02:00Z",
      body: "Audio Message.",
      attachments: ["https://ex.com/audio/3.ogg"],
    },
    {
      id: "m-erro",
      direction: "outbound",
      dateAdded: "2026-12-18T10:03:00Z",
      body: "[audio]",
      attachments: ["https://ex.com/audio/4.ogg"],
    },
  ];

  const { messages: enriquecidas, estatisticas } =
    await enriquecerMensagensComTranscricoes({
      locationId: "loc-1",
      messages: mensagens,
      repo: repoFake,
      transcritorCustom: async (item) => {
        chamadasTranscritor.push(item.messageId);
        if (item.messageId === "m-erro") {
          throw new Error("falha simulada");
        }
        return {
          transcricao: "Fechado! Meu CPF é 123.456.789-00, pode agendar amanhã.",
          provedor: "gemini",
          modelo: "gemini-2.5-flash-lite",
        };
      },
    });

  assert.deepEqual(chamadasTranscritor, ["m-novo", "m-erro"]);
  assert.equal(estatisticas.detectados, 3);
  assert.equal(estatisticas.doCache, 1);
  assert.equal(estatisticas.transcritosAgora, 1);
  assert.equal(estatisticas.falhas, 1);
  assert.equal(salvos.length, 1);
  assert.equal(salvos[0].messageId, "m-novo");

  // Mensagem já transcrita pelo Stevo permanece intacta
  assert.equal(enriquecidas[0].body, mensagens[0].body);
  // Mensagem do cache foi enriquecida
  assert.match(enriquecidas[1].body, /Já estava no banco Neon/);
  // Mensagem nova foi enriquecida
  assert.match(enriquecidas[2].body, /pode agendar amanhã/);
  // Mensagem com falha permaneceu original (não-bloqueante)
  assert.equal(enriquecidas[3].body, "[audio]");

  // Histórico para IA mascara CPF citado no áudio
  const historico = prepararHistoricoParaIA(enriquecidas, 10);
  assert.ok(historico[2].includes("[CPF]"));
  assert.ok(!historico[2].includes("123.456.789-00"));
});
