import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/server.js";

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
  return { from: `${hoje.slice(0, 7)}-01`, to: `${hoje.slice(0, 7)}-${String(last).padStart(2, "0")}` };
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

async function createContact(app: App, s: Session, type: "cliente" | "fornecedor", name = "Contato") {
  const res = await app.inject({
    method: "POST",
    url: "/api/contacts",
    headers: auth(s),
    payload: { name, type, email: "", phone: "", document: "" },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

async function move(app: App, s: Session, productId: string, type: "entrada" | "saida", quantity: number) {
  const res = await app.inject({
    method: "POST",
    url: "/api/stock/movements",
    headers: auth(s),
    payload: { productId, type, quantity, reason: "teste" },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

async function balanceOf(app: App, s: Session, productId: string): Promise<number> {
  const res = await app.inject({ method: "GET", url: "/api/stock/balances", headers: auth(s) });
  const found = res.json().balances.find((b: { product: { id: string } }) => b.product.id === productId);
  return found ? found.balance : 0;
}

async function createSale(app: App, s: Session, payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: "/api/sales-orders",
    headers: auth(s),
    payload: {
      dueDate: todayStr(),
      paymentMethod: "pix",
      ...payload,
    },
  });
}

async function bills(app: App, s: Session, qs = "") {
  const res = await app.inject({ method: "GET", url: "/api/finance/bills" + qs, headers: auth(s) });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().bills;
}

// ------------------------------------------------------------ vendas

test("ciclo da venda: atender baixa o estoque e gera a conta a receber com o total certo", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = await createProduct(app, a);
  const cliente = await createContact(app, a, "cliente", "Mercado Bom");
  await move(app, a, product.id, "entrada", 10);

  // 3 × R$ 24,90 = R$ 74,70; desconto de R$ 4,70 → total R$ 70,00.
  const created = await createSale(app, a, {
    contactId: cliente.id,
    items: [{ productId: product.id, quantity: 3 }],
    discountCents: 470,
  });
  assert.equal(created.statusCode, 201, created.body);
  const order = created.json();
  assert.equal(order.subtotalCents, 7470);
  assert.equal(order.totalCents, 7000);
  assert.equal(order.status, "aberto");
  assert.equal(order.items[0].unitValueCents, 2490); // snapshot do preço do produto

  const attended = await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/attend`, headers: auth(a), payload: {},
  });
  assert.equal(attended.statusCode, 200, attended.body);
  assert.equal(attended.json().order.status, "atendido");
  assert.equal(attended.json().bill.kind, "receber");
  assert.equal(attended.json().bill.amountCents, 7000);
  assert.equal(attended.json().bill.status, "aberta");

  assert.equal(await balanceOf(app, a, product.id), 7);

  const receber = await bills(app, a, "?kind=receber");
  assert.equal(receber.length, 1);
  assert.equal(receber[0].remainingCents, 7000);
  await app.close();
});

test("preço unitário do item pode ser editado no pedido (snapshot não usa o do produto)", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = await createProduct(app, a);
  const cliente = await createContact(app, a, "cliente");

  const created = await createSale(app, a, {
    contactId: cliente.id,
    items: [{ productId: product.id, quantity: 2, unitValueCents: 2000 }],
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().totalCents, 4000);
  await app.close();
});

test("atender venda sem saldo recusa com 422, não baixa nada e não gera conta", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const p1 = await createProduct(app, a);
  const p2 = await createProduct(app, a, { name: "Feijão 1kg", sku: "FEJ-01" });
  const cliente = await createContact(app, a, "cliente");
  await move(app, a, p1.id, "entrada", 10);
  await move(app, a, p2.id, "entrada", 1); // p2 tem só 1, o pedido pede 3

  const created = await createSale(app, a, {
    contactId: cliente.id,
    items: [
      { productId: p1.id, quantity: 2 },
      { productId: p2.id, quantity: 3 },
    ],
  });
  assert.equal(created.statusCode, 201, created.body);

  const attended = await app.inject({
    method: "POST", url: `/api/sales-orders/${created.json().id}/attend`, headers: auth(a), payload: {},
  });
  assert.equal(attended.statusCode, 422);
  assert.equal(attended.json().error, "estoque_insuficiente");

  // Atomicidade: nem o item com saldo foi baixado, e nenhuma conta nasceu.
  assert.equal(await balanceOf(app, a, p1.id), 10);
  assert.equal(await balanceOf(app, a, p2.id), 1);
  assert.equal((await bills(app, a)).length, 0);

  const order = await app.inject({
    method: "GET", url: `/api/sales-orders/${created.json().id}`, headers: auth(a),
  });
  assert.equal(order.json().status, "aberto");
  await app.close();
});

test("cancelar venda atendida estorna o estoque e cancela a conta a receber", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = await createProduct(app, a);
  const cliente = await createContact(app, a, "cliente");
  await move(app, a, product.id, "entrada", 10);

  const order = (await createSale(app, a, {
    contactId: cliente.id,
    items: [{ productId: product.id, quantity: 4 }],
  })).json();
  await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/attend`, headers: auth(a), payload: {},
  });
  assert.equal(await balanceOf(app, a, product.id), 6);
  assert.equal((await bills(app, a)).length, 1);

  const cancelled = await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/cancel`, headers: auth(a), payload: {},
  });
  assert.equal(cancelled.statusCode, 200, cancelled.body);
  assert.equal(cancelled.json().status, "cancelado");
  assert.equal(await balanceOf(app, a, product.id), 10); // estorno
  assert.equal((await bills(app, a)).length, 0); // conta cancelada some das listas
  await app.close();
});

test("cancelar venda cuja conta já teve baixa é recusado com 422", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = await createProduct(app, a);
  const cliente = await createContact(app, a, "cliente");
  await move(app, a, product.id, "entrada", 5);

  const order = (await createSale(app, a, {
    contactId: cliente.id,
    items: [{ productId: product.id, quantity: 1 }],
  })).json();
  const attended = await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/attend`, headers: auth(a), payload: {},
  });
  const billId = attended.json().bill.id;

  const pay = await app.inject({
    method: "POST", url: `/api/finance/bills/${billId}/payments`, headers: auth(a),
    payload: { amountCents: 100, paymentMethod: "pix" },
  });
  assert.equal(pay.statusCode, 201, pay.body);

  const cancelled = await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/cancel`, headers: auth(a), payload: {},
  });
  assert.equal(cancelled.statusCode, 422);
  assert.equal(cancelled.json().error, "conta_com_baixa");
  await app.close();
});

test("atender com 'já pago' faz a conta nascer baixada", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = await createProduct(app, a);
  const cliente = await createContact(app, a, "cliente");
  await move(app, a, product.id, "entrada", 5);

  const order = (await createSale(app, a, {
    contactId: cliente.id,
    items: [{ productId: product.id, quantity: 2 }],
  })).json();
  const attended = await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/attend`, headers: auth(a),
    payload: { paidNow: true },
  });
  assert.equal(attended.statusCode, 200, attended.body);
  assert.equal(attended.json().bill.status, "baixada");
  assert.equal(attended.json().bill.paidCents, 4980);
  assert.equal(attended.json().bill.remainingCents, 0);

  const baixadas = await bills(app, a, "?filter=baixadas");
  assert.equal(baixadas.length, 1);
  await app.close();
});

// ------------------------------------------------------------ compras

test("ciclo da compra: receber entra o estoque e gera a conta a pagar pelo custo", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = await createProduct(app, a); // custo 1500
  const fornecedor = await createContact(app, a, "fornecedor", "Distribuidora Sul");

  const created = await app.inject({
    method: "POST", url: "/api/purchase-orders", headers: auth(a),
    payload: {
      contactId: fornecedor.id,
      items: [{ productId: product.id, quantity: 4 }],
      dueDate: todayStr(),
      paymentMethod: "boleto",
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().totalCents, 6000); // 4 × custo de R$ 15,00
  assert.equal(created.json().items[0].unitValueCents, 1500);

  const received = await app.inject({
    method: "POST", url: `/api/purchase-orders/${created.json().id}/receive`, headers: auth(a), payload: {},
  });
  assert.equal(received.statusCode, 200, received.body);
  assert.equal(received.json().order.status, "recebido");
  assert.equal(received.json().bill.kind, "pagar");
  assert.equal(received.json().bill.amountCents, 6000);
  assert.equal(await balanceOf(app, a, product.id), 4);

  // Cancelar a compra recebida estorna o estoque e cancela a conta.
  const cancelled = await app.inject({
    method: "POST", url: `/api/purchase-orders/${created.json().id}/cancel`, headers: auth(a), payload: {},
  });
  assert.equal(cancelled.statusCode, 200, cancelled.body);
  assert.equal(await balanceOf(app, a, product.id), 0);
  assert.equal((await bills(app, a, "?kind=pagar")).length, 0);
  await app.close();
});

test("pedido com contato do tipo errado é recusado (venda exige cliente, compra exige fornecedor)", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = await createProduct(app, a);
  const fornecedor = await createContact(app, a, "fornecedor");

  const sale = await createSale(app, a, {
    contactId: fornecedor.id,
    items: [{ productId: product.id, quantity: 1 }],
  });
  assert.equal(sale.statusCode, 422);
  assert.equal(sale.json().error, "tipo_contato_invalido");
  await app.close();
});

// ------------------------------------------------------------ financeiro

test("baixa parcial mantém o restante em aberto; baixa total quita; baixa maior que o restante é recusada", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");

  const created = await app.inject({
    method: "POST", url: "/api/finance/bills", headers: auth(a),
    payload: {
      kind: "receber", description: "Mensalidade", amountCents: 7000,
      dueDate: todayStr(), paymentMethod: "boleto", category: "Serviços",
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const bill = created.json();
  assert.equal(bill.status, "aberta");

  const parcial = await app.inject({
    method: "POST", url: `/api/finance/bills/${bill.id}/payments`, headers: auth(a),
    payload: { amountCents: 3000, paymentMethod: "pix" },
  });
  assert.equal(parcial.statusCode, 201, parcial.body);
  assert.equal(parcial.json().paidCents, 3000);
  assert.equal(parcial.json().remainingCents, 4000);
  assert.equal(parcial.json().status, "parcial");

  const maior = await app.inject({
    method: "POST", url: `/api/finance/bills/${bill.id}/payments`, headers: auth(a),
    payload: { amountCents: 4001, paymentMethod: "pix" },
  });
  assert.equal(maior.statusCode, 422);
  assert.equal(maior.json().error, "valor_baixa_invalido");

  const total = await app.inject({
    method: "POST", url: `/api/finance/bills/${bill.id}/payments`, headers: auth(a),
    payload: { amountCents: 4000, paymentMethod: "dinheiro" },
  });
  assert.equal(total.statusCode, 201, total.body);
  assert.equal(total.json().status, "baixada");
  assert.equal(total.json().remainingCents, 0);

  const abertas = await bills(app, a, "?filter=abertas");
  assert.equal(abertas.length, 0);
  // Conta baixada sai das pendentes e fica só nas baixadas (aba Recebidas).
  const pendentes = await bills(app, a, "?kind=receber&filter=pendentes");
  assert.equal(pendentes.length, 0);
  const baixadas = await bills(app, a, "?kind=receber&filter=baixadas");
  assert.equal(baixadas.length, 1);
  await app.close();
});

test("conta vencida aparece no filtro de vencidas e no dashboard", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");

  const created = await app.inject({
    method: "POST", url: "/api/finance/bills", headers: auth(a),
    payload: {
      kind: "pagar", description: "Aluguel", amountCents: 120000,
      dueDate: "2020-01-10", paymentMethod: "boleto", category: "Aluguel",
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().status, "vencida");

  const vencidas = await bills(app, a, "?filter=vencidas");
  assert.equal(vencidas.length, 1);

  const dash = await app.inject({ method: "GET", url: "/api/dashboard", headers: auth(a) });
  assert.equal(dash.json().vencidasCount, 1);
  assert.equal(dash.json().vencidasCents, 120000);
  assert.equal(dash.json().aPagarAbertoCents, 120000);
  await app.close();
});

test("fluxo de caixa soma realizado, a receber e a pagar do período, e projeta o saldo", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = await createProduct(app, a);
  const cliente = await createContact(app, a, "cliente");
  const { from, to } = monthRange();
  const hoje = todayStr();
  await move(app, a, product.id, "entrada", 10);

  // Venda atendida e já paga: entrada realizada de R$ 49,80 no mês.
  const order = (await createSale(app, a, {
    contactId: cliente.id,
    items: [{ productId: product.id, quantity: 2 }],
    dueDate: hoje,
  })).json();
  await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/attend`, headers: auth(a),
    payload: { paidNow: true, paymentDate: hoje },
  });

  // Conta a receber manual de R$ 100,00 vencendo no mês (em aberto).
  await app.inject({
    method: "POST", url: "/api/finance/bills", headers: auth(a),
    payload: { kind: "receber", description: "Serviço avulso", amountCents: 10000, dueDate: hoje, paymentMethod: "pix" },
  });

  // Conta a pagar de R$ 200,00: baixa parcial de R$ 50,00 hoje; restam R$ 150,00 no mês.
  const pagar = (await app.inject({
    method: "POST", url: "/api/finance/bills", headers: auth(a),
    payload: { kind: "pagar", description: "Aluguel", amountCents: 20000, dueDate: hoje, paymentMethod: "boleto" },
  })).json();
  await app.inject({
    method: "POST", url: `/api/finance/bills/${pagar.id}/payments`, headers: auth(a),
    payload: { amountCents: 5000, date: hoje, paymentMethod: "pix" },
  });

  // Conta de outro mês não entra no fluxo deste mês.
  await app.inject({
    method: "POST", url: "/api/finance/bills", headers: auth(a),
    payload: { kind: "receber", description: "Futura", amountCents: 99900, dueDate: "2030-01-15", paymentMethod: "pix" },
  });

  const flow = await app.inject({
    method: "GET", url: `/api/finance/cashflow?from=${from}&to=${to}`, headers: auth(a),
  });
  assert.equal(flow.statusCode, 200, flow.body);
  const f = flow.json();
  assert.equal(f.entradasRealizadasCents, 4980);
  assert.equal(f.saidasRealizadasCents, 5000);
  assert.equal(f.saldoRealizadoCents, -20);
  assert.equal(f.aReceberCents, 10000);
  assert.equal(f.aPagarCents, 15000);
  assert.equal(f.saldoProjetadoCents, -20 + 10000 - 15000);
  await app.close();
});

// ------------------------------------------------------------ transições inválidas

test("transições inválidas são recusadas com 422", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = await createProduct(app, a);
  const cliente = await createContact(app, a, "cliente");
  const fornecedor = await createContact(app, a, "fornecedor", "Fornecedor");
  await move(app, a, product.id, "entrada", 10);

  const order = (await createSale(app, a, {
    contactId: cliente.id,
    items: [{ productId: product.id, quantity: 1 }],
  })).json();

  // Cancelar pedido aberto: ok. Atender pedido cancelado: 422. Cancelar de novo: 422.
  const cancel = await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/cancel`, headers: auth(a), payload: {},
  });
  assert.equal(cancel.statusCode, 200);
  const attendCancelled = await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/attend`, headers: auth(a), payload: {},
  });
  assert.equal(attendCancelled.statusCode, 422);
  assert.equal(attendCancelled.json().error, "transicao_invalida");
  const cancelAgain = await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/cancel`, headers: auth(a), payload: {},
  });
  assert.equal(cancelAgain.statusCode, 422);

  // Atender duas vezes: a segunda é 422.
  const order2 = (await createSale(app, a, {
    contactId: cliente.id,
    items: [{ productId: product.id, quantity: 1 }],
  })).json();
  await app.inject({
    method: "POST", url: `/api/sales-orders/${order2.id}/attend`, headers: auth(a), payload: {},
  });
  const attendTwice = await app.inject({
    method: "POST", url: `/api/sales-orders/${order2.id}/attend`, headers: auth(a), payload: {},
  });
  assert.equal(attendTwice.statusCode, 422);

  // Receber compra cancelada: 422.
  const purchase = (await app.inject({
    method: "POST", url: "/api/purchase-orders", headers: auth(a),
    payload: {
      contactId: fornecedor.id,
      items: [{ productId: product.id, quantity: 1 }],
      dueDate: todayStr(), paymentMethod: "pix",
    },
  })).json();
  await app.inject({
    method: "POST", url: `/api/purchase-orders/${purchase.id}/cancel`, headers: auth(a), payload: {},
  });
  const receiveCancelled = await app.inject({
    method: "POST", url: `/api/purchase-orders/${purchase.id}/receive`, headers: auth(a), payload: {},
  });
  assert.equal(receiveCancelled.statusCode, 422);
  assert.equal(receiveCancelled.json().error, "transicao_invalida");
  await app.close();
});

// ------------------------------------------------------------ isolamento

test("empresa B não vê pedidos nem contas da empresa A, e não opera neles", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com", "Loja A");
  const b = await register(app, "dono@b.com", "Loja B");
  const product = await createProduct(app, a);
  const cliente = await createContact(app, a, "cliente");
  await move(app, a, product.id, "entrada", 10);

  const order = (await createSale(app, a, {
    contactId: cliente.id,
    items: [{ productId: product.id, quantity: 2 }],
  })).json();
  const attended = await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/attend`, headers: auth(a), payload: {},
  });
  const billId = attended.json().bill.id;

  // Listas de B vazias.
  const ordersB = await app.inject({ method: "GET", url: "/api/sales-orders", headers: auth(b) });
  assert.equal(ordersB.json().orders.length, 0);
  const purchasesB = await app.inject({ method: "GET", url: "/api/purchase-orders", headers: auth(b) });
  assert.equal(purchasesB.json().orders.length, 0);
  assert.equal((await bills(app, b)).length, 0);

  // Operações de B sobre registros de A: 404.
  const getB = await app.inject({ method: "GET", url: `/api/sales-orders/${order.id}`, headers: auth(b) });
  assert.equal(getB.statusCode, 404);
  const cancelB = await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/cancel`, headers: auth(b), payload: {},
  });
  assert.equal(cancelB.statusCode, 404);
  const payB = await app.inject({
    method: "POST", url: `/api/finance/bills/${billId}/payments`, headers: auth(b),
    payload: { amountCents: 100, paymentMethod: "pix" },
  });
  assert.equal(payB.statusCode, 404);

  // Dashboard de B zerado.
  const dashB = await app.inject({ method: "GET", url: "/api/dashboard", headers: auth(b) });
  assert.equal(dashB.json().vendasMesCents, 0);
  assert.equal(dashB.json().aReceberAbertoCents, 0);

  // E os dados de A continuam intactos.
  assert.equal((await bills(app, a)).length, 1);
  await app.close();
});

// ------------------------------------------------------------ dashboard

test("dashboard resume vendas do mês, abertos e últimos pedidos da empresa", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = await createProduct(app, a);
  const cliente = await createContact(app, a, "cliente");
  await move(app, a, product.id, "entrada", 10);

  const order = (await createSale(app, a, {
    contactId: cliente.id,
    items: [{ productId: product.id, quantity: 2 }],
    dueDate: todayStr(),
  })).json();
  await app.inject({
    method: "POST", url: `/api/sales-orders/${order.id}/attend`, headers: auth(a), payload: {},
  });

  const dash = await app.inject({ method: "GET", url: "/api/dashboard", headers: auth(a) });
  const d = dash.json();
  assert.equal(d.vendasMesCents, 4980);
  assert.equal(d.vendasMesCount, 1);
  assert.equal(d.aReceberAbertoCents, 4980);
  assert.equal(d.aPagarAbertoCents, 0);
  assert.equal(d.ultimosPedidos.length, 1);
  assert.equal(d.ultimosPedidos[0].id, order.id);
  await app.close();
});
