// Engatha — camada de dados (store).
//
// TODAS as entidades pertencem a uma empresa (companyId) e TODAS as
// consultas filtram pela empresa: esse é o isolamento multi-tenant do
// produto. Nenhum método de leitura/escrita aceita operar sem companyId,
// e buscar um registro de outra empresa equivale a "não encontrado".
//
// A store é em memória e isolada nesta classe. A persistência em
// PostgreSQL (src/persistence.ts) grava/restaura snapshots dela com
// serialize()/restore(), sem mudar as rotas.

import { randomUUID, createHash } from "node:crypto";
import { hashPassword, verifyPassword, newSessionToken } from "./auth.js";

export type Role = "dono" | "funcionario";
export type ContactType = "cliente" | "fornecedor";
export type MovementType = "entrada" | "saida";

// ------------------------------------------------------------ Fase 3: planos

export type PlanId = "gratis" | "essencial" | "pro";
export type SubscriptionStatus = "ativa" | "inadimplente" | "cancelada";

export interface PlanLimits {
  /** null = ilimitado. */
  products: number | null;
  salesOrdersPerMonth: number | null;
  users: number | null;
}

export interface PlanDef {
  id: PlanId;
  name: string;
  /** Preço de demonstração (modo teste do Stripe), em centavos/mês. */
  priceCents: number;
  limits: PlanLimits;
}

export const PLANS: Record<PlanId, PlanDef> = {
  gratis: {
    id: "gratis",
    name: "Grátis",
    priceCents: 0,
    limits: { products: 30, salesOrdersPerMonth: 50, users: 1 },
  },
  essencial: {
    id: "essencial",
    name: "Essencial",
    priceCents: 4900,
    limits: { products: 500, salesOrdersPerMonth: 500, users: 3 },
  },
  pro: {
    id: "pro",
    name: "Pro",
    priceCents: 11900,
    limits: { products: null, salesOrdersPerMonth: null, users: 10 },
  },
};

export const PLAN_LIST: PlanDef[] = [PLANS.gratis, PLANS.essencial, PLANS.pro];

export function isPlanId(v: unknown): v is PlanId {
  return v === "gratis" || v === "essencial" || v === "pro";
}

export interface Company {
  id: string;
  name: string;
  createdAt: string;
  /** Plano atual da assinatura (Fase 3). Empresa nova nasce no Grátis. */
  plan: PlanId;
  subscriptionStatus: SubscriptionStatus;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
}

export interface User {
  id: string;
  companyId: string;
  name: string;
  email: string;
  role: Role;
  /** Permissões efetivas (módulos/subcategorias) — ver ALL_PERMISSIONS. */
  permissions: string[];
  createdAt: string;
}

interface UserRecord extends Omit<User, "permissions"> {
  passwordHash: string;
  /** Permissões concedidas; undefined = acesso total (dono e registros antigos). */
  permissions?: string[];
}

// ------------------------------------------------------------ permissões da equipe
// Controle de acesso por categoria e subcategoria: cada chave libera uma
// área concreta da API. O dono tem sempre todas; funcionário antigo sem a
// lista gravada também (nada muda para quem já existia).
export const ALL_PERMISSIONS = [
  "produtos.ver", "produtos.editar",
  "contatos.ver", "contatos.editar",
  "estoque.saldos", "estoque.movimentar",
  "vendas.ver", "vendas.criar", "vendas.atender", "vendas.cancelar",
  "compras.ver", "compras.criar", "compras.receber", "compras.cancelar",
  "financeiro.receber", "financeiro.pagar", "financeiro.fluxo", "financeiro.categorias",
  "relatorios.vendas", "relatorios.financeiro", "relatorios.estoque", "relatorios.dre",
] as const;
export type Permission = (typeof ALL_PERMISSIONS)[number];

/** Padrão de funcionário novo: operação do dia a dia, sem dinheiro nem relatórios. */
export const DEFAULT_EMPLOYEE_PERMISSIONS: Permission[] = [
  "produtos.ver", "produtos.editar",
  "contatos.ver", "contatos.editar",
  "estoque.saldos", "estoque.movimentar",
  "vendas.ver", "vendas.criar", "vendas.atender",
];

export function effectivePermissions(u: {
  role: Role;
  permissions?: string[];
}): string[] {
  if (u.role === "dono" || !u.permissions) return [...ALL_PERMISSIONS];
  const valid = new Set<string>(ALL_PERMISSIONS);
  return u.permissions.filter((k) => valid.has(k));
}

export function hasPermission(
  u: { role: Role; permissions?: string[] },
  key: string,
): boolean {
  return effectivePermissions(u).includes(key);
}

function validPermissions(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  const valid = new Set<string>(ALL_PERMISSIONS);
  return value.every((k) => typeof k === "string" && valid.has(k));
}

export interface Product {
  id: string;
  companyId: string;
  name: string;
  sku: string;
  unit: string;
  costCents: number;
  priceCents: number;
  minStock: number;
  createdAt: string;
  updatedAt: string;
}

export interface Contact {
  id: string;
  companyId: string;
  name: string;
  type: ContactType;
  email: string;
  phone: string;
  document: string;
  createdAt: string;
  updatedAt: string;
}

export interface Movement {
  id: string;
  companyId: string;
  productId: string;
  type: MovementType;
  quantity: number;
  reason: string;
  userId: string;
  createdAt: string;
}

// ------------------------------------------------------------ Fase 2

export type PaymentMethod = "pix" | "boleto" | "cartao" | "dinheiro";
export const PAYMENT_METHODS: PaymentMethod[] = [
  "pix",
  "boleto",
  "cartao",
  "dinheiro",
];

export type SalesOrderStatus =
  | "aberto"
  | "separando"
  | "atendido"
  | "enviado"
  | "entregue"
  | "cancelado";
export type PurchaseOrderStatus = "aberto" | "recebido" | "cancelado";
export type BillKind = "receber" | "pagar";
export type BillStatus = "aberta" | "parcial" | "vencida" | "baixada";
export type BillFilter = "todas" | "abertas" | "vencidas" | "baixadas" | "pendentes";

/** Item de pedido: nome, SKU e valor unitário são snapshot do produto. */
export interface OrderItem {
  productId: string;
  productName: string;
  sku: string;
  quantity: number;
  /** Preço de venda (pedido de venda) ou custo (pedido de compra), em centavos. */
  unitValueCents: number;
}

export interface SalesOrder {
  id: string;
  companyId: string;
  number: number;
  contactId: string;
  contactName: string;
  items: OrderItem[];
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  status: SalesOrderStatus;
  dueDate: string; // vencimento da conta a receber (AAAA-MM-DD)
  paymentMethod: PaymentMethod;
  category: string;
  billId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  attendedAt: string | null;
}

export interface PurchaseOrder {
  id: string;
  companyId: string;
  number: number;
  contactId: string;
  contactName: string;
  items: OrderItem[];
  totalCents: number;
  status: PurchaseOrderStatus;
  dueDate: string; // vencimento da conta a pagar (AAAA-MM-DD)
  paymentMethod: PaymentMethod;
  category: string;
  billId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  receivedAt: string | null;
}

export interface BillPayment {
  id: string;
  amountCents: number;
  date: string; // AAAA-MM-DD
  paymentMethod: PaymentMethod;
  userId: string;
  createdAt: string;
}

/** Conta a receber ou a pagar. Nasce de um pedido ou de lançamento manual. */
export interface Bill {
  id: string;
  companyId: string;
  kind: BillKind;
  description: string;
  contactId: string | null;
  contactName: string;
  category: string;
  amountCents: number;
  dueDate: string; // AAAA-MM-DD
  paymentMethod: PaymentMethod;
  originType: "venda" | "compra" | "manual";
  originId: string | null;
  /** Conta de pedido cancelado: some das listas, do fluxo e do dashboard. */
  cancelled: boolean;
  payments: BillPayment[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** Conta com os valores derivados: quanto já foi baixado, restante e situação. */
export interface BillView extends Bill {
  paidCents: number;
  remainingCents: number;
  status: BillStatus;
}

export interface OrderItemInput {
  productId: string;
  quantity: number;
  /** Se omitido, usa o preço/custo atual do produto como snapshot. */
  unitValueCents?: number;
}

// ------------------------------------------------------------ Fase 4: relatórios

/** Linha do relatório financeiro agrupada por situação da conta. */
export interface ReportStatusRow {
  status: BillStatus;
  count: number;
  amountCents: number;
  remainingCents: number;
}

/** Linha do relatório de estoque: saldo atual e valores do produto. */
export interface StockPosition {
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  balance: number;
  minStock: number;
  costValueCents: number;
  priceValueCents: number;
}

const DEFAULT_CATEGORIES = [
  "Vendas",
  "Serviços",
  "Fornecedores",
  "Aluguel",
  "Impostos",
  "Folha de pagamento",
  "Utilidades",
  "Outros",
];

/** Data de hoje no fuso local, como AAAA-MM-DD (comparável como texto). */
export function todayStr(): string {
  // O "hoje" do negócio é o de São Paulo — o servidor (Render) roda em UTC, e
  // usar a data dele fazia a conta que vence hoje virar "vencida" a partir das
  // 21h de São Paulo (e o mês do plano virar até 3h antes). O formato en-CA
  // entrega YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; status: number };

const fail = (error: string, status: number): Result<never> => ({
  ok: false,
  error,
  status,
});

function now(): string {
  return new Date().toISOString();
}

const spDateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Data (AAAA-MM-DD) de um instante ISO no fuso de São Paulo. */
export function spDateStr(iso: string): string {
  return spDateFmt.format(new Date(iso));
}

function valorLog(cents: number): string {
  return "R$ " + (cents / 100).toFixed(2).replace(".", ",");
}

function publicUser(u: UserRecord): User {
  const { passwordHash: _omit, permissions: _raw, ...rest } = u;
  return { ...rest, permissions: effectivePermissions(u) };
}

/**
 * Snapshot completo do estado da store (persistência — src/persistence.ts).
 * Cobre TODAS as coleções e contadores internos, incluindo o que não
 * aparece em nenhuma rota: hashes de senha, sessões abertas, o índice de
 * e-mails, a numeração dos pedidos e os eventos do Stripe já processados.
 * As categorias não têm coleção própria: são derivadas das contas e dos
 * pedidos (ver listCategories), então voltam junto com eles no restore.
 * Tudo aqui é JSON puro (é o que vai para a coluna jsonb no Postgres).
 */
export interface ActivityEntry {
  id: string;
  companyId: string;
  userId: string | null;
  userName: string;
  action: string;
  detail: string;
  at: string;
}

export interface PasswordResetRecord {
  userId: string;
  expiresAt: string;
}

export interface EngathaStateSnapshot {
  version: 1;
  companies: Company[];
  users: (Omit<User, "permissions"> & {
    passwordHash: string;
    permissions?: string[];
  })[];
  userIdByEmail: [string, string][];
  sessions: [string, string][];
  products: Product[];
  contacts: Contact[];
  movements: Movement[];
  salesOrders: SalesOrder[];
  purchaseOrders: PurchaseOrder[];
  bills: Bill[];
  orderSeq: [string, number][];
  stripeEvents: string[];
  activity?: ActivityEntry[];
  passwordResets?: [string, PasswordResetRecord][];
  lastDigest?: [string, string][];
}

export class EngathaStore {
  private companies = new Map<string, Company>();
  private users = new Map<string, UserRecord>();
  private userIdByEmail = new Map<string, string>(); // e-mail é único global (login)
  private sessions = new Map<string, string>(); // token -> userId
  private products = new Map<string, Product>();
  private contacts = new Map<string, Contact>();
  private movements: Movement[] = [];
  private salesOrders = new Map<string, SalesOrder>();
  private purchaseOrders = new Map<string, PurchaseOrder>();
  private bills = new Map<string, Bill>();
  private orderSeq = new Map<string, number>(); // `${companyId}:venda|compra` -> último número
  private stripeEvents = new Set<string>();
  private activity: ActivityEntry[] = [];
  private passwordResets = new Map<string, PasswordResetRecord>();
  private lastDigest = new Map<string, string>(); // ids de eventos do Stripe já processados (idempotência)

  // ------------------------------------------------------------ contas

  registerCompany(input: {
    companyName: string;
    ownerName: string;
    email: string;
    password: string;
  }): Result<{ company: Company; user: User; token: string }> {
    const email = input.email.trim().toLowerCase();
    if (this.userIdByEmail.has(email)) {
      return fail("email_em_uso", 409);
    }
    const company: Company = {
      id: randomUUID(),
      name: input.companyName.trim(),
      createdAt: now(),
      plan: "gratis",
      subscriptionStatus: "ativa",
      stripeCustomerId: null,
      stripeSubscriptionId: null,
    };
    const user: UserRecord = {
      id: randomUUID(),
      companyId: company.id,
      name: input.ownerName.trim(),
      email,
      role: "dono",
      passwordHash: hashPassword(input.password),
      createdAt: now(),
    };
    this.companies.set(company.id, company);
    this.users.set(user.id, user);
    this.userIdByEmail.set(email, user.id);
    const token = this.openSession(user.id);
    return { ok: true, value: { company, user: publicUser(user), token } };
  }

  login(email: string, password: string): Result<{ company: Company; user: User; token: string }> {
    const userId = this.userIdByEmail.get(email.trim().toLowerCase());
    const user = userId ? this.users.get(userId) : undefined;
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return fail("credenciais_invalidas", 401);
    }
    const company = this.companies.get(user.companyId)!;
    const token = this.openSession(user.id);
    return { ok: true, value: { company, user: publicUser(user), token } };
  }

  private openSession(userId: string): string {
    const token = newSessionToken();
    this.sessions.set(token, userId);
    return token;
  }

  logout(token: string): void {
    this.sessions.delete(token);
  }

  userForToken(token: string | undefined): User | null {
    if (!token) return null;
    const userId = this.sessions.get(token);
    const user = userId ? this.users.get(userId) : undefined;
    return user ? publicUser(user) : null;
  }

  companyById(id: string): Company | null {
    return this.companies.get(id) ?? null;
  }

  // ------------------------------------------------------------ planos: guardas

  /**
   * Empresa inadimplente não cria registros novos (402
   * assinatura_inadimplente); a leitura e as baixas/transições de
   * registros existentes seguem liberadas. Retorna o erro ou null.
   */
  private creationBlock(companyId: string): Result<never> | null {
    const company = this.companies.get(companyId);
    if (company?.subscriptionStatus === "inadimplente") {
      return fail("assinatura_inadimplente", 402);
    }
    return null;
  }

  private planDefOf(companyId: string): PlanDef {
    const company = this.companies.get(companyId);
    return PLANS[company?.plan ?? "gratis"];
  }

  // ------------------------------------------------------------ usuários da empresa

  listUsers(companyId: string): User[] {
    return [...this.users.values()]
      .filter((u) => u.companyId === companyId)
      .map(publicUser);
  }

  createEmployee(
    companyId: string,
    input: { name: string; email: string; password: string; permissions?: string[] },
  ): Result<User> {
    const blocked = this.creationBlock(companyId);
    if (blocked) return blocked;
    const limit = this.planDefOf(companyId).limits.users;
    if (limit !== null && this.listUsers(companyId).length >= limit) {
      return fail("plano_limite", 402);
    }
    const email = input.email.trim().toLowerCase();
    if (this.userIdByEmail.has(email)) {
      return fail("email_em_uso", 409);
    }
    let permissions: string[] = [...DEFAULT_EMPLOYEE_PERMISSIONS];
    if (input.permissions !== undefined) {
      if (!validPermissions(input.permissions)) {
        return fail("dados_invalidos", 400);
      }
      permissions = [...new Set(input.permissions)];
    }
    const user: UserRecord = {
      id: randomUUID(),
      companyId,
      name: input.name.trim(),
      email,
      role: "funcionario",
      permissions,
      passwordHash: hashPassword(input.password),
      createdAt: now(),
    };
    this.users.set(user.id, user);
    this.userIdByEmail.set(email, user.id);
    return { ok: true, value: publicUser(user) };
  }

  /** Troca as permissões de um funcionário. O dono sempre tem acesso total. */
  setUserPermissions(
    companyId: string,
    userId: string,
    permissions: string[],
  ): Result<User> {
    const user = this.users.get(userId);
    if (!user || user.companyId !== companyId) {
      return fail("nao_encontrado", 404);
    }
    if (user.role === "dono") return fail("dono_acesso_total", 422);
    if (!validPermissions(permissions)) return fail("dados_invalidos", 400);
    user.permissions = [...new Set(permissions)];
    return { ok: true, value: publicUser(user) };
  }

  // ------------------------------------------------------------ produtos

  listProducts(companyId: string, search = ""): Product[] {
    const q = search.trim().toLowerCase();
    return [...this.products.values()]
      .filter((p) => p.companyId === companyId)
      .filter(
        (p) =>
          !q ||
          p.name.toLowerCase().includes(q) ||
          p.sku.toLowerCase().includes(q),
      )
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getProduct(companyId: string, id: string): Product | null {
    const p = this.products.get(id);
    return p && p.companyId === companyId ? p : null;
  }

  createProduct(
    companyId: string,
    input: Omit<Product, "id" | "companyId" | "createdAt" | "updatedAt">,
    userId?: string,
  ): Result<Product> {
    const blocked = this.creationBlock(companyId);
    if (blocked) return blocked;
    const limit = this.planDefOf(companyId).limits.products;
    if (limit !== null && this.listProducts(companyId).length >= limit) {
      return fail("plano_limite", 402);
    }
    const sku = input.sku.trim();
    const clash = [...this.products.values()].some(
      (p) => p.companyId === companyId && p.sku.toLowerCase() === sku.toLowerCase(),
    );
    if (clash) return fail("sku_duplicado", 409);
    const product: Product = {
      ...input,
      sku,
      name: input.name.trim(),
      id: randomUUID(),
      companyId,
      createdAt: now(),
      updatedAt: now(),
    };
    this.products.set(product.id, product);
    if (userId) this.log(companyId, userId, "produto_criado", `Produto ${product.name} (${product.sku}) criado`);
    return { ok: true, value: product };
  }

  updateProduct(
    companyId: string,
    id: string,
    input: Omit<Product, "id" | "companyId" | "createdAt" | "updatedAt">,
  ): Result<Product> {
    const existing = this.getProduct(companyId, id);
    if (!existing) return fail("nao_encontrado", 404);
    const sku = input.sku.trim();
    const clash = [...this.products.values()].some(
      (p) =>
        p.companyId === companyId &&
        p.id !== id &&
        p.sku.toLowerCase() === sku.toLowerCase(),
    );
    if (clash) return fail("sku_duplicado", 409);
    const updated: Product = {
      ...existing,
      ...input,
      sku,
      name: input.name.trim(),
      updatedAt: now(),
    };
    this.products.set(id, updated);
    return { ok: true, value: updated };
  }

  deleteProduct(companyId: string, id: string, userId?: string): Result<{ id: string }> {
    const existente = this.getProduct(companyId, id);
    if (!existente) return fail("nao_encontrado", 404);
    if (userId) this.log(companyId, userId, "produto_excluido", `Produto ${existente.name} (${existente.sku}) excluído`);
    this.products.delete(id);
    this.movements = this.movements.filter(
      (m) => !(m.companyId === companyId && m.productId === id),
    );
    return { ok: true, value: { id } };
  }

  // ------------------------------------------------------------ contatos

  listContacts(companyId: string, type?: ContactType): Contact[] {
    return [...this.contacts.values()]
      .filter((c) => c.companyId === companyId)
      .filter((c) => !type || c.type === type)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getContact(companyId: string, id: string): Contact | null {
    const c = this.contacts.get(id);
    return c && c.companyId === companyId ? c : null;
  }

  createContact(
    companyId: string,
    input: Omit<Contact, "id" | "companyId" | "createdAt" | "updatedAt">,
  ): Result<Contact> {
    const blocked = this.creationBlock(companyId);
    if (blocked) return blocked;
    const contact: Contact = {
      ...input,
      name: input.name.trim(),
      id: randomUUID(),
      companyId,
      createdAt: now(),
      updatedAt: now(),
    };
    this.contacts.set(contact.id, contact);
    return { ok: true, value: contact };
  }

  updateContact(
    companyId: string,
    id: string,
    input: Omit<Contact, "id" | "companyId" | "createdAt" | "updatedAt">,
  ): Result<Contact> {
    const existing = this.getContact(companyId, id);
    if (!existing) return fail("nao_encontrado", 404);
    const updated: Contact = {
      ...existing,
      ...input,
      name: input.name.trim(),
      updatedAt: now(),
    };
    this.contacts.set(id, updated);
    return { ok: true, value: updated };
  }

  deleteContact(companyId: string, id: string): Result<{ id: string }> {
    if (!this.getContact(companyId, id)) return fail("nao_encontrado", 404);
    this.contacts.delete(id);
    return { ok: true, value: { id } };
  }

  // ------------------------------------------------------------ estoque

  /** Saldo = soma das entradas − soma das saídas, sempre da própria empresa. */
  balanceOf(companyId: string, productId: string): number {
    let balance = 0;
    for (const m of this.movements) {
      if (m.companyId !== companyId || m.productId !== productId) continue;
      balance += m.type === "entrada" ? m.quantity : -m.quantity;
    }
    return balance;
  }

  /** Registra a movimentação sem validar saldo (uso interno dos pedidos). */
  private addMovement(
    companyId: string,
    userId: string,
    input: { productId: string; type: MovementType; quantity: number; reason: string },
  ): Movement {
    const movement: Movement = {
      id: randomUUID(),
      companyId,
      productId: input.productId,
      type: input.type,
      quantity: input.quantity,
      reason: input.reason.trim(),
      userId,
      createdAt: now(),
    };
    this.movements.push(movement);
    return movement;
  }

  createMovement(
    companyId: string,
    userId: string,
    input: { productId: string; type: MovementType; quantity: number; reason: string },
  ): Result<{ movement: Movement; balance: number }> {
    const blocked = this.creationBlock(companyId);
    if (blocked) return blocked;
    if (!this.getProduct(companyId, input.productId)) {
      return fail("nao_encontrado", 404);
    }
    const balance = this.balanceOf(companyId, input.productId);
    if (input.type === "saida" && input.quantity > balance) {
      return fail("estoque_insuficiente", 422);
    }
    const movement = this.addMovement(companyId, userId, input);
    return {
      ok: true,
      value: { movement, balance: this.balanceOf(companyId, input.productId) },
    };
  }

  listMovements(companyId: string, productId?: string): Movement[] {
    return this.movements
      .filter((m) => m.companyId === companyId)
      .filter((m) => !productId || m.productId === productId)
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Saldos de todos os produtos da empresa, com o produto junto. */
  balances(companyId: string): { product: Product; balance: number }[] {
    return this.listProducts(companyId).map((product) => ({
      product,
      balance: this.balanceOf(companyId, product.id),
    }));
  }

  /** Alertas: saldo menor ou igual ao estoque mínimo configurado. */
  lowStockAlerts(companyId: string): { product: Product; balance: number }[] {
    return this.balances(companyId).filter(
      ({ product, balance }) => balance <= product.minStock,
    );
  }

  // ------------------------------------------------------------ pedidos (base)

  private nextOrderNumber(companyId: string, kind: "venda" | "compra"): number {
    const key = `${companyId}:${kind}`;
    const next = (this.orderSeq.get(key) ?? 0) + 1;
    this.orderSeq.set(key, next);
    return next;
  }

  /**
   * Resolve os itens do pedido contra os produtos da empresa, gravando o
   * snapshot de nome/SKU/valor. Sem valor informado, usa o preço de venda
   * (venda) ou o custo (compra) atual do produto.
   */
  private resolveItems(
    companyId: string,
    items: OrderItemInput[],
    kind: "venda" | "compra",
  ): Result<OrderItem[]> {
    if (!items.length) return fail("pedido_vazio", 422);
    const resolved: OrderItem[] = [];
    for (const item of items) {
      const product = this.getProduct(companyId, item.productId);
      if (!product) return fail("nao_encontrado", 404);
      resolved.push({
        productId: product.id,
        productName: product.name,
        sku: product.sku,
        quantity: item.quantity,
        unitValueCents:
          item.unitValueCents ??
          (kind === "venda" ? product.priceCents : product.costCents),
      });
    }
    return { ok: true, value: resolved };
  }

  /** Soma a quantidade por produto (o mesmo produto pode repetir em linhas). */
  private totalsByProduct(items: OrderItem[]): Map<string, number> {
    const totals = new Map<string, number>();
    for (const item of items) {
      totals.set(item.productId, (totals.get(item.productId) ?? 0) + item.quantity);
    }
    return totals;
  }

  /** Verdadeiro se TODOS os itens têm saldo para a saída (nada é baixado). */
  private hasStockFor(companyId: string, items: OrderItem[]): boolean {
    for (const [productId, qty] of this.totalsByProduct(items)) {
      if (this.balanceOf(companyId, productId) < qty) return false;
    }
    return true;
  }

  private applyMovements(
    companyId: string,
    userId: string,
    items: OrderItem[],
    type: MovementType,
    reason: string,
  ): void {
    for (const item of items) {
      this.addMovement(companyId, userId, {
        productId: item.productId,
        type,
        quantity: item.quantity,
        reason,
      });
    }
  }

  // ------------------------------------------------------------ pedidos de venda

  createSalesOrder(
    companyId: string,
    userId: string,
    input: {
      contactId: string;
      items: OrderItemInput[];
      discountCents?: number;
      dueDate: string;
      paymentMethod: PaymentMethod;
      category?: string;
    },
  ): Result<SalesOrder> {
    const blocked = this.creationBlock(companyId);
    if (blocked) return blocked;
    const limit = this.planDefOf(companyId).limits.salesOrdersPerMonth;
    if (limit !== null && this.salesOrdersThisMonth(companyId) >= limit) {
      return fail("plano_limite", 402);
    }
    const contact = this.getContact(companyId, input.contactId);
    if (!contact) return fail("nao_encontrado", 404);
    if (contact.type !== "cliente") return fail("tipo_contato_invalido", 422);
    const items = this.resolveItems(companyId, input.items, "venda");
    if (!items.ok) return items;
    const subtotalCents = items.value.reduce(
      (sum, i) => sum + i.quantity * i.unitValueCents,
      0,
    );
    const discountCents = input.discountCents ?? 0;
    const totalCents = subtotalCents - discountCents;
    if (discountCents < 0 || totalCents <= 0) {
      return fail("desconto_invalido", 422);
    }
    const order: SalesOrder = {
      id: randomUUID(),
      companyId,
      number: this.nextOrderNumber(companyId, "venda"),
      contactId: contact.id,
      contactName: contact.name,
      items: items.value,
      subtotalCents,
      discountCents,
      totalCents,
      status: "aberto",
      dueDate: input.dueDate,
      paymentMethod: input.paymentMethod,
      category: (input.category ?? "").trim() || "Vendas",
      billId: null,
      createdBy: userId,
      createdAt: now(),
      updatedAt: now(),
      attendedAt: null,
    };
    this.salesOrders.set(order.id, order);
    this.log(companyId, userId, "venda_criada", `Venda nº ${order.number} — ${order.contactName} — ${valorLog(order.totalCents)}`);
    return { ok: true, value: order };
  }

  listSalesOrders(
    companyId: string,
    filtro?: { search?: string; status?: string },
  ): SalesOrder[] {
    const q = (filtro?.search ?? "").trim().toLowerCase();
    return [...this.salesOrders.values()]
      .filter((o) => o.companyId === companyId)
      .filter((o) => !filtro?.status || o.status === filtro.status)
      .filter(
        (o) =>
          !q ||
          o.contactName.toLowerCase().includes(q) ||
          String(o.number).includes(q),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getSalesOrder(companyId: string, id: string): SalesOrder | null {
    const o = this.salesOrders.get(id);
    return o && o.companyId === companyId ? o : null;
  }

  /**
   * Atender = baixar o estoque de todos os itens (atômico: se faltar saldo
   * de qualquer item, nada é baixado) e gerar a conta a receber.
   * Com `paidNow`, a conta já nasce baixada.
   */
  attendSalesOrder(
    companyId: string,
    userId: string,
    id: string,
    opts: { paidNow?: boolean; paymentDate?: string; paymentMethod?: PaymentMethod } = {},
  ): Result<{ order: SalesOrder; bill: BillView }> {
    const order = this.getSalesOrder(companyId, id);
    if (!order) return fail("nao_encontrado", 404);
    if (order.status !== "aberto" && order.status !== "separando")
      return fail("transicao_invalida", 422);
    if (!this.hasStockFor(companyId, order.items)) {
      return fail("estoque_insuficiente", 422);
    }
    this.applyMovements(
      companyId,
      userId,
      order.items,
      "saida",
      `Venda nº ${order.number}`,
    );
    const bill = this.insertBill(companyId, userId, {
      kind: "receber",
      description: `Venda nº ${order.number} — ${order.contactName}`,
      contactId: order.contactId,
      contactName: order.contactName,
      category: order.category,
      amountCents: order.totalCents,
      dueDate: order.dueDate,
      paymentMethod: order.paymentMethod,
      originType: "venda",
      originId: order.id,
    });
    if (opts.paidNow) {
      bill.payments.push({
        id: randomUUID(),
        amountCents: bill.amountCents,
        date: opts.paymentDate ?? todayStr(),
        paymentMethod: opts.paymentMethod ?? order.paymentMethod,
        userId,
        createdAt: now(),
      });
      bill.updatedAt = now();
    }
    this.log(companyId, userId, "venda_atendida", `Venda nº ${order.number} atendida — ${valorLog(order.totalCents)}`);
    order.status = "atendido";
    order.billId = bill.id;
    order.attendedAt = now();
    order.updatedAt = now();
    return { ok: true, value: { order, bill: this.billView(bill) } };
  }

  /**
   * Cancelar pedido aberto só muda a situação. Cancelar pedido atendido
   * estorna o estoque e cancela a conta a receber — mas só se a conta
   * ainda não tiver nenhuma baixa.
   */
  cancelSalesOrder(
    companyId: string,
    userId: string,
    id: string,
  ): Result<SalesOrder> {
    const order = this.getSalesOrder(companyId, id);
    if (!order) return fail("nao_encontrado", 404);
    if (order.status === "cancelado") return fail("transicao_invalida", 422);
    if (order.status === "enviado" || order.status === "entregue")
      return fail("transicao_invalida", 422);
    if (order.status === "atendido") {
      const bill = order.billId ? this.bills.get(order.billId) : undefined;
      if (bill && this.paidOf(bill) > 0) {
        return fail("conta_com_baixa", 422);
      }
      if (bill) {
        bill.cancelled = true;
        bill.updatedAt = now();
      }
      this.applyMovements(
        companyId,
        userId,
        order.items,
        "entrada",
        `Estorno da venda nº ${order.number}`,
      );
    }
    this.log(companyId, userId, "venda_cancelada", `Venda nº ${order.number} cancelada`);
    order.status = "cancelado";
    order.updatedAt = now();
    return { ok: true, value: order };
  }

  /**
   * Etapa manual do pedido de venda (sem efeito colateral): aberto ↔
   * separando antes do atendimento; atendido ↔ enviado ↔ entregue depois.
   * Entrar em "atendido" é só pelo atendimento (baixa estoque e gera a
   * conta) e sair para "cancelado" é só pelo cancelamento.
   */
  setSalesOrderStage(
    companyId: string,
    id: string,
    stage: SalesOrderStatus,
    userId?: string,
  ): Result<SalesOrder> {
    const order = this.getSalesOrder(companyId, id);
    if (!order) return fail("nao_encontrado", 404);
    const pares: Record<string, SalesOrderStatus[]> = {
      aberto: ["separando"],
      separando: ["aberto"],
      atendido: ["enviado"],
      enviado: ["atendido", "entregue"],
      entregue: ["enviado"],
    };
    if (!(pares[order.status] ?? []).includes(stage)) {
      return fail("transicao_invalida", 422);
    }
    order.status = stage;
    order.updatedAt = now();
    this.log(companyId, userId ?? null, "venda_etapa", `Venda nº ${order.number} agora está ${stage}`);
    return { ok: true, value: order };
  }

  /** Duplica o pedido como um novo pedido aberto, com os mesmos itens e valores. */
  duplicateSalesOrder(
    companyId: string,
    userId: string,
    id: string,
  ): Result<SalesOrder> {
    const original = this.getSalesOrder(companyId, id);
    if (!original) return fail("nao_encontrado", 404);
    return this.createSalesOrder(companyId, userId, {
      contactId: original.contactId,
      items: original.items.map((i) => ({
        productId: i.productId,
        quantity: i.quantity,
        unitValueCents: i.unitValueCents,
      })),
      discountCents: original.discountCents,
      dueDate: original.dueDate,
      paymentMethod: original.paymentMethod,
      category: original.category,
    });
  }

  // ------------------------------------------------------------ pedidos de compra

  createPurchaseOrder(
    companyId: string,
    userId: string,
    input: {
      contactId: string;
      items: OrderItemInput[];
      dueDate: string;
      paymentMethod: PaymentMethod;
      category?: string;
    },
  ): Result<PurchaseOrder> {
    const blocked = this.creationBlock(companyId);
    if (blocked) return blocked;
    const contact = this.getContact(companyId, input.contactId);
    if (!contact) return fail("nao_encontrado", 404);
    if (contact.type !== "fornecedor") return fail("tipo_contato_invalido", 422);
    const items = this.resolveItems(companyId, input.items, "compra");
    if (!items.ok) return items;
    const totalCents = items.value.reduce(
      (sum, i) => sum + i.quantity * i.unitValueCents,
      0,
    );
    if (totalCents <= 0) return fail("pedido_vazio", 422);
    const order: PurchaseOrder = {
      id: randomUUID(),
      companyId,
      number: this.nextOrderNumber(companyId, "compra"),
      contactId: contact.id,
      contactName: contact.name,
      items: items.value,
      totalCents,
      status: "aberto",
      dueDate: input.dueDate,
      paymentMethod: input.paymentMethod,
      category: (input.category ?? "").trim() || "Fornecedores",
      billId: null,
      createdBy: userId,
      createdAt: now(),
      updatedAt: now(),
      receivedAt: null,
    };
    this.purchaseOrders.set(order.id, order);
    this.log(companyId, userId, "compra_criada", `Compra nº ${order.number} — ${order.contactName} — ${valorLog(order.totalCents)}`);
    return { ok: true, value: order };
  }

  listPurchaseOrders(
    companyId: string,
    filtro?: { search?: string; status?: string },
  ): PurchaseOrder[] {
    const q = (filtro?.search ?? "").trim().toLowerCase();
    return [...this.purchaseOrders.values()]
      .filter((o) => o.companyId === companyId)
      .filter((o) => !filtro?.status || o.status === filtro.status)
      .filter(
        (o) =>
          !q ||
          o.contactName.toLowerCase().includes(q) ||
          String(o.number).includes(q),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getPurchaseOrder(companyId: string, id: string): PurchaseOrder | null {
    const o = this.purchaseOrders.get(id);
    return o && o.companyId === companyId ? o : null;
  }

  /** Receber = entrada de estoque de todos os itens + conta a pagar. */
  receivePurchaseOrder(
    companyId: string,
    userId: string,
    id: string,
    opts: { paidNow?: boolean; paymentDate?: string; paymentMethod?: PaymentMethod } = {},
  ): Result<{ order: PurchaseOrder; bill: BillView }> {
    const order = this.getPurchaseOrder(companyId, id);
    if (!order) return fail("nao_encontrado", 404);
    if (order.status !== "aberto") return fail("transicao_invalida", 422);
    this.applyMovements(
      companyId,
      userId,
      order.items,
      "entrada",
      `Compra nº ${order.number}`,
    );
    const bill = this.insertBill(companyId, userId, {
      kind: "pagar",
      description: `Compra nº ${order.number} — ${order.contactName}`,
      contactId: order.contactId,
      contactName: order.contactName,
      category: order.category,
      amountCents: order.totalCents,
      dueDate: order.dueDate,
      paymentMethod: order.paymentMethod,
      originType: "compra",
      originId: order.id,
    });
    if (opts.paidNow) {
      bill.payments.push({
        id: randomUUID(),
        amountCents: bill.amountCents,
        date: opts.paymentDate ?? todayStr(),
        paymentMethod: opts.paymentMethod ?? order.paymentMethod,
        userId,
        createdAt: now(),
      });
      bill.updatedAt = now();
    }
    this.log(companyId, userId, "compra_recebida", `Compra nº ${order.number} recebida — ${valorLog(order.totalCents)}`);
    order.status = "recebido";
    order.billId = bill.id;
    order.receivedAt = now();
    order.updatedAt = now();
    return { ok: true, value: { order, bill: this.billView(bill) } };
  }

  /**
   * Cancelar compra recebida estorna o estoque (saída) e cancela a conta
   * a pagar — só sem baixa na conta e com saldo para o estorno.
   */
  /** Duplica o pedido de compra como um novo pedido aberto, itens e valores iguais. */
  duplicatePurchaseOrder(
    companyId: string,
    userId: string,
    id: string,
  ): Result<PurchaseOrder> {
    const original = this.getPurchaseOrder(companyId, id);
    if (!original) return fail("nao_encontrado", 404);
    return this.createPurchaseOrder(companyId, userId, {
      contactId: original.contactId,
      items: original.items.map((i) => ({
        productId: i.productId,
        quantity: i.quantity,
        unitValueCents: i.unitValueCents,
      })),
      dueDate: original.dueDate,
      paymentMethod: original.paymentMethod,
      category: original.category,
    });
  }

  cancelPurchaseOrder(
    companyId: string,
    userId: string,
    id: string,
  ): Result<PurchaseOrder> {
    const order = this.getPurchaseOrder(companyId, id);
    if (!order) return fail("nao_encontrado", 404);
    if (order.status === "cancelado") return fail("transicao_invalida", 422);
    if (order.status === "recebido") {
      const bill = order.billId ? this.bills.get(order.billId) : undefined;
      if (bill && this.paidOf(bill) > 0) {
        return fail("conta_com_baixa", 422);
      }
      if (!this.hasStockFor(companyId, order.items)) {
        return fail("estoque_insuficiente", 422);
      }
      if (bill) {
        bill.cancelled = true;
        bill.updatedAt = now();
      }
      this.applyMovements(
        companyId,
        userId,
        order.items,
        "saida",
        `Estorno da compra nº ${order.number}`,
      );
    }
    this.log(companyId, userId, "compra_cancelada", `Compra nº ${order.number} cancelada`);
    order.status = "cancelado";
    order.updatedAt = now();
    return { ok: true, value: order };
  }

  // ------------------------------------------------------------ financeiro

  private insertBill(
    companyId: string,
    userId: string,
    input: {
      kind: BillKind;
      description: string;
      contactId: string | null;
      contactName: string;
      category: string;
      amountCents: number;
      dueDate: string;
      paymentMethod: PaymentMethod;
      originType: Bill["originType"];
      originId: string | null;
    },
  ): Bill {
    const bill: Bill = {
      ...input,
      description: input.description.trim(),
      category: input.category.trim() || "Outros",
      id: randomUUID(),
      companyId,
      cancelled: false,
      payments: [],
      createdBy: userId,
      createdAt: now(),
      updatedAt: now(),
    };
    this.bills.set(bill.id, bill);
    return bill;
  }

  /** Lançamento manual de conta a receber/pagar (ex.: aluguel, imposto). */
  createBill(
    companyId: string,
    userId: string,
    input: {
      kind: BillKind;
      description: string;
      contactId?: string | null;
      category?: string;
      amountCents: number;
      dueDate: string;
      paymentMethod: PaymentMethod;
    },
  ): Result<BillView> {
    const blocked = this.creationBlock(companyId);
    if (blocked) return blocked;
    let contactName = "";
    if (input.contactId) {
      const contact = this.getContact(companyId, input.contactId);
      if (!contact) return fail("nao_encontrado", 404);
      contactName = contact.name;
    }
    if (input.amountCents <= 0) return fail("valor_invalido", 422);
    const bill = this.insertBill(companyId, userId, {
      kind: input.kind,
      description: input.description,
      contactId: input.contactId ?? null,
      contactName,
      category: input.category ?? "",
      amountCents: input.amountCents,
      dueDate: input.dueDate,
      paymentMethod: input.paymentMethod,
      originType: "manual",
      originId: null,
    });
    this.log(companyId, userId, "conta_criada", `Conta ${input.kind === "receber" ? "a receber" : "a pagar"} "${input.description}" — ${valorLog(input.amountCents)}`);
    return { ok: true, value: this.billView(bill) };
  }

  private paidOf(bill: Bill): number {
    return bill.payments.reduce((sum, p) => sum + p.amountCents, 0);
  }

  private billStatus(bill: Bill): BillStatus {
    if (this.paidOf(bill) >= bill.amountCents) return "baixada";
    if (bill.dueDate < todayStr()) return "vencida";
    if (this.paidOf(bill) > 0) return "parcial";
    return "aberta";
  }

  billView(bill: Bill): BillView {
    const paidCents = this.paidOf(bill);
    return {
      ...bill,
      payments: [...bill.payments],
      paidCents,
      remainingCents: bill.amountCents - paidCents,
      status: this.billStatus(bill),
    };
  }

  /** Conta ativa (não cancelada) da própria empresa; senão, null. */
  getBill(companyId: string, id: string): Bill | null {
    const b = this.bills.get(id);
    return b && b.companyId === companyId && !b.cancelled ? b : null;
  }

  listBills(
    companyId: string,
    opts: { kind?: BillKind; filter?: BillFilter } = {},
  ): BillView[] {
    const filter = opts.filter ?? "todas";
    return [...this.bills.values()]
      .filter((b) => b.companyId === companyId && !b.cancelled)
      .filter((b) => !opts.kind || b.kind === opts.kind)
      .map((b) => this.billView(b))
      .filter((v) => {
        if (filter === "todas") return true;
        if (filter === "abertas") return v.status === "aberta" || v.status === "parcial";
        if (filter === "vencidas") return v.status === "vencida";
        if (filter === "pendentes") return v.status !== "baixada";
        return v.status === "baixada";
      })
      .sort(
        (a, b) =>
          a.dueDate.localeCompare(b.dueDate) || a.createdAt.localeCompare(b.createdAt),
      );
  }

  /** Baixa total ou parcial: nunca maior que o restante da conta. */
  payBill(
    companyId: string,
    userId: string,
    billId: string,
    input: { amountCents: number; date?: string; paymentMethod: PaymentMethod },
  ): Result<BillView> {
    const bill = this.getBill(companyId, billId);
    if (!bill) return fail("nao_encontrado", 404);
    const remaining = bill.amountCents - this.paidOf(bill);
    if (input.amountCents <= 0 || input.amountCents > remaining) {
      return fail("valor_baixa_invalido", 422);
    }
    bill.payments.push({
      id: randomUUID(),
      amountCents: input.amountCents,
      date: input.date ?? todayStr(),
      paymentMethod: input.paymentMethod,
      userId,
      createdAt: now(),
    });
    bill.updatedAt = now();
    this.log(companyId, userId, "conta_baixa", `Baixa de ${valorLog(input.amountCents)} em "${bill.description}"`);
    return { ok: true, value: this.billView(bill) };
  }

  /** Categorias sugeridas: lista padrão + as já usadas pela empresa. */
  listCategories(companyId: string): string[] {
    const used = new Set<string>(DEFAULT_CATEGORIES);
    for (const b of this.bills.values()) {
      if (b.companyId === companyId && !b.cancelled) used.add(b.category);
    }
    for (const o of this.salesOrders.values()) {
      if (o.companyId === companyId) used.add(o.category);
    }
    for (const o of this.purchaseOrders.values()) {
      if (o.companyId === companyId) used.add(o.category);
    }
    return [...used].sort((a, b) => a.localeCompare(b));
  }

  /**
   * Fluxo de caixa do período [from, to] (padrão: mês atual).
   * Realizado = baixas com data no período. Projetado = realizado +
   * restante das contas com vencimento no período.
   */
  cashFlow(companyId: string, from?: string, to?: string): {
    from: string;
    to: string;
    entradasRealizadasCents: number;
    saidasRealizadasCents: number;
    saldoRealizadoCents: number;
    aReceberCents: number;
    aPagarCents: number;
    saldoProjetadoCents: number;
  } {
    const hoje = todayStr();
    const start = from ?? `${hoje.slice(0, 7)}-01`;
    const [ano, mes] = start.split("-").map(Number);
    const end =
      to ?? `${hoje.slice(0, 7)}-${String(new Date(ano, mes, 0).getDate()).padStart(2, "0")}`;
    let entradas = 0;
    let saidas = 0;
    let aReceber = 0;
    let aPagar = 0;
    for (const bill of this.bills.values()) {
      if (bill.companyId !== companyId || bill.cancelled) continue;
      for (const p of bill.payments) {
        if (p.date < start || p.date > end) continue;
        if (bill.kind === "receber") entradas += p.amountCents;
        else saidas += p.amountCents;
      }
      const remaining = bill.amountCents - this.paidOf(bill);
      if (remaining > 0 && bill.dueDate >= start && bill.dueDate <= end) {
        if (bill.kind === "receber") aReceber += remaining;
        else aPagar += remaining;
      }
    }
    const saldoRealizadoCents = entradas - saidas;
    return {
      from: start,
      to: end,
      entradasRealizadasCents: entradas,
      saidasRealizadasCents: saidas,
      saldoRealizadoCents,
      aReceberCents: aReceber,
      aPagarCents: aPagar,
      saldoProjetadoCents: saldoRealizadoCents + aReceber - aPagar,
    };
  }

  // ------------------------------------------------------------ planos e cobrança (Fase 3)

  /** Pedidos de venda criados no mês corrente (base do limite mensal). */
  salesOrdersThisMonth(companyId: string): number {
    const month = todayStr().slice(0, 7);
    let count = 0;
    for (const o of this.salesOrders.values()) {
      if (o.companyId === companyId && spDateStr(o.createdAt).slice(0, 7) === month) {
        count += 1;
      }
    }
    return count;
  }

  /** Uso atual da empresa, para comparar com os limites do plano. */
  billingUsage(companyId: string): {
    products: number;
    salesOrdersMonth: number;
    users: number;
  } {
    return {
      products: this.listProducts(companyId).length,
      salesOrdersMonth: this.salesOrdersThisMonth(companyId),
      users: this.listUsers(companyId).length,
    };
  }

  companyByStripeCustomerId(customerId: string): Company | null {
    if (!customerId) return null;
    for (const company of this.companies.values()) {
      if (company.stripeCustomerId === customerId) return company;
    }
    return null;
  }

  setStripeCustomerId(companyId: string, customerId: string): void {
    const company = this.companies.get(companyId);
    if (company) company.stripeCustomerId = customerId;
  }

  /** Aplica um pedaço do estado de assinatura (webhooks e checkout). */
  updateBilling(
    companyId: string,
    patch: {
      plan?: PlanId;
      subscriptionStatus?: SubscriptionStatus;
      stripeCustomerId?: string | null;
      stripeSubscriptionId?: string | null;
    },
  ): Company | null {
    const company = this.companies.get(companyId);
    if (!company) return null;
    if (patch.plan !== undefined) company.plan = patch.plan;
    if (patch.subscriptionStatus !== undefined) {
      company.subscriptionStatus = patch.subscriptionStatus;
    }
    if (patch.stripeCustomerId !== undefined) {
      company.stripeCustomerId = patch.stripeCustomerId;
    }
    if (patch.stripeSubscriptionId !== undefined) {
      company.stripeSubscriptionId = patch.stripeSubscriptionId;
    }
    return company;
  }

  /** Idempotência dos webhooks: cada evento do Stripe é aplicado 1 vez. */
  hasProcessedStripeEvent(eventId: string): boolean {
    return this.stripeEvents.has(eventId);
  }

  markStripeEventProcessed(eventId: string): void {
    this.stripeEvents.add(eventId);
  }

  // ------------------------------------------------------------ relatórios (Fase 4)

  /** Período [from, to] dos relatórios; padrão: mês corrente inteiro. */
  reportPeriod(from?: string, to?: string): { from: string; to: string } {
    const hoje = todayStr();
    const start = from ?? `${hoje.slice(0, 7)}-01`;
    const [ano, mes] = start.split("-").map(Number);
    const end =
      to ??
      `${start.slice(0, 7)}-${String(new Date(ano, mes, 0).getDate()).padStart(2, "0")}`;
    return { from: start, to: end };
  }

  /**
   * Vendas do período: pedidos ATENDIDOS com atendimento no período.
   * O total é o total dos pedidos (já com desconto); os agrupamentos por
   * produto somam os itens (subtotal, sem ratear o desconto).
   */
  reportSales(
    companyId: string,
    from?: string,
    to?: string,
  ): {
    from: string;
    to: string;
    totalCents: number;
    subtotalCents: number;
    discountCents: number;
    ordersCount: number;
    avgTicketCents: number;
    byContact: {
      contactId: string;
      contactName: string;
      ordersCount: number;
      totalCents: number;
    }[];
    byProduct: {
      productId: string;
      productName: string;
      sku: string;
      quantity: number;
      totalCents: number;
    }[];
  } {
    const period = this.reportPeriod(from, to);
    const orders = [...this.salesOrders.values()].filter(
      (o) =>
        o.companyId === companyId &&
        o.status !== "cancelado" &&
        o.attendedAt !== null &&
        spDateStr(o.attendedAt) >= period.from &&
        spDateStr(o.attendedAt) <= period.to,
    );
    const totalCents = orders.reduce((sum, o) => sum + o.totalCents, 0);
    const subtotalCents = orders.reduce((sum, o) => sum + o.subtotalCents, 0);
    const discountCents = orders.reduce((sum, o) => sum + o.discountCents, 0);
    const contactMap = new Map<
      string,
      { contactId: string; contactName: string; ordersCount: number; totalCents: number }
    >();
    const productMap = new Map<
      string,
      { productId: string; productName: string; sku: string; quantity: number; totalCents: number }
    >();
    for (const order of orders) {
      const c = contactMap.get(order.contactId) ?? {
        contactId: order.contactId,
        contactName: order.contactName,
        ordersCount: 0,
        totalCents: 0,
      };
      c.ordersCount += 1;
      c.totalCents += order.totalCents;
      contactMap.set(order.contactId, c);
      for (const item of order.items) {
        const p = productMap.get(item.productId) ?? {
          productId: item.productId,
          productName: item.productName,
          sku: item.sku,
          quantity: 0,
          totalCents: 0,
        };
        p.quantity += item.quantity;
        p.totalCents += item.quantity * item.unitValueCents;
        productMap.set(item.productId, p);
      }
    }
    return {
      from: period.from,
      to: period.to,
      totalCents,
      subtotalCents,
      discountCents,
      ordersCount: orders.length,
      avgTicketCents: orders.length ? Math.round(totalCents / orders.length) : 0,
      byContact: [...contactMap.values()].sort((a, b) => b.totalCents - a.totalCents),
      byProduct: [...productMap.values()].sort((a, b) => b.totalCents - a.totalCents),
    };
  }

  /**
   * Financeiro: situação ATUAL de todas as contas ativas da empresa,
   * agrupada por situação e por categoria (separando receber de pagar),
   * mais os totais REALIZADOS no período (baixas com data no período).
   */
  reportFinance(
    companyId: string,
    from?: string,
    to?: string,
  ): {
    from: string;
    to: string;
    receberByStatus: ReportStatusRow[];
    pagarByStatus: ReportStatusRow[];
    byCategory: {
      category: string;
      receberCount: number;
      receberAmountCents: number;
      receberPaidCents: number;
      pagarCount: number;
      pagarAmountCents: number;
      pagarPaidCents: number;
    }[];
    realized: { recebidoCents: number; pagoCents: number; saldoCents: number };
  } {
    const period = this.reportPeriod(from, to);
    const statusOrder: BillStatus[] = ["aberta", "parcial", "vencida", "baixada"];
    const emptyRows = (): ReportStatusRow[] =>
      statusOrder.map((status) => ({
        status,
        count: 0,
        amountCents: 0,
        remainingCents: 0,
      }));
    const byStatus: Record<BillKind, ReportStatusRow[]> = {
      receber: emptyRows(),
      pagar: emptyRows(),
    };
    type CatRow = {
      category: string;
      receberCount: number;
      receberAmountCents: number;
      receberPaidCents: number;
      pagarCount: number;
      pagarAmountCents: number;
      pagarPaidCents: number;
    };
    const catMap = new Map<string, CatRow>();
    let recebido = 0;
    let pago = 0;
    for (const bill of this.bills.values()) {
      if (bill.companyId !== companyId || bill.cancelled) continue;
      const view = this.billView(bill);
      const row = byStatus[bill.kind].find((r) => r.status === view.status)!;
      row.count += 1;
      row.amountCents += bill.amountCents;
      row.remainingCents += view.remainingCents;
      let cat = catMap.get(bill.category);
      if (!cat) {
        cat = {
          category: bill.category,
          receberCount: 0,
          receberAmountCents: 0,
          receberPaidCents: 0,
          pagarCount: 0,
          pagarAmountCents: 0,
          pagarPaidCents: 0,
        };
        catMap.set(bill.category, cat);
      }
      if (bill.kind === "receber") {
        cat.receberCount += 1;
        cat.receberAmountCents += bill.amountCents;
        cat.receberPaidCents += view.paidCents;
      } else {
        cat.pagarCount += 1;
        cat.pagarAmountCents += bill.amountCents;
        cat.pagarPaidCents += view.paidCents;
      }
      for (const p of bill.payments) {
        if (p.date < period.from || p.date > period.to) continue;
        if (bill.kind === "receber") recebido += p.amountCents;
        else pago += p.amountCents;
      }
    }
    return {
      from: period.from,
      to: period.to,
      receberByStatus: byStatus.receber,
      pagarByStatus: byStatus.pagar,
      byCategory: [...catMap.values()].sort((a, b) =>
        a.category.localeCompare(b.category),
      ),
      realized: {
        recebidoCents: recebido,
        pagoCents: pago,
        saldoCents: recebido - pago,
      },
    };
  }

  /**
   * Estoque: posição atual de todos os produtos (saldo e valores a custo
   * e a preço de venda) e os produtos parados — sem nenhuma saída no
   * período (com a data da última saída, se já houve alguma).
   */
  reportStock(
    companyId: string,
    from?: string,
    to?: string,
  ): {
    from: string;
    to: string;
    positions: StockPosition[];
    totals: { balance: number; costValueCents: number; priceValueCents: number };
    idle: (StockPosition & { lastExitDate: string | null })[];
  } {
    const period = this.reportPeriod(from, to);
    const positions: StockPosition[] = this.balances(companyId).map(
      ({ product, balance }) => ({
        productId: product.id,
        productName: product.name,
        sku: product.sku,
        unit: product.unit,
        balance,
        minStock: product.minStock,
        costValueCents: balance * product.costCents,
        priceValueCents: balance * product.priceCents,
      }),
    );
    const totals = positions.reduce(
      (acc, p) => ({
        balance: acc.balance + p.balance,
        costValueCents: acc.costValueCents + p.costValueCents,
        priceValueCents: acc.priceValueCents + p.priceValueCents,
      }),
      { balance: 0, costValueCents: 0, priceValueCents: 0 },
    );
    const exitsInPeriod = new Set<string>();
    const lastExit = new Map<string, string>();
    for (const m of this.movements) {
      if (m.companyId !== companyId || m.type !== "saida") continue;
      const day = spDateStr(m.createdAt);
      if (day >= period.from && day <= period.to) exitsInPeriod.add(m.productId);
      const prev = lastExit.get(m.productId);
      if (!prev || day > prev) lastExit.set(m.productId, day);
    }
    const idle = positions
      .filter((p) => !exitsInPeriod.has(p.productId))
      .map((p) => ({ ...p, lastExitDate: lastExit.get(p.productId) ?? null }));
    return { from: period.from, to: period.to, positions, totals, idle };
  }

  /**
   * DRE simplificado do período: receitas realizadas (baixas de contas a
   * receber com data no período) menos despesas realizadas (baixas de
   * contas a pagar), agrupadas pela categoria da conta.
   */
  reportDRE(
    companyId: string,
    from?: string,
    to?: string,
  ): {
    from: string;
    to: string;
    receitas: { category: string; totalCents: number }[];
    totalReceitasCents: number;
    despesas: { category: string; totalCents: number }[];
    totalDespesasCents: number;
    resultadoCents: number;
  } {
    const period = this.reportPeriod(from, to);
    const receitaMap = new Map<string, number>();
    const despesaMap = new Map<string, number>();
    for (const bill of this.bills.values()) {
      if (bill.companyId !== companyId || bill.cancelled) continue;
      const map = bill.kind === "receber" ? receitaMap : despesaMap;
      for (const p of bill.payments) {
        if (p.date < period.from || p.date > period.to) continue;
        map.set(bill.category, (map.get(bill.category) ?? 0) + p.amountCents);
      }
    }
    const toRows = (map: Map<string, number>) =>
      [...map.entries()]
        .map(([category, totalCents]) => ({ category, totalCents }))
        .sort((a, b) => b.totalCents - a.totalCents);
    const receitas = toRows(receitaMap);
    const despesas = toRows(despesaMap);
    const totalReceitasCents = receitas.reduce((s, r) => s + r.totalCents, 0);
    const totalDespesasCents = despesas.reduce((s, r) => s + r.totalCents, 0);
    return {
      from: period.from,
      to: period.to,
      receitas,
      totalReceitasCents,
      despesas,
      totalDespesasCents,
      resultadoCents: totalReceitasCents - totalDespesasCents,
    };
  }

  // ------------------------------------------------------------ dashboard

  dashboard(companyId: string): {
    vendasMesCents: number;
    vendasMesCount: number;
    aReceberAbertoCents: number;
    aPagarAbertoCents: number;
    vencidasCount: number;
    vencidasCents: number;
    produtosCount: number;
    contatosCount: number;
    alertasEstoque: { product: Product; balance: number }[];
    ultimosPedidos: SalesOrder[];
    ultimasCompras: PurchaseOrder[];
    vendasPorMes: { month: string; totalCents: number; count: number }[];
    recebidoMesCents: number;
    pagoMesCents: number;
    vencidasLista: BillView[];
    aVencerLista: BillView[];
  } {
    const month = todayStr().slice(0, 7);
    const vendas = [...this.salesOrders.values()].filter(
      (o) =>
        o.companyId === companyId &&
        o.status !== "cancelado" &&
        o.attendedAt !== null &&
        spDateStr(o.attendedAt).slice(0, 7) === month,
    );
    let aReceber = 0;
    let aPagar = 0;
    let vencidasCount = 0;
    let vencidasCents = 0;
    for (const bill of this.bills.values()) {
      if (bill.companyId !== companyId || bill.cancelled) continue;
      const view = this.billView(bill);
      if (view.status !== "baixada") {
        if (bill.kind === "receber") aReceber += view.remainingCents;
        else aPagar += view.remainingCents;
      }
      if (view.status === "vencida") {
        vencidasCount += 1;
        vencidasCents += view.remainingCents;
      }
    }
    // Gráficos do painel: vendas atendidas dos últimos 6 meses (mês de SP).
    const meses: string[] = [];
    {
      const [ano, mes] = month.split("-").map(Number);
      for (let i = 5; i >= 0; i--) {
        const d = new Date(Date.UTC(ano, mes - 1 - i, 1));
        meses.push(
          `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`,
        );
      }
    }
    const vendasPorMes = meses.map((m) => {
      const doMes = [...this.salesOrders.values()].filter(
        (o) =>
          o.companyId === companyId &&
          o.status !== "cancelado" &&
          o.attendedAt !== null &&
          spDateStr(o.attendedAt).slice(0, 7) === m,
      );
      return {
        month: m,
        totalCents: doMes.reduce((sum, o) => sum + o.totalCents, 0),
        count: doMes.length,
      };
    });
    // Recebido × pago do mês: baixas cuja data cai no mês atual.
    let recebidoMes = 0;
    let pagoMes = 0;
    // Central de avisos: vencidas e a vencer (hoje/amanhã), sem baixadas.
    const amanha = (() => {
      const [y, m, d] = todayStr().split("-").map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d) + 86400000);
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
    })();
    const vencidasLista: BillView[] = [];
    const aVencerLista: BillView[] = [];
    for (const bill of this.bills.values()) {
      if (bill.companyId !== companyId || bill.cancelled) continue;
      for (const pay of bill.payments) {
        if (pay.date.slice(0, 7) === month) {
          if (bill.kind === "receber") recebidoMes += pay.amountCents;
          else pagoMes += pay.amountCents;
        }
      }
      const view = this.billView(bill);
      if (view.status === "vencida") vencidasLista.push(view);
      else if (
        view.status !== "baixada" &&
        (bill.dueDate === todayStr() || bill.dueDate === amanha)
      ) {
        aVencerLista.push(view);
      }
    }
    vencidasLista.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    aVencerLista.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    return {
      vendasMesCents: vendas.reduce((sum, o) => sum + o.totalCents, 0),
      vendasMesCount: vendas.length,
      aReceberAbertoCents: aReceber,
      aPagarAbertoCents: aPagar,
      vencidasCount,
      vencidasCents,
      produtosCount: this.listProducts(companyId).length,
      contatosCount: this.listContacts(companyId).length,
      alertasEstoque: this.lowStockAlerts(companyId),
      ultimosPedidos: this.listSalesOrders(companyId).slice(0, 5),
      ultimasCompras: this.listPurchaseOrders(companyId).slice(0, 5),
      vendasPorMes,
      recebidoMesCents: recebidoMes,
      pagoMesCents: pagoMes,
      vencidasLista: vencidasLista.slice(0, 5),
      aVencerLista: aVencerLista.slice(0, 5),
    };
  }

  // ------------------------------------------------------------ busca global

  /** Busca única do topo: produtos, contatos, pedidos e contas (até 5 por grupo). */
  search(
    companyId: string,
    q: string,
  ): {
    products: Product[];
    contacts: Contact[];
    salesOrders: SalesOrder[];
    purchaseOrders: PurchaseOrder[];
    bills: BillView[];
  } {
    const needle = q.trim().toLowerCase();
    const vazio = {
      products: [] as Product[],
      contacts: [] as Contact[],
      salesOrders: [] as SalesOrder[],
      purchaseOrders: [] as PurchaseOrder[],
      bills: [] as BillView[],
    };
    // Busca curta só vale para número de pedido (ex.: "1" acha o pedido nº 1).
    if (needle.length < 2 && !/^\d+$/.test(needle)) return vazio;
    const bate = (texto: string) => texto.toLowerCase().includes(needle);
    return {
      products: this.listProducts(companyId, q).slice(0, 5),
      contacts: this.listContacts(companyId)
        .filter((c) => bate(c.name))
        .slice(0, 5),
      salesOrders: this.listSalesOrders(companyId)
        .filter((o) => bate(o.contactName) || String(o.number).includes(needle))
        .slice(0, 5),
      purchaseOrders: this.listPurchaseOrders(companyId)
        .filter((o) => bate(o.contactName) || String(o.number).includes(needle))
        .slice(0, 5),
      bills: this.listBills(companyId)
        .filter((b) => bate(b.description) || bate(b.contactName))
        .slice(0, 5),
    };
  }

  // ------------------------------------------------------------ persistência

  /**
   * Exporta TODO o estado interno num objeto JSON serializável, já
   * desanexado da store (mexer no snapshot não mexe nos dados vivos).
   * É o que a persistência grava no Postgres (coluna jsonb).
   */
  // ------------------------------------------------------------ atividades

  /** Registra um fato no histórico da empresa (quem fez o quê). */
  log(
    companyId: string,
    userId: string | null,
    action: string,
    detail: string,
  ): void {
    const userName = userId
      ? (this.users.get(userId)?.name ?? "")
      : "Sistema";
    this.activity.push({
      id: randomUUID(),
      companyId,
      userId,
      userName,
      action,
      detail,
      at: now(),
    });
    if (this.activity.length > 5000) {
      this.activity = this.activity.slice(-4000);
    }
  }

  listActivity(companyId: string, limit = 50): ActivityEntry[] {
    return this.activity
      .filter((a) => a.companyId === companyId)
      .slice(-limit)
      .reverse();
  }

  // ------------------------------------------------------------ senhas

  /** Cria um token de redefinição (guardado como hash) válido por 1 hora. */
  createPasswordReset(
    email: string,
  ): { token: string; user: UserRecord } | null {
    const userId = this.userIdByEmail.get(email.trim().toLowerCase());
    const user = userId ? this.users.get(userId) : undefined;
    if (!user) return null;
    const token = randomUUID() + randomUUID();
    const hash = createHash("sha256").update(token).digest("hex");
    this.passwordResets.set(hash, {
      userId: user.id,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    return { token, user };
  }

  /** Troca a senha a partir do token; derruba as sessões do usuário. */
  resetPassword(token: string, newPassword: string): Result<User> {
    const hash = createHash("sha256").update(token).digest("hex");
    const rec = this.passwordResets.get(hash);
    if (!rec || rec.expiresAt < now()) {
      if (rec) this.passwordResets.delete(hash);
      return fail("token_invalido", 400);
    }
    const user = this.users.get(rec.userId);
    if (!user) return fail("token_invalido", 400);
    user.passwordHash = hashPassword(newPassword);
    this.passwordResets.delete(hash);
    for (const [t, uid] of this.sessions) {
      if (uid === user.id) this.sessions.delete(t);
    }
    this.log(user.companyId, user.id, "senha_redefinida", "Senha trocada pelo link de recuperação");
    return { ok: true, value: publicUser(user) };
  }

  /** O dono redefine a senha de um membro da equipe (e derruba as sessões dele). */
  setUserPassword(
    companyId: string,
    targetId: string,
    newPassword: string,
  ): Result<User> {
    const user = this.users.get(targetId);
    if (!user || user.companyId !== companyId) {
      return fail("nao_encontrado", 404);
    }
    user.passwordHash = hashPassword(newPassword);
    for (const [t, uid] of this.sessions) {
      if (uid === user.id) this.sessions.delete(t);
    }
    return { ok: true, value: publicUser(user) };
  }

  // ------------------------------------------------------------ contas: edição

  /** Edita uma conta MANUAL (de pedido, não: ela nasce do atendimento). */
  updateBill(
    companyId: string,
    userId: string,
    id: string,
    input: {
      description: string;
      contactId?: string | null;
      category?: string;
      amountCents: number;
      dueDate: string;
      paymentMethod: PaymentMethod;
    },
  ): Result<BillView> {
    const bill = this.getBill(companyId, id);
    if (!bill || bill.cancelled) return fail("nao_encontrado", 404);
    if (bill.originType !== "manual") return fail("conta_de_pedido", 422);
    if (input.amountCents <= 0) return fail("valor_invalido", 422);
    if (input.amountCents < this.paidOf(bill)) {
      return fail("valor_menor_que_baixa", 422);
    }
    let contactName = "";
    if (input.contactId) {
      const contact = this.getContact(companyId, input.contactId);
      if (!contact) return fail("nao_encontrado", 404);
      contactName = contact.name;
    }
    bill.description = input.description;
    bill.contactId = input.contactId ?? null;
    bill.contactName = contactName;
    bill.category = input.category ?? "";
    bill.amountCents = input.amountCents;
    bill.dueDate = input.dueDate;
    bill.paymentMethod = input.paymentMethod;
    bill.updatedAt = now();
    this.log(companyId, userId, "conta_editada", `Conta "${bill.description}" editada`);
    return { ok: true, value: this.billView(bill) };
  }

  // ------------------------------------------------------------ backup e avisos

  /** Exporta tudo da empresa em JSON (sem hashes de senha). */
  exportCompany(companyId: string) {
    const company = this.companies.get(companyId);
    return {
      exportedAt: now(),
      company,
      users: [...this.users.values()]
        .filter((u) => u.companyId === companyId)
        .map((u) => publicUser(u)),
      products: this.listProducts(companyId),
      contacts: this.listContacts(companyId),
      movements: this.movements.filter((m) => m.companyId === companyId),
      salesOrders: this.listSalesOrders(companyId),
      purchaseOrders: this.listPurchaseOrders(companyId),
      bills: this.listBills(companyId),
      activity: this.listActivity(companyId, 200),
    };
  }

  /** Contas que pedem atenção (vencidas + vencem hoje/amanhã) para o aviso. */
  billsAttention(companyId: string): BillView[] {
    const d = this.dashboard(companyId);
    return [...d.vencidasLista, ...d.aVencerLista];
  }

  digestSentOn(companyId: string): string | null {
    return this.lastDigest.get(companyId) ?? null;
  }

  markDigestSent(companyId: string, date: string): void {
    this.lastDigest.set(companyId, date);
  }

  companiesWithOwners(): { company: Company; owner: UserRecord }[] {
    const out: { company: Company; owner: UserRecord }[] = [];
    for (const company of this.companies.values()) {
      const owner = [...this.users.values()].find(
        (u) => u.companyId === company.id && u.role === "dono",
      );
      if (owner) out.push({ company, owner });
    }
    return out;
  }

  serialize(): EngathaStateSnapshot {
    return structuredClone({
      version: 1,
      companies: [...this.companies.values()],
      users: [...this.users.values()],
      userIdByEmail: [...this.userIdByEmail.entries()],
      sessions: [...this.sessions.entries()],
      products: [...this.products.values()],
      contacts: [...this.contacts.values()],
      movements: [...this.movements],
      salesOrders: [...this.salesOrders.values()],
      purchaseOrders: [...this.purchaseOrders.values()],
      bills: [...this.bills.values()],
      orderSeq: [...this.orderSeq.entries()],
      stripeEvents: [...this.stripeEvents],
      activity: [...this.activity],
      passwordResets: [...this.passwordResets.entries()],
      lastDigest: [...this.lastDigest.entries()],
    });
  }

  /**
   * Substitui TODO o estado atual pelo do snapshot (o conteúdo anterior é
   * descartado, não mesclado). O snapshot é clonado na entrada: alterações
   * posteriores no objeto passado não afetam a store. Snapshot malformado
   * lança Error("snapshot_invalido") e a store fica como estava.
   */
  restore(snapshot: EngathaStateSnapshot): void {
    if (
      !snapshot ||
      typeof snapshot !== "object" ||
      snapshot.version !== 1
    ) {
      throw new Error("snapshot_invalido");
    }
    const fields = [
      "companies",
      "users",
      "userIdByEmail",
      "sessions",
      "products",
      "contacts",
      "movements",
      "salesOrders",
      "purchaseOrders",
      "bills",
      "orderSeq",
      "stripeEvents",
    ] as const;
    for (const field of fields) {
      if (!Array.isArray(snapshot[field])) {
        throw new Error("snapshot_invalido");
      }
    }
    const s = structuredClone(snapshot);
    this.companies = new Map(s.companies.map((c) => [c.id, c]));
    this.users = new Map(s.users.map((u) => [u.id, u]));
    this.userIdByEmail = new Map(s.userIdByEmail);
    this.sessions = new Map(s.sessions);
    this.products = new Map(s.products.map((p) => [p.id, p]));
    this.contacts = new Map(s.contacts.map((c) => [c.id, c]));
    this.movements = [...s.movements];
    this.salesOrders = new Map(s.salesOrders.map((o) => [o.id, o]));
    this.purchaseOrders = new Map(s.purchaseOrders.map((o) => [o.id, o]));
    this.bills = new Map(s.bills.map((b) => [b.id, b]));
    this.orderSeq = new Map(s.orderSeq);
    this.stripeEvents = new Set(s.stripeEvents);
    // Campos novos: snapshots antigos não os têm — nascem vazios.
    this.activity = Array.isArray(s.activity) ? [...s.activity] : [];
    this.passwordResets = new Map(
      Array.isArray(s.passwordResets) ? s.passwordResets : [],
    );
    this.lastDigest = new Map(
      Array.isArray(s.lastDigest) ? s.lastDigest : [],
    );
  }
}
