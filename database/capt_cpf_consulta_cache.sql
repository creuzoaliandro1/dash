-- Cache das consultas de CPF (Serpro), usado só pela Edge Function serpro-consulta-cpf.
-- Evita pagar duas vezes pela mesma consulta (CPF + nascimento) por 30 dias.
-- Dados pessoais (LGPD): RLS ligado SEM policies e sem grants para anon/authenticated,
-- então só a service_role acessa. Registros vencidos não são lidos e são apagados
-- na gravação seguinte.

create table if not exists public.capt_cpf_consulta_cache (
  cpf            text        not null check (cpf ~ '^\d{11}$'),
  nascimento     text        not null check (nascimento ~ '^\d{8}$'), -- DDMMAAAA
  resposta       jsonb       not null,
  consultado_por uuid,
  consultado_em  timestamptz not null default now(),
  expira_em      timestamptz not null,
  primary key (cpf, nascimento)
);

create index if not exists capt_cpf_consulta_cache_expira_idx
  on public.capt_cpf_consulta_cache (expira_em);

alter table public.capt_cpf_consulta_cache enable row level security;
revoke all on public.capt_cpf_consulta_cache from anon, authenticated;
grant all on public.capt_cpf_consulta_cache to service_role;
