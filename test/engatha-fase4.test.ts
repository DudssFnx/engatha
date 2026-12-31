import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/server.js";
import { todayStr } from "../src/store.js";

// ------------------------------------------------------------ helpers

type App = ReturnType<typeof buildApp>["app"];

interface Session {
  token: string;
  user: { id: string; companyId: string; role: string; email: string };
  company: { id: string; name: string };
}

function todayStr(): string {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function monthRange(): { from: string; to: string } {
  const hoje = todayStr();
  const [y, m] = hoje.split("-").map(Number);
  const last = new Date(y, m, 0).getDate();
  return {
    from: `${hoje.slice(0, 7)}-01`,
    to: `${hoje.slice(0, 7)}-${String(last).padStart(2, "0")}`,
  };
}

async function register(app: App, email: string, companyName = "Empresa Teste"): Promise<Session> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { companyName, ownerName: "Dono Teste", email, password: "senha123" },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

function auth(s: Session) {
  return { authorization: `Bearer ${s.token}` };
}

async function createProduct(app: App, s: Session, overrides: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: "POST",
    url: "/api/products",
    headers: auth(s),
    payload: {
      name: "Arroz 5kg", sku: "ARZ-01", unit: "un",
      costCents: 1500, priceCents: 2490, minStock: 0,
      ...overrides,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

async function createContact(app: App, s: Session, type: "cliente" | "fornecedor", name: string) {
  const res = await app.inject({
    method: "POST",
    url: "/api/contacts",
    headers: auth(s),
    payload: { name, type, email: "", phone: "", document: "" },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

async function move(app: App, s: Session, productId: string, quantity: number) {
  const res = await app.inject({
    method: "POST",
    url: "/api/stock/movements",
    headers: auth(s),
    payload: { productId, type: "entrada", quantity, reason: "teste" },
  });
  assert.equal(res.statusCode, 201, res.body);
}

async function manualBill(
  app: App, s: Session,
  payload: { kind: "receber" | "pagar"; description: string; amountCents: number; dueDate: string; category: string },
) {
  const res = await app.inject({
    method: "POST",
    url: "/api/finance/bills",
    headers: auth(s),
    payload: { paymentMethod: "pix", ...payload },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

async function payBill(app: App, s: Session, billId: string, amountCents: number, date: string) {
  const res = await app.inject({
    method: "POST",
    url: `/api/finance/bills/${billId}/payments`,
    headers: auth(s),
    payload: { amountCents, date, paymentMethod: "pix" },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

/**
 * Cenário com valores conhecidos (tudo em centavos):
 * - P1 Arroz: custo 1500, preço 2490, entrada de 20.
 * - P2 Feijão: custo 800, preço 1200, entrada de 5 (nunca sai).
 * - Venda 1 (Mercado Bom): 3× P1, desconto 470 → total 7000, atendida JÁ PAGA hoje.
 * - Venda 2 (Padaria Sol): 2× P1 a 1000 → total 2000, atendida, conta aberta.
 * - Receber manual "Serviços" 3000, baixado hoje.
 * - Receber manual "Outros" 99900, baixado em 2020-01-15 (fora do período).
 * - Pagar manual "Aluguel" 5000, baixado hoje.
 * - Pagar manual "Impostos" 8000, vencimento 2020-01-10, sem baixa (vencida).
 */
async function cenario(app: App, s: Session) {
  const hoje = todayStr();
  const p1 = await createProduct(app, s);
  const p2 = await createProduct(app, s, {
    name: "Feijão 1kg", sku: "FEJ-01", costCents: 800, priceCents: 1200, minStock: 2,
  });
  const c1 = await createContact(app, s, "cliente", "Mercado Bom");
  const c2 = await createContact(app, s, "cliente", "Padaria Sol");
  await move(app, s, p1.id, 20);
  await move(app, s, p2.id, 5);

  const venda1 = await app.inject({
    method: "POST", url: "/api/sales-orders", headers: auth(s),
    payload: {
      contactId: c1.id,
      items: [{ productId: p1.id, quantity: 3 }],
      discountCents: 470,
      dueDate: hoje, paymentMethod: "pix",
    },
  });
  assert.equal(venda1.statusCode, 201, venda1.body);
  const attend1 = await app.inject({
    method: "POST", url: `/api/sales-orders/${venda1.json().id}/attend`, headers: auth(s),
    payload: { paidNow: true, paymentDate: hoje },
  });
  assert.equal(attend1.statusCode, 200, attend1.body);

  const venda2 = await app.inject({
    method: "POST", url: "/api/sales-orders", headers: auth(s),
    payload: {
      contactId: c2.id,
      items: [{ productId: p1.id, quantity: 2, unitValueCents: 1000 }],
      dueDate: hoje, paymentMethod: "boleto",
    },
  });
  assert.equal(venda2.statusCode, 201, venda2.body);
  const attend2 = await app.inject({
    method: "POST", url: `/api/sales-orders/${venda2.json().id}/attend`, headers: auth(s),
    payload: {},
  });
  assert.equal(attend2.statusCode, 200, attend2.body);

  const servicos = await manualBill(app, s, {
    kind: "receber", description: "Consultoria", amountCents: 3000, dueDate: hoje, category: "Serviços",
  });
  await payBill(app, s, servicos.id, 3000, hoje);

  const outros = await manualBill(app, s, {
    kind: "receber", description: "Reembolso antigo", amountCents: 99900, dueDate: "2020-01-15", category: "Outros",
  });
  await payBill(app, s, outros.id, 99900, "2020-01-15");

  const aluguel = await manualBill(app, s, {
    kind: "pagar", description: "Aluguel", amountCents: 5000, dueDate: hoje, category: "Aluguel",
  });
  await payBill(app, s, aluguel.id, 5000, hoje);

  await manualBill(app, s, {
    kind: "pagar", description: "Imposto", amountCents: 8000, dueDate: "2020-01-10", category: "Impostos",
  });

  return { p1, p2, c1, c2, hoje };
}

async function getReport(app: App, s: Session, path: string, qs = "") {
  const res = await app.inject({ method: "GET", url: path + qs, headers: auth(s) });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

// ------------------------------------------------------------ vendas

test("relatório de vendas: total, ticket médio e agrupamentos por cliente e produto", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  await cenario(app, a);
  const { from, to } = monthRange();

  const r = await getReport(app, a, "/api/reports/sales", `?from=${from}&to=${to}`);
  assert.equal(r.from, from);
  assert.equal(r.to, to);
  assert.equal(r.totalCents, 9000); // 7000 + 2000
  assert.equal(r.subtotalCents, 9470); // 7470 + 2000
  assert.equal(r.discountCents, 470);
  assert.equal(r.ordersCount, 2);
  assert.equal(r.avgTicketCents, 4500); // 9000 / 2

  assert.equal(r.byContact.length, 2);
  assert.deepEqual(r.byContact[0], {
    contactId: r.byContact[0].contactId, contactName: "Mercado Bom", ordersCount: 1, totalCents: 7000,
  });
  assert.equal(r.byContact[1].contactName, "Padaria Sol");
  assert.equal(r.byContact[1].totalCents, 2000);

  assert.equal(r.byProduct.length, 1);
  assert.equal(r.byProduct[0].productName, "Arroz 5kg");
  assert.equal(r.byProduct[0].sku, "ARZ-01");
  assert.equal(r.byProduct[0].quantity, 5); // 3 + 2
  assert.equal(r.byProduct[0].totalCents, 9470); // 3×2490 + 2×1000

  // Período sem vendas: tudo zerado.
  const vazio = await getReport(app, a, "/api/reports/sales", "?from=2020-01-01&to=2020-01-31");
  assert.equal(vazio.totalCents, 0);
  assert.equal(vazio.ordersCount, 0);
  assert.equal(vazio.avgTicketCents, 0);
  assert.equal(vazio.byContact.length, 0);
  await app.close();
});

// ------------------------------------------------------------ financeiro

test("relatório financeiro: por situação, por categoria e realizado no período", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  await cenario(app, a);
  const { from, to } = monthRange();

  const r = await getReport(app, a, "/api/reports/finance", `?from=${from}&to=${to}`);
  const porStatus = (rows: { status: string }[], status: string) =>
    rows.find((x) => x.status === status)!;

  // A receber: aberta = venda 2 (2000); baixada = venda 1 (7000) + serviços (3000) + outros (99900).
  const rec = r.receberByStatus;
  assert.deepEqual(porStatus(rec, "aberta"), { status: "aberta", count: 1, amountCents: 2000, remainingCents: 2000 });
  assert.deepEqual(porStatus(rec, "parcial"), { status: "parcial", count: 0, amountCents: 0, remainingCents: 0 });
  assert.deepEqual(porStatus(rec, "vencida"), { status: "vencida", count: 0, amountCents: 0, remainingCents: 0 });
  assert.deepEqual(porStatus(rec, "baixada"), { status: "baixada", count: 3, amountCents: 109900, remainingCents: 0 });

  // A pagar: vencida = impostos (8000); baixada = aluguel (5000).
  const pag = r.pagarByStatus;
  assert.deepEqual(porStatus(pag, "vencida"), { status: "vencida", count: 1, amountCents: 8000, remainingCents: 8000 });
  assert.deepEqual(porStatus(pag, "baixada"), { status: "baixada", count: 1, amountCents: 5000, remainingCents: 0 });

  const cat = (name: string) => r.byCategory.find((c: { category: string }) => c.category === name)!;
  assert.equal(r.byCategory.length, 5);
  assert.deepEqual(cat("Vendas"), {
    category: "Vendas", receberCount: 2, receberAmountCents: 9000, receberPaidCents: 7000,
    pagarCount: 0, pagarAmountCents: 0, pagarPaidCents: 0,
  });
  assert.deepEqual(cat("Serviços"), {
    category: "Serviços", receberCount: 1, receberAmountCents: 3000, receberPaidCents: 3000,
    pagarCount: 0, pagarAmountCents: 0, pagarPaidCents: 0,
  });
  assert.deepEqual(cat("Aluguel"), {
    category: "Aluguel", receberCount: 0, receberAmountCents: 0, receberPaidCents: 0,
    pagarCount: 1, pagarAmountCents: 5000, pagarPaidCents: 5000,
  });
  assert.deepEqual(cat("Impostos"), {
    category: "Impostos", receberCount: 0, receberAmountCents: 0, receberPaidCents: 0,
    pagarCount: 1, pagarAmountCents: 8000, pagarPaidCents: 0,
  });
  assert.deepEqual(cat("Outros"), {
    category: "Outros", receberCount: 1, receberAmountCents: 99900, receberPaidCents: 99900,
    pagarCount: 0, pagarAmountCents: 0, pagarPaidCents: 0,
  });

  // Realizado no mês: baixas com data no período (a de 2020 fica fora).
  assert.deepEqual(r.realized, { recebidoCents: 10000, pagoCents: 5000, saldoCents: 5000 });
  await app.close();
});

// ------------------------------------------------------------ estoque

test("relatório de estoque: posição com valores a custo e a venda, e produtos parados", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const { p1, p2 } = await cenario(app, a);
  const { from, to } = monthRange();

  const r = await getReport(app, a, "/api/reports/stock", `?from=${from}&to=${to}`);
  assert.equal(r.positions.length, 2);
  const pos = (id: string) => r.positions.find((p: { productId: string }) => p.productId === id)!;
  // P1: 20 − 3 − 2 = 15; 15×1500 = 22500 a custo; 15×2490 = 37350 a venda.
  assert.deepEqual(pos(p1.id), {
    productId: p1.id, productName: "Arroz 5kg", sku: "ARZ-01", unit: "un",
    balance: 15, minStock: 0, costValueCents: 22500, priceValueCents: 37350,
  });
  // P2: 5 em saldo; 5×800 = 4000; 5×1200 = 6000.
  assert.deepEqual(pos(p2.id), {
    productId: p2.id, productName: "Feijão 1kg", sku: "FEJ-01", unit: "un",
    balance: 5, minStock: 2, costValueCents: 4000, priceValueCents: 6000,
  });
  assert.deepEqual(r.totals, { balance: 20, costValueCents: 26500, priceValueCents: 43350 });

  // Parados no período: só o Feijão (o Arroz saiu nas vendas de hoje).
  assert.equal(r.idle.length, 1);
  assert.equal(r.idle[0].productId, p2.id);
  assert.equal(r.idle[0].lastExitDate, null);
  await app.close();
});

// ------------------------------------------------------------ DRE

test("DRE simplificado: receitas e despesas realizadas por categoria e resultado", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  await cenario(app, a);
  const { from, to } = monthRange();

  const r = await getReport(app, a, "/api/reports/dre", `?from=${from}&to=${to}`);
  assert.deepEqual(r.receitas, [
    { category: "Vendas", totalCents: 7000 },
    { category: "Serviços", totalCents: 3000 },
  ]);
  assert.equal(r.totalReceitasCents, 10000);
  assert.deepEqual(r.despesas, [{ category: "Aluguel", totalCents: 5000 }]);
  assert.equal(r.totalDespesasCents, 5000);
  assert.equal(r.resultadoCents, 5000);

  // Em jan/2020 só entra a baixa de "Outros" (99900, com data no período).
  const antigo = await getReport(app, a, "/api/reports/dre", "?from=2020-01-01&to=2020-01-31");
  assert.deepEqual(antigo.receitas, [{ category: "Outros", totalCents: 99900 }]);
  assert.equal(antigo.totalReceitasCents, 99900);
  assert.equal(antigo.totalDespesasCents, 0);
  assert.equal(antigo.resultadoCents, 99900);
  await app.close();
});

// ------------------------------------------------------------ CSV

test("CSV dos relatórios: cabeçalhos e valores iguais aos da API, em formato brasileiro", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  await cenario(app, a);
  const { from, to } = monthRange();
  const qs = `?from=${from}&to=${to}`;

  const vendas = await app.inject({ method: "GET", url: "/api/reports/sales.csv" + qs, headers: auth(a) });
  assert.equal(vendas.statusCode, 200, vendas.body);
  assert.match(vendas.headers["content-type"] as string, /text\/csv/);
  assert.ok(vendas.body.includes("Cliente;Pedidos;Total (R$)"), vendas.body);
  assert.ok(vendas.body.includes("Mercado Bom;1;70,00"), vendas.body);
  assert.ok(vendas.body.includes("Arroz 5kg;ARZ-01;5;94,70"), vendas.body);
  assert.ok(vendas.body.includes("Total vendido (R$);90,00"), vendas.body);
  assert.ok(vendas.body.includes("Ticket médio (R$);45,00"), vendas.body);

  const fin = await app.inject({ method: "GET", url: "/api/reports/finance.csv" + qs, headers: auth(a) });
  assert.equal(fin.statusCode, 200, fin.body);
  assert.ok(fin.body.includes("Situação;Contas;Valor (R$);Em aberto (R$)"), fin.body);
  assert.ok(fin.body.includes("Baixada;3;1.099,00;0,00"), fin.body);
  assert.ok(fin.body.includes("Vencida;1;80,00;80,00"), fin.body);
  assert.ok(fin.body.includes("Recebido (R$);100,00"), fin.body);
  assert.ok(fin.body.includes("Saldo (R$);50,00"), fin.body);

  const est = await app.inject({ method: "GET", url: "/api/reports/stock.csv" + qs, headers: auth(a) });
  assert.equal(est.statusCode, 200, est.body);
  assert.ok(est.body.includes("Produto;SKU;Saldo;Mínimo;Valor a custo (R$);Valor a preço de venda (R$)"), est.body);
  assert.ok(est.body.includes("Arroz 5kg;ARZ-01;15;0;225,00;373,50"), est.body);
  assert.ok(est.body.includes("Feijão 1kg;FEJ-01;5;2;40,00;60,00"), est.body);
  assert.ok(est.body.includes("Produtos parados (sem saída no período)"), est.body);

  const dre = await app.inject({ method: "GET", url: "/api/reports/dre.csv" + qs, headers: auth(a) });
  assert.equal(dre.statusCode, 200, dre.body);
  assert.ok(dre.body.includes("DRE simplificado"), dre.body);
  assert.ok(dre.body.includes("Vendas;70,00"), dre.body);
  assert.ok(dre.body.includes("Total de receitas (R$);100,00"), dre.body);
  assert.ok(dre.body.includes("Total de despesas (R$);50,00"), dre.body);
  assert.ok(dre.body.includes("Resultado do período (R$);50,00"), dre.body);
  await app.close();
});

// ------------------------------------------------------------ validação e isolamento

test("relatórios exigem login, validam as datas e isolam as empresas", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com", "Loja A");
  const b = await register(app, "dono@b.com", "Loja B");
  await cenario(app, a);
  const { from, to } = monthRange();
  const qs = `?from=${from}&to=${to}`;

  const semLogin = await app.inject({ method: "GET", url: "/api/reports/sales" + qs });
  assert.equal(semLogin.statusCode, 401);

  const dataRuim = await app.inject({
    method: "GET", url: "/api/reports/sales?from=abc", headers: auth(a),
  });
  assert.equal(dataRuim.statusCode, 400);

  // Empresa B, sem nenhum dado: relatórios zerados e CSV sem dados de A.
  const vendasB = await getReport(app, b, "/api/reports/sales", qs);
  assert.equal(vendasB.totalCents, 0);
  assert.equal(vendasB.ordersCount, 0);
  assert.equal(vendasB.byContact.length, 0);
  assert.equal(vendasB.byProduct.length, 0);

  const finB = await getReport(app, b, "/api/reports/finance", qs);
  assert.equal(finB.byCategory.length, 0);
  assert.deepEqual(finB.realized, { recebidoCents: 0, pagoCents: 0, saldoCents: 0 });
  assert.ok(finB.receberByStatus.every((r: { count: number }) => r.count === 0));

  const estB = await getReport(app, b, "/api/reports/stock", qs);
  assert.equal(estB.positions.length, 0);
  assert.deepEqual(estB.totals, { balance: 0, costValueCents: 0, priceValueCents: 0 });

  const dreB = await getReport(app, b, "/api/reports/dre", qs);
  assert.equal(dreB.resultadoCents, 0);
  assert.equal(dreB.receitas.length, 0);

  const csvB = await app.inject({ method: "GET", url: "/api/reports/sales.csv" + qs, headers: auth(b) });
  assert.equal(csvB.statusCode, 200);
  assert.ok(!csvB.body.includes("Mercado Bom"));
  await app.close();
});

// ------------------------------------------------------------ fuso horário

test("fuso: o 'hoje' do sistema é o de São Paulo (UTC-3), não o do servidor", () => {
  // São Paulo está sempre em UTC-3 desde 2019 (sem horário de verão): a data
  // esperada é a de agora menos 3h, em UTC. A tolerância cobre a virada da
  // meia-noite entre as duas leituras.
  const sp = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
  const antes = sp();
  const obtido = todayStr();
  const depois = sp();
  assert.ok(
    obtido === antes || obtido === depois,
    `todayStr=${obtido}, esperado SP=${antes}/${depois}`,
  );
});
