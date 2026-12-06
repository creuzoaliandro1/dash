-- WhatsApp (Elus): sinal de vida pelo servidor, a cada 3 minutos, de todas as
-- sessões salvas (elus_wa_sessoes + elus_wa_sistema). Assim o WhatsApp continua
-- conectado mesmo sem ninguém com o site aberto.

-- 1) Extensões e token (JÁ APLICADO no projeto, migration elus_wa_cron_extensions)
create extension if not exists pg_cron;
create extension if not exists pg_net;

create table if not exists public.elus_wa_cron (
  id int primary key default 1 check (id = 1),
  token text not null default encode(extensions.gen_random_bytes(24), 'hex')
);
alter table public.elus_wa_cron enable row level security;
insert into public.elus_wa_cron (id) values (1) on conflict do nothing;

-- 2) Agendamento (RODAR no SQL Editor do Supabase)
-- Authorization usa a chave pública (anon, a mesma do site) só para passar o
-- verify_jwt; quem autoriza a ação é o x-cron-token, que só o banco conhece.
select cron.schedule(
  'elus-wa-manter',
  '*/3 * * * *',
  $$
  select net.http_post(
    url := 'https://nkqiurrgrylrwvreybzh.supabase.co/functions/v1/elus-whatsapp',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5rcWl1cnJncnlscnd2cmV5YnpoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzA1NTk5MjcsImV4cCI6MjA4NjEzNTkyN30.wEGTili1KNa3ZUY6FtdgCbgpwhO5nJ33C2hIur0J_UQ',
      'x-cron-token', (select token from public.elus_wa_cron where id = 1)
    ),
    body := '{"acao":"manter-todas"}'::jsonb
  )
  $$
);

-- Conferir: select jobname, schedule from cron.job;
-- Resultado das chamadas: select status_code, content from net._http_response order by created desc limit 5;
-- Remover: select cron.unschedule('elus-wa-manter');
