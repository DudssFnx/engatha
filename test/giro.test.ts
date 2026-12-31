import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/server.js";

// ------------------------------------------------------------ helpers

interface Session {
  token: string;
  user: { id: string; companyId: string; role: string; email: string };
  company: { id: string; name: string };
}

async function register(
  app: ReturnType<typeof buildApp>["app"],
  email: string,
  companyName = "Empresa Teste",
): Promise<Session> {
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

async function createProduct(
  app: ReturnType<typeof buildApp>["app"],
  s: Session,
  overrides: Record<string, unknown> = {},
) {
  const res = await app.inject({
    method: "POST",
    url: "/api/products",
    headers: auth(s),
    payload: {
      name: "Arroz 5kg",
      sku: "ARZ-01",
      unit: "un",
      costCents: 1500,
      priceCents: 2490,
      minStock: 5,
      ...overrides,
    },
  });
  return res;
}

async function move(
  app: ReturnType<typeof buildApp>["app"],
  s: Session,
  productId: string,
  type: "entrada" | "saida",
  quantity: number,
) {
  return app.inject({
    method: "POST",
    url: "/api/stock/movements",
    headers: auth(s),
    payload: { productId, type, quantity, reason: "teste" },
  });
}

// ------------------------------------------------------------ autenticação

test("cadastro cria empresa e dono, e o token acessa /api/auth/me", async () => {
  const { app } = buildApp();
  const s = await register(app, "dono@a.com", "Loja A");
  assert.equal(s.user.role, "dono");
  assert.equal(s.company.name, "Loja A");

  const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: auth(s) });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().user.email, "dono@a.com");
  assert.equal(me.json().company.id, s.company.id);
  await app.close();
});

test("login com a senha certa entra; com a errada, 401", async () => {
  const { app } = buildApp();
  await register(app, "dono@a.com");

  const ok = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email: "dono@a.com", password: "senha123" },
  });
  assert.equal(ok.statusCode, 200);
  assert.ok(ok.json().token);

  const bad = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email: "dono@a.com", password: "senha-errada" },
  });
  assert.equal(bad.statusCode, 401);
  assert.equal(bad.json().error, "credenciais_invalidas");
  await app.close();
});

test("e-mail duplicado no cadastro é recusado com 409", async () => {
  const { app } = buildApp();
  await register(app, "dono@a.com");
  const again = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { companyName: "Outra", ownerName: "Outro", email: "dono@a.com", password: "senha123" },
  });
  assert.equal(again.statusCode, 409);
  await app.close();
});

test("sem token, rota logada responde 401; logout invalida o token", async () => {
  const { app } = buildApp();
  const s = await register(app, "dono@a.com");

  const anon = await app.inject({ method: "GET", url: "/api/products" });
  assert.equal(anon.statusCode, 401);

  const out = await app.inject({ method: "POST", url: "/api/auth/logout", headers: auth(s) });
  assert.equal(out.statusCode, 200);

  const after = await app.inject({ method: "GET", url: "/api/products", headers: auth(s) });
  assert.equal(after.statusCode, 401);
  await app.close();
});

// ------------------------------------------------------------ papéis

test("dono cadastra funcionário; funcionário entra, mas não gerencia usuários", async () => {
  const { app } = buildApp();
  const dono = await register(app, "dono@a.com");

  // Fase 3: o plano Grátis comporta 1 usuário (só o dono). Sobe a empresa
  // para o Essencial pelo webhook (fake, sem chaves do Stripe) antes de
  // cadastrar o funcionário — o foco deste teste é o papel, não o plano.
  const upgrade = await app.inject({
    method: "POST",
    url: "/api/billing/webhook",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({
      id: "evt_fase1_upgrade",
      type: "checkout.session.completed",
      data: {
        object: {
          customer: "cus_fase1",
          subscription: "sub_fase1",
          metadata: { companyId: dono.company.id, plan: "essencial" },
        },
      },
    }),
  });
  assert.equal(upgrade.statusCode, 200, upgrade.body);

  const created = await app.inject({
    method: "POST",
    url: "/api/users",
    headers: auth(dono),
    payload: { name: "Fátima Funcionária", email: "fatima@a.com", password: "senha456" },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().role, "funcionario");
  assert.equal(created.json().companyId, dono.company.id);

  const login = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email: "fatima@a.com", password: "senha456" },
  });
  assert.equal(login.statusCode, 200);
  const func: Session = login.json();

  // Funcionário usa os módulos operacionais…
  const prod = await createProduct(app, func, { sku: "FUNC-01" });
  assert.equal(prod.statusCode, 201, prod.body);

  // …mas não cadastra usuários.
  const forbidden = await app.inject({
    method: "POST",
    url: "/api/users",
    headers: auth(func),
    payload: { name: "X", email: "x@a.com", password: "senha789" },
  });
  assert.equal(forbidden.statusCode, 403);
  await app.close();
});

// ------------------------------------------------------------ isolamento multi-tenant

test("empresa B não vê, não lê, não altera nem movimenta produto da empresa A", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com", "Loja A");
  const b = await register(app, "dono@b.com", "Loja B");

  const created = await createProduct(app, a);
  assert.equal(created.statusCode, 201, created.body);
  const productA = created.json();

  // Lista de B não contém o produto de A.
  const listB = await app.inject({ method: "GET", url: "/api/products", headers: auth(b) });
  assert.equal(listB.json().products.length, 0);

  // Leitura direta por id: 404 (não vaza nem a existência).
  const getB = await app.inject({ method: "GET", url: `/api/products/${productA.id}`, headers: auth(b) });
  assert.equal(getB.statusCode, 404);

  // Alteração e exclusão: 404.
  const putB = await app.inject({
    method: "PUT",
    url: `/api/products/${productA.id}`,
    headers: auth(b),
    payload: { name: "Invadido", sku: "XXX", unit: "un", costCents: 1, priceCents: 1, minStock: 0 },
  });
  assert.equal(putB.statusCode, 404);
  const delB = await app.inject({ method: "DELETE", url: `/api/products/${productA.id}`, headers: auth(b) });
  assert.equal(delB.statusCode, 404);

  // Movimentação no produto de A: 404.
  const moveB = await move(app, b, productA.id, "entrada", 10);
  assert.equal(moveB.statusCode, 404);

  // E o produto de A continua intacto.
  const getA = await app.inject({ method: "GET", url: `/api/products/${productA.id}`, headers: auth(a) });
  assert.equal(getA.statusCode, 200);
  assert.equal(getA.json().name, "Arroz 5kg");
  await app.close();
});

test("contatos também são isolados por empresa", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const b = await register(app, "dono@b.com");

  const created = await app.inject({
    method: "POST",
    url: "/api/contacts",
    headers: auth(a),
    payload: { name: "Cliente da A", type: "cliente", email: "", phone: "", document: "" },
  });
  assert.equal(created.statusCode, 201, created.body);

  const listB = await app.inject({ method: "GET", url: "/api/contacts", headers: auth(b) });
  assert.equal(listB.json().contacts.length, 0);

  const delB = await app.inject({
    method: "DELETE",
    url: `/api/contacts/${created.json().id}`,
    headers: auth(b),
  });
  assert.equal(delB.statusCode, 404);
  await app.close();
});

// ------------------------------------------------------------ produtos / SKU

test("SKU duplicado na mesma empresa é recusado; em outra empresa, permitido", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const b = await register(app, "dono@b.com");

  assert.equal((await createProduct(app, a)).statusCode, 201);

  const dup = await createProduct(app, a, { name: "Outro arroz" });
  assert.equal(dup.statusCode, 409);
  assert.equal(dup.json().error, "sku_duplicado");

  const other = await createProduct(app, b);
  assert.equal(other.statusCode, 201, other.body);
  await app.close();
});

test("busca de produtos filtra por nome e por SKU, só da própria empresa", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  await createProduct(app, a);
  await createProduct(app, a, { name: "Feijão 1kg", sku: "FEJ-01" });

  const byName = await app.inject({ method: "GET", url: "/api/products?search=feij", headers: auth(a) });
  assert.equal(byName.json().products.length, 1);
  assert.equal(byName.json().products[0].sku, "FEJ-01");

  const bySku = await app.inject({ method: "GET", url: "/api/products?search=ARZ", headers: auth(a) });
  assert.equal(bySku.json().products.length, 1);
  assert.equal(bySku.json().products[0].name, "Arroz 5kg");
  await app.close();
});

// ------------------------------------------------------------ estoque

test("entrada e saída atualizam o saldo; histórico guarda as movimentações", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = (await createProduct(app, a)).json();

  const inRes = await move(app, a, product.id, "entrada", 20);
  assert.equal(inRes.statusCode, 201, inRes.body);
  assert.equal(inRes.json().balance, 20);

  const outRes = await move(app, a, product.id, "saida", 7);
  assert.equal(outRes.statusCode, 201, outRes.body);
  assert.equal(outRes.json().balance, 13);

  const balances = await app.inject({ method: "GET", url: "/api/stock/balances", headers: auth(a) });
  assert.equal(balances.json().balances[0].balance, 13);

  const history = await app.inject({
    method: "GET",
    url: `/api/stock/movements?productId=${product.id}`,
    headers: auth(a),
  });
  assert.equal(history.json().movements.length, 2);
  await app.close();
});

test("saída maior que o saldo é recusada com 422 e o saldo não muda", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = (await createProduct(app, a)).json();
  await move(app, a, product.id, "entrada", 3);

  const res = await move(app, a, product.id, "saida", 4);
  assert.equal(res.statusCode, 422);
  assert.equal(res.json().error, "estoque_insuficiente");

  const balances = await app.inject({ method: "GET", url: "/api/stock/balances", headers: auth(a) });
  assert.equal(balances.json().balances[0].balance, 3);
  await app.close();
});

test("alerta de estoque baixo aparece quando o saldo cai ao mínimo ou abaixo", async () => {
  const { app } = buildApp();
  const a = await register(app, "dono@a.com");
  const product = (await createProduct(app, a, { minStock: 5 })).json();

  // Sem movimentação: saldo 0 ≤ mínimo 5 → já alerta.
  let alerts = await app.inject({ method: "GET", url: "/api/stock/alerts", headers: auth(a) });
  assert.equal(alerts.json().alerts.length, 1);

  // Estoque folgado: some do alerta.
  await move(app, a, product.id, "entrada", 10);
  alerts = await app.inject({ method: "GET", url: "/api/stock/alerts", headers: auth(a) });
  assert.equal(alerts.json().alerts.length, 0);

  // Voltou ao mínimo: alerta de novo.
  await move(app, a, product.id, "saida", 5);
  alerts = await app.inject({ method: "GET", url: "/api/stock/alerts", headers: auth(a) });
  assert.equal(alerts.json().alerts.length, 1);
  assert.equal(alerts.json().alerts[0].balance, 5);
  await app.close();
});
