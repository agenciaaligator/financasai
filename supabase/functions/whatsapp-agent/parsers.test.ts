/**
 * Testes de regressao dos parsers do whatsapp-agent.
 *
 * Objetivo: garantir que os bugs arrumados em 2026-12-23 nao voltem.
 * Cada caso de teste tem comentario apontando ao commit que arrumou.
 *
 * Rodar: deno test supabase/functions/whatsapp-agent/parsers.test.ts
 */

import { assertEquals, assertNotEquals, assert } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { parseBrazilianNumber, TransactionParser, OutOfScopeDetector } from "./index.ts";

// ============================================================================
// parseBrazilianNumber
// ============================================================================

Deno.test("parseBrazilianNumber: inteiros simples", () => {
  assertEquals(parseBrazilianNumber("10"), 10);
  assertEquals(parseBrazilianNumber("100"), 100);
  assertEquals(parseBrazilianNumber("5000"), 5000);
});

Deno.test("parseBrazilianNumber: decimal com virgula", () => {
  assertEquals(parseBrazilianNumber("10,50"), 10.5);
  assertEquals(parseBrazilianNumber("331,50"), 331.5);
  assertEquals(parseBrazilianNumber("1500,00"), 1500);
});

Deno.test("parseBrazilianNumber: milhar com ponto", () => {
  assertEquals(parseBrazilianNumber("1.000"), 1000);
  assertEquals(parseBrazilianNumber("10.000"), 10000);
  assertEquals(parseBrazilianNumber("1.000,50"), 1000.5);
});

// ============================================================================
// TransactionParser.parseTransactionFromText
//
// Cada caso vem de um bug real reportado pela prima/Sandra em 2026-12-23.
// Se um desses teste falhar, estamos regredindo.
// ============================================================================

Deno.test("Parser: '10 mil' deve expandir pra 10000 (commit 7a4460a)", () => {
  // Bug original: 'recebi 10 mil reais' virava R$ 10 + titulo 'Mil'
  const result = TransactionParser.parseTransactionFromText("recebi 10 mil reais");
  assert(result, "Parser deveria retornar transacao, nao null");
  assertEquals(result?.transaction.amount, 10000);
  assertEquals(result?.transaction.type, "income");
});

Deno.test("Parser: '1 milhao' deve expandir pra 1000000 (commit 7a4460a)", () => {
  const result = TransactionParser.parseTransactionFromText("recebi 1 milhão");
  assert(result, "Parser deveria retornar transacao");
  assertEquals(result?.transaction.amount, 1000000);
  assertEquals(result?.transaction.type, "income");
});

Deno.test("Parser: '2 milhoes de reais' deve expandir (commit 7a4460a)", () => {
  const result = TransactionParser.parseTransactionFromText("recebi 2 milhões de reais");
  assert(result, "Parser deveria retornar transacao");
  assertEquals(result?.transaction.amount, 2000000);
});

Deno.test("Parser: 'milho' (palavra com 'mil' prefixado) NAO expandir (commit 7a4460a)", () => {
  // False positive check: 'milho' nao e multiplicador
  const result = TransactionParser.parseTransactionFromText("gastei 500 milho em compras");
  assert(result, "Parser deveria retornar transacao");
  assertEquals(result?.transaction.amount, 500, "500 milho NAO deve virar 500000");
});

Deno.test("Parser: 'Vendas 10 mil' deve ser income, nao expense (commit c8a06ff)", () => {
  // Bug: title+amount parseava sempre como expense, mesmo quando title
  // era claramente income (vendas, salario, freelance, etc.)
  const result = TransactionParser.parseTransactionFromText("Vendas 10 mil");
  assert(result, "Parser deveria retornar transacao");
  assertEquals(result?.transaction.amount, 10000);
  assertEquals(result?.transaction.type, "income", "Vendas e income");
});

Deno.test("Parser: 'salario 5000' deve ser income (commit c8a06ff)", () => {
  const result = TransactionParser.parseTransactionFromText("salario 5000");
  assert(result, "Parser deveria retornar transacao");
  assertEquals(result?.transaction.type, "income");
});

Deno.test("Parser: 'freelance 1500' deve ser income (commit c8a06ff)", () => {
  const result = TransactionParser.parseTransactionFromText("freelance 1500");
  assert(result, "Parser deveria retornar transacao");
  assertEquals(result?.transaction.type, "income");
});

Deno.test("Parser: 'Gastei 331,50 outros' NAO comer o 'o' de outros (commit ff023be)", () => {
  // Bug: preposicao 'o' em Pattern 1 comia o primeiro char de 'outros',
  // virando title='utros' com amount errado.
  const result = TransactionParser.parseTransactionFromText("Gastei 331,50 outros");
  assert(result, "Parser deveria retornar transacao");
  assertEquals(result?.transaction.amount, 331.5);
  assertEquals(
    (result?.transaction.title || "").toLowerCase(),
    "outros",
    "Titulo deve ser 'outros', nao 'utros' ou outra variacao"
  );
});

Deno.test("Parser: 'gastei 331 50 outros' (iPhone sem virgula) junta valor (commit ff023be)", () => {
  // Bug: iPhone as vezes manda '331 50' ao inves de '331,50'. Parser
  // nao reconhecia sem a virgula.
  const result = TransactionParser.parseTransactionFromText("gastei 331 50 outros");
  assert(result, "Parser deveria retornar transacao");
  assertEquals(result?.transaction.amount, 331.5, "331 50 deve virar 331,50");
});

Deno.test("Parser: 'gastei 50 alimentacao' basico (sanity check)", () => {
  const result = TransactionParser.parseTransactionFromText("gastei 50 alimentacao");
  assert(result, "Parser deveria retornar transacao");
  assertEquals(result?.transaction.amount, 50);
  assertEquals(result?.transaction.type, "expense");
});

Deno.test("Parser: 'recebi 10 reais' NAO expandir (sanity check)", () => {
  // Nao e '10 mil reais', e '10 reais' — deve ficar como 10, nao 10000
  const result = TransactionParser.parseTransactionFromText("recebi 10 reais");
  assert(result, "Parser deveria retornar transacao");
  assertEquals(result?.transaction.amount, 10);
  assertEquals(result?.transaction.type, "income");
});

// ============================================================================
// OutOfScopeDetector.detect
//
// Cada caso vem do audit de scope-guards de 2026-12-23. Se regredir, o
// agente volta a tentar registrar transacoes a partir de mensagens que
// nao sao pedidos de registro.
// ============================================================================

Deno.test("Scope: 'faz um pix pra Maria' detecta transferencia (commit c8a06ff)", () => {
  const result = OutOfScopeDetector.detect("faz um pix pra Maria");
  assertEquals(result?.type, "transferencia");
});

Deno.test("Scope: 'manda um pix pra Joao' detecta transferencia (commit c8a06ff)", () => {
  const result = OutOfScopeDetector.detect("manda um pix pra Joao");
  assertEquals(result?.type, "transferencia");
});

Deno.test("Scope: 'pix pra Maria' detecta transferencia (commit c8a06ff)", () => {
  const result = OutOfScopeDetector.detect("pix pra Maria");
  assertEquals(result?.type, "transferencia");
});

Deno.test("Scope: 'quanto investi em acoes' detecta investimento (commit c8a06ff)", () => {
  // Bug original: regex so tinha infinitivo 'investir', nao conjugado.
  const result = OutOfScopeDetector.detect("quanto investi em ações");
  assertEquals(result?.type, "investimento");
});

Deno.test("Scope: 'quero saber da bolsa de valores' detecta investimento (commit c8a06ff)", () => {
  const result = OutOfScopeDetector.detect("quero saber da bolsa de valores");
  assertEquals(result?.type, "investimento");
});

Deno.test("Scope: 'meta de gastar no maximo 2000 esse mes' detecta alerta_valor (commit c8a06ff)", () => {
  // Bug: antes caia no detector de relatorio mensal
  const result = OutOfScopeDetector.detect("meta de gastar no máximo 2000 esse mês");
  assertEquals(result?.type, "alerta_valor");
});

Deno.test("Scope: 'no maximo 2000' detecta alerta_valor (commit c8a06ff)", () => {
  const result = OutOfScopeDetector.detect("quero no máximo 2000 por mes");
  assertEquals(result?.type, "alerta_valor");
});

Deno.test("Scope: 'vamos configurar categorias' detecta config_categoria (commit c8a06ff)", () => {
  const result = OutOfScopeDetector.detect("vamos configurar categorias");
  assertEquals(result?.type, "config_categoria");
});

Deno.test("Scope: 'quero criar uma categoria nova' detecta config_categoria (commit c8a06ff)", () => {
  const result = OutOfScopeDetector.detect("quero criar uma categoria nova");
  assertEquals(result?.type, "config_categoria");
});

// --- Falsos positivos: mensagens que NAO devem ser detectadas como out-of-scope ---

Deno.test("Scope FP: 'gastei 2000 esse mes' NAO deve ser alerta_valor", () => {
  // Isso e uma transacao real, nao uma meta
  const result = OutOfScopeDetector.detect("gastei 2000 esse mes");
  assertNotEquals(result?.type, "alerta_valor", "Transacao real nao e meta");
});

Deno.test("Scope FP: 'relatorio desse mes' NAO deve ser alerta_valor", () => {
  const result = OutOfScopeDetector.detect("relatorio desse mes");
  assertNotEquals(result?.type, "alerta_valor", "Pedido de relatorio nao e meta");
});

Deno.test("Scope FP: 'gastei 50 alimentacao' NAO deve ser out-of-scope", () => {
  const result = OutOfScopeDetector.detect("gastei 50 alimentacao");
  assertEquals(result, null, "Transacao simples nao deve ser capturada pelo scope-guard");
});
