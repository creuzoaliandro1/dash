-- Cache das consultas de CPF na Dabra, usado só pela Edge Function dabra-consulta-cpf.
-- Evita pagar duas vezes pelo mesmo CPF por 30 dias.
-- Dados pessoais (LGPD): RLS ligado SEM policies e sem grants para anon/authenticated,
-- então só a service_role acessa. Registros vencidos não são lidos e são apagados
-- na gravação seguinte.

create table if not exists public.capt_cpf_dabra_cache (
  cpf            text        primary key check (cpf ~ '^\d{11}$'),
  resposta       jsonb       not null,
  consultado_por uuid,
  consultado_em  timestamptz not null default now(),
  expira_em      timestamptz not null
);

create index if not exists capt_cpf_dabra_cache_expira_idx
  on public.capt_cpf_dabra_cache (expira_em);

alter table public.capt_cpf_dabra_cache enable row level security;
revoke all on public.capt_cpf_dabra_cache from anon, authenticated;
grant all on public.capt_cpf_dabra_cache to service_role;
