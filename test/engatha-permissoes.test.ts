import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/server.js";
import {
  ALL_PERMISSIONS,
  DEFAULT_EMPLOYEE_PERMISSIONS,
} from "../src/store.js";

// ------------------------------------------------------------ helpers

type App = ReturnType<typeof buildApp>["app"];

interface Session {
  token: string;
  user: { id: string; companyId: string; role: string; email: string; permissions: string[] };
  company: { id: string; name: string };
}

function todayStr(): string {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

async function register(app: App, email: string): Promise<Session> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { companyName: "Empresa Permissões", ownerName: "Dono", email, password: "senha123" },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

function auth(s: Session) {
  return { authorization: `Bearer ${s.token}` };
}

/** Sobe a empresa para o Essencial (limite de 3 usuários) pelo webhook. */
async function upgrade(app: App, s: Session): Promise<void> {
  const res = await app.inject({
    method: "POST",
    url: "/api/billing/webhook",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({
      id: `evt_perm_${Date.now()}_${Math.random()}`,
      type: "checkout.session.completed",
      data: {
        object: {
          customer: "cus_perm",
          subscription: "sub_perm",
          client_reference_id: s.company.id,
          metadata: { companyId: s.company.id, plan: "essencial" },
        },
      },
    }),
  });
  assert.equal(res.statusCode, 200, res.body);
}

async function addEmployee(
  app: App,
  owner: Session,
  email: string,
  permissions?: string[],
): Promise<Session> {
  const res = await app.inject({
    method: "POST",
    url: "/api/users",
    headers: auth(owner),
    payload: {
      name: "Funcionário",
      email,
      password: "senha456",
      ...(permissions !== undefined ? { permissions } : {}),
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password: "senha456" },
  });
  assert.equal(login.statusCode, 200, login.body);
  return login.json();
}

async function mkBill(app: App, s: Session, kind: "receber" | "pagar", cents = 5000) {
  const res = await app.inject({
    method: "POST",
    url: "/api/finance/bills",
    headers: auth(s),
    payload: { kind, description: `Conta ${kind}`, amountCents: cents, dueDate: todayStr(), paymentMethod: "pix" },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

// ------------------------------------------------------------ casos

test("permissões: dono nasce com acesso total", async () => {
  const { app } = buildApp();
  const dono = await register(app, "dono@perm.com");
  assert.deepEqual(
    [...dono.user.permissions].sort(),
    [...ALL_PERMISSIONS].sort(),
  );
  await app.close();
});

test("permissões: funcionário novo nasce com o pacote padrão (sem financeiro, sem cancelar)", async () => {
  const { app } = buildApp();
  const dono = await register(app, "padrao@perm.com");
  await upgrade(app, dono);
  const func = await addEmployee(app, dono, "func@perm.com");
  assert.deepEqual(
    [...func.user.permissions].sort(),
    [...DEFAULT_EMPLOYEE_PERMISSIONS].sort(),
  );
  assert.ok(!func.user.permissions.includes("financeiro.receber"));
  assert.ok(!func.user.permissions.includes("vendas.cancelar"));
  assert.ok(func.user.permissions.includes("vendas.criar"));
  await app.close();
});

test("permissões: financeiro só com A receber — vê e baixa receber; pagar some e bloqueia", async () => {
  const { app } = buildApp();
  const dono = await register(app, "fin@perm.com");
  await upgrade(app, dono);
  const rec = await mkBill(app, dono, "receber");
  const pag = await mkBill(app, dono, "pagar");
  const func = await addEmployee(app, dono, "so-receber@perm.com", ["financeiro.receber"]);

  const listaRec = await app.inject({ method: "GET", url: "/api/finance/bills?kind=receber", headers: auth(func) });
  assert.equal(listaRec.statusCode, 200);
  assert.equal(listaRec.json().bills.length, 1);

  const listaPag = await app.inject({ method: "GET", url: "/api/finance/bills?kind=pagar", headers: auth(func) });
  assert.equal(listaPag.statusCode, 403);

  const listaTudo = await app.inject({ method: "GET", url: "/api/finance/bills", headers: auth(func) });
  assert.equal(listaTudo.statusCode, 200);
  assert.deepEqual(listaTudo.json().bills.map((b: { kind: string }) => b.kind), ["receber"]);

  const baixaPag = await app.inject({
    method: "POST", url: `/api/finance/bills/${pag.id}/payments`, headers: auth(func),
    payload: { amountCents: 1000, paymentMethod: "pix" },
  });
  assert.equal(baixaPag.statusCode, 403);

  const baixaRec = await app.inject({
    method: "POST", url: `/api/finance/bills/${rec.id}/payments`, headers: auth(func),
    payload: { amountCents: 1000, paymentMethod: "pix" },
  });
  assert.equal(baixaRec.statusCode, 201, baixaRec.body);

  const fluxo = await app.inject({ method: "GET", url: "/api/finance/cashflow", headers: auth(func) });
  assert.equal(fluxo.statusCode, 403);

  const dash = (await app.inject({ method: "GET", url: "/api/dashboard", headers: auth(func) })).json();
  assert.equal(typeof dash.aReceberAbertoCents, "number");
  assert.equal(dash.aPagarAbertoCents, null);
  assert.equal(dash.vendasMesCents, null);
  assert.equal(dash.produtosCount, null);
  assert.equal(dash.alertasEstoque, null);

  const produtos = await app.inject({ method: "GET", url: "/api/products", headers: auth(func) });
  assert.equal(produtos.statusCode, 403);
  await app.close();
});

test("permissões: vendas sem cancelar — cria e atende, cancelar é 403", async () => {
  const { app } = buildApp();
  const dono = await register(app, "vendas@perm.com");
  await upgrade(app, dono);
  const prod = await app.inject({
    method: "POST", url: "/api/products", headers: auth(dono),
    payload: { name: "Item", sku: "VND-01", unit: "un", costCents: 500, priceCents: 1000, minStock: 0 },
  });
  const productId = prod.json().id;
  await app.inject({
    method: "POST", url: "/api/stock/movements", headers: auth(dono),
    payload: { productId, type: "entrada", quantity: 5, reason: "carga" },
  });
  const cli = await app.inject({
    method: "POST", url: "/api/contacts", headers: auth(dono),
    payload: { name: "Cliente", type: "cliente", email: "", phone: "", document: "" },
  });
  const func = await addEmployee(app, dono, "vendedor@perm.com", [
    "vendas.ver", "vendas.criar", "vendas.atender",
  ]);
  const venda = await app.inject({
    method: "POST", url: "/api/sales-orders", headers: auth(func),
    payload: { contactId: cli.json().id, dueDate: todayStr(), paymentMethod: "pix", items: [{ productId, quantity: 1 }] },
  });
  assert.equal(venda.statusCode, 201, venda.body);
  const id = venda.json().id;
  const atender = await app.inject({ method: "POST", url: `/api/sales-orders/${id}/attend`, headers: auth(func), payload: {} });
  assert.equal(atender.statusCode, 200, atender.body);
  const cancelar = await app.inject({ method: "POST", url: `/api/sales-orders/${id}/cancel`, headers: auth(func), payload: {} });
  assert.equal(cancelar.statusCode, 403);
  await app.close();
});

test("permissões: quem só cria pedidos enxerga as listas (picker), mas não cadastra nem vê pedidos", async () => {
  const { app } = buildApp();
  const dono = await register(app, "picker@perm.com");
  await upgrade(app, dono);
  const func = await addEmployee(app, dono, "picker-func@perm.com", ["vendas.criar"]);
  const produtos = await app.inject({ method: "GET", url: "/api/products", headers: auth(func) });
  assert.equal(produtos.statusCode, 200);
  const contatos = await app.inject({ method: "GET", url: "/api/contacts", headers: auth(func) });
  assert.equal(contatos.statusCode, 200);
  const cadProd = await app.inject({
    method: "POST", url: "/api/products", headers: auth(func),
    payload: { name: "X", sku: "X-1", unit: "un", costCents: 1, priceCents: 2, minStock: 0 },
  });
  assert.equal(cadProd.statusCode, 403);
  const pedidos = await app.inject({ method: "GET", url: "/api/sales-orders", headers: auth(func) });
  assert.equal(pedidos.statusCode, 403);
  await app.close();
});

test("permissões: PUT do dono vale na hora; nas regras erradas é recusado", async () => {
  const { app, store } = buildApp();
  const dono = await register(app, "put@perm.com");
  const outra = await register(app, "outra@perm.com");
  await upgrade(app, dono);
  const func = await addEmployee(app, dono, "mutavel@perm.com");

  // Funcionário não mexe em permissões nem lista a equipe.
  const putFunc = await app.inject({
    method: "PUT", url: `/api/users/${func.user.id}/permissions`, headers: auth(func),
    payload: { permissions: [] },
  });
  assert.equal(putFunc.statusCode, 403);
  const listaFunc = await app.inject({ method: "GET", url: "/api/users", headers: auth(func) });
  assert.equal(listaFunc.statusCode, 403);

  // Dono não perde o acesso total.
  const putDono = await app.inject({
    method: "PUT", url: `/api/users/${dono.user.id}/permissions`, headers: auth(dono),
    payload: { permissions: [] },
  });
  assert.equal(putDono.statusCode, 422);
  assert.equal(putDono.json().error, "dono_acesso_total");

  // Usuário de outra empresa: 404.
  const putOutra = await app.inject({
    method: "PUT", url: `/api/users/${outra.user.id}/permissions`, headers: auth(dono),
    payload: { permissions: [] },
  });
  assert.equal(putOutra.statusCode, 404);

  // Chave inválida: 400.
  const putInvalida = await app.inject({
    method: "PUT", url: `/api/users/${func.user.id}/permissions`, headers: auth(dono),
    payload: { permissions: ["nao.existe"] },
  });
  assert.equal(putInvalida.statusCode, 400);

  // Troca válida vale com o mesmo token, sem novo login.
  const antes = await app.inject({
    method: "POST", url: "/api/finance/bills", headers: auth(func),
    payload: { kind: "receber", description: "X", amountCents: 100, dueDate: todayStr(), paymentMethod: "pix" },
  });
  assert.equal(antes.statusCode, 403); // padrão não tem financeiro
  const putOk = await app.inject({
    method: "PUT", url: `/api/users/${func.user.id}/permissions`, headers: auth(dono),
    payload: { permissions: ["financeiro.receber"] },
  });
  assert.equal(putOk.statusCode, 200, putOk.body);
  const depois = await app.inject({
    method: "POST", url: "/api/finance/bills", headers: auth(func),
    payload: { kind: "receber", description: "X", amountCents: 100, dueDate: todayStr(), paymentMethod: "pix" },
  });
  assert.equal(depois.statusCode, 201, depois.body);
  void store;
  await app.close();
});

test("permissões: relatórios por subcategoria (DRE sim, vendas não)", async () => {
  const { app } = buildApp();
  const dono = await register(app, "rel@perm.com");
  await upgrade(app, dono);
  const func = await addEmployee(app, dono, "dre@perm.com", ["relatorios.dre"]);
  const dre = await app.inject({ method: "GET", url: "/api/reports/dre", headers: auth(func) });
  assert.equal(dre.statusCode, 200);
  const dreCsv = await app.inject({ method: "GET", url: "/api/reports/dre.csv", headers: auth(func) });
  assert.equal(dreCsv.statusCode, 200);
  const vendas = await app.inject({ method: "GET", url: "/api/reports/sales", headers: auth(func) });
  assert.equal(vendas.statusCode, 403);
  await app.close();
});

test("permissões: funcionário antigo sem lista gravada mantém acesso total (migração)", async () => {
  const { app, store } = buildApp();
  const dono = await register(app, "legado@perm.com");
  await upgrade(app, dono);
  const func = await addEmployee(app, dono, "antigo@perm.com", ["financeiro.receber"]);
  // Simula o registro antigo: apaga a lista gravada direto na store.
  const users = (store as unknown as {
    users: Map<string, { permissions?: string[] }>;
  }).users;
  const rec = [...users.values()].find(
    (u) => (u as { email?: string }).email === "antigo@perm.com",
  ) as { permissions?: string[] };
  delete rec.permissions;
  const fluxo = await app.inject({ method: "GET", url: "/api/finance/cashflow", headers: auth(func) });
  assert.equal(fluxo.statusCode, 200);
  const rel = await app.inject({ method: "GET", url: "/api/reports/sales", headers: auth(func) });
  assert.equal(rel.statusCode, 200);
  await app.close();
});
