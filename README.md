# Ofertia Backend

Backend independente em Next.js com Firebase Authentication (validação de ID tokens) e Firebase Realtime Database.

## Preparação

1. Instale Node.js 20.9 ou superior e as dependências com `npm install`.
2. No Firebase Console, habilite Authentication e crie um Realtime Database.
3. Gere uma chave de conta de serviço em **Configurações do projeto → Contas de serviço**.
4. Copie as informações para `.env`. Preserve os `\n` da chave privada como estão no exemplo.
5. Inicie com `npm run dev`.

O `.env` é local e ignorado pelo Git. Use `.env.example` como referência; não compartilhe a chave privada.

## Consulta de frete

`POST /api/shipping/product` consulta frete por produto e CEP para visitantes. A resposta é paginada por ofertas de venda ativas; o frontend percorre as páginas. A API usa uma conta do Melhor Envio, com token somente no backend. O CEP de origem é o do vendedor de cada oferta. `POST /api/shipping/quote` continua autenticado para o checkout, e `POST /api/orders` refaz a cotação antes de criar o pedido. Se valor ou serviço mudarem, retorna `409` com as opções atuais para nova confirmação.

Configure `MELHORENVIO_SANDBOX=true` (ou `1`) para Sandbox; `false` (ou `0`) usa produção. Defina `MELHORENVIO_CLIENT_ID`, `MELHORENVIO_CLIENT_SECRET`, `MELHORENVIO_REDIRECT_URI` e `MELHORENVIO_USER_AGENT` somente no backend. A callback cadastrada no aplicativo deve ser **exatamente** o valor de `MELHORENVIO_REDIRECT_URI`. Depois de entrar como administrador no backend, abra `/api/shipping/oauth/start` no mesmo navegador para autorizar a conta; `/api/shipping/oauth/callback` troca o código por tokens e os guarda em `integrations/melhorEnvio/{sandbox|production}` no Realtime Database. Se usar o backend hospedado, configure as mesmas variáveis no ambiente de hospedagem: o `.env` local não é enviado à Vercel. O token manual `MELHORENVIO_API_TOKEN` permanece como alternativa. `MELHORENVIO_QUOTE_CACHE_TTL_SECONDS` controla o cache compartilhado; `SHIPPING_PUBLIC_RATE_LIMIT_PER_MINUTE` e `MELHORENVIO_PROVIDER_BUDGET_PER_MINUTE` limitam o uso. Execute `npm test` para os testes unitários da API.

**Operação do token:** o fluxo OAuth inicial obtém e guarda access e refresh tokens. O backend renova o token quando faltar menos de cinco minutos para expirar; uma trava compartilhada no Realtime Database evita renovações paralelas entre instâncias. A documentação do Melhor Envio informa validade de 30 dias para access token e 45 dias para refresh token. Se a autorização for revogada ou o refresh token vencer antes da renovação, abra novamente `/api/shipping/oauth/start`. Sem token válido, a cotação retorna erro de configuração/autenticação. Não registre tokens no Git nem no frontend.

## Rotas iniciais

- `GET /api/health` — verifica o servidor e a conexão com o Realtime Database.
- `GET /api/auth/me` — valida o ID token enviado em `Authorization: Bearer <token>` e retorna o UID/e-mail.
- `POST /api/auth/profile` — cria o perfil inicial de comprador ou atualiza dados da conta.
- `POST /api/media` — salva uma imagem Base64 em `media/banners` ou `media/products` no Realtime Database. Requer administrador.
- `GET/POST /api/products` e `GET/PUT/DELETE /api/products/:id` — catálogo público e gerenciamento administrativo.
- `GET/POST /api/orders` — pedidos do usuário autenticado; administradores consultam todos com `?all=true`.
- `GET/POST /api/negotiations` — ofertas e negociações autenticadas.
- `GET /api/notifications` e `PATCH/DELETE /api/notifications/:id` — notificações da conta autenticada.
- `GET /api/banners` — banners publicados na vitrine.
- `/api/admin/summary`, `/api/admin/settings` e `/api/users` — dados administrativos, protegidos por papel de administrador.

O middleware permite chamadas do Flutter Web em `localhost`/`127.0.0.1` e da origem fixa definida em `FRONTEND_ORIGIN`.

## Pedidos e pagamento

Um pedido nasce `pending`, reserva a oferta e o estoque por 40 minutos e segue para `paid`, `shipped` e `delivered`, ou `cancelled`.

- `POST /api/orders` — cria o pedido; `GET ?sales=true` lista as vendas do usuário.
- `GET/PATCH /api/orders/:id` — consulta e ações `cancel`, `ship` e `deliver`.
- `POST /api/orders/:id/payment` — inicia o pagamento, ou conclui a simulação com `{"simulate":"approved"}` / `{"simulate":"declined"}`.
- `POST /api/payments/webhook` — avisos assinados da Stripe.

Modos: com `STRIPE_SECRET_KEY`, Stripe real; sem ela, simulação no desenvolvimento. Em produção a simulação só funciona com `PAYMENTS_MOCK=true`: **ninguém é cobrado nesse modo**.

Para ligar a Stripe: preencha `STRIPE_SECRET_KEY`, crie um webhook para `https://SEU-BACKEND/api/payments/webhook` com os eventos `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` e `checkout.session.expired`, e preencha `STRIPE_WEBHOOK_SECRET`. Pix e boleto precisam estar habilitados na sua conta Stripe. Comece com uma chave `sk_test_`.

O vendedor recebe o valor do produto menos a taxa da plataforma e, no frete grátis, menos o custo do frete. O valor é liberado após o prazo de repasse. Os saques são pagos por Pix manualmente e confirmados em `/admin/withdrawals`.

## Estrutura do Realtime Database

- `products/{id}`: nome, categoria, descrição, preço, preço anterior, estoque, status, destaque, ID da imagem e datas.
- `media/products/{id}` e `media/banners/{id}`: conteúdo Base64, tipo MIME, autor e data.
- `users/{uid}`: e-mail, papel (`buyer`, `vendor` ou `admin`), notificações e datas.
- `orders/{id}` e `negotiations/{id}`: registros associados ao UID autenticado.
- `settings`: configuração geral, pagamentos e notificações da plataforma.

O Flutter não acessa o banco diretamente; todas as leituras e gravações passam pela API. Aplique [database.rules.json](./database.rules.json) nas regras do Realtime Database para bloquear acesso direto dos clientes. O Admin SDK do servidor usa a conta de serviço e não é limitado pelas regras do cliente.

Para habilitar administração, crie uma conta pelo app e, no Realtime Database, defina `users/{uid}/role` como `admin`. Novas contas recebem automaticamente o papel `buyer`; o aplicativo nunca concede papel administrativo no cadastro.

Exemplo do corpo de `POST /api/media`:

```json
{
  "collection": "banners",
  "dataUrl": "data:image/png;base64,iVBORw0KGgo..."
}
```

O endpoint aceita JPEG, PNG, WebP e GIF, com limite padrão de 8 MB por imagem (ajustável em `MEDIA_MAX_SIZE_MB`). O cliente Flutter deve autenticar com Firebase Authentication e enviar o ID token obtido após o login como Bearer token.
"# backend-ofertia" 
"# backend-ofertia" 
"# backend-ofertia" 
