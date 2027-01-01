import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/server.js";

// ------------------------------------------------------------ helpers

type App = ReturnType<typeof buildApp>["app"];

interface Session {
  token: string;
  user: { id: string; companyId: string; role: string; email: string; permissions: string[] };
  company: { id: string; name: string };
}

function hojeSP(): Date {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return new Date(Date.UTC(get("year"), get("month") - 1, get("day")));
}
function iso(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
function desloca(dias: number): string {
  const d = hojeSP();
  d.setUTCDate(d.getUTCDate() + dias);
  return iso(d);
}
const hoje = () => desloca(0);

async function register(app: App, email: string): Promise<Session> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { companyName: "Empresa Painel", ownerName: "Dono", email, password: "senha123" },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}
function auth(s: Session) {
  return { authorization: `Bearer ${s.token}` };
}
async function upgrade(app: App, s: Session): Promise<void> {
  const res = await app.inject({
    method: "POST",
    url: "/api/billing/webhook",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({
      id: `evt_painel_${Date.now()}_${Math.random()}`,
      type: "checkout.session.completed",
      data: { object: { customer: "cus_p", subscription: "sub_p", client_reference_id: s.company.id, metadata: { companyId: s.company.id, plan: "essencial" } } },
    }),
  });
  assert.equal(res.statusCode, 200, res.body);
}
async function addEmployee(app: App, owner: Session, email: string, permissions: string[]): Promise<Session> {
  const res = await app.inject({
    method: "POST", url: "/api/users", headers: auth(owner),
    payload: { name: "Func", email, password: "senha456", permissions },
  });
  assert.equal(res.statusCode, 201, res.body);
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: "senha456" } });
  assert.equal(login.statusCode, 200, login.body);
  return login.json();
}
async function mkProduct(app: App, s: Session, sku: string, price = 1000) {
  const res = await app.inject({
    method: "POST", url: "/api/products", headers: auth(s),
    payload: { name: `Produto ${sku}`, sku, unit: "un", costCents: 400, priceCents: price, minStock: 0 },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}
async function mkContact(app: App, s: Session, name: string, type = "cliente") {
  const res = await app.inject({
    method: "POST", url: "/api/contacts", headers: auth(s),
    payload: { name, type, email: "", phone: "", document: "" },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}
async function mkBill(app: App, s: Session, kind: "receber" | "pagar", description: string, dueDate: string, cents = 7000) {
  const res = await app.inject({
    method: "POST", url: "/api/finance/bills", headers: auth(s),
    payload: { kind, description, amountCents: cents, dueDate, paymentMethod: "pix" },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

// ------------------------------------------------------------ casos

test("painel: gráficos do dashboard — vendas por mês e recebido × pago do mês", async () => {
  const { app } = buildApp();
  const dono = await register(app, "graf@painel.com");
  const prod = await mkProduct(app, dono, "GRF-01", 2500);
  await app.inject({
    method: "POST", url: "/api/stock/movements", headers: auth(dono),
    payload: { productId: prod.id, type: "entrada", quantity: 10, reason: "carga" },
  });
  const cli = await mkContact(app, dono, "Cliente Gráfico");
  const venda = await app.inject({
    method: "POST", url: "/api/sales-orders", headers: auth(dono),
    payload: { contactId: cli.id, dueDate: hoje(), paymentMethod: "pix", items: [{ productId: prod.id, quantity: 2 }] },
  });
  assert.equal(venda.statusCode, 201, venda.body);
  const atender = await app.inject({
    method: "POST", url: `/api/sales-orders/${venda.json().id}/attend`, headers: auth(dono),
    payload: { paidNow: true },
  });
  assert.equal(atender.statusCode, 200, atender.body);

  const dash = (await app.inject({ method: "GET", url: "/api/dashboard", headers: auth(dono) })).json();
  assert.equal(dash.vendasPorMes.length, 6);
  const mesAtual = dash.vendasPorMes[5];
  assert.equal(mesAtual.totalCents, 5000);
  assert.equal(mesAtual.count, 1);
  assert.equal(dash.vendasPorMes[4].totalCents, 0);
  assert.equal(dash.recebidoMesCents, 5000);
  assert.equal(dash.pagoMesCents, 0);
  await app.close();
});

test("painel: central de avisos — vencidas e a vencer (hoje/amanhã), baixada fora", async () => {
  const { app } = buildApp();
  const dono = await register(app, "aviso@painel.com");
  await mkBill(app, dono, "receber", "Conta vencida", desloca(-2));
  await mkBill(app, dono, "pagar", "Vence hoje", hoje());
  await mkBill(app, dono, "receber", "Vence amanha", desloca(1));
  await mkBill(app, dono, "receber", "Vence longe", desloca(10));
  const baixada = await mkBill(app, dono, "receber", "Ja baixada", desloca(-5));
  const baixa = await app.inject({
    method: "POST", url: `/api/finance/bills/${baixada.id}/payments`, headers: auth(dono),
    payload: { amountCents: 7000, paymentMethod: "pix" },
  });
  assert.equal(baixa.statusCode, 201, baixa.body);

  const dash = (await app.inject({ method: "GET", url: "/api/dashboard", headers: auth(dono) })).json();
  assert.deepEqual(dash.vencidasLista.map((b: { description: string }) => b.description), ["Conta vencida"]);
  assert.deepEqual(
    dash.aVencerLista.map((b: { description: string }) => b.description).sort(),
    ["Vence amanha", "Vence hoje"],
  );
  await app.close();
});

test("painel: busca global acha produto, contato, pedido e conta — e isola empresas", async () => {
  const { app } = buildApp();
  const dono = await register(app, "busca@painel.com");
  const outra = await register(app, "outra@painel.com");
  const prod = await mkProduct(app, dono, "BUS-77");
  const cli = await mkContact(app, dono, "Padaria Sol");
  await app.inject({
    method: "POST", url: "/api/stock/movements", headers: auth(dono),
    payload: { productId: prod.id, type: "entrada", quantity: 3, reason: "carga" },
  });
  const venda = await app.inject({
    method: "POST", url: "/api/sales-orders", headers: auth(dono),
    payload: { contactId: cli.id, dueDate: hoje(), paymentMethod: "pix", items: [{ productId: prod.id, quantity: 1 }] },
  });
  await mkBill(app, dono, "pagar", "Aluguel galpão", desloca(3));

  const porSku = (await app.inject({ method: "GET", url: "/api/search?q=BUS-77", headers: auth(dono) })).json();
  assert.equal(porSku.products.length, 1);
  const porNome = (await app.inject({ method: "GET", url: "/api/search?q=padaria", headers: auth(dono) })).json();
  assert.equal(porNome.contacts.length, 1);
  assert.equal(porNome.salesOrders.length, 1);
  const porConta = (await app.inject({ method: "GET", url: "/api/search?q=aluguel", headers: auth(dono) })).json();
  assert.equal(porConta.bills.length, 1);
  const porNumero = (await app.inject({ method: "GET", url: `/api/search?q=${venda.json().number}`, headers: auth(dono) })).json();
  assert.ok(porNumero.salesOrders.some((o: { id: string }) => o.id === venda.json().id));

  const isolada = (await app.inject({ method: "GET", url: "/api/search?q=padaria", headers: auth(outra) })).json();
  assert.equal(isolada.contacts.length, 0);
  assert.equal(isolada.salesOrders.length, 0);
  await app.close();
});

test("painel: busca respeita permissões — sem vendas, grupo de pedidos vem vazio", async () => {
  const { app } = buildApp();
  const dono = await register(app, "buscaperm@painel.com");
  await upgrade(app, dono);
  await mkContact(app, dono, "Mercado Lua");
  const func = await addEmployee(app, dono, "so-contatos@painel.com", ["contatos.ver"]);
  const r = (await app.inject({ method: "GET", url: "/api/search?q=mercado", headers: auth(func) })).json();
  assert.equal(r.contacts.length, 1);
  assert.equal(r.salesOrders.length, 0);
  assert.equal(r.products.length, 0);
  await app.close();
});

test("painel: lista de vendas filtra por busca e situação; detalhe traz a conta", async () => {
  const { app } = buildApp();
  const dono = await register(app, "filtro@painel.com");
  const prod = await mkProduct(app, dono, "FLT-01");
  await app.inject({
    method: "POST", url: "/api/stock/movements", headers: auth(dono),
    payload: { productId: prod.id, type: "entrada", quantity: 10, reason: "carga" },
  });
  const ana = await mkContact(app, dono, "Ana Doces");
  const beto = await mkContact(app, dono, "Beto Lanches");
  const v1 = await app.inject({
    method: "POST", url: "/api/sales-orders", headers: auth(dono),
    payload: { contactId: ana.id, dueDate: hoje(), paymentMethod: "pix", items: [{ productId: prod.id, quantity: 1 }] },
  });
  await app.inject({
    method: "POST", url: "/api/sales-orders", headers: auth(dono),
    payload: { contactId: beto.id, dueDate: hoje(), paymentMethod: "pix", items: [{ productId: prod.id, quantity: 1 }] },
  });
  await app.inject({ method: "POST", url: `/api/sales-orders/${v1.json().id}/attend`, headers: auth(dono), payload: {} });

  const porBusca = (await app.inject({ method: "GET", url: "/api/sales-orders?search=ana", headers: auth(dono) })).json();
  assert.equal(porBusca.orders.length, 1);
  assert.equal(porBusca.orders[0].contactName, "Ana Doces");
  const porStatus = (await app.inject({ method: "GET", url: "/api/sales-orders?status=aberto", headers: auth(dono) })).json();
  assert.equal(porStatus.orders.length, 1);
  assert.equal(porStatus.orders[0].contactName, "Beto Lanches");
  const statusRuim = await app.inject({ method: "GET", url: "/api/sales-orders?status=voando", headers: auth(dono) });
  assert.equal(statusRuim.statusCode, 400);

  const detalhe = (await app.inject({ method: "GET", url: `/api/sales-orders/${v1.json().id}`, headers: auth(dono) })).json();
  assert.equal(detalhe.bill.status, "aberta");
  assert.equal(detalhe.bill.remainingCents, detalhe.totalCents);
  await app.close();
});
