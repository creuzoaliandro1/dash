-- Registro de boletos no Banco do Brasil (API Cobranças v2), gravado pela Edge
-- Function bb-registrar-boleto. Uma linha por tentativa de registro.
--
-- O id (bigserial) é o sequencial do Nosso Número BB:
--   numero_titulo_cliente = '000' + convênio (7 dígitos) + id (10 dígitos)
-- Por isso cada tentativa usa um número novo, mesmo se o BB recusar a anterior.
--
-- Fica separado de capt_boletos de propósito: no sandbox os números são de teste
-- e não podem sobrescrever o nosso_numero/linha_digitavel do boleto real.
--
-- Leitura: usuários autenticados (para imprimir o boleto BB).
-- Gravação: só a service_role (Edge Function).

create table if not exists public.capt_boletos_bb (
  id                     bigserial   primary key,
  boleto_id              uuid        not null references public.capt_boletos(id) on delete cascade,
  ambiente               text        not null check (ambiente in ('sandbox', 'homologacao', 'producao')),
  numero_convenio        bigint      not null,
  numero_carteira        integer,
  numero_variacao        integer,
  numero_titulo_cliente  text,                    -- Nosso Número BB (20 dígitos)
  status                 text        not null default 'pendente'
                                     check (status in ('pendente', 'registrado', 'erro', 'baixado')),
  linha_digitavel        text,
  codigo_barras          text,
  url_imagem_boleto      text,
  qrcode_url             text,
  qrcode_txid            text,
  qrcode_emv             text,
  beneficiario           jsonb,
  requisicao             jsonb,
  resposta               jsonb,
  erro                   jsonb,
  registrado_por         uuid,
  created_at             timestamptz not null default now(),
  registrado_em          timestamptz
);

create index if not exists capt_boletos_bb_boleto_idx on public.capt_boletos_bb (boleto_id);

-- Um boleto só pode estar registrado uma vez por ambiente.
create unique index if not exists capt_boletos_bb_registrado_uk
  on public.capt_boletos_bb (boleto_id, ambiente) where status = 'registrado';

create unique index if not exists capt_boletos_bb_titulo_uk
  on public.capt_boletos_bb (ambiente, numero_titulo_cliente) where numero_titulo_cliente is not null;

alter table public.capt_boletos_bb enable row level security;
revoke all on public.capt_boletos_bb from anon, authenticated;
grant select on public.capt_boletos_bb to authenticated;
grant all on public.capt_boletos_bb to service_role;
grant usage, select on sequence public.capt_boletos_bb_id_seq to service_role;

drop policy if exists capt_boletos_bb_select on public.capt_boletos_bb;
create policy capt_boletos_bb_select on public.capt_boletos_bb
  for select to authenticated using (true);
