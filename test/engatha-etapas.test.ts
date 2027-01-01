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

function hojeSP(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

async function register(app: App, email: string): Promise<Session> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { companyName: "Empresa Etapas", ownerName: "Dono", email, password: "senha123" },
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
      id: `evt_etapas_${Date.now()}_${Math.random()}`,
      type: "checkout.session.completed",
      data: { object: { customer: "cus_e", subscription: "sub_e", client_reference_id: s.company.id, metadata: { companyId: s.company.id, plan: "essencial" } } },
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
async function novaVenda(app: App, s: Session, comEstoque = true) {
  const prod = await app.inject({
    method: "POST", url: "/api/products", headers: auth(s),
    payload: { name: "Produto Etapa", sku: `ETP-${Math.random().toString(36).slice(2, 7)}`, unit: "un", costCents: 400, priceCents: 2000, minStock: 0 },
  });
  assert.equal(prod.statusCode, 201, prod.body);
  if (comEstoque) {
    await app.inject({
      method: "POST", url: "/api/stock/movements", headers: auth(s),
      payload: { productId: prod.json().id, type: "entrada", quantity: 10, reason: "carga" },
    });
  }
  const cli = await app.inject({
    method: "POST", url: "/api/contacts", headers: auth(s),
    payload: { name: "Cliente Etapa", type: "cliente", email: "", phone: "", document: "" },
  });
  const venda = await app.inject({
    method: "POST", url: "/api/sales-orders", headers: auth(s),
    payload: { contactId: cli.json().id, dueDate: hojeSP(), paymentMethod: "pix", items: [{ productId: prod.json().id, quantity: 2 }] },
  });
  assert.equal(venda.statusCode, 201, venda.body);
  return venda.json();
}
async function etapa(app: App, s: Session, id: string, stage: string) {
  return app.inject({ method: "PUT", url: `/api/sales-orders/${id}/stage`, headers: auth(s), payload: { stage } });
}

// ------------------------------------------------------------ casos

test("etapas: fluxo completo aberto → separando → atendido → enviado → entregue, com voltas", async () => {
  const { app } = buildApp();
  const dono = await register(app, "fluxo@etapas.com");
  const v = await novaVenda(app, dono);

  let r = await etapa(app, dono, v.id, "separando");
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().status, "separando");
  r = await etapa(app, dono, v.id, "aberto");
  assert.equal(r.statusCode, 200);
  r = await etapa(app, dono, v.id, "separando");
  assert.equal(r.statusCode, 200);

  // atender a partir de separando funciona
  const atender = await app.inject({ method: "POST", url: `/api/sales-orders/${v.id}/attend`, headers: auth(dono), payload: {} });
  assert.equal(atender.statusCode, 200, atender.body);
  assert.equal(atender.json().order.status, "atendido");

  r = await etapa(app, dono, v.id, "enviado");
  assert.equal(r.statusCode, 200);
  r = await etapa(app, dono, v.id, "entregue");
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().status, "entregue");
  r = await etapa(app, dono, v.id, "enviado");
  assert.equal(r.statusCode, 200);

  // gráfico do mês conta o pedido enviado (já atendido)
  const dash = (await app.inject({ method: "GET", url: "/api/dashboard", headers: auth(dono) })).json();
  assert.equal(dash.vendasPorMes[5].totalCents, 4000);
  assert.equal(dash.vendasMesCents, 4000);
  await app.close();
});

test("etapas: transições proibidas — pular etapa, virar atendido na mão e cancelar enviado", async () => {
  const { app } = buildApp();
  const dono = await register(app, "proibido@etapas.com");
  const v = await novaVenda(app, dono);

  let r = await etapa(app, dono, v.id, "enviado");
  assert.equal(r.statusCode, 422);
  assert.equal(r.json().error, "transicao_invalida");
  r = await etapa(app, dono, v.id, "atendido");
  assert.equal(r.statusCode, 400);
  r = await etapa(app, dono, v.id, "cancelado");
  assert.equal(r.statusCode, 400);

  await app.inject({ method: "POST", url: `/api/sales-orders/${v.id}/attend`, headers: auth(dono), payload: {} });
  await etapa(app, dono, v.id, "enviado");
  const cancelar = await app.inject({ method: "POST", url: `/api/sales-orders/${v.id}/cancel`, headers: auth(dono) });
  assert.equal(cancelar.statusCode, 422);
  await app.close();
});

test("etapas: mudar etapa exige vendas.atender; filtro por situação acha o separando", async () => {
  const { app } = buildApp();
  const dono = await register(app, "permissao@etapas.com");
  await upgrade(app, dono);
  const v = await novaVenda(app, dono);
  const soVer = await addEmployee(app, dono, "so-ver@etapas.com", ["vendas.ver"]);

  const r = await etapa(app, soVer, v.id, "separando");
  assert.equal(r.statusCode, 403);

  await etapa(app, dono, v.id, "separando");
  const lista = (await app.inject({ method: "GET", url: "/api/sales-orders?status=separando", headers: auth(dono) })).json();
  assert.equal(lista.orders.length, 1);
  assert.equal(lista.orders[0].id, v.id);
  await app.close();
});

test("duplicar: venda e compra nascem abertas com itens e total iguais e número novo", async () => {
  const { app } = buildApp();
  const dono = await register(app, "duplica@etapas.com");
  const v = await novaVenda(app, dono);

  const dup = await app.inject({ method: "POST", url: `/api/sales-orders/${v.id}/duplicate`, headers: auth(dono) });
  assert.equal(dup.statusCode, 201, dup.body);
  assert.notEqual(dup.json().id, v.id);
  assert.notEqual(dup.json().number, v.number);
  assert.equal(dup.json().status, "aberto");
  assert.equal(dup.json().totalCents, v.totalCents);
  assert.equal(dup.json().items.length, 1);
  assert.equal(dup.json().items[0].unitValueCents, 2000);

  const forn = await app.inject({
    method: "POST", url: "/api/contacts", headers: auth(dono),
    payload: { name: "Fornecedor Etapa", type: "fornecedor", email: "", phone: "", document: "" },
  });
  const produtos = (await app.inject({ method: "GET", url: "/api/products", headers: auth(dono) })).json();
  const compra = await app.inject({
    method: "POST", url: "/api/purchase-orders", headers: auth(dono),
    payload: { contactId: forn.json().id, dueDate: hojeSP(), paymentMethod: "boleto", items: [{ productId: produtos.products[0].id, quantity: 5 }] },
  });
  assert.equal(compra.statusCode, 201, compra.body);
  const dupC = await app.inject({ method: "POST", url: `/api/purchase-orders/${compra.json().id}/duplicate`, headers: auth(dono) });
  assert.equal(dupC.statusCode, 201, dupC.body);
  assert.equal(dupC.json().totalCents, compra.json().totalCents);
  assert.equal(dupC.json().status, "aberto");
  await app.close();
});
