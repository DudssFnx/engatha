// Engatha — servidor Fastify.
//
// Rotas:
//   GET  /api/health
//   POST /api/auth/register  { companyName, ownerName, email, password }
//   POST /api/auth/login     { email, password }
//   POST /api/auth/logout
//   GET  /api/auth/me
//   GET  /api/users          (só dono) | POST /api/users (só dono)
//   GET  /api/products?search= | POST /api/products
//   GET  /api/products/:id | PUT /api/products/:id | DELETE /api/products/:id
//   GET  /api/contacts?type= | POST /api/contacts
//   PUT  /api/contacts/:id | DELETE /api/contacts/:id
//   GET  /api/stock/balances | GET /api/stock/alerts
//   GET  /api/stock/movements?productId= | POST /api/stock/movements
//   GET  /api/sales-orders | POST /api/sales-orders | GET /api/sales-orders/:id
//   POST /api/sales-orders/:id/attend | POST /api/sales-orders/:id/cancel
//   GET  /api/purchase-orders | POST /api/purchase-orders | GET /api/purchase-orders/:id
//   POST /api/purchase-orders/:id/receive | POST /api/purchase-orders/:id/cancel
//   GET  /api/finance/bills?kind=&filter= | POST /api/finance/bills
//   POST /api/finance/bills/:id/payments
//   GET  /api/finance/cashflow?from=&to= | GET /api/finance/categories
//   GET  /api/dashboard
//   GET  /api/reports/sales | /api/reports/finance | /api/reports/stock | /api/reports/dre
//   GET  /api/reports/sales.csv | .csv de cada relatório (mesmos números, em CSV)
//   GET  /api/billing | POST /api/billing/checkout { plano } (só dono)
//   POST /api/billing/portal (só dono) | POST /api/billing/webhook (Stripe)
//
// Autenticação: header "Authorization: Bearer <token de sessão>".
// Toda rota logada opera SOMENTE na empresa do usuário do token.

import Fastify, {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import fastifyStatic from "@fastify/static";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import {
  EngathaStore,
  User,
  ContactType,
  MovementType,
  Result,
  PaymentMethod,
  OrderItemInput,
  BillKind,
  BillFilter,
  PLAN_LIST,
  hasPermission,
} from "./store.js";
import {
  BillingProvider,
  BillingError,
  createBillingProvider,
  handleStripeEvent,
} from "./billing.js";
import {
  PostgresPersistence,
  initPersistence,
} from "./persistence.js";
import { emailProviderFromEnv, type EmailProvider } from "./email.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface BuiltApp {
  app: FastifyInstance;
  store: EngathaStore;
  billing: BillingProvider;
  email: EmailProvider | null;
}

declare module "fastify" {
  interface FastifyRequest {
    user?: User;
  }
}

// ------------------------------------------------------------ validação

function isStr(v: unknown, min = 1): v is string {
  return typeof v === "string" && v.trim().length >= min;
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function isPosInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

function bodyOf(req: FastifyRequest): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}

function isPaymentMethod(v: unknown): v is PaymentMethod {
  return v === "pix" || v === "boleto" || v === "cartao" || v === "dinheiro";
}

/** Data AAAA-MM-DD válida (formato e existência no calendário). */
function isDateStr(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
  );
}

/** Itens de pedido: produto + quantidade; valor unitário é opcional (snapshot). */
function orderItemsInput(b: Record<string, unknown>): OrderItemInput[] | null {
  if (!Array.isArray(b.items) || b.items.length === 0) return null;
  const items: OrderItemInput[] = [];
  for (const raw of b.items) {
    const it = (raw ?? {}) as Record<string, unknown>;
    if (!isStr(it.productId, 1) || !isPosInt(it.quantity)) return null;
    if (it.unitValueCents !== undefined && !isNonNegInt(it.unitValueCents)) {
      return null;
    }
    items.push({
      productId: it.productId as string,
      quantity: it.quantity as number,
      ...(it.unitValueCents !== undefined
        ? { unitValueCents: it.unitValueCents as number }
        : {}),
    });
  }
  return items;
}

function sendResult<T>(reply: FastifyReply, result: Result<T>, status = 200): void {
  if (result.ok) {
    reply.code(status).send(result.value);
  } else {
    reply.code(result.status).send({ error: result.error });
  }
}

function invalid(reply: FastifyReply): void {
  reply.code(400).send({ error: "dados_invalidos" });
}

// ------------------------------------------------- limite de tentativas
// Proteção das rotas públicas de auth contra força bruta / cadastro em
// massa (credential stuffing): janela deslizante em memória, por chave.
// Login conta só falhas (sucesso limpa a chave); cadastro conta tentativas.

class AttemptLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private max: number,
    private windowMs: number,
  ) {}

  /** Segundos até liberar, ou 0 se a chave ainda pode tentar. */
  retryAfterSeconds(key: string, now = Date.now()): number {
    const recent = this.prune(key, now);
    if (recent.length < this.max) return 0;
    return Math.max(1, Math.ceil((recent[0] + this.windowMs - now) / 1000));
  }

  record(key: string, now = Date.now()): void {
    const recent = this.prune(key, now);
    recent.push(now);
    this.hits.set(key, recent);
  }

  clear(key: string): void {
    this.hits.delete(key);
  }

  private prune(key: string, now: number): number[] {
    const recent = (this.hits.get(key) ?? []).filter(
      (t) => now - t < this.windowMs,
    );
    if (recent.length === 0) this.hits.delete(key);
    else this.hits.set(key, recent);
    return recent;
  }
}

function tooManyAttempts(reply: FastifyReply, retryAfter: number): void {
  reply
    .code(429)
    .header("Retry-After", String(retryAfter))
    .send({ error: "muitas_tentativas", retryAfterSeconds: retryAfter });
}

// ------------------------------------------------------------ CSV (Fase 4)

/** Valor em centavos como texto de planilha brasileira: 123456 → "1.234,56". */
function csvMoney(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function csvCell(v: string | number): string {
  const s = String(v);
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV com separador ";" e BOM, para abrir certo no Excel/LibreOffice. */
function sendCsv(reply: FastifyReply, filename: string, rows: (string | number)[][]): void {
  const body =
    "\uFEFF" + rows.map((r) => r.map(csvCell).join(";")).join("\r\n") + "\r\n";
  reply
    .header("Content-Type", "text/csv; charset=utf-8")
    .header("Content-Disposition", `attachment; filename="${filename}"`)
    .send(body);
}

const BILL_STATUS_LABEL: Record<string, string> = {
  aberta: "Aberta",
  parcial: "Parcial",
  vencida: "Vencida",
  baixada: "Baixada",
};

export function buildApp(
  opts: {
    billing?: BillingProvider;
    email?: EmailProvider | null;
    /** Rótulo do health: de onde os dados sobrevivem a um restart. */
    persistence?: "postgres" | "memory";
    /**
     * Chamado após cada requisição mutante /api/* com resposta 2xx —
     * é o gatilho de salvamento da persistência (agendamento com
     * debounce; a requisição nunca espera o banco).
     */
    onMutate?: () => void;
  } = {},
): BuiltApp {
  const store = new EngathaStore();
  const billing = opts.billing ?? createBillingProvider();
  const email = opts.email !== undefined ? opts.email : emailProviderFromEnv();
  // trustProxy: atrás do proxy do Render, req.ip é o IP real do visitante
  // (sem isso todos compartilhariam o IP do proxy nos limites abaixo).
  const app = Fastify({ logger: false, trustProxy: true });
  const loginLimiter = new AttemptLimiter(8, 15 * 60 * 1000);
  const registerLimiter = new AttemptLimiter(10, 60 * 60 * 1000);

  if (opts.onMutate) {
    const onMutate = opts.onMutate;
    app.addHook("onResponse", async (req, reply) => {
      if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
        return;
      }
      if (!req.url.startsWith("/api/")) return;
      if (reply.statusCode < 200 || reply.statusCode >= 300) return;
      onMutate();
    });
  }

  app.register(fastifyStatic, {
    root: path.join(__dirname, "..", "public"),
    prefix: "/",
  });

  app.get("/api/health", async () => ({
    ok: true,
    service: "engatha",
    billingConfigured: billing.configured,
    persistence: opts.persistence ?? "memory",
  }));

  // ---------------------------------------------------------- auth

  app.post("/api/auth/register", async (req, reply) => {
    const wait = registerLimiter.retryAfterSeconds(req.ip);
    if (wait > 0) return tooManyAttempts(reply, wait);
    registerLimiter.record(req.ip);
    const b = bodyOf(req);
    if (
      !isStr(b.companyName, 2) ||
      !isStr(b.ownerName, 2) ||
      !isStr(b.email, 3) ||
      !String(b.email).includes("@") ||
      !isStr(b.password, 6)
    ) {
      return invalid(reply);
    }
    const result = store.registerCompany({
      companyName: b.companyName as string,
      ownerName: b.ownerName as string,
      email: b.email as string,
      password: b.password as string,
    });
    sendResult(reply, result, 201);
  });

  app.post("/api/auth/login", async (req, reply) => {
    const b = bodyOf(req);
    if (!isStr(b.email, 3) || !isStr(b.password, 1)) return invalid(reply);
    const key = `${req.ip}|${(b.email as string).trim().toLowerCase()}`;
    const wait = loginLimiter.retryAfterSeconds(key);
    if (wait > 0) return tooManyAttempts(reply, wait);
    const result = store.login(b.email as string, b.password as string);
    if (result.ok) loginLimiter.clear(key);
    else loginLimiter.record(key);
    sendResult(reply, result);
  });

  // Recuperação de senha por e-mail: resposta sempre genérica (não revela
  // se o e-mail existe); sem provedor de e-mail configurado, 503 claro.
  app.post("/api/auth/forgot", async (req, reply) => {
    const b = bodyOf(req);
    if (!isStr(b.email, 3) || !String(b.email).includes("@")) return invalid(reply);
    if (!email) return reply.code(503).send({ error: "email_nao_configurado" });
    const criado = store.createPasswordReset(b.email as string);
    if (criado) {
      const base = (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
      const link = `${base}/#redefinir=${criado.token}`;
      try {
        await email.send(
          criado.user.email,
          "Redefinir sua senha — Engatha",
          `Olá, ${criado.user.name}.\n\nRecebemos um pedido para redefinir a senha da sua conta no Engatha.\nAbra o link abaixo (vale por 1 hora):\n\n${link}\n\nSe não foi você, ignore este e-mail.`,
        );
      } catch {
        return reply.code(502).send({ error: "email_falhou" });
      }
    }
    reply.send({ ok: true });
  });

  app.post("/api/auth/reset", async (req, reply) => {
    const b = bodyOf(req);
    if (!isStr(b.token, 10) || !isStr(b.password, 6)) return invalid(reply);
    const r = store.resetPassword(b.token as string, b.password as string);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    reply.send({ ok: true });
  });

  // Hook de autenticação para tudo que vem depois (rotas logadas).
  const requireAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : undefined;
    const user = store.userForToken(token);
    if (!user) {
      reply.code(401).send({ error: "nao_autenticado" });
      return;
    }
    req.user = user;
  };

  // Controle de acesso por módulos (categoria/subcategoria): o dono passa
  // sempre; o funcionário precisa da chave da área.
  const can = (req: FastifyRequest, ...keys: string[]) =>
    keys.some((k) => hasPermission(req.user!, k));
  const semPermissao = (reply: FastifyReply) =>
    reply.code(403).send({ error: "sem_permissao" });

  // Paginação opcional das listas: ?limit=20&offset=40 (sem limit, tudo).
  function paginar<T>(req: FastifyRequest, itens: T[]): { page: T[]; total: number } {
    const q = req.query as Record<string, string>;
    const total = itens.length;
    if (q.limit === undefined) return { page: itens, total };
    const limit = Math.max(1, Math.min(100, Number(q.limit) || 20));
    const offset = Math.max(0, Number(q.offset) || 0);
    return { page: itens.slice(offset, offset + limit), total };
  }

  app.post("/api/auth/logout", { preHandler: requireAuth }, async (req, reply) => {
    const header = req.headers.authorization ?? "";
    store.logout(header.slice(7));
    reply.send({ ok: true });
  });

  app.get("/api/auth/me", { preHandler: requireAuth }, async (req, reply) => {
    const user = req.user!;
    reply.send({ user, company: store.companyById(user.companyId) });
  });

  // ---------------------------------------------------------- usuários (equipe)

  app.get("/api/users", { preHandler: requireAuth }, async (req, reply) => {
    if (req.user!.role !== "dono") return semPermissao(reply);
    reply.send({ users: store.listUsers(req.user!.companyId) });
  });

  app.post("/api/users", { preHandler: requireAuth }, async (req, reply) => {
    if (req.user!.role !== "dono") {
      return reply.code(403).send({ error: "sem_permissao" });
    }
    const b = bodyOf(req);
    if (
      !isStr(b.name, 2) ||
      !isStr(b.email, 3) ||
      !String(b.email).includes("@") ||
      !isStr(b.password, 6)
    ) {
      return invalid(reply);
    }
    const result = store.createEmployee(req.user!.companyId, {
      name: b.name as string,
      email: b.email as string,
      password: b.password as string,
      permissions: Array.isArray(b.permissions)
        ? (b.permissions as string[])
        : undefined,
    });
    sendResult(reply, result, 201);
  });

  app.put("/api/users/:id/permissions", { preHandler: requireAuth }, async (req, reply) => {
    if (req.user!.role !== "dono") return semPermissao(reply);
    const b = bodyOf(req);
    if (!Array.isArray(b.permissions)) return invalid(reply);
    const { id } = req.params as { id: string };
    sendResult(
      reply,
      store.setUserPermissions(req.user!.companyId, id, b.permissions as string[]),
    );
  });

  app.put("/api/users/:id/password", { preHandler: requireAuth }, async (req, reply) => {
    if (req.user!.role !== "dono") return semPermissao(reply);
    const b = bodyOf(req);
    if (!isStr(b.password, 6)) return invalid(reply);
    const { id } = req.params as { id: string };
    const r = store.setUserPassword(req.user!.companyId, id, b.password as string);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    store.log(req.user!.companyId, req.user!.id, "senha_redefinida", `Senha de ${r.value.name} redefinida pelo dono`);
    reply.send(r.value);
  });

  // ---------------------------------------------------------- produtos

  app.get("/api/products", { preHandler: requireAuth }, async (req, reply) => {
    // Quem monta pedido (vendas/compras) enxerga a lista para escolher itens.
    if (!can(req, "produtos.ver", "vendas.criar", "compras.criar")) {
      return semPermissao(reply);
    }
    const q = (req.query as Record<string, string>).search ?? "";
    const { page, total } = paginar(req, store.listProducts(req.user!.companyId, q));
    reply.send({ products: page, total });
  });

  function productInput(req: FastifyRequest) {
    const b = bodyOf(req);
    if (
      !isStr(b.name, 1) ||
      !isStr(b.sku, 1) ||
      !isStr(b.unit, 1) ||
      !isNonNegInt(b.costCents) ||
      !isNonNegInt(b.priceCents) ||
      !isNonNegInt(b.minStock)
    ) {
      return null;
    }
    return {
      name: b.name as string,
      sku: b.sku as string,
      unit: b.unit as string,
      costCents: b.costCents as number,
      priceCents: b.priceCents as number,
      minStock: b.minStock as number,
    };
  }

  app.post("/api/products", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "produtos.editar")) return semPermissao(reply);
    const input = productInput(req);
    if (!input) return invalid(reply);
    sendResult(reply, store.createProduct(req.user!.companyId, input, req.user!.id), 201);
  });

  app.get("/api/products/:id", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "produtos.ver", "vendas.criar", "compras.criar")) {
      return semPermissao(reply);
    }
    const { id } = req.params as { id: string };
    const product = store.getProduct(req.user!.companyId, id);
    if (!product) return reply.code(404).send({ error: "nao_encontrado" });
    reply.send(product);
  });

  app.put("/api/products/:id", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "produtos.editar")) return semPermissao(reply);
    const input = productInput(req);
    if (!input) return invalid(reply);
    const { id } = req.params as { id: string };
    sendResult(reply, store.updateProduct(req.user!.companyId, id, input));
  });

  app.delete("/api/products/:id", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "produtos.editar")) return semPermissao(reply);
    const { id } = req.params as { id: string };
    sendResult(reply, store.deleteProduct(req.user!.companyId, id, req.user!.id));
  });

  // ---------------------------------------------------------- contatos

  app.get("/api/contacts", { preHandler: requireAuth }, async (req, reply) => {
    if (
      !can(req, "contatos.ver", "vendas.criar", "compras.criar",
        "financeiro.receber", "financeiro.pagar")
    ) {
      return semPermissao(reply);
    }
    const type = (req.query as Record<string, string>).type as
      | ContactType
      | undefined;
    if (type !== undefined && type !== "cliente" && type !== "fornecedor") {
      return invalid(reply);
    }
    const { page, total } = paginar(req, store.listContacts(req.user!.companyId, type));
    reply.send({ contacts: page, total });
  });

  function contactInput(req: FastifyRequest) {
    const b = bodyOf(req);
    if (
      !isStr(b.name, 1) ||
      (b.type !== "cliente" && b.type !== "fornecedor")
    ) {
      return null;
    }
    return {
      name: b.name as string,
      type: b.type as ContactType,
      email: typeof b.email === "string" ? b.email : "",
      phone: typeof b.phone === "string" ? b.phone : "",
      document: typeof b.document === "string" ? b.document : "",
    };
  }

  app.post("/api/contacts", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "contatos.editar")) return semPermissao(reply);
    const input = contactInput(req);
    if (!input) return invalid(reply);
    sendResult(reply, store.createContact(req.user!.companyId, input), 201);
  });

  app.put("/api/contacts/:id", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "contatos.editar")) return semPermissao(reply);
    const input = contactInput(req);
    if (!input) return invalid(reply);
    const { id } = req.params as { id: string };
    sendResult(reply, store.updateContact(req.user!.companyId, id, input));
  });

  app.delete("/api/contacts/:id", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "contatos.editar")) return semPermissao(reply);
    const { id } = req.params as { id: string };
    sendResult(reply, store.deleteContact(req.user!.companyId, id));
  });

  // ---------------------------------------------------------- estoque

  app.get("/api/stock/balances", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "estoque.saldos")) return semPermissao(reply);
    reply.send({ balances: store.balances(req.user!.companyId) });
  });

  app.get("/api/stock/alerts", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "estoque.saldos")) return semPermissao(reply);
    reply.send({ alerts: store.lowStockAlerts(req.user!.companyId) });
  });

  app.get("/api/stock/movements", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "estoque.saldos")) return semPermissao(reply);
    const productId = (req.query as Record<string, string>).productId;
    reply.send({
      movements: store.listMovements(req.user!.companyId, productId),
    });
  });

  app.post("/api/stock/movements", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "estoque.movimentar")) return semPermissao(reply);
    const b = bodyOf(req);
    if (
      !isStr(b.productId, 1) ||
      (b.type !== "entrada" && b.type !== "saida") ||
      !isPosInt(b.quantity) ||
      !isStr(b.reason, 1)
    ) {
      return invalid(reply);
    }
    const result = store.createMovement(req.user!.companyId, req.user!.id, {
      productId: b.productId as string,
      type: b.type as MovementType,
      quantity: b.quantity as number,
      reason: b.reason as string,
    });
    sendResult(reply, result, 201);
  });

  // ---------------------------------------------------------- pedidos de venda

  app.get("/api/sales-orders", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "vendas.ver")) return semPermissao(reply);
    const q = req.query as Record<string, string>;
    if (
      q.status !== undefined &&
      !["aberto", "separando", "atendido", "enviado", "entregue", "cancelado"].includes(q.status)
    ) {
      return invalid(reply);
    }
    const { page, total } = paginar(
      req,
      store.listSalesOrders(req.user!.companyId, { search: q.search, status: q.status }),
    );
    reply.send({ orders: page, total });
  });

  app.post("/api/sales-orders", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "vendas.criar")) return semPermissao(reply);
    const b = bodyOf(req);
    const items = orderItemsInput(b);
    if (
      !isStr(b.contactId, 1) ||
      !items ||
      !isDateStr(b.dueDate) ||
      !isPaymentMethod(b.paymentMethod) ||
      (b.discountCents !== undefined && !isNonNegInt(b.discountCents)) ||
      (b.category !== undefined && typeof b.category !== "string")
    ) {
      return invalid(reply);
    }
    const result = store.createSalesOrder(req.user!.companyId, req.user!.id, {
      contactId: b.contactId as string,
      items,
      discountCents: (b.discountCents as number | undefined) ?? 0,
      dueDate: b.dueDate as string,
      paymentMethod: b.paymentMethod as PaymentMethod,
      category: b.category as string | undefined,
    });
    sendResult(reply, result, 201);
  });

  app.get("/api/sales-orders/:id", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "vendas.ver")) return semPermissao(reply);
    const { id } = req.params as { id: string };
    const order = store.getSalesOrder(req.user!.companyId, id);
    if (!order) return reply.code(404).send({ error: "nao_encontrado" });
    reply.send({ ...order, bill: resumoConta(req, order.billId, "financeiro.receber") });
  });

  app.put("/api/sales-orders/:id/stage", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "vendas.atender")) return semPermissao(reply);
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Record<string, unknown>;
    const stage = body.stage;
    if (
      typeof stage !== "string" ||
      !["aberto", "separando", "enviado", "entregue"].includes(stage)
    ) {
      return invalid(reply);
    }
    const r = store.setSalesOrderStage(
      req.user!.companyId,
      id,
      stage as "aberto" | "separando" | "enviado" | "entregue",
      req.user!.id,
    );
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    reply.send(r.value);
  });

  app.post("/api/sales-orders/:id/duplicate", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "vendas.criar")) return semPermissao(reply);
    const { id } = req.params as { id: string };
    const r = store.duplicateSalesOrder(req.user!.companyId, req.user!.id, id);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    reply.code(201).send(r.value);
  });

  // Resumo da conta gerada pelo pedido (só para quem tem o módulo do tipo).
  function resumoConta(
    req: FastifyRequest,
    billId: string | null,
    chave: string,
  ): { status: string; paidCents: number; remainingCents: number; dueDate: string } | null {
    if (!billId || !can(req, chave)) return null;
    const bill = store
      .listBills(req.user!.companyId)
      .find((b) => b.id === billId);
    if (!bill) return null;
    return {
      status: bill.status,
      paidCents: bill.paidCents,
      remainingCents: bill.remainingCents,
      dueDate: bill.dueDate,
    };
  }

  function settleOpts(req: FastifyRequest) {
    const b = bodyOf(req);
    if (b.paymentDate !== undefined && !isDateStr(b.paymentDate)) return null;
    if (b.paymentMethod !== undefined && !isPaymentMethod(b.paymentMethod)) return null;
    return {
      paidNow: b.paidNow === true,
      paymentDate: b.paymentDate as string | undefined,
      paymentMethod: b.paymentMethod as PaymentMethod | undefined,
    };
  }

  app.post("/api/sales-orders/:id/attend", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "vendas.atender")) return semPermissao(reply);
    const opts = settleOpts(req);
    if (!opts) return invalid(reply);
    const { id } = req.params as { id: string };
    sendResult(reply, store.attendSalesOrder(req.user!.companyId, req.user!.id, id, opts));
  });

  app.post("/api/sales-orders/:id/cancel", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "vendas.cancelar")) return semPermissao(reply);
    const { id } = req.params as { id: string };
    sendResult(reply, store.cancelSalesOrder(req.user!.companyId, req.user!.id, id));
  });

  // ---------------------------------------------------------- pedidos de compra

  app.get("/api/purchase-orders", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "compras.ver")) return semPermissao(reply);
    const q = req.query as Record<string, string>;
    if (
      q.status !== undefined &&
      !["aberto", "recebido", "cancelado"].includes(q.status)
    ) {
      return invalid(reply);
    }
    const { page, total } = paginar(
      req,
      store.listPurchaseOrders(req.user!.companyId, { search: q.search, status: q.status }),
    );
    reply.send({ orders: page, total });
  });

  app.post("/api/purchase-orders", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "compras.criar")) return semPermissao(reply);
    const b = bodyOf(req);
    const items = orderItemsInput(b);
    if (
      !isStr(b.contactId, 1) ||
      !items ||
      !isDateStr(b.dueDate) ||
      !isPaymentMethod(b.paymentMethod) ||
      (b.category !== undefined && typeof b.category !== "string")
    ) {
      return invalid(reply);
    }
    const result = store.createPurchaseOrder(req.user!.companyId, req.user!.id, {
      contactId: b.contactId as string,
      items,
      dueDate: b.dueDate as string,
      paymentMethod: b.paymentMethod as PaymentMethod,
      category: b.category as string | undefined,
    });
    sendResult(reply, result, 201);
  });

  app.get("/api/purchase-orders/:id", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "compras.ver")) return semPermissao(reply);
    const { id } = req.params as { id: string };
    const order = store.getPurchaseOrder(req.user!.companyId, id);
    if (!order) return reply.code(404).send({ error: "nao_encontrado" });
    reply.send({ ...order, bill: resumoConta(req, order.billId, "financeiro.pagar") });
  });

  app.post("/api/purchase-orders/:id/duplicate", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "compras.criar")) return semPermissao(reply);
    const { id } = req.params as { id: string };
    const r = store.duplicatePurchaseOrder(req.user!.companyId, req.user!.id, id);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    reply.code(201).send(r.value);
  });

  app.post("/api/purchase-orders/:id/receive", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "compras.receber")) return semPermissao(reply);
    const opts = settleOpts(req);
    if (!opts) return invalid(reply);
    const { id } = req.params as { id: string };
    sendResult(reply, store.receivePurchaseOrder(req.user!.companyId, req.user!.id, id, opts));
  });

  app.post("/api/purchase-orders/:id/cancel", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "compras.cancelar")) return semPermissao(reply);
    const { id } = req.params as { id: string };
    sendResult(reply, store.cancelPurchaseOrder(req.user!.companyId, req.user!.id, id));
  });

  // ---------------------------------------------------------- financeiro

  app.get("/api/finance/bills", { preHandler: requireAuth }, async (req, reply) => {
    const q = req.query as Record<string, string>;
    const kind = q.kind as BillKind | undefined;
    const filter = q.filter as BillFilter | undefined;
    if (kind !== undefined && kind !== "receber" && kind !== "pagar") {
      return invalid(reply);
    }
    if (
      filter !== undefined &&
      !["todas", "abertas", "vencidas", "baixadas", "pendentes"].includes(filter)
    ) {
      return invalid(reply);
    }
    const podeReceber = can(req, "financeiro.receber");
    const podePagar = can(req, "financeiro.pagar");
    if (!podeReceber && !podePagar) return semPermissao(reply);
    if (kind === "receber" && !podeReceber) return semPermissao(reply);
    if (kind === "pagar" && !podePagar) return semPermissao(reply);
    let bills = store.listBills(req.user!.companyId, { kind, filter });
    if (!kind) {
      bills = bills.filter((b) =>
        b.kind === "receber" ? podeReceber : podePagar,
      );
    }
    const { page, total } = paginar(req, bills);
    reply.send({ bills: page, total });
  });

  app.post("/api/finance/bills", { preHandler: requireAuth }, async (req, reply) => {
    const b = bodyOf(req);
    if (
      (b.kind !== "receber" && b.kind !== "pagar") ||
      !isStr(b.description, 1) ||
      !isPosInt(b.amountCents) ||
      !isDateStr(b.dueDate) ||
      !isPaymentMethod(b.paymentMethod) ||
      (b.contactId !== undefined && b.contactId !== null && !isStr(b.contactId, 1)) ||
      (b.category !== undefined && typeof b.category !== "string")
    ) {
      return invalid(reply);
    }
    if (
      !can(req, b.kind === "receber" ? "financeiro.receber" : "financeiro.pagar")
    ) {
      return semPermissao(reply);
    }
    const result = store.createBill(req.user!.companyId, req.user!.id, {
      kind: b.kind as BillKind,
      description: b.description as string,
      contactId: (b.contactId as string | null | undefined) ?? null,
      category: b.category as string | undefined,
      amountCents: b.amountCents as number,
      dueDate: b.dueDate as string,
      paymentMethod: b.paymentMethod as PaymentMethod,
    });
    sendResult(reply, result, 201);
  });

  app.put("/api/finance/bills/:id", { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const atual = store.getBill(req.user!.companyId, id);
    if (!atual) return reply.code(404).send({ error: "nao_encontrado" });
    if (!can(req, atual.kind === "receber" ? "financeiro.receber" : "financeiro.pagar")) {
      return semPermissao(reply);
    }
    const b = bodyOf(req);
    if (
      !isStr(b.description, 1) ||
      !isPosInt(b.amountCents) ||
      !isDateStr(b.dueDate) ||
      !isPaymentMethod(b.paymentMethod) ||
      (b.contactId !== undefined && b.contactId !== null && typeof b.contactId !== "string") ||
      (b.category !== undefined && typeof b.category !== "string")
    ) {
      return invalid(reply);
    }
    const r = store.updateBill(req.user!.companyId, req.user!.id, id, {
      description: b.description as string,
      contactId: (b.contactId as string | null) ?? null,
      category: b.category as string | undefined,
      amountCents: b.amountCents as number,
      dueDate: b.dueDate as string,
      paymentMethod: b.paymentMethod as PaymentMethod,
    });
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    reply.send(r.value);
  });

  app.post("/api/finance/bills/:id/payments", { preHandler: requireAuth }, async (req, reply) => {
    const b = bodyOf(req);
    if (
      !isPosInt(b.amountCents) ||
      !isPaymentMethod(b.paymentMethod) ||
      (b.date !== undefined && !isDateStr(b.date))
    ) {
      return invalid(reply);
    }
    const { id } = req.params as { id: string };
    const alvo = store
      .listBills(req.user!.companyId)
      .find((x) => x.id === id);
    if (!alvo) return reply.code(404).send({ error: "nao_encontrado" });
    if (
      !can(req, alvo.kind === "receber" ? "financeiro.receber" : "financeiro.pagar")
    ) {
      return semPermissao(reply);
    }
    const result = store.payBill(req.user!.companyId, req.user!.id, id, {
      amountCents: b.amountCents as number,
      date: b.date as string | undefined,
      paymentMethod: b.paymentMethod as PaymentMethod,
    });
    sendResult(reply, result, 201);
  });

  app.get("/api/finance/cashflow", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "financeiro.fluxo")) return semPermissao(reply);
    const q = req.query as Record<string, string>;
    if (
      (q.from !== undefined && !isDateStr(q.from)) ||
      (q.to !== undefined && !isDateStr(q.to))
    ) {
      return invalid(reply);
    }
    reply.send(store.cashFlow(req.user!.companyId, q.from, q.to));
  });

  app.get("/api/finance/categories", { preHandler: requireAuth }, async (req, reply) => {
    if (
      !can(req, "financeiro.categorias", "financeiro.receber", "financeiro.pagar")
    ) {
      return semPermissao(reply);
    }
    reply.send({ categories: store.listCategories(req.user!.companyId) });
  });

  // ---------------------------------------------------------- dashboard

  app.get("/api/dashboard", { preHandler: requireAuth }, async (req, reply) => {
    const d = store.dashboard(req.user!.companyId);
    const out: Record<string, unknown> = { ...d };
    if (!can(req, "vendas.ver")) {
      out.vendasMesCents = null;
      out.vendasMesCount = null;
      out.ultimosPedidos = [];
    }
    if (!can(req, "compras.ver")) out.ultimasCompras = [];
    const rec = can(req, "financeiro.receber");
    const pag = can(req, "financeiro.pagar");
    if (!rec) out.aReceberAbertoCents = null;
    if (!pag) out.aPagarAbertoCents = null;
    if (!rec && !pag) {
      out.vencidasCount = null;
      out.vencidasCents = null;
    } else if (rec !== pag) {
      const venc = store
        .listBills(req.user!.companyId, { filter: "vencidas" })
        .filter((b) => (rec ? b.kind === "receber" : b.kind === "pagar"));
      out.vencidasCount = venc.length;
      out.vencidasCents = venc.reduce((sum, b) => sum + b.remainingCents, 0);
    }
    if (!can(req, "produtos.ver")) out.produtosCount = null;
    if (!can(req, "contatos.ver")) out.contatosCount = null;
    if (!can(req, "estoque.saldos")) out.alertasEstoque = null;
    if (!can(req, "vendas.ver")) out.vendasPorMes = null;
    if (!rec) out.recebidoMesCents = null;
    if (!pag) out.pagoMesCents = null;
    const filtraContas = (lista: unknown) =>
      (lista as { kind: string }[]).filter((b) =>
        b.kind === "receber" ? rec : pag,
      );
    out.vencidasLista = filtraContas(d.vencidasLista);
    out.aVencerLista = filtraContas(d.aVencerLista);
    reply.send(out);
  });

  // ---------------------------------------------------------- busca global

  app.get("/api/search", { preHandler: requireAuth }, async (req, reply) => {
    const q = (req.query as Record<string, string>).q ?? "";
    const r = store.search(req.user!.companyId, q);
    const rec = can(req, "financeiro.receber");
    const pag = can(req, "financeiro.pagar");
    reply.send({
      products: can(req, "produtos.ver", "vendas.criar", "compras.criar")
        ? r.products
        : [],
      contacts: can(
        req, "contatos.ver", "vendas.criar", "compras.criar",
        "financeiro.receber", "financeiro.pagar",
      )
        ? r.contacts
        : [],
      salesOrders: can(req, "vendas.ver") ? r.salesOrders : [],
      purchaseOrders: can(req, "compras.ver") ? r.purchaseOrders : [],
      bills: r.bills.filter((b) => (b.kind === "receber" ? rec : pag)),
    });
  });

  // ---------------------------------------------------------- empresa: backup, atividades, e-mail

  app.get("/api/company/backup", { preHandler: requireAuth }, async (req, reply) => {
    if (req.user!.role !== "dono") return semPermissao(reply);
    const backup = store.exportCompany(req.user!.companyId);
    reply
      .header("content-disposition", 'attachment; filename="engatha-backup.json"')
      .send(backup);
  });

  app.get("/api/activity", { preHandler: requireAuth }, async (req, reply) => {
    if (req.user!.role !== "dono") return semPermissao(reply);
    reply.send({ entries: store.listActivity(req.user!.companyId, 50) });
  });

  app.get("/api/company/config", { preHandler: requireAuth }, async (req, reply) => {
    reply.send({
      emailConfigured: email !== null,
      stripeConfigured: billing.configured,
    });
  });

  app.post("/api/company/test-email", { preHandler: requireAuth }, async (req, reply) => {
    if (req.user!.role !== "dono") return semPermissao(reply);
    if (!email) return reply.code(503).send({ error: "email_nao_configurado" });
    try {
      await email.send(
        req.user!.email,
        "E-mail de teste — Engatha",
        "Este é um e-mail de teste do Engatha. Se você recebeu, os avisos por e-mail estão funcionando.",
      );
    } catch {
      return reply.code(502).send({ error: "email_falhou" });
    }
    reply.send({ ok: true });
  });

  // ---------------------------------------------------------- relatórios (Fase 4)

  function reportQuery(req: FastifyRequest, reply: FastifyReply) {
    const q = req.query as Record<string, string>;
    if (
      (q.from !== undefined && !isDateStr(q.from)) ||
      (q.to !== undefined && !isDateStr(q.to))
    ) {
      invalid(reply);
      return null;
    }
    return { from: q.from as string | undefined, to: q.to as string | undefined };
  }

  app.get("/api/reports/sales", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "relatorios.vendas")) return semPermissao(reply);
    const period = reportQuery(req, reply);
    if (!period) return;
    reply.send(store.reportSales(req.user!.companyId, period.from, period.to));
  });

  app.get("/api/reports/finance", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "relatorios.financeiro")) return semPermissao(reply);
    const period = reportQuery(req, reply);
    if (!period) return;
    reply.send(store.reportFinance(req.user!.companyId, period.from, period.to));
  });

  app.get("/api/reports/stock", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "relatorios.estoque")) return semPermissao(reply);
    const period = reportQuery(req, reply);
    if (!period) return;
    reply.send(store.reportStock(req.user!.companyId, period.from, period.to));
  });

  app.get("/api/reports/dre", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "relatorios.dre")) return semPermissao(reply);
    const period = reportQuery(req, reply);
    if (!period) return;
    reply.send(store.reportDRE(req.user!.companyId, period.from, period.to));
  });

  // CSV de cada relatório: mesmos números da tela, em planilha brasileira.

  app.get("/api/reports/sales.csv", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "relatorios.vendas")) return semPermissao(reply);
    const period = reportQuery(req, reply);
    if (!period) return;
    const r = store.reportSales(req.user!.companyId, period.from, period.to);
    sendCsv(reply, "engatha-relatorio-vendas.csv", [
      ["Relatório de vendas", "De", r.from, "Até", r.to],
      [],
      ["Vendas por cliente"],
      ["Cliente", "Pedidos", "Total (R$)"],
      ...r.byContact.map((c) => [c.contactName, c.ordersCount, csvMoney(c.totalCents)]),
      [],
      ["Vendas por produto"],
      ["Produto", "SKU", "Quantidade", "Total (R$)"],
      ...r.byProduct.map((p) => [p.productName, p.sku, p.quantity, csvMoney(p.totalCents)]),
      [],
      ["Resumo"],
      ["Subtotal (R$)", csvMoney(r.subtotalCents)],
      ["Descontos (R$)", csvMoney(r.discountCents)],
      ["Total vendido (R$)", csvMoney(r.totalCents)],
      ["Pedidos atendidos", r.ordersCount],
      ["Ticket médio (R$)", csvMoney(r.avgTicketCents)],
    ]);
  });

  app.get("/api/reports/finance.csv", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "relatorios.financeiro")) return semPermissao(reply);
    const period = reportQuery(req, reply);
    if (!period) return;
    const r = store.reportFinance(req.user!.companyId, period.from, period.to);
    const statusRows = (rows: typeof r.receberByStatus) =>
      rows.map((s) => [
        BILL_STATUS_LABEL[s.status] ?? s.status,
        s.count,
        csvMoney(s.amountCents),
        csvMoney(s.remainingCents),
      ]);
    sendCsv(reply, "engatha-relatorio-financeiro.csv", [
      ["Relatório financeiro", "De", r.from, "Até", r.to],
      [],
      ["A receber por situação (posição atual)"],
      ["Situação", "Contas", "Valor (R$)", "Em aberto (R$)"],
      ...statusRows(r.receberByStatus),
      [],
      ["A pagar por situação (posição atual)"],
      ["Situação", "Contas", "Valor (R$)", "Em aberto (R$)"],
      ...statusRows(r.pagarByStatus),
      [],
      ["Por categoria (posição atual)"],
      ["Categoria", "A receber (R$)", "Recebido (R$)", "A pagar (R$)", "Pago (R$)"],
      ...r.byCategory.map((c) => [
        c.category,
        csvMoney(c.receberAmountCents),
        csvMoney(c.receberPaidCents),
        csvMoney(c.pagarAmountCents),
        csvMoney(c.pagarPaidCents),
      ]),
      [],
      ["Realizado no período (baixas)"],
      ["Recebido (R$)", csvMoney(r.realized.recebidoCents)],
      ["Pago (R$)", csvMoney(r.realized.pagoCents)],
      ["Saldo (R$)", csvMoney(r.realized.saldoCents)],
    ]);
  });

  app.get("/api/reports/stock.csv", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "relatorios.estoque")) return semPermissao(reply);
    const period = reportQuery(req, reply);
    if (!period) return;
    const r = store.reportStock(req.user!.companyId, period.from, period.to);
    sendCsv(reply, "engatha-relatorio-estoque.csv", [
      ["Relatório de estoque", "De", r.from, "Até", r.to],
      [],
      ["Posição atual"],
      ["Produto", "SKU", "Saldo", "Mínimo", "Valor a custo (R$)", "Valor a preço de venda (R$)"],
      ...r.positions.map((p) => [
        p.productName,
        p.sku,
        p.balance,
        p.minStock,
        csvMoney(p.costValueCents),
        csvMoney(p.priceValueCents),
      ]),
      ["Total", "", r.totals.balance, "", csvMoney(r.totals.costValueCents), csvMoney(r.totals.priceValueCents)],
      [],
      ["Produtos parados (sem saída no período)"],
      ["Produto", "SKU", "Saldo", "Última saída"],
      ...r.idle.map((p) => [p.productName, p.sku, p.balance, p.lastExitDate ?? "—"]),
    ]);
  });

  app.get("/api/reports/dre.csv", { preHandler: requireAuth }, async (req, reply) => {
    if (!can(req, "relatorios.dre")) return semPermissao(reply);
    const period = reportQuery(req, reply);
    if (!period) return;
    const r = store.reportDRE(req.user!.companyId, period.from, period.to);
    sendCsv(reply, "engatha-dre-simplificado.csv", [
      ["DRE simplificado", "De", r.from, "Até", r.to],
      [],
      ["Receitas realizadas"],
      ["Categoria", "Valor (R$)"],
      ...r.receitas.map((c) => [c.category, csvMoney(c.totalCents)]),
      ["Total de receitas (R$)", csvMoney(r.totalReceitasCents)],
      [],
      ["Despesas realizadas"],
      ["Categoria", "Valor (R$)"],
      ...r.despesas.map((c) => [c.category, csvMoney(c.totalCents)]),
      ["Total de despesas (R$)", csvMoney(r.totalDespesasCents)],
      [],
      ["Resultado do período (R$)", csvMoney(r.resultadoCents)],
    ]);
  });

  // ---------------------------------------------------------- planos e cobrança (Fase 3)

  const baseUrl = () =>
    (process.env.PUBLIC_BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");

  function billingError(reply: FastifyReply, err: unknown): void {
    if (err instanceof BillingError) {
      reply.code(503).send({ error: err.code });
    } else {
      reply.code(502).send({ error: "stripe_indisponivel" });
    }
  }

  app.get("/api/billing", { preHandler: requireAuth }, async (req, reply) => {
    const company = store.companyById(req.user!.companyId)!;
    reply.send({
      plan: company.plan,
      status: company.subscriptionStatus,
      stripeConfigured: billing.configured,
      hasStripeCustomer: company.stripeCustomerId !== null,
      usage: store.billingUsage(company.id),
      plans: PLAN_LIST,
    });
  });

  app.post("/api/billing/checkout", { preHandler: requireAuth }, async (req, reply) => {
    if (req.user!.role !== "dono") {
      return reply.code(403).send({ error: "sem_permissao" });
    }
    const b = bodyOf(req);
    if (b.plano !== "essencial" && b.plano !== "pro") return invalid(reply);
    const company = store.companyById(req.user!.companyId)!;
    try {
      const session = await billing.createCheckoutSession({
        companyId: company.id,
        companyName: company.name,
        email: req.user!.email,
        plan: b.plano,
        stripeCustomerId: company.stripeCustomerId,
        successUrl: `${baseUrl()}/?billing=sucesso`,
        cancelUrl: `${baseUrl()}/?billing=cancelado`,
      });
      // Guarda o cliente já na criação: os webhooks encontram a empresa
      // pelo customer id mesmo antes do checkout ser concluído.
      if (session.customerId !== company.stripeCustomerId) {
        store.setStripeCustomerId(company.id, session.customerId);
      }
      reply.send({ url: session.url });
    } catch (err) {
      billingError(reply, err);
    }
  });

  app.post("/api/billing/portal", { preHandler: requireAuth }, async (req, reply) => {
    if (req.user!.role !== "dono") {
      return reply.code(403).send({ error: "sem_permissao" });
    }
    if (!billing.configured) {
      return reply.code(503).send({ error: "cobranca_nao_configurada" });
    }
    const company = store.companyById(req.user!.companyId)!;
    if (!company.stripeCustomerId) {
      return reply.code(409).send({ error: "sem_assinatura_stripe" });
    }
    try {
      const session = await billing.createPortalSession({
        stripeCustomerId: company.stripeCustomerId,
        returnUrl: `${baseUrl()}/`,
      });
      reply.send({ url: session.url });
    } catch (err) {
      billingError(reply, err);
    }
  });

  // Webhook do Stripe: precisa do corpo CRU para conferir a assinatura,
  // por isso vive num escopo próprio com parser de JSON como texto.
  app.register(async (scope) => {
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_req, body, done) => done(null, body),
    );
    scope.post("/api/billing/webhook", async (req, reply) => {
      const payload = typeof req.body === "string" ? req.body : "";
      let event;
      try {
        event = billing.constructEvent(
          payload,
          req.headers["stripe-signature"] as string | undefined,
        );
      } catch {
        return reply.code(400).send({ error: "assinatura_invalida" });
      }
      if (store.hasProcessedStripeEvent(event.id)) {
        return reply.send({ received: true, duplicate: true });
      }
      handleStripeEvent(store, billing, event);
      store.markStripeEventProcessed(event.id);
      reply.send({ received: true });
    });
  });

  return { app, store, billing, email };
}

// ------------------------------------------------------------ boot

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  void (async () => {
    // Com DATABASE_URL no ambiente, o estado é restaurado do Postgres
    // ANTES de ouvir; sem a variável, memória pura (health diz "memory").
    let persistence: PostgresPersistence | null = null;
    const { app, store, email } = buildApp({
      persistence: process.env.DATABASE_URL ? "postgres" : "memory",
      onMutate: () => persistence?.scheduleSave(),
    });
    try {
      persistence = await initPersistence(store);
    } catch (err) {
      console.error(
        "[engatha] DATABASE_URL definida, mas não foi possível conectar ao Postgres:",
        err,
      );
      process.exit(1);
    }

    const port = Number(process.env.PORT ?? 3000);
    try {
      await app.listen({ port, host: "0.0.0.0" });
      console.log(`engatha ouvindo em http://localhost:${port}`);

      // Avisos de vencimento por e-mail: no máximo 1 resumo por dia e por
      // empresa, checado a cada 6 horas (e 2 min após a subida). Sem
      // provedor de e-mail configurado, o laço nem é criado.
      if (email) {
        const fmtDataBR = (iso: string) => {
          const [y, m, d] = iso.split("-");
          return `${d}/${m}/${y}`;
        };
        const enviarAvisos = async () => {
          const hoje = new Intl.DateTimeFormat("en-CA", {
            timeZone: "America/Sao_Paulo",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }).format(new Date());
          for (const { company, owner } of store.companiesWithOwners()) {
            try {
              if (store.digestSentOn(company.id) === hoje) continue;
              const contas = store.billsAttention(company.id);
              if (!contas.length) continue;
              const linhas = contas
                .map(
                  (b) =>
                    `- ${b.description} (${b.kind === "receber" ? "a receber" : "a pagar"}) — vence ${fmtDataBR(b.dueDate)} — restante R$ ${(b.remainingCents / 100).toFixed(2).replace(".", ",")}`,
                )
                .join("\n");
              await email.send(
                owner.email,
                "Contas que precisam de atenção — Engatha",
                `Olá, ${owner.name}.\n\nEstas contas da ${company.name} estão vencidas ou vencendo hoje/amanhã:\n\n${linhas}\n\nAbra o Engatha para dar baixa ou conferir os detalhes.`,
              );
              store.markDigestSent(company.id, hoje);
            } catch (err) {
              console.error("[engatha] aviso de vencimento falhou:", err);
            }
          }
        };
        setTimeout(() => void enviarAvisos(), 120000).unref();
        setInterval(() => void enviarAvisos(), 6 * 3600000).unref();
      }
    } catch (err) {
      console.error(err);
      process.exit(1);
    }

    // Encerramento gracioso: para de aceitar, faz o salvamento final do
    // snapshot e fecha o pool — é o que garante o dado no redeploy.
    let encerrando = false;
    const shutdown = (signal: string): void => {
      if (encerrando) return;
      encerrando = true;
      console.log(`[engatha] ${signal}: salvando o estado e encerrando…`);
      const forceExit = setTimeout(() => process.exit(1), 10_000);
      forceExit.unref();
      void (async () => {
        try {
          await app.close();
        } catch {
          // segue o encerramento mesmo se o close falhar
        }
        try {
          await persistence?.close();
        } catch (err) {
          console.error("[engatha] erro no salvamento final:", err);
        }
        clearTimeout(forceExit);
        process.exit(0);
      })();
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  })();
}
