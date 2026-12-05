-- capt_boletos_bb: registro no BB também de títulos que estão só na OPEITE
-- (sem capt_boletos), e Nosso Número vindo do Firebird (CEDENTE.NN_CEFSR11).
--
-- Nosso Número (17 dígitos) = convênio (7) + COD_CEDENTE (4) + NN_CEFSR11 (6)
--   ex.: 3687748 0438 000082 -> numero_titulo_cliente '000' + '36877480438000082'

alter table public.capt_boletos_bb alter column boleto_id drop not null;
alter table public.capt_boletos_bb add column if not exists num_lancamento bigint;   -- OPEITE.NUM_LANCAMENTO
alter table public.capt_boletos_bb add column if not exists cod_cedente integer;     -- CEDENTE.COD_CEDENTE
alter table public.capt_boletos_bb add column if not exists sequencial_cedente integer; -- CEDENTE.NN_CEFSR11 usado

alter table public.capt_boletos_bb drop constraint if exists capt_boletos_bb_origem_ck;
alter table public.capt_boletos_bb add constraint capt_boletos_bb_origem_ck
  check (boleto_id is not null or num_lancamento is not null);

create index if not exists capt_boletos_bb_lanc_idx on public.capt_boletos_bb (num_lancamento);

-- Um título da OPEITE só pode estar registrado uma vez por ambiente.
create unique index if not exists capt_boletos_bb_lanc_registrado_uk
  on public.capt_boletos_bb (num_lancamento, ambiente)
  where status = 'registrado' and num_lancamento is not null;
