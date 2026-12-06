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

-- Sessão do Elus do WhatsApp da CAPT ("nosso WhatsApp"), compartilhada por todos
-- os usuários. Acesso só pela Edge Function elus-whatsapp (service role).
create table if not exists public.elus_wa_sistema (
  chave text primary key,
  sessao_id text not null,
  numero text,
  status text,
  updated_at timestamptz not null default now()
);
alter table public.elus_wa_sistema enable row level security;
