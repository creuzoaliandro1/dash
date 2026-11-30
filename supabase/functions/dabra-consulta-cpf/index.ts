// Edge Function: dabra-consulta-cpf
// Consulta um CPF (só o número) na Dabra — "Receita Federal - Pessoa Física".
// A chave fica APENAS no servidor (secret), nunca no front-end.
//
// Secrets:
//   DABRA_API_KEY  -> chave da Dabra. dabra_live_... (cobra) ou dabra_test_...
//                     (não cobra e devolve só um exemplo fixo)
//   DABRA_CPF_URL  -> opcional, outro endereço da consulta
//
// Deploy: supabase functions deploy dabra-consulta-cpf   (verify_jwt ligado)
// Tabela de cache (recomendada): database/capt_cpf_dabra_cache.sql
//
// Entrada:  POST { cpf, ignorarCache?: boolean }
// Saída:    { ok, status, dados, exemplo, cache, consultadoEm } ou { ok: false, error, fatal }
//
// Documentação: https://dabradata.com/docs/receita-federal/receita-federal-pf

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
    async ler(cpf) {
      const { data, error } = await db
        .from("capt_cpf_dabra_cache")
        .select("resposta, consultado_em")
        .eq("cpf", cpf)
        .gt("expira_em", new Date().toISOString())
        .maybeSingle()
      if (error) console.error("cache (leitura):", error.message)
      return data ?? null
    },
    async gravar(linha) {
      const { error } = await db.from("capt_cpf_dabra_cache").upsert(linha)
      if (error) return console.error("cache (gravação):", error.message)
      // LGPD: não guarda além da validade
      await db.from("capt_cpf_dabra_cache").delete().lt("expira_em", new Date().toISOString())
    },
  },
}))
