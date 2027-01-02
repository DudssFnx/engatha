import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/server.js";
import type { EmailProvider } from "../src/email.js";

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

class FakeEmail implements EmailProvider {
  enviados: { to: string; subject: string; text: string }[] = [];
  async send(to: string, subject: string, text: string): Promise<void> {
    this.enviados.push({ to, subject, text });
  }
}

async function register(app: App, email: string): Promise<Session> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { companyName: "Empresa Gestão", ownerName: "Dono", email, password: "senha123" },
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
      id: `evt_gestao_${Date.now()}_${Math.random()}`,
      type: "checkout.session.completed",
      data: { object: { customer: "cus_g", subscription: "sub_g", client_reference_id: s.company.id, metadata: { companyId: s.company.id, plan: "essencial" } } },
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

// ------------------------------------------------------------ casos

test("gestão: recuperação de senha por e-mail — fluxo completo com provedor fake", async () => {
  const fake = new FakeEmail();
  const { app } = buildApp({ email: fake });
  const dono = await register(app, "dono@gestao.com");

  const forgot = await app.inject({ method: "POST", url: "/api/auth/forgot", payload: { email: "dono@gestao.com" } });
  assert.equal(forgot.statusCode, 200, forgot.body);
  assert.equal(fake.enviados.length, 1);
  assert.equal(fake.enviados[0].to, "dono@gestao.com");
  const m = fake.enviados[0].text.match(/#redefinir=([0-9a-f-]{36}[0-9a-f-]{36})/);
  assert.ok(m, "o e-mail precisa trazer o link com o token");
  const token = m![1];

  const errado = await app.inject({ method: "POST", url: "/api/auth/reset", payload: { token: token.replace(/.$/, "0"), password: "novaSenha1" } });
  assert.equal(errado.statusCode, 400);

  const ok = await app.inject({ method: "POST", url: "/api/auth/reset", payload: { token, password: "novaSenha1" } });
  assert.equal(ok.statusCode, 200, ok.body);

  const loginNovo = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "dono@gestao.com", password: "novaSenha1" } });
  assert.equal(loginNovo.statusCode, 200);
  const loginAntigo = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "dono@gestao.com", password: "senha123" } });
  assert.equal(loginAntigo.statusCode, 401);
  // a sessão antiga foi derrubada pela troca
  const sessaoAntiga = await app.inject({ method: "GET", url: "/api/auth/me", headers: auth(dono) });
  assert.equal(sessaoAntiga.statusCode, 401);

  // e-mail inexistente: 200 genérico e nenhum envio (não vaza quem existe)
  const fantasma = await app.inject({ method: "POST", url: "/api/auth/forgot", payload: { email: "ninguem@gestao.com" } });
  assert.equal(fantasma.statusCode, 200);
  assert.equal(fake.enviados.length, 1);
  await app.close();
});

test("gestão: sem provedor de e-mail, forgot responde 503 e o config avisa", async () => {
  const { app } = buildApp();
  const dono = await register(app, "sememail@gestao.com");
  const forgot = await app.inject({ method: "POST", url: "/api/auth/forgot", payload: { email: "sememail@gestao.com" } });
  assert.equal(forgot.statusCode, 503);
  assert.equal(forgot.json().error, "email_nao_configurado");
  const cfg = (await app.inject({ method: "GET", url: "/api/company/config", headers: auth(dono) })).json();
  assert.equal(cfg.emailConfigured, false);
  await app.close();
});

test("gestão: dono redefine a senha do funcionário; funcionário não redefine a de ninguém", async () => {
  const { app } = buildApp();
  const dono = await register(app, "chefe@gestao.com");
  await upgrade(app, dono);
  const func = await addEmployee(app, dono, "func@gestao.com", ["produtos.ver"]);

  const r = await app.inject({
    method: "PUT", url: `/api/users/${func.user.id}/password`, headers: auth(dono),
    payload: { password: "trocada123" },
  });
  assert.equal(r.statusCode, 200, r.body);
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "func@gestao.com", password: "trocada123" } });
  assert.equal(login.statusCode, 200);
  // a troca derrubou a sessão antiga do funcionário: usa o token do novo login
  const funcNovo: Session = login.json();

  const proibido = await app.inject({
    method: "PUT", url: `/api/users/${dono.user.id}/password`, headers: auth(funcNovo),
    payload: { password: "hackeada1" },
  });
  assert.equal(proibido.statusCode, 403);
  await app.close();
});

test("gestão: editar conta manual — ok, abaixo da baixa não, conta de pedido não", async () => {
  const { app } = buildApp();
  const dono = await register(app, "contas@gestao.com");
  const criar = await app.inject({
    method: "POST", url: "/api/finance/bills", headers: auth(dono),
    payload: { kind: "pagar", description: "Aluguel", amountCents: 100000, dueDate: hojeSP(), paymentMethod: "boleto" },
  });
  assert.equal(criar.statusCode, 201, criar.body);
  const id = criar.json().id;

  const editar = await app.inject({
    method: "PUT", url: `/api/finance/bills/${id}`, headers: auth(dono),
    payload: { description: "Aluguel do galpão", amountCents: 120000, dueDate: hojeSP(), paymentMethod: "pix" },
  });
  assert.equal(editar.statusCode, 200, editar.body);
  assert.equal(editar.json().description, "Aluguel do galpão");
  assert.equal(editar.json().amountCents, 120000);

  await app.inject({
    method: "POST", url: `/api/finance/bills/${id}/payments`, headers: auth(dono),
    payload: { amountCents: 50000, paymentMethod: "pix" },
  });
  const abaixo = await app.inject({
    method: "PUT", url: `/api/finance/bills/${id}`, headers: auth(dono),
    payload: { description: "Aluguel", amountCents: 40000, dueDate: hojeSP(), paymentMethod: "pix" },
  });
  assert.equal(abaixo.statusCode, 422);
  assert.equal(abaixo.json().error, "valor_menor_que_baixa");

  // conta gerada por pedido não se edita
  const prod = await app.inject({
    method: "POST", url: "/api/products", headers: auth(dono),
    payload: { name: "Item", sku: "EDT-01", unit: "un", costCents: 100, priceCents: 1000, minStock: 0 },
  });
  await app.inject({
    method: "POST", url: "/api/stock/movements", headers: auth(dono),
    payload: { productId: prod.json().id, type: "entrada", quantity: 2, reason: "carga" },
  });
  const cli = await app.inject({
    method: "POST", url: "/api/contacts", headers: auth(dono),
    payload: { name: "Cliente", type: "cliente", email: "", phone: "", document: "" },
  });
  const venda = await app.inject({
    method: "POST", url: "/api/sales-orders", headers: auth(dono),
    payload: { contactId: cli.json().id, dueDate: hojeSP(), paymentMethod: "pix", items: [{ productId: prod.json().id, quantity: 1 }] },
  });
  const atendida = await app.inject({ method: "POST", url: `/api/sales-orders/${venda.json().id}/attend`, headers: auth(dono), payload: {} });
  const contaPedido = atendida.json().bill.id;
  const proibida = await app.inject({
    method: "PUT", url: `/api/finance/bills/${contaPedido}`, headers: auth(dono),
    payload: { description: "Mudada", amountCents: 1000, dueDate: hojeSP(), paymentMethod: "pix" },
  });
  assert.equal(proibida.statusCode, 422);
  assert.equal(proibida.json().error, "conta_de_pedido");
  await app.close();
});

test("gestão: paginação das listas — limit/offset com total, sem limit vem tudo", async () => {
  const { app } = buildApp();
  const dono = await register(app, "pagina@gestao.com");
  for (let i = 1; i <= 25; i++) {
    await app.inject({
      method: "POST", url: "/api/products", headers: auth(dono),
      payload: { name: `Produto ${i}`, sku: `PG-${String(i).padStart(2, "0")}`, unit: "un", costCents: 100, priceCents: 500, minStock: 0 },
    });
  }
  const p1 = (await app.inject({ method: "GET", url: "/api/products?limit=20", headers: auth(dono) })).json();
  assert.equal(p1.products.length, 20);
  assert.equal(p1.total, 25);
  const p2 = (await app.inject({ method: "GET", url: "/api/products?limit=20&offset=20", headers: auth(dono) })).json();
  assert.equal(p2.products.length, 5);
  const tudo = (await app.inject({ method: "GET", url: "/api/products", headers: auth(dono) })).json();
  assert.equal(tudo.products.length, 25);
  await app.close();
});

test("gestão: backup só do dono, com os dados da empresa; atividades registram os fatos", async () => {
  const { app } = buildApp();
  const dono = await register(app, "backup@gestao.com");
  await upgrade(app, dono);
  await app.inject({
    method: "POST", url: "/api/products", headers: auth(dono),
    payload: { name: "Item Backup", sku: "BKP-01", unit: "un", costCents: 100, priceCents: 900, minStock: 0 },
  });
  const func = await addEmployee(app, dono, "leitor@gestao.com", ["produtos.ver"]);

  const backup = await app.inject({ method: "GET", url: "/api/company/backup", headers: auth(dono) });
  assert.equal(backup.statusCode, 200);
  const dados = backup.json();
  assert.equal(dados.company.name, "Empresa Gestão");
  assert.equal(dados.products.length, 1);
  assert.ok(!JSON.stringify(dados).includes("passwordHash"), "backup não pode vazar hash de senha");

  const negado = await app.inject({ method: "GET", url: "/api/company/backup", headers: auth(func) });
  assert.equal(negado.statusCode, 403);

  const atividades = (await app.inject({ method: "GET", url: "/api/activity", headers: auth(dono) })).json();
  assert.ok(atividades.entries.length >= 1);
  const negado2 = await app.inject({ method: "GET", url: "/api/activity", headers: auth(func) });
  assert.equal(negado2.statusCode, 403);
  await app.close();
});
