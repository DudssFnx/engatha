import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/server.js";
import { EngathaStore, EngathaStateSnapshot } from "../src/store.js";
import { initPersistence } from "../src/persistence.js";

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

async function createProduct(app: App, s: Session) {
  const res = await app.inject({
    method: "POST",
    url: "/api/products",
    headers: auth(s),
    payload: {
      name: "Arroz 5kg", sku: "ARZ-01", unit: "un",
      costCents: 1500, priceCents: 2490, minStock: 0,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

async function createContact(app: App, s: Session, name = "Cliente Um") {
  const res = await app.inject({
    method: "POST",
    url: "/api/contacts",
    headers: auth(s),
    payload: { name, type: "cliente", email: "", phone: "", document: "" },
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

async function webhook(app: App, event: Record<string, unknown>, id: string) {
  return app.inject({
    method: "POST",
    url: "/api/billing/webhook",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({ id, ...event }),
  });
}

/**
 * Monta o cenário completo: empresa sobe de plano via webhook, cadastra
 * cliente e produto, entra estoque, vende, atende e baixa a conta; deixa
 * um segundo pedido aberto. Devolve as referências para as asserções.
 */
async function fullScenario(app: App, store: EngathaStore) {
  const dono = await register(app, "dono@persist.com", "Loja Persistente");

  const wh = await webhook(app, {
    type: "checkout.session.completed",
    data: {
      object: {
        customer: "cus_persist_1",
        subscription: "sub_persist_1",
        client_reference_id: dono.company.id,
        metadata: { companyId: dono.company.id, plan: "essencial" },
      },
    },
  }, "evt_persist_001");
  assert.equal(wh.statusCode, 200, wh.body);

  const product = await createProduct(app, dono);
  const contact = await createContact(app, dono);
  await move(app, dono, product.id, "entrada", 10);

  // Venda nº 1: 3 unidades a 2490 = 7470, atendida e baixada por completo.
  const sale1 = await app.inject({
    method: "POST",
    url: "/api/sales-orders",
    headers: auth(dono),
    payload: {
      contactId: contact.id,
      items: [{ productId: product.id, quantity: 3 }],
      dueDate: todayStr(),
      paymentMethod: "pix",
    },
  });
  assert.equal(sale1.statusCode, 201, sale1.body);
  const order1 = sale1.json();

  const attend = await app.inject({
    method: "POST",
    url: `/api/sales-orders/${order1.id}/attend`,
    headers: auth(dono),
    payload: {},
  });
  assert.equal(attend.statusCode, 200, attend.body);
  const bill = attend.json().bill;
  assert.equal(bill.amountCents, 7470);

  const pay = await app.inject({
    method: "POST",
    url: `/api/finance/bills/${bill.id}/payments`,
    headers: auth(dono),
    payload: { amountCents: 7470, paymentMethod: "pix" },
  });
  assert.equal(pay.statusCode, 201, pay.body);
  assert.equal(pay.json().status, "baixada");

  // Venda nº 2: fica aberta, só para consumir o número 2 da sequência.
  const sale2 = await app.inject({
    method: "POST",
    url: "/api/sales-orders",
    headers: auth(dono),
    payload: {
      contactId: contact.id,
      items: [{ productId: product.id, quantity: 1 }],
      dueDate: todayStr(),
      paymentMethod: "pix",
    },
  });
  assert.equal(sale2.statusCode, 201, sale2.body);
  assert.equal(sale2.json().number, 2);

  return { dono, product, contact, store };
}

// ------------------------------------------------------------ round-trip

test("round-trip serialize→restore preserva saldos, contas, plano, sessão e numeração", async () => {
  const { app, store } = buildApp();
  const { dono, product, contact } = await fullScenario(app, store);
  const companyId = dono.company.id;

  // O snapshot passa por JSON puro, como acontece na coluna jsonb.
  const snapshot = JSON.parse(
    JSON.stringify(store.serialize()),
  ) as EngathaStateSnapshot;

  const restored = new EngathaStore();
  restored.restore(snapshot);

  // Empresa e plano (billing aplicado pelo webhook).
  const company = restored.companyById(companyId);
  assert.ok(company);
  assert.equal(company.plan, "essencial");
  assert.equal(company.subscriptionStatus, "ativa");
  assert.equal(company.stripeCustomerId, "cus_persist_1");
  assert.equal(company.stripeSubscriptionId, "sub_persist_1");

  // Sessão aberta continua válida e o login por senha também (hash veio junto).
  assert.equal(restored.userForToken(dono.token)?.id, dono.user.id);
  const login = restored.login("dono@persist.com", "senha123");
  assert.equal(login.ok, true);

  // Estoque: 10 entraram, 3 saíram na venda atendida.
  assert.equal(restored.balanceOf(companyId, product.id), 7);

  // Conta da venda nº 1: baixada, sem restante, com a baixa registrada.
  const bills = restored.listBills(companyId, { kind: "receber" });
  assert.equal(bills.length, 1);
  assert.equal(bills[0].status, "baixada");
  assert.equal(bills[0].paidCents, 7470);
  assert.equal(bills[0].remainingCents, 0);
  assert.equal(bills[0].payments.length, 1);
  assert.equal(bills[0].payments[0].amountCents, 7470);

  // Idempotência do webhook sobrevive ao restore.
  assert.equal(restored.hasProcessedStripeEvent("evt_persist_001"), true);

  // Numeração continua de onde parou: o próximo pedido é o nº 3.
  const next = restored.createSalesOrder(companyId, dono.user.id, {
    contactId: contact.id,
    items: [{ productId: product.id, quantity: 1 }],
    dueDate: todayStr(),
    paymentMethod: "pix",
  });
  assert.equal(next.ok, true);
  if (next.ok) assert.equal(next.value.number, 3);

  await app.close();
});

test("serialize devolve cópia desanexada e restore substitui (não mescla) o estado", async () => {
  const { app, store } = buildApp();
  const { dono, product } = await fullScenario(app, store);

  const snapshot = store.serialize();
  const productCount = snapshot.products.length;

  // Mexer na store depois do serialize não altera o snapshot…
  await createProduct2(app, dono);
  assert.equal(snapshot.products.length, productCount);
  // …e mexer no snapshot não altera a store.
  snapshot.products.push({ ...product, id: "produto-fantasma" });
  assert.equal(
    store.listProducts(dono.company.id).some((p) => p.id === "produto-fantasma"),
    false,
  );

  // Restore substitui: o estado anterior da store destino some por completo.
  const other = new EngathaStore();
  const own = other.registerCompany({
    companyName: "Outra Loja",
    ownerName: "Outra Dona",
    email: "outra@loja.com",
    password: "senha123",
  });
  assert.equal(own.ok, true);
  other.restore(JSON.parse(JSON.stringify(store.serialize())) as EngathaStateSnapshot);
  if (own.ok) assert.equal(other.companyById(own.value.company.id), null);
  assert.equal(other.companyById(dono.company.id)?.name, "Loja Persistente");

  await app.close();
});

async function createProduct2(app: App, s: Session) {
  const res = await app.inject({
    method: "POST",
    url: "/api/products",
    headers: auth(s),
    payload: {
      name: "Feijão 1kg", sku: "FEJ-01", unit: "un",
      costCents: 800, priceCents: 1290, minStock: 0,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

test("restore rejeita snapshot malformado sem tocar no estado atual", async () => {
  const store = new EngathaStore();
  const reg = store.registerCompany({
    companyName: "Loja Íntegra",
    ownerName: "Dono",
    email: "integra@loja.com",
    password: "senha123",
  });
  assert.equal(reg.ok, true);

  assert.throws(() => store.restore(null as unknown as EngathaStateSnapshot), /snapshot_invalido/);
  assert.throws(() => store.restore({} as EngathaStateSnapshot), /snapshot_invalido/);
  assert.throws(
    () => store.restore({ version: 1 } as EngathaStateSnapshot),
    /snapshot_invalido/,
  );

  if (reg.ok) {
    assert.equal(store.companyById(reg.value.company.id)?.name, "Loja Íntegra");
  }
});

// ------------------------------------------------------------ modo memória

test("sem DATABASE_URL: persistência desligada e health informa memória", async () => {
  const store = new EngathaStore();
  assert.equal(await initPersistence(store, {}), null);
  assert.equal(await initPersistence(store, { DATABASE_URL: "   " }), null);

  const { app } = buildApp();
  const res = await app.inject({ method: "GET", url: "/api/health" });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().persistence, "memory");
  await app.close();
});
