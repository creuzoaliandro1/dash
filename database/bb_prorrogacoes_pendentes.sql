-- Prorrogação na OPEITE de título já registrado no Banco do Brasil: o vencimento em
-- vigor na OPEITE (DT_VENCI_NOVO, senão DT_VENCI) ficou diferente do registrado no BB.
-- Aparece nas pendências do Master, que altera o vencimento no BB pela API
-- (bb-registrar-boleto, acao "prorrogar").
alter table public.capt_boletos_bb add column if not exists alteracoes jsonb not null default '[]'::jsonb;
alter table public.capt_boletos_bb add column if not exists prorrog_erro jsonb;

-- Vencimento registrado: o da requisição; sem ela (registro importado), o do fator de
-- vencimento do código de barras (posições 6-9; fator 1000 = 22/02/2025).
create or replace function public.bb_venc_registrado(req jsonb, codigo_barras text)
returns date language sql immutable as $$
  select coalesce(
    case when req->>'dataVencimento' ~ '^\d{2}\.\d{2}\.\d{4}$' then to_date(req->>'dataVencimento', 'DD.MM.YYYY') end,
    case when codigo_barras ~ '^\d{44}$' and substr(codigo_barras, 6, 4)::int >= 1000
      then date '2025-02-22' + (substr(codigo_barras, 6, 4)::int - 1000) end
  )
$$;

create or replace function public.bb_prorrogacoes_pendentes()
returns table (
  bb_id bigint, boleto_id uuid, num_lancamento bigint, cod_cedente int, cod_operacao int,
  numero_titulo_cliente text, ambiente text, venc_bb date, venc_opeite date,
  dt_venci date, dt_venci_novo date, valor numeric, numero_documento text,
  pagador_nome text, pagador_doc text, registrado_em timestamptz, prorrog_erro jsonb
)
language sql stable security definer set search_path = public as $$
  select bb.id, bb.boleto_id, o."NUM_LANCAMENTO"::bigint, o."COD_CEDENTE", o."COD_OPERACAO",
         bb.numero_titulo_cliente, bb.ambiente,
         public.bb_venc_registrado(bb.requisicao, bb.codigo_barras),
         coalesce(o."DT_VENCI_NOVO", o."DT_VENCI"), o."DT_VENCI", o."DT_VENCI_NOVO",
         coalesce((bb.requisicao->>'valorOriginal')::numeric, o."VR_FACE"),
         coalesce(bb.requisicao->>'numeroTituloBeneficiario', o."NUM_TITULO", cb.numero_documento),
         coalesce(bb.requisicao->'pagador'->>'nome', cb.sacado_nome),
         coalesce(bb.requisicao->'pagador'->>'numeroInscricao', cb.sacado_cic),
         bb.registrado_em, bb.prorrog_erro
  from public.capt_boletos_bb bb
  left join public.capt_boletos cb on cb.id = bb.boleto_id
  join public."OPEITE" o on o."NUM_LANCAMENTO" = coalesce(bb.num_lancamento, cb.num_lancamento)
  where bb.status = 'registrado'
    and public.bb_venc_registrado(bb.requisicao, bb.codigo_barras) is not null
    and coalesce(o."DT_VENCI_NOVO", o."DT_VENCI") is not null
    and coalesce(o."DT_VENCI_NOVO", o."DT_VENCI") <> public.bb_venc_registrado(bb.requisicao, bb.codigo_barras)
$$;

-- Só a Edge Function (service_role) consulta.
revoke all on function public.bb_prorrogacoes_pendentes() from public, anon, authenticated;
grant execute on function public.bb_prorrogacoes_pendentes() to service_role;
