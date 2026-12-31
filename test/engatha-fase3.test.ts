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

async function createProductRaw(app: App, s: Session, sku: string) {
  return app.inject({
    method: "POST",
    url: "/api/products",
    headers: auth(s),
    payload: {
      name: `Produto ${sku}`, sku, unit: "un",
      costCents: 1000, priceCents: 1990, minStock: 0,
    },
  });
}

async function fillProducts(app: App, s: Session, count: number, prefix = "SKU"): Promise<void> {
  for (let i = 1; i <= count; i++) {
    const res = await createProductRaw(app, s, `${prefix}-${String(i).padStart(3, "0")}`);
    assert.equal(res.statusCode, 201, res.body);
  }
}

async function billing(app: App, s: Session) {
  const res = await app.inject({ method: "GET", url: "/api/billing", headers: auth(s) });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

let evtSeq = 0;

/** Envia um evento ao webhook (fake: JSON puro, sem assinatura). */
async function webhook(app: App, event: Record<string, unknown>, id?: string) {
  return app.inject({
    method: "POST",
    url: "/api/billing/webhook",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({ id: id ?? `evt_teste_${++evtSeq}`, ...event }),
  });
}

/** Sobe a empresa para um plano pago pelo fluxo do checkout concluído. */
async function upgrade(
  app: App,
  s: Session,
  plan: "essencial" | "pro" = "essencial",
  customer = "cus_teste_123",
): Promise<void> {
  const res = await webhook(app, {
    type: "checkout.session.completed",
    data: {
      object: {
        customer,
        subscription: "sub_teste_123",
        client_reference_id: s.company.id,
        metadata: { companyId: s.company.id, plan },
      },
    },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().received, true);
}

// ------------------------------------------------------------ estado inicial

test("empresa nova nasce no Grátis, ativa, com uso zerado e cobrança desligada sem chaves", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");

  const b = await billing(app, a);
  assert.equal(b.plan, "gratis");
  assert.equal(b.status, "ativa");
  assert.equal(b.stripeConfigured, false);
  assert.equal(b.hasStripeCustomer, false);
  assert.deepEqual(b.usage, { products: 0, salesOrdersMonth: 0, users: 1 });

  const gratis = b.plans.find((p: { id: string }) => p.id === "gratis");
  const essencial = b.plans.find((p: { id: string }) => p.id === "essencial");
  const pro = b.plans.find((p: { id: string }) => p.id === "pro");
  assert.equal(gratis.priceCents, 0);
  assert.deepEqual(gratis.limits, { products: 30, salesOrdersPerMonth: 50, users: 1 });
  assert.equal(essencial.priceCents, 4900);
  assert.deepEqual(essencial.limits, { products: 500, salesOrdersPerMonth: 500, users: 3 });
  assert.equal(pro.priceCents, 11900);
  assert.deepEqual(pro.limits, { products: null, salesOrdersPerMonth: null, users: 10 });
  await app.close();
});

// ------------------------------------------------------------ limites do Grátis

test("limite de produtos do Grátis: o 31º produto é recusado com 402 plano_limite", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  await fillProducts(app, a, 30);

  const extra = await createProductRaw(app, a, "SKU-031");
  assert.equal(extra.statusCode, 402, extra.body);
  assert.equal(extra.json().error, "plano_limite");

  const b = await billing(app, a);
  assert.equal(b.usage.products, 30);
  await app.close();
});

test("limite de usuários do Grátis: o dono é o único usuário; funcionário → 402 plano_limite", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");

  const res = await app.inject({
    method: "POST",
    url: "/api/users",
    headers: auth(a),
    payload: { name: "Fátima", email: "fatima@a.com", password: "senha456" },
  });
  assert.equal(res.statusCode, 402, res.body);
  assert.equal(res.json().error, "plano_limite");
  await app.close();
});

test("limite de pedidos do mês do Grátis: o 51º pedido de venda → 402 plano_limite", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = (await createProductRaw(app, a, "SKU-001")).json();
  const contato = await app.inject({
    method: "POST",
    url: "/api/contacts",
    headers: auth(a),
    payload: { name: "Cliente", type: "cliente", email: "", phone: "", document: "" },
  });
  assert.equal(contato.statusCode, 201, contato.body);
  const cliente = contato.json();

  for (let i = 1; i <= 50; i++) {
    const res = await app.inject({
      method: "POST",
      url: "/api/sales-orders",
      headers: auth(a),
      payload: {
        contactId: cliente.id,
        items: [{ productId: product.id, quantity: 1 }],
        dueDate: todayStr(),
        paymentMethod: "pix",
      },
    });
    assert.equal(res.statusCode, 201, `pedido ${i}: ${res.body}`);
  }

  const extra = await app.inject({
    method: "POST",
    url: "/api/sales-orders",
    headers: auth(a),
    payload: {
      contactId: cliente.id,
      items: [{ productId: product.id, quantity: 1 }],
      dueDate: todayStr(),
      paymentMethod: "pix",
    },
  });
  assert.equal(extra.statusCode, 402, extra.body);
  assert.equal(extra.json().error, "plano_limite");

  const b = await billing(app, a);
  assert.equal(b.usage.salesOrdersMonth, 50);
  await app.close();
});

// ------------------------------------------------------------ cobrança desligada

test("sem Stripe configurado, checkout e portal respondem 503 cobranca_nao_configurada", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");

  const checkout = await app.inject({
    method: "POST",
    url: "/api/billing/checkout",
    headers: auth(a),
    payload: { plano: "essencial" },
  });
  assert.equal(checkout.statusCode, 503, checkout.body);
  assert.equal(checkout.json().error, "cobranca_nao_configurada");

  const portal = await app.inject({
    method: "POST",
    url: "/api/billing/portal",
    headers: auth(a),
  });
  assert.equal(portal.statusCode, 503, portal.body);
  assert.equal(portal.json().error, "cobranca_nao_configurada");

  const invalido = await app.inject({
    method: "POST",
    url: "/api/billing/checkout",
    headers: auth(a),
    payload: { plano: "gratis" },
  });
  assert.equal(invalido.statusCode, 400, invalido.body);
  await app.close();
});

// ------------------------------------------------------------ upgrade via webhook

test("checkout.session.completed sobe o plano, guarda o cliente e libera os limites", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  await fillProducts(app, a, 30);
  const bloqueado = await createProductRaw(app, a, "SKU-031");
  assert.equal(bloqueado.statusCode, 402, bloqueado.body);

  await upgrade(app, a, "essencial");

  const b = await billing(app, a);
  assert.equal(b.plan, "essencial");
  assert.equal(b.status, "ativa");
  assert.equal(b.hasStripeCustomer, true);

  // Limite de produtos do Essencial (500) libera o 31º produto…
  const liberado = await createProductRaw(app, a, "SKU-031");
  assert.equal(liberado.statusCode, 201, liberado.body);

  // …e o limite de usuários (3) libera o primeiro funcionário.
  const func = await app.inject({
    method: "POST",
    url: "/api/users",
    headers: auth(a),
    payload: { name: "Fátima", email: "fatima@a.com", password: "senha456" },
  });
  assert.equal(func.statusCode, 201, func.body);

  // Checkout/portal são só do dono: o funcionário recebe 403.
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email: "fatima@a.com", password: "senha456" },
  });
  const funcSession = login.json() as Session;
  const checkoutFunc = await app.inject({
    method: "POST",
    url: "/api/billing/checkout",
    headers: auth(funcSession),
    payload: { plano: "pro" },
  });
  assert.equal(checkoutFunc.statusCode, 403, checkoutFunc.body);
  await app.close();
});

// ------------------------------------------------------------ inadimplência e cancelamento

test("invoice.payment_failed: inadimplente lê tudo, mas não cria registros (402 assinatura_inadimplente)", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  await upgrade(app, a, "essencial");

  // Conta manual criada antes da falha, para baixar depois dela.
  const conta = await app.inject({
    method: "POST",
    url: "/api/finance/bills",
    headers: auth(a),
    payload: {
      kind: "pagar", description: "Aluguel", amountCents: 150000,
      dueDate: todayStr(), paymentMethod: "boleto",
    },
  });
  assert.equal(conta.statusCode, 201, conta.body);

  const failRes = await webhook(app, {
    type: "invoice.payment_failed",
    data: { object: { customer: "cus_teste_123" } },
  });
  assert.equal(failRes.statusCode, 200, failRes.body);

  const b = await billing(app, a);
  assert.equal(b.status, "inadimplente");
  assert.equal(b.plan, "essencial"); // o plano não muda na inadimplência

  // Leitura segue liberada.
  const lista = await app.inject({ method: "GET", url: "/api/products", headers: auth(a) });
  assert.equal(lista.statusCode, 200, lista.body);

  // Criação de registros novos: bloqueada.
  const prod = await createProductRaw(app, a, "SKU-BLOQ");
  assert.equal(prod.statusCode, 402, prod.body);
  assert.equal(prod.json().error, "assinatura_inadimplente");

  const contato = await app.inject({
    method: "POST",
    url: "/api/contacts",
    headers: auth(a),
    payload: { name: "Cliente", type: "cliente", email: "", phone: "", document: "" },
  });
  assert.equal(contato.statusCode, 402, contato.body);
  assert.equal(contato.json().error, "assinatura_inadimplente");

  // Baixa de conta existente (transição, não criação) continua valendo.
  const baixa = await app.inject({
    method: "POST",
    url: `/api/finance/bills/${conta.json().id}/payments`,
    headers: auth(a),
    payload: { amountCents: 150000, paymentMethod: "boleto" },
  });
  assert.equal(baixa.statusCode, 201, baixa.body);
  assert.equal(baixa.json().status, "baixada");
  await app.close();
});

test("customer.subscription.deleted: volta ao Grátis (cancelada) e os limites do Grátis voltam a valer", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  await upgrade(app, a, "essencial");
  await fillProducts(app, a, 31); // acima do limite do Grátis, ok no Essencial

  const del = await webhook(app, {
    type: "customer.subscription.deleted",
    data: { object: { id: "sub_teste_123", customer: "cus_teste_123", status: "canceled" } },
  });
  assert.equal(del.statusCode, 200, del.body);

  const b = await billing(app, a);
  assert.equal(b.plan, "gratis");
  assert.equal(b.status, "cancelada");

  // Com 31 produtos (> 30 do Grátis), criar outro produto volta a bloquear.
  const extra = await createProductRaw(app, a, "SKU-032");
  assert.equal(extra.statusCode, 402, extra.body);
  assert.equal(extra.json().error, "plano_limite");
  await app.close();
});

test("customer.subscription.updated com status past_due marca inadimplente; active regulariza", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  await upgrade(app, a, "pro", "cus_teste_999");

  const pastDue = await webhook(app, {
    type: "customer.subscription.updated",
    data: {
      object: {
        id: "sub_teste_123", customer: "cus_teste_999", status: "past_due",
        items: { data: [{ price: { id: "price_fake_pro" } }] },
        metadata: { companyId: a.company.id, plan: "pro" },
      },
    },
  });
  assert.equal(pastDue.statusCode, 200, pastDue.body);
  let b = await billing(app, a);
  assert.equal(b.status, "inadimplente");
  assert.equal(b.plan, "pro");

  const active = await webhook(app, {
    type: "customer.subscription.updated",
    data: {
      object: {
        id: "sub_teste_123", customer: "cus_teste_999", status: "active",
        items: { data: [{ price: { id: "price_fake_pro" } }] },
        metadata: { companyId: a.company.id, plan: "pro" },
      },
    },
  });
  assert.equal(active.statusCode, 200, active.body);
  b = await billing(app, a);
  assert.equal(b.status, "ativa");
  await app.close();
});

// ------------------------------------------------------------ idempotência e isolamento

test("webhook repetido é idempotente: o mesmo evento não duplica efeito", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");

  const event = {
    type: "checkout.session.completed",
    data: {
      object: {
        customer: "cus_teste_123",
        subscription: "sub_teste_123",
        metadata: { companyId: a.company.id, plan: "essencial" },
      },
    },
  };
  const first = await webhook(app, event, "evt_repetido_1");
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().received, true);
  assert.equal(first.json().duplicate, undefined);

  const second = await webhook(app, event, "evt_repetido_1");
  assert.equal(second.statusCode, 200, second.body);
  assert.equal(second.json().received, true);
  assert.equal(second.json().duplicate, true);

  const b = await billing(app, a);
  assert.equal(b.plan, "essencial");
  assert.equal(b.status, "ativa");
  assert.equal(b.usage.users, 1); // nada foi criado em dobro
  await app.close();
});

test("isolamento: upgrade e inadimplência da empresa A não afetam a empresa B", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com", "Loja A");
  const b = await register(app, "dono@b.com", "Loja B");

  await upgrade(app, a, "pro");
  await webhook(app, {
    type: "invoice.payment_failed",
    data: { object: { customer: "cus_teste_123" } },
  });

  const billingA = await billing(app, a);
  assert.equal(billingA.plan, "pro");
  assert.equal(billingA.status, "inadimplente");

  // B não vê nada disso: continua no Grátis, ativa, e cria produtos.
  const billingB = await billing(app, b);
  assert.equal(billingB.plan, "gratis");
  assert.equal(billingB.status, "ativa");
  assert.equal(billingB.hasStripeCustomer, false);

  const prodB = await createProductRaw(app, b, "SKU-B01");
  assert.equal(prodB.statusCode, 201, prodB.body);
  await app.close();
});
