import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizarTelefoneBr,
  variacoesTelefoneBr,
  mascararTelefone,
  extrairLidCompletoDeTexto,
} from '../lib/reconciliar-lid.js';

describe('reconciliar-lid utilitários', () => {
  it('padroniza celular BR sem 9º dígito para 13 dígitos', () => {
    assert.equal(normalizarTelefoneBr('551999123456'), '+5519999123456');
    assert.equal(normalizarTelefoneBr('551981234567'), '+5519981234567');
  });

  it('mantém celular BR já com 13 dígitos e fixo com 12 dígitos', () => {
    assert.equal(normalizarTelefoneBr('+55 (19) 99912-3456'), '+5519999123456');
    assert.equal(normalizarTelefoneBr('551934412345'), '+551934412345');
  });

  it('rejeita números não-BR ou inválidos', () => {
    assert.equal(normalizarTelefoneBr('+18005558823'), null);
    assert.equal(normalizarTelefoneBr('12345'), null);
  });

  it('gera variações com e sem 9º dígito', () => {
    assert.deepEqual(variacoesTelefoneBr('+5519999123456'), ['+5519999123456', '+551999123456']);
    assert.deepEqual(variacoesTelefoneBr('+551999123456'), ['+551999123456', '+5519999123456']);
  });

  it('mascara telefone preservando prefixo e últimos 4 dígitos', () => {
    assert.equal(mascararTelefone('+5519999123456'), '+5519***3456');
  });

  it('extrai LID completo de 13 a 16 dígitos de textos', () => {
    assert.equal(extrairLidCompletoDeTexto('20659228958823'), '20659228958823');
    assert.equal(extrairLidCompletoDeTexto('Lead 233547604484240'), '233547604484240');
    assert.equal(extrairLidCompletoDeTexto('valdinei'), null);
  });
});
