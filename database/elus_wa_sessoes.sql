-- Sessão do WhatsApp próprio (Elus) de cada usuário logado.
-- Acesso só pela Edge Function elus-whatsapp (service role): RLS ligado, sem políticas.
create table if not exists public.elus_wa_sessoes (
  user_id uuid primary key references auth.users(id) on delete cascade,
  sessao_id text not null,
  numero text,
  status text,
  updated_at timestamptz not null default now()
);
alter table public.elus_wa_sessoes enable row level security;
