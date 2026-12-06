-- Trava curta por cedente para a reserva do Nosso Número no Firebird
-- (CEDENTE.NN_CEFSR11 é lido e gravado por HTTP, sem transação: duas reservas
-- simultâneas do mesmo cedente poderiam pegar o mesmo sequencial).
-- Usada pelas Edge Functions firebird-nosso-numero e bb-registrar-boleto.
create table if not exists public.firebird_nn_lock (
  cod_cedente int primary key,
  ate timestamptz not null
);
alter table public.firebird_nn_lock enable row level security;
-- sem policies: só a service role (Edge Functions) acessa
