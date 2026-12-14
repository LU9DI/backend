# Spec — Dot no WhatsApp oficial (multi-tenant)

Data: 14/12/2026. Status: aprovada por Lucas para desenho; implementação não iniciada.

## 1. Mudança de produto

Hoje a Filtra detecta insatisfação e gera feedback. Com a API oficial do
WhatsApp, o Dot resolve a pendência na conversa, no número da própria
empresa usuária, conforme o nível de permissão que ela conceder.
Feedback vira sinal de entrada; a métrica principal passa a ser
pendência resolvida, tempo de resolução e taxa de escalação humana.

Remetente é sempre o número da empresa cliente. Lucas/Filtra não
precisam de número dedicado para esse modelo. Um número da Filtra só
seria necessário para suporte/vendas da própria Filtra ou testes.

## 2. Estado atual verificado no repo (LU9DI/saas-reputacao-ia)

- `backend/lib/whatsapp.ts`: só normalização e links `wa.me`.
- Evolution/n8n (`infra/n8n/`): caminho não oficial, instância única
  `FiltraAI-Wpp`. Risco de banimento; não usar para número de cliente
  em produção vendida.
- Nenhum Embedded Signup, webhook oficial ou template no código.
- Dot já tem base reaproveitável:
  - PIN administrativo de 6 dígitos no frontend (`/dot`), com rotas
    `/api/dot/admin/session`, `/api/dot/admin/pin` e reset.
  - Permissões por recurso/ação (`dotAccessRoutes.ts`), incluindo
    recurso `whatsapp` e ações `read`, `analyze`, `create`, `update`,
    `execute`, `external_send`. Só papéis de dono/admin da empresa
    gerenciam permissões.
  - Gateway de execução (`dotExecutionGateway.ts`) validando tenant,
    política, aprovação e executor homologado antes de ação externa.
  - Roteamento de modelo por tier (`dotModelRouting.ts`):
    deep/standard/fast via env, provedor primário configurável.
  - Provedores atuais (`groqService.ts`): Groq e Gemini, com
    failover/round-robin e reporte do modelo realmente usado.

## 3. Onboarding oficial por empresa

1. Filtra vira Tech Provider na Meta: app, revisão e permissões
   `whatsapp_business_messaging` e `whatsapp_business_management`.
2. No painel, empresa clica "Conectar WhatsApp" e completa o
   Embedded Signup com a conta Meta dela.
3. Coexistência quando o número já está no app WhatsApp Business:
   mesmo número no app e na API. Número no WhatsApp pessoal comum
   precisa migrar para Business antes. Número novo pode ser
   registrado direto na API.
4. Persistir por tenant, criptografado em repouso: `waba_id`,
   `phone_number_id`, número E.164, display name e status,
   token de acesso, escopos e data de conexão. Token nunca em log,
   frontend ou resposta de API.
5. Assinar webhooks da WABA da empresa no endpoint único da Filtra.
6. Desconexão: empresa pode revogar no painel; Filtra para de enviar
   na hora, marca conexão inativa e agenda expurgo do token.
7. Nome de exibição aprovado pela Meta antes de enviar em produção.

## 4. Níveis de permissão (aprovados)

Escolha é sempre da empresa cliente, por categoria de pendência,
com padrão conservador (nível 1) para tenant novo.

- Nível 0 — Observar: lê, classifica, resume. Não fala com cliente.
- Nível 1 — Sugerir: prepara resposta; humano aprova antes do envio.
- Nível 2 — Responder: conversa sozinho dentro da política da
  empresa. Dúvida, desculpa, coleta de dados, agendar retorno.
  Nunca promete dinheiro, prazo ou exceção fora da política.
- Nível 3 — Resolver: executa ações com tetos da empresa
  (desconto até X%, reembolso até R$ Y, reagendar, trocar, abrir
  chamado). Acima do teto, escala.
- Nível 4 — Autônomo: resolve ponta a ponta com auditoria completa
  e escalação automática fora da política.

Travas em todos os níveis:

- Permissão por categoria (ex.: atraso, defeito, cobrança,
  cancelamento), não só global. Mapear para recurso/ação existentes:
  nível 2 exige `whatsapp:external_send`; nível 3+ exige também
  `execute` no recurso da ação (finance, crm, operations).
- Mudança de nível e de teto exige papel dono/admin e confirmação
  com o PIN do Dot. PIN nunca autoriza sozinho ação financeira:
  ele confirma a configuração, o gateway valida cada execução.
- Botão de pausa imediata por empresa (kill switch) e por categoria.
- Horário de atuação configurável; fora dele, só template aprovado
  ou fila para o próximo horário.
- Log auditável imutável: mensagem recebida/enviada, decisão,
  nível vigente, teto aplicado, ação executada, escalação e motivo.

## 5. Fluxo da pendência

Estados: `detectada -> triada -> aguardando_cliente ->
aguardando_empresa -> resolvida | escalada | encerrada_sem_resolucao`.

- Entrada: avaliação negativa, mensagem inbound no WhatsApp,
  ou criação manual pela empresa.
- Janela de 24h: dentro dela, resposta livre. Fora, só template
  aprovado por categoria, com opt-in registrado do consumidor.
- Identidade: conversa vinculada a empresa + telefone do consumidor;
  nunca misturar contexto entre tenants. Webhook resolve tenant por
  `phone_number_id`, valida assinatura da Meta e é idempotente por
  `message_id`.
- Escalação obrigatória: ameaça/jurídico, dado sensível, pedido de
  humano, baixa confiança, valor acima do teto, categoria sem
  permissão, repetição de falha. Ao escalar, Dot para de responder
  até humano liberar.
- Encerramento: confirmação do cliente ou timeout configurado,
  com resumo e sentimento final alimentando o feedback.

## 6. Modelo de IA e custo

Atual: Groq com GPT-OSS 120B (via env de tier) e Gemini de apoio.
Preços lidos em dez/2026: Groq GPT-OSS 120B US$ 0,33 entrada /
US$ 0,71 saída por 1M tokens. Muse Wonder via Meta Model API:
US$ 4,00 entrada / US$ 20,00 saída por 1M, cache US$ 0,20.

Exemplo, conversa de 10k tokens de entrada e 1k de saída:
Groq ≈ US$ 0,004; Muse Wonder ≈ US$ 0,060, cerca de 15x.
Em 10 mil conversas: ≈ US$ 40 contra ≈ US$ 600, só de modelo,
fora a cobrança da Meta por conversa no WhatsApp.

Recomendação: não trocar o padrão. Manter Groq nos tiers
fast/standard e avaliar Muse Wonder só no tier deep e em casos
escalados de alto valor, atrás de flag por tenant/plano, medindo
resolução sem humano e erro de ação. Adicionar provedor `meta`
ao `groqService.ts` sem quebrar o contrato atual de
provedor/modelo realmente usado. Vantagem do Muse é qualidade
agêntica, não preço.

## 7. Cobrança e limites

- Meta cobra por conversa/template conforme categoria e país.
  Definir antes do lançamento: cliente paga direto no cartão da
  WABA dele, ou Filtra embute no plano com franquia e excedente.
- Limites por plano Filtra: conversas/mês, categorias liberadas,
  nível máximo permitido e teto financeiro por ação.
- Rate limit e fila por tenant para não estourar tier de
  mensageria da Meta nem misturar picos entre empresas.

## 8. Segurança e LGPD

- Token por tenant criptografado, rotação e revogação testadas.
- Minimização: Dot só acessa dados da empresa necessários à
  pendência; prompt sem dado de outro tenant.
- Consumidor pode pedir humano, parar mensagens (opt-out) e
  exclusão dos dados; registrar base legal e opt-in.
- Retenção configurável de conversas, com expurgo automático.
- Nunca usar número de cliente via Evolution/não oficial.

## 9. Fases

1. Fundação: app Meta/Tech Provider, Embedded Signup em sandbox,
   persistência da conexão, webhook idempotente, nível 0/1.
2. Conversa: nível 2, templates, janela 24h, escalação, auditoria.
3. Resolução: nível 3 com tetos e ações homologadas no gateway.
4. Autonomia: nível 4 por categoria, métricas e relatório de ROI.
5. Modelo deep opcional (Muse) atrás de flag, com A/B de resolução.

## 10. Critérios de aceite do MVP (fases 1-2)

- Empresa conecta número próprio sem ajuda da Filtra e vê status.
- Mensagem inbound cria pendência no tenant certo, sem vazamento
  entre empresas, com replay de webhook sem duplicar.
- Nível 1 nunca envia sem aprovação; nível 2 nunca promete
  dinheiro; pausa imediata funciona em menos de 1 minuto.
- Toda mensagem/ação aparece no log auditável com nível vigente.
- Opt-out e pedido de humano encerram a atuação do Dot na conversa.

## 11. Implementação entregue (MVP fases 1-2)

Backend: `backend/services/whatsappOfficial.ts` +
`backend/routes/whatsappOfficialRoutes.ts`, montados quando o Dot está
habilitado. Frontend: `frontend/src/app/dot/WhatsappPanel.tsx`.
PIN administrativo do Dot ganhou backend (hash scrypt, sessão 30 min).

### Envs necessárias (sem valores neste repo)

- `META_APP_ID`, `META_APP_SECRET`: app Meta da Filtra (Tech Provider).
- `META_WA_CONFIG_ID`: configuração do Embedded Signup.
- `META_WA_VERIFY_TOKEN`: token de verificação do webhook (criar e
  cadastrar igual no painel Meta).
- `WHATSAPP_TOKEN_ENCRYPTION_KEY`: mínimo 32 caracteres, guarda no
  cofre; trocar invalida tokens salvos.
- `META_GRAPH_VERSION` (opcional, padrão v21.0).
- `FILTRA_DOT_ENABLED=1` em produção para montar as rotas.

### Passos Meta para ir ao ar

1. App Meta + verificação do negócio + acesso Tech Provider.
2. Permissões `whatsapp_business_messaging` e
   `whatsapp_business_management` aprovadas em App Review.
3. Embedded Signup configurado (config_id) com coexistência.
4. Webhook: URL pública `https://<api>/api/webhook/whatsapp`,
   verify token igual ao env, assinar campo `messages`.
5. Templates por categoria aprovados para fora da janela de 24h.
6. Definir quem paga a Meta por conversa (cliente ou Filtra).

## Cotas por plano (fase 0, 14/12/2026)

Todos os planos têm todos os níveis 0-4; usuário decide o nível por
categoria. Plano diferencia mensagens/mês, cache e tokens por pendência.

| Plano | Preço | Mensagens/mês | Proativas/mês | Custo marketing máx. |
|---|---|---|---|---|
| trial | — | 200 | 10 | R$ 3,22 |
| inicial | R$ 69,90 | 500 | 25 | R$ 8,04 |
| pro | R$ 109,90 | 950 | 50 | R$ 16,09 |
| ultra | R$ 199,90 | 2.250 | 100 | R$ 32,17 |
| corporativo | R$ 499,90 | 5.000 | 200 | R$ 64,34 |
| enterprise (rei) | R$ 999,90 | 11.000 | 450 | R$ 144,77 |

Base Meta Brasil (out/2026): service/utility R$ 0,035 por mensagem
entregue, primeiras 1.000 service/mês por número grátis; marketing
R$ 0,3217. Proativa = template fora da janela de 24h, com teto mensal
separado: estourou, bloqueia só a proativa (`proactive_quota_exceeded`,
audita e escala p/ humano), resposta na janela continua. Quem paga a
Meta ainda é decisão do Lucas. Cotas ajustáveis por env
(`WA_QUOTA_<PLANO>_MESSAGES`, `WA_QUOTA_<PLANO>_PROACTIVE`,
`WA_TOKEN_BUDGET_<PLANO>`, `WA_CACHE_TTL_<PLANO>_HOURS`) sem código.
