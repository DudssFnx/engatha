// ------------------------------------------------------------ e-mail
//
// Envio de e-mail do Engatha (recuperação de senha e avisos de vencimento).
// Provedor: Resend (https://resend.com) via API HTTP, ativado pelas variáveis
// de ambiente RESEND_API_KEY e EMAIL_FROM (ex.: "Engatha <avisos@dominio>").
// Sem as variáveis, o envio fica desligado e as telas avisam que o e-mail
// não está configurado — o restante do sistema funciona normalmente.

export interface EmailProvider {
  send(to: string, subject: string, text: string): Promise<void>;
}

class ResendProvider implements EmailProvider {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async send(to: string, subject: string, text: string): Promise<void> {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ from: this.from, to, subject, text }),
    });
    if (!res.ok) {
      throw new Error(`resend_${res.status}`);
    }
  }
}

export function emailProviderFromEnv(): EmailProvider | null {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!key || !from) return null;
  return new ResendProvider(key, from);
}
