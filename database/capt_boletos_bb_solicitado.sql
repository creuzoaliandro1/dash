-- Solicitação de registro no Banco do Brasil feita por usuário (não Master).
-- A linha fica 'solicitado' em capt_boletos_bb (bola Registro amarela) até um Master
-- confirmar na tela de pendências; aí vira 'registrado' (verde).
alter table public.capt_boletos_bb drop constraint if exists capt_boletos_bb_status_check;
alter table public.capt_boletos_bb add constraint capt_boletos_bb_status_check
  check (status = any (array['pendente','solicitado','registrado','erro','baixado']));

alter table public.capt_boletos_bb add column if not exists solicitado_por uuid;
alter table public.capt_boletos_bb add column if not exists solicitado_em timestamptz;

-- Uma solicitação em aberto por título.
create unique index if not exists capt_boletos_bb_solicitado_bol_uk
  on public.capt_boletos_bb (boleto_id) where status = 'solicitado' and boleto_id is not null;
create unique index if not exists capt_boletos_bb_solicitado_lanc_uk
  on public.capt_boletos_bb (num_lancamento) where status = 'solicitado' and boleto_id is null;

-- Realtime: a tela de Boletos e o alerta de pendências do cabeçalho se atualizam sozinhos.
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'capt_boletos_bb') then
    alter publication supabase_realtime add table public.capt_boletos_bb;
  end if;
end $$;
