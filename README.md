# Engatha — SaaS de gestão para pequenos negócios

Sistema de gestão web no modelo ERP: cada empresa tem a sua conta isolada,
com usuários e papéis, cadastro de produtos e contatos, controle de estoque
por movimentações, pedidos de venda e de compra, financeiro com contas a
receber e a pagar, fluxo de caixa, dashboard e relatórios com exportação
CSV e DRE simplificado — e planos por assinatura (Grátis, Essencial e Pro)
com limites aplicados pelo servidor e cobrança via Stripe em modo teste.

## O que já funciona (Fases 1 a 4)

- **Contas e acesso** — cadastro de empresa (cria a empresa e o usuário
  dono), login com token de sessão, logout. Senhas guardadas com hash
  scrypt.
- **Papéis** — dono e funcionário. O dono cadastra funcionários da própria
  empresa; funcionário usa os módulos operacionais, mas não gerencia
  usuários.
- **Produtos** — CRUD com nome, SKU (único por empresa), unidade, custo,
  preço de venda e estoque mínimo. Busca por nome ou SKU.
- **Contatos** — CRUD de clientes e fornecedores (nome, tipo, e-mail,
  telefone, documento opcional).
- **Estoque** — saldo calculado das movimentações (entrada/saída manual com
  motivo), histórico por produto, saída maior que o saldo recusada pelo
  servidor e alertas de estoque baixo (saldo ≤ mínimo).
- **Isolamento entre empresas** — toda consulta é filtrada pela empresa do
  usuário logado; registro de outra empresa é tratado como inexistente.
  Essa regra é coberta por testes automatizados.
- **Pedidos de venda** — cliente, itens com preço snapshot do produto
  (editável no pedido), desconto e total calculado pelo servidor. Situações:
  aberto, atendido e cancelado. Ao atender, o estoque de todos os itens
  baixa de forma atômica (se faltar saldo de qualquer item, nada é baixado)
  e a conta a receber é gerada; a opção "já pago" faz a conta nascer
  baixada. Cancelar um pedido atendido estorna o estoque e cancela a conta
  — desde que ela ainda não tenha baixa.
- **Pedidos de compra** — fornecedor e itens com custo snapshot. Ao
  receber, o estoque entra e a conta a pagar é gerada; cancelar uma compra
  recebida estorna o estoque e cancela a conta, com as mesmas regras da
  venda.
- **Financeiro** — contas a receber e a pagar numa tela só, com filtros
  (todas, abertas, vencidas, baixadas), baixa total ou parcial (a parcial
  mantém o restante em aberto), lançamento manual de contas, categorias e
  formas de pagamento (Pix, boleto, cartão, dinheiro).
- **Fluxo de caixa** — por período: entradas e saídas realizadas, saldo
  realizado, a receber e a pagar com vencimento no período e saldo
  projetado.
- **Dashboard** — vendas do mês, a receber e a pagar em aberto, contas
  vencidas em destaque, alertas de estoque baixo e últimos pedidos, tudo
  calculado dos dados da empresa logada.
- **Planos com limites no servidor** — cada empresa tem um plano e um
  status de assinatura. Criar produto, pedido de venda ou usuário além do
  limite do plano é recusado com `402 plano_limite` (não é só esconder o
  botão). Empresa inadimplente continua lendo tudo, mas não cria registros
  novos (`402 assinatura_inadimplente`) até regularizar; assinatura
  cancelada volta ao plano Grátis. Detalhes na seção de cobrança abaixo.
- **Tela Planos** — plano atual, barras de uso (produtos, pedidos do mês e
  usuários) contra os limites, os três planos com preços de demonstração,
  botão de assinar/upgrade (Stripe Checkout) e "Gerenciar assinatura"
  (portal do cliente). Erros de limite nas telas de cadastro mostram a
  mensagem com atalho para a tela Planos.
- **Relatórios** — tela com seletor de período (padrão: mês corrente) e
  quatro blocos, todos calculados no servidor só com os dados da empresa
  logada:
  - **Vendas** — total vendido (pedidos atendidos no período), ticket
    médio, vendas por cliente e por produto (quantidade e valor).
  - **Financeiro** — contas a receber e a pagar por situação (aberta,
    parcial, vencida, baixada) e por categoria, na posição atual, mais os
    totais realizados no período (baixas com data no período).
  - **Estoque** — posição atual de cada produto (saldo, valor em estoque
    a custo e a preço de venda, com totais) e produtos parados, sem
    nenhuma saída no período.
  - **DRE simplificado** — receitas realizadas (baixas de contas a
    receber) menos despesas realizadas (baixas de contas a pagar) do
    período, agrupadas por categoria, com o resultado. É uma versão
    simplificada do demonstrativo, indicada na tela e pensada para a
    rotina da empresa — não substitui a contabilidade.
- **Exportação CSV** — cada relatório tem o seu CSV com exatamente os
  mesmos números da tela, no formato de planilha brasileira (separador
  `;`, decimais com vírgula), pronto para Excel e LibreOffice.
- **Deploy com Docker** — `Dockerfile` na raiz (Node 20, build do
  TypeScript dentro da imagem) sobe o sistema completo com a porta da
  variável `PORT`.

## Planos e cobrança (Stripe, modo teste)

Preços de demonstração, cobrados no modo teste do Stripe:

| Plano     | Preço/mês | Produtos  | Pedidos de venda/mês | Usuários |
| --------- | --------- | --------- | -------------------- | -------- |
| Grátis    | R$ 0      | 30        | 50                   | 1        |
| Essencial | R$ 49     | 500       | 500                  | 3        |
| Pro       | R$ 119    | ilimitado | ilimitado            | 10       |

Empresa nova nasce no Grátis, com a assinatura ativa. O status da
assinatura muda pelos webhooks do Stripe: `checkout.session.completed`
ativa o plano comprado, `customer.subscription.created/updated` acompanha
plano e situação (ativa, inadimplente), `invoice.payment_failed` marca a
empresa como inadimplente e `customer.subscription.deleted` devolve a
empresa ao Grátis (status cancelada). Os webhooks são idempotentes: o
mesmo evento recebido duas vezes é aplicado uma vez só.

### Variáveis de ambiente

| Variável              | Para quê                                                                 |
| --------------------- | ------------------------------------------------------------------------ |
| `STRIPE_SECRET_KEY`   | Chave secreta de teste (`sk_test_...`). Sem ela, a cobrança fica desligada. |
| `STRIPE_WEBHOOK_SECRET` | Segredo do endpoint de webhook (`whsec_...`). Com ele, a assinatura de cada evento é verificada; sem ele, os eventos são lidos como JSON (só para desenvolvimento local). |
| `STRIPE_PRICE_ESSENCIAL` | Id do preço recorrente do plano Essencial (`price_...`).               |
| `STRIPE_PRICE_PRO`    | Id do preço recorrente do plano Pro (`price_...`).                       |
| `PUBLIC_BASE_URL`     | URL pública do Engatha, usada nos retornos do checkout e do portal. Padrão: `http://localhost:3000`. |
| `PORT`                | Porta do servidor. Padrão: `3000`.                                       |

Sem `STRIPE_SECRET_KEY`, o servidor sobe normalmente com a cobrança
desligada: `GET /api/billing` responde `stripeConfigured: false`, a tela
Planos mostra "cobrança não configurada" e checkout/portal respondem
`503 cobranca_nao_configurada`. Os limites dos planos continuam valendo.

### Como criar os produtos e preços de teste no Stripe

1. Entre no painel do Stripe com o **modo teste** ligado.
2. Em **Catálogo de produtos**, crie o produto "Engatha Essencial" e, dentro
   dele, um preço recorrente mensal de **R$ 49,00**. Copie o id do preço
   (`price_...`) para `STRIPE_PRICE_ESSENCIAL`.
3. Repita para o produto "Engatha Pro", com preço recorrente mensal de
   **R$ 119,00**, e copie o id para `STRIPE_PRICE_PRO`.
4. Em **Desenvolvedores → Chaves de API**, copie a chave secreta de teste
   para `STRIPE_SECRET_KEY` (arquivo `.env` local ou variáveis do serviço
   de hospedagem — nunca no código nem no repositório).
5. Em **Desenvolvedores → Webhooks**, crie um endpoint apontando para
   `https://SEU-ENDERECO/api/billing/webhook` com os eventos
   `checkout.session.completed`, `customer.subscription.created`,
   `customer.subscription.updated`, `customer.subscription.deleted` e
   `invoice.payment_failed`. Copie o segredo de assinatura do endpoint
   para `STRIPE_WEBHOOK_SECRET`.
6. Em **Configurações → Portal do cliente**, ative o portal e permita
   trocar de plano e atualizar a forma de pagamento — é ele que abre no
   botão "Gerenciar assinatura".
7. Reinicie o servidor com as variáveis definidas e assine pela tela
   Planos usando um cartão de teste do Stripe (ex.: 4242 4242 4242 4242).

Para testar webhooks na máquina local sem endereço público, o Stripe CLI
(`stripe listen --forward-to localhost:3000/api/billing/webhook`) mostra
um `whsec_...` próprio para o `STRIPE_WEBHOOK_SECRET` do ambiente local.

## Como rodar

Pré-requisito: Node.js 20 ou mais novo.

```bash
npm install
npm run build   # compila o TypeScript para dist/
npm start       # sobe em http://localhost:3000 (ou $PORT)
```

Durante o desenvolvimento: `npm run dev` (recarrega a cada mudança).
Testes: `npm test`.

Com Docker:

```bash
docker build -t engatha .
docker run -p 3000:3000 engatha
```

As variáveis de ambiente da tabela de cobrança (seção acima) são passadas
com `-e` no `docker run` ou configuradas no serviço de hospedagem.

## Persistência em PostgreSQL (Supabase)

Por padrão, os dados vivem em memória: reiniciou o servidor, voltou do
zero — é o suficiente para desenvolvimento e para os testes. No serviço
publicado, a persistência é ligada pela variável de ambiente
`DATABASE_URL`, apontando para o PostgreSQL do Supabase:

- **Boot**: antes de ouvir, o servidor cria a tabela `engatha_state` (se
  não existir) e restaura o estado gravado nela. Se a variável estiver
  definida e a conexão falhar, o boot para com o erro no log — o
  serviço nunca sobe "fingindo" que está persistindo.
- **O que é gravado**: o estado inteiro da aplicação — empresas,
  usuários e sessões, produtos, contatos, movimentações de estoque,
  pedidos de venda e de compra, contas e baixas, categorias em uso,
  plano/assinatura de cada empresa e os eventos do Stripe já
  processados — como um snapshot JSON numa única linha da tabela
  (`id = 1`, coluna `data` em `jsonb`).
- **Quando grava**: fora do caminho da requisição. Cada mutação
  bem-sucedida (`POST`/`PUT`/`PATCH`/`DELETE` em `/api/*` com resposta
  2xx) agenda um salvamento com debounce curto; salvamentos são
  serializados (nunca dois ao mesmo tempo) e, se um pedido novo chega
  durante uma gravação, o estado é gravado de novo ao final. Falha ao
  gravar aparece no log e o serviço segue em memória. No encerramento
  (SIGTERM, o sinal de parada do Render), um salvamento final é feito
  antes de sair.
- **Conferência**: `GET /api/health` informa o modo ativo em
  `"persistence"`: `"postgres"` ou `"memory"`.

### Como ligar no Render (com o Supabase)

1. No Supabase, abra o projeto → **Project Settings → Database →
   Connection string** e copie a string do **Session pooler** (porta
   5432) — é a indicada para um servidor de pé o tempo todo, como o do
   Render.
2. No Render, abra o serviço do Engatha → **Environment** e adicione a
   variável `DATABASE_URL` com essa string.
3. Faça um novo deploy (ou reinicie o serviço). No log de boot aparece
   a linha de persistência Postgres e o `/api/health` passa a responder
   `"persistence": "postgres"`.
4. Para validar: cadastre uma empresa, force um redeploy e entre de
   novo — os dados continuam lá.

Sem `DATABASE_URL`, nada muda: memória pura, como em desenvolvimento.

## Tecnologias

- Node.js + TypeScript
- Fastify (API) e `@fastify/static` (front servido pelo mesmo servidor)
- Stripe (SDK oficial) para checkout, portal do cliente e webhooks
- PostgreSQL (driver `pg`) para a persistência opcional por snapshot,
  ligada pela variável `DATABASE_URL` — pensada para o Supabase
- Front em HTML/CSS/JavaScript puro, sem CDN, num único arquivo
- Testes com `node:test`
- Hash de senha com `scrypt` da biblioteca padrão do Node

Os dados ficam numa camada de store isolada (`src/store.ts`); a
persistência grava snapshots dessa store (seção "Persistência em
PostgreSQL" acima), sem que as rotas conheçam o banco.

## API (resumo)

Autenticação em todas as rotas: `Authorization: Bearer <token>`.

- `POST /api/auth/register` · `POST /api/auth/login` · `POST /api/auth/logout` · `GET /api/auth/me`
- `GET|POST /api/users` (cadastro de funcionário só pelo dono)
- `GET|POST /api/products` · `GET|PUT|DELETE /api/products/:id`
- `GET|POST /api/contacts` · `PUT|DELETE /api/contacts/:id`
- `GET /api/stock/balances` · `GET /api/stock/alerts` · `GET|POST /api/stock/movements`
- `GET|POST /api/sales-orders` · `GET /api/sales-orders/:id` ·
  `POST /api/sales-orders/:id/attend` · `POST /api/sales-orders/:id/cancel`
- `GET|POST /api/purchase-orders` · `GET /api/purchase-orders/:id` ·
  `POST /api/purchase-orders/:id/receive` · `POST /api/purchase-orders/:id/cancel`
- `GET|POST /api/finance/bills` (`?kind=receber|pagar&filter=todas|abertas|vencidas|baixadas`) ·
  `POST /api/finance/bills/:id/payments`
- `GET /api/finance/cashflow?from=&to=` · `GET /api/finance/categories`
- `GET /api/dashboard`
- `GET /api/reports/sales?from=&to=` · `GET /api/reports/finance?from=&to=` ·
  `GET /api/reports/stock?from=&to=` · `GET /api/reports/dre?from=&to=`
  (período opcional; padrão é o mês corrente)
- `GET /api/reports/sales.csv` · `GET /api/reports/finance.csv` ·
  `GET /api/reports/stock.csv` · `GET /api/reports/dre.csv`
  (os mesmos relatórios em CSV, com os mesmos parâmetros de período)
- `GET /api/billing` (plano, status, uso × limites e os planos) ·
  `POST /api/billing/checkout` `{ plano }` (só dono) ·
  `POST /api/billing/portal` (só dono) ·
  `POST /api/billing/webhook` (eventos do Stripe, sem login)

Valores monetários trafegam sempre em centavos. Situação da conta é
derivada: `baixada` quando as baixas cobrem o valor, `vencida` quando o
vencimento passou sem quitação, `parcial` quando há baixa menor que o
total e `aberta` quando nada foi baixado.

## Estrutura

```
src/
  auth.ts    hash de senha e tokens de sessão
  store.ts   camada de dados, sempre filtrada por empresa
  billing.ts Stripe atrás de uma interface (real ou desligado, por ambiente)
  persistence.ts snapshot do estado em PostgreSQL (Supabase), via DATABASE_URL
  server.ts  rotas da API e servidor de arquivos
public/
  index.html telas de login/cadastro e do app logado
test/
  engatha.test.ts       autenticação, papéis, isolamento e regras de estoque
  engatha-fase2.test.ts vendas, compras, financeiro, fluxo de caixa e dashboard
  engatha-fase3.test.ts planos, limites, webhooks do Stripe e inadimplência
  engatha-fase4.test.ts relatórios, DRE simplificado, CSV e isolamento
  engatha-persistencia.test.ts round-trip serialize→restore e modo memória
Dockerfile           imagem de produção (Node 20)
```

## Arquitetura

- **Multi-tenant por desenho** — toda entidade carrega o `companyId` e
  toda consulta da store filtra por ele; não existe caminho de leitura ou
  escrita sem a empresa do usuário logado. Registro de outra empresa é
  tratado como inexistente (404), sem vazar nem a existência dele.
- **Store isolada** — `src/store.ts` concentra os dados em memória,
  atrás de métodos por domínio; as rotas de `src/server.ts` não conhecem
  a implementação. A persistência (`src/persistence.ts`) usa os métodos
  `serialize()`/`restore()` da própria store para gravar e restaurar o
  snapshot em PostgreSQL — nenhuma rota precisou mudar.
- **Regras no servidor** — totais de pedido, baixas, limites de plano e
  os números dos relatórios são calculados no servidor; o front só
  apresenta e confere de novo ao salvar.
- **Cobrança atrás de interface** — `src/billing.ts` isola o Stripe: sem
  as chaves, o provedor "desligado" sobe no lugar e o restante do sistema
  funciona igual.

## Roadmap

- Emissão de notas fiscais (NF-e/NFC-e), frente de caixa (PDV), produção
  e ordens de serviço, integrações com marketplaces e e-commerces,
  logística e etiquetas, múltiplos depósitos, API pública própria e app
  mobile.
