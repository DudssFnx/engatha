// Engatha — cobrança (Fase 3): planos pagos via Stripe em modo teste.
//
// O Stripe fica atrás da interface BillingProvider, com duas
// implementações:
//
// - StripeBillingProvider: usa o SDK oficial a partir das variáveis de
//   ambiente STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
//   STRIPE_PRICE_ESSENCIAL e STRIPE_PRICE_PRO. Nenhuma chave fica no
//   código — sem a secret key, esta implementação nem é construída.
// - FakeBillingProvider: cobrança desligada. O servidor sobe normalmente,
//   GET /api/billing informa stripeConfigured=false e as tentativas de
//   checkout/portal falham com 503 cobranca_nao_configurada (a tela de
//   planos mostra "cobrança não configurada"). Nos webhooks, o fake aceita
//   o evento como JSON puro, sem assinatura — é assim que os testes
//   simulam o Stripe. Em produção, sem secret key não há cobrança: nunca
//   usar o fake para receber eventos reais.
//
// Webhooks são idempotentes: quem chama (a rota) confere o id do evento
// na store antes de aplicar e marca como processado depois.

import Stripe from "stripe";
import { EngathaStore, Company, PlanId, isPlanId } from "./store.js";

/** Forma mínima de um evento do Stripe que o handler consome. */
export interface StripeEventLike {
  id: string;
  type: string;
  data: { object: Record<string, unknown> };
}

export class BillingError extends Error {
  constructor(public code: string) {
    super(code);
    this.name = "BillingError";
  }
}

export interface CheckoutRequest {
  companyId: string;
  companyName: string;
  email: string;
  plan: "essencial" | "pro";
  stripeCustomerId: string | null;
  successUrl: string;
  cancelUrl: string;
}

export interface BillingProvider {
  /** true quando há secret key do Stripe configurada. */
  readonly configured: boolean;
  /** Cria a sessão do Checkout e devolve a URL e o cliente (cria se faltar). */
  createCheckoutSession(
    req: CheckoutRequest,
  ): Promise<{ url: string; customerId: string }>;
  /** Cria a sessão do Billing Portal para o cliente gerenciar a assinatura. */
  createPortalSession(req: {
    stripeCustomerId: string;
    returnUrl: string;
  }): Promise<{ url: string }>;
  /**
   * Valida e interpreta o corpo cru do webhook. Com segredo de webhook
   * configurado, exige a assinatura válida; sem segredo (ou no fake),
   * interpreta o corpo como JSON.
   */
  constructEvent(
    payload: string,
    signature: string | undefined,
  ): StripeEventLike;
  /** Mapeia um price id do Stripe para o plano (assinaturas vindas de webhook). */
  planForPrice(priceId: string | null | undefined): PlanId | null;
}

export interface BillingConfig {
  secretKey?: string;
  webhookSecret?: string;
  priceEssencial?: string;
  pricePro?: string;
}

function parseEventJson(payload: string): StripeEventLike {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new BillingError("evento_invalido");
  }
  const ev = parsed as Partial<StripeEventLike>;
  if (
    !ev ||
    typeof ev.id !== "string" ||
    typeof ev.type !== "string" ||
    !ev.data ||
    typeof ev.data !== "object" ||
    !(ev.data as { object?: unknown }).object
  ) {
    throw new BillingError("evento_invalido");
  }
  return ev as StripeEventLike;
}

// ------------------------------------------------------------ fake (desligado)

class FakeBillingProvider implements BillingProvider {
  readonly configured = false;

  async createCheckoutSession(): Promise<{ url: string; customerId: string }> {
    throw new BillingError("cobranca_nao_configurada");
  }

  async createPortalSession(): Promise<{ url: string }> {
    throw new BillingError("cobranca_nao_configurada");
  }

  constructEvent(payload: string): StripeEventLike {
    return parseEventJson(payload);
  }

  planForPrice(): PlanId | null {
    return null;
  }
}

// ------------------------------------------------------------ Stripe real

class StripeBillingProvider implements BillingProvider {
  readonly configured = true;
  private stripe: Stripe;

  constructor(private config: BillingConfig) {
    this.stripe = new Stripe(config.secretKey!);
  }

  async createCheckoutSession(
    req: CheckoutRequest,
  ): Promise<{ url: string; customerId: string }> {
    const price =
      req.plan === "essencial"
        ? this.config.priceEssencial
        : this.config.pricePro;
    if (!price) throw new BillingError("preco_nao_configurado");

    let customerId = req.stripeCustomerId;
    if (!customerId) {
      const customer = await this.stripe.customers.create({
        email: req.email,
        name: req.companyName,
        metadata: { companyId: req.companyId },
      });
      customerId = customer.id;
    }

    const session = await this.stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      line_items: [{ price, quantity: 1 }],
      success_url: req.successUrl,
      cancel_url: req.cancelUrl,
      client_reference_id: req.companyId,
      metadata: { companyId: req.companyId, plan: req.plan },
      subscription_data: {
        metadata: { companyId: req.companyId, plan: req.plan },
      },
    });
    if (!session.url) throw new BillingError("checkout_sem_url");
    return { url: session.url, customerId };
  }

  async createPortalSession(req: {
    stripeCustomerId: string;
    returnUrl: string;
  }): Promise<{ url: string }> {
    const session = await this.stripe.billingPortal.sessions.create({
      customer: req.stripeCustomerId,
      return_url: req.returnUrl,
    });
    return { url: session.url };
  }

  constructEvent(
    payload: string,
    signature: string | undefined,
  ): StripeEventLike {
    if (this.config.webhookSecret) {
      if (!signature) throw new BillingError("assinatura_invalida");
      try {
        const event = this.stripe.webhooks.constructEvent(
          payload,
          signature,
          this.config.webhookSecret,
        );
        return event as unknown as StripeEventLike;
      } catch {
        throw new BillingError("assinatura_invalida");
      }
    }
    return parseEventJson(payload);
  }

  planForPrice(priceId: string | null | undefined): PlanId | null {
    if (!priceId) return null;
    if (priceId === this.config.priceEssencial) return "essencial";
    if (priceId === this.config.pricePro) return "pro";
    return null;
  }
}

/** Sem STRIPE_SECRET_KEY no ambiente, a cobrança fica desligada (fake). */
export function createBillingProvider(
  env: NodeJS.ProcessEnv = process.env,
): BillingProvider {
  const config: BillingConfig = {
    secretKey: env.STRIPE_SECRET_KEY || undefined,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET || undefined,
    priceEssencial: env.STRIPE_PRICE_ESSENCIAL || undefined,
    pricePro: env.STRIPE_PRICE_PRO || undefined,
  };
  if (!config.secretKey) return new FakeBillingProvider();
  return new StripeBillingProvider(config);
}

// ------------------------------------------------------------ eventos (webhook)

type Obj = Record<string, unknown>;

function objMetadata(obj: Obj): Obj {
  const meta = obj.metadata;
  return meta && typeof meta === "object" ? (meta as Obj) : {};
}

/** Empresa do evento: metadata.companyId primeiro; senão, pelo customer. */
function resolveCompany(store: EngathaStore, obj: Obj): Company | null {
  const meta = objMetadata(obj);
  if (typeof meta.companyId === "string") {
    const byMeta = store.companyById(meta.companyId);
    if (byMeta) return byMeta;
  }
  if (typeof obj.customer === "string") {
    return store.companyByStripeCustomerId(obj.customer);
  }
  return null;
}

/** Plano do evento: metadata.plan primeiro; senão, pelo price da assinatura. */
function resolvePlan(
  provider: BillingProvider,
  obj: Obj,
): PlanId | null {
  const meta = objMetadata(obj);
  if (isPlanId(meta.plan)) return meta.plan;
  const items = obj.items as { data?: Array<{ price?: { id?: unknown } }> } | undefined;
  const priceId = items?.data?.[0]?.price?.id;
  return provider.planForPrice(typeof priceId === "string" ? priceId : null);
}

/**
 * Aplica um evento do Stripe na empresa certa. Evento de empresa
 * desconhecida ou de tipo não tratado é ignorado ({ handled: false })
 * sem erro — o webhook responde 200 do mesmo jeito.
 */
export function handleStripeEvent(
  store: EngathaStore,
  provider: BillingProvider,
  event: StripeEventLike,
): { handled: boolean } {
  const obj = (event.data?.object ?? {}) as Obj;

  switch (event.type) {
    case "checkout.session.completed": {
      const company =
        resolveCompany(store, obj) ??
        (typeof obj.client_reference_id === "string"
          ? store.companyById(obj.client_reference_id)
          : null);
      if (!company) return { handled: false };
      const plan = isPlanId(objMetadata(obj).plan)
        ? (objMetadata(obj).plan as PlanId)
        : null;
      store.updateBilling(company.id, {
        subscriptionStatus: "ativa",
        ...(plan ? { plan } : {}),
        ...(typeof obj.customer === "string"
          ? { stripeCustomerId: obj.customer }
          : {}),
        ...(typeof obj.subscription === "string"
          ? { stripeSubscriptionId: obj.subscription }
          : {}),
      });
      return { handled: true };
    }

    case "customer.subscription.created":
    case "customer.subscription.updated": {
      const company = resolveCompany(store, obj);
      if (!company) return { handled: false };
      const patch: Parameters<EngathaStore["updateBilling"]>[1] = {};
      if (typeof obj.id === "string") patch.stripeSubscriptionId = obj.id;
      if (typeof obj.customer === "string") {
        patch.stripeCustomerId = obj.customer;
      }
      const plan = resolvePlan(provider, obj);
      const status = typeof obj.status === "string" ? obj.status : "";
      if (status === "canceled") {
        patch.plan = "gratis";
        patch.subscriptionStatus = "cancelada";
      } else {
        if (plan) patch.plan = plan;
        if (status === "active" || status === "trialing") {
          patch.subscriptionStatus = "ativa";
        } else if (
          status === "past_due" ||
          status === "unpaid" ||
          status === "incomplete"
        ) {
          patch.subscriptionStatus = "inadimplente";
        }
      }
      store.updateBilling(company.id, patch);
      return { handled: true };
    }

    case "customer.subscription.deleted": {
      const company = resolveCompany(store, obj);
      if (!company) return { handled: false };
      store.updateBilling(company.id, {
        plan: "gratis",
        subscriptionStatus: "cancelada",
        stripeSubscriptionId: null,
      });
      return { handled: true };
    }

    case "invoice.payment_failed": {
      const company =
        typeof obj.customer === "string"
          ? store.companyByStripeCustomerId(obj.customer)
          : resolveCompany(store, obj);
      if (!company) return { handled: false };
      store.updateBilling(company.id, { subscriptionStatus: "inadimplente" });
      return { handled: true };
    }

    default:
      return { handled: false };
  }
}
