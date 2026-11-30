// Edge Function: serpro-consulta-cpf
// Consulta um CPF na API "Consulta CPF" v3 do Serpro (CPF + data de nascimento).
// As credenciais ficam APENAS no servidor (secrets), nunca no front-end.
//
// Secrets (supabase secrets set ...):
//   SERPRO_CPF_CONSUMER_KEY / SERPRO_CPF_CONSUMER_SECRET
//       -> credenciais do contrato da API Consulta CPF. Se não existirem, usa
//          SERPRO_CONSUMER_KEY / SERPRO_CONSUMER_SECRET (contrato da NF-e).
//   SERPRO_CPF_BASE_URL -> opcional. Default (produção):
//          https://gateway.apiserpro.serpro.gov.br/consulta-cpf-df/v3
//          Demonstração (dados fictícios):
//          https://gateway.apiserpro.serpro.gov.br/consulta-cpf-df-trial/v3
//
// Deploy: supabase functions deploy serpro-consulta-cpf   (verify_jwt ligado)
// Tabela de cache (opcional, recomendada): database/capt_cpf_consulta_cache.sql
//
// Entrada:  POST { cpf, nascimento: "DDMMAAAA", ignorarCache?: boolean }
//           POST { acao: "testar" }  -> confere credencial/contrato sem cobrança
// Saída:    { ok, status, dados, cache, consultadoEm } ou { ok: false, error, fatal }
//
// Cobrança: 200, 206 e 404 são cobrados pelo Serpro; 400, 401, 403, 500, 502 e 504 não.
// Documentação: https://apicenter.estaleiro.serpro.gov.br/documentacao/consulta-cpf/

import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { criarHandler } from "./consulta.ts"

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
})

serve(criarHandler({
  env: (nome) => Deno.env.get(nome) || undefined,
  fetch,

  // verify_jwt aceita a anon key; por isso confirma o usuário e o perfil Master.
  async usuarioMaster(req) {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "")
    if (!token) return null
    const { data, error } = await db.auth.getUser(token)
    const email = data?.user?.email
    if (error || !email) return null
    const { data: contas, error: errConta } = await db
      .from("CONTAS")
      .select("tipo")
      .ilike("email", email.replace(/[\\%_]/g, "\\$&"))
      .limit(1)
    if (errConta) console.error("CONTAS:", errConta.message)
    return contas?.[0]?.tipo === "M" ? data.user.id : null
  },

  // Sem a tabela de cache a consulta continua funcionando (só registra no log).
  cache: {
    async ler(cpf, nascimento) {
      const { data, error } = await db
        .from("capt_cpf_consulta_cache")
        .select("resposta, consultado_em")
        .eq("cpf", cpf)
        .eq("nascimento", nascimento)
        .gt("expira_em", new Date().toISOString())
        .maybeSingle()
      if (error) console.error("cache (leitura):", error.message)
      return data ?? null
    },
    async gravar(linha) {
      const { error } = await db.from("capt_cpf_consulta_cache").upsert(linha)
      if (error) return console.error("cache (gravação):", error.message)
      // LGPD: não guarda além da validade
      await db.from("capt_cpf_consulta_cache").delete().lt("expira_em", new Date().toISOString())
    },
  },
}))
