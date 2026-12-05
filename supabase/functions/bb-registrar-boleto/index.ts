// Edge Function: bb-registrar-boleto
// Registra boletos de capt_boletos no Banco do Brasil (API Cobranças v2, POST /boletos).
// As credenciais ficam APENAS no servidor (secrets), nunca no front-end.
//
// Secrets (supabase secrets set ...):
//   BB_AMBIENTE       -> "sandbox" (padrão), "homologacao" ou "producao"
//   BB_CERT_PEM       -> certificado digital A1 da empresa (PEM), para mTLS em produção
//   BB_KEY_PEM        -> chave privada do certificado (PEM, sem senha)
//   BB_API_URL / BB_OAUTH_URL -> opcionais, para trocar os endereços do ambiente
//   BB_CLIENT_ID      -> client_id da aplicação no Portal Developers BB
//   BB_CLIENT_SECRET  -> client_secret da aplicação
//   BB_APP_KEY        -> developer_application_key (vai na query gw-dev-app-key)
//   BB_CONVENIO       -> número do convênio de cobrança
//   BB_CARTEIRA       -> número da carteira (ex.: 17)
//   BB_VARIACAO       -> variação da carteira (ex.: 35)
//
// Tabela: database/capt_boletos_bb.sql (rodar antes do deploy)
// Deploy: supabase functions deploy bb-registrar-boleto   (verify_jwt ligado)
//
// Entrada:  POST { boletoIds: string[] }   (ids de capt_boletos, até 50 por chamada)
// Saída:    { ok, ambiente, resultados: [{ boletoId, ok, jaRegistrado?, nossoNumero?,
//             linhaDigitavel?, erro? }] }  ou  { ok: false, error }

import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { montarRequisicao, validarBoleto, type Convenio } from "./payload.ts"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } })

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!
const db = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
})

const AMBIENTES: Record<string, { api: string; oauth: string }> = {
  sandbox: { api: "https://api.sandbox.bb.com.br/cobrancas/v2", oauth: "https://oauth.sandbox.bb.com.br/oauth/token" },
  homologacao: { api: "https://api.hm.bb.com.br/cobrancas/v2", oauth: "https://oauth.hm.bb.com.br/oauth/token" },
  producao: { api: "https://api.bb.com.br/cobrancas/v2", oauth: "https://oauth.bb.com.br/oauth/token" },
}
const MAX_POR_CHAMADA = 50

const env = (nome: string) => {
  const v = Deno.env.get(nome)
  if (!v) throw new Error(`Secret ${nome} não configurado na Edge Function`)
  return v
}

// Certificado digital do cliente (mTLS), exigido pelo BB em produção.
// Secrets BB_CERT_PEM e BB_KEY_PEM (conteúdo PEM; "\n" literal é aceito).
// Sem eles, as chamadas saem sem certificado.
const pem = (nome: string) => (Deno.env.get(nome) || "").replace(/\\n/g, "\n").trim()
// deno-lint-ignore no-explicit-any
let httpClient: any
let httpClientPronto = false
function clienteMtls() {
  if (httpClientPronto) return httpClient
  const cert = pem("BB_CERT_PEM"), key = pem("BB_KEY_PEM")
  if (cert || key) {
    if (!cert || !key) throw new Error("Configure os dois secrets do certificado: BB_CERT_PEM e BB_KEY_PEM")
    // deno-lint-ignore no-explicit-any
    const criar = (Deno as any).createHttpClient
    if (typeof criar !== "function") throw new Error("Este runtime não permite certificado de cliente (Deno.createHttpClient indisponível)")
    httpClient = criar({ cert, key })
  }
  httpClientPronto = true
  return httpClient
}
const fetchBB = (url: string, init: RequestInit) => {
  const client = clienteMtls()
  // deno-lint-ignore no-explicit-any
  return fetch(url, client ? ({ ...init, client } as any) : init)
}

// Token OAuth2 (client_credentials), reaproveitado enquanto válido nesta instância.
let tokenCache: { token: string; expira: number } | null = null
async function obterToken(oauthUrl: string): Promise<string> {
  if (tokenCache && tokenCache.expira > Date.now() + 30_000) return tokenCache.token
  const basic = btoa(`${env("BB_CLIENT_ID")}:${env("BB_CLIENT_SECRET")}`)
  const res = await fetchBB(oauthUrl, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      scope: "cobrancas.boletos-requisicao cobrancas.boletos-info",
    }).toString(),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data.access_token) {
    throw new Error(`Falha ao obter token do BB (${res.status}): ${data.error_description || data.error || "sem detalhe"}`)
  }
  tokenCache = { token: data.access_token, expira: Date.now() + (Number(data.expires_in) || 600) * 1000 }
  return tokenCache.token
}

// deno-lint-ignore no-explicit-any
const mensagemErroBB = (data: any, status: number) => {
  const erros = data?.erros || data?.errors
  if (Array.isArray(erros) && erros.length) {
    return erros.map((e) => [e.mensagem || e.message, e.providencia].filter(Boolean).join(" — ")).join("; ")
  }
  return data?.message || data?.error_description || data?.error || `HTTP ${status}`
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders })
  if (req.method !== "POST") return json({ ok: false, error: "Método não permitido" }, 405)

  try {
    // Usuário logado (verify_jwt aceita a anon key, então confere o token aqui).
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "")
    const { data: userData } = jwt ? await db.auth.getUser(jwt) : { data: null }
    const userId = userData?.user?.id
    if (!userId) return json({ ok: false, error: "Usuário não autenticado" }, 401)

    // Somente usuário Master (CONTAS.tipo = 'M') registra boletos no BB.
    const email = userData?.user?.email || ""
    const { data: contas, error: errConta } = await db
      .from("CONTAS")
      .select("tipo")
      .ilike("email", email.replace(/[\\%_]/g, "\\$&"))
      .limit(1)
    if (errConta) console.error("[bb-registrar-boleto] CONTAS:", errConta.message)
    if (contas?.[0]?.tipo !== "M") {
      return json({ ok: false, error: "Somente usuários Master podem registrar boletos no Banco do Brasil" }, 403)
    }

    const ambiente = (Deno.env.get("BB_AMBIENTE") || "sandbox").toLowerCase()
    const base = AMBIENTES[ambiente]
    if (!base) throw new Error(`BB_AMBIENTE "${ambiente}" não suportado (use sandbox, homologacao ou producao)`)
    // Endereços podem ser trocados por secret (ex.: host mTLS indicado pelo BB).
    const urls = {
      api: (Deno.env.get("BB_API_URL") || base.api).replace(/\/$/, ""),
      oauth: Deno.env.get("BB_OAUTH_URL") || base.oauth,
    }

    const conv: Convenio = {
      numeroConvenio: Number(env("BB_CONVENIO")),
      numeroCarteira: Number(env("BB_CARTEIRA")),
      numeroVariacaoCarteira: Number(env("BB_VARIACAO")),
    }
    const appKey = env("BB_APP_KEY")

    const body = await req.json().catch(() => ({}))
    const ids: string[] = [...new Set((body?.boletoIds ?? []).map(String).filter(Boolean))]
    if (!ids.length) return json({ ok: false, error: "Informe boletoIds" }, 400)
    if (ids.length > MAX_POR_CHAMADA) return json({ ok: false, error: `Máximo de ${MAX_POR_CHAMADA} boletos por chamada` }, 400)

    // Lê os boletos com o token do usuário (respeita a RLS de capt_boletos).
    const dbUser = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: `Bearer ${jwt}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const { data: boletos, error: errBol } = await dbUser.from("capt_boletos").select("*").in("id", ids)
    if (errBol) throw new Error("capt_boletos: " + errBol.message)
    const porId = new Map((boletos ?? []).map((b) => [String(b.id), b]))

    const { data: jaReg } = await db
      .from("capt_boletos_bb")
      .select("boleto_id, numero_titulo_cliente, linha_digitavel")
      .eq("ambiente", ambiente).eq("status", "registrado").in("boleto_id", ids)
    const registrados = new Map((jaReg ?? []).map((r) => [String(r.boleto_id), r]))

    const token = await obterToken(urls.oauth)
    const resultados = []

    for (const id of ids) {
      const b = porId.get(id)
      if (!b) { resultados.push({ boletoId: id, ok: false, erro: "Boleto não encontrado" }); continue }

      const ja = registrados.get(id)
      if (ja) {
        resultados.push({ boletoId: id, ok: true, jaRegistrado: true, nossoNumero: ja.numero_titulo_cliente, linhaDigitavel: ja.linha_digitavel })
        continue
      }

      const problemas = validarBoleto(b)
      if (problemas.length) { resultados.push({ boletoId: id, ok: false, erro: problemas.join("; ") }); continue }

      // Reserva o sequencial do Nosso Número (id da linha).
      const { data: linha, error: errIns } = await db.from("capt_boletos_bb").insert({
        boleto_id: id, ambiente, numero_convenio: conv.numeroConvenio,
        numero_carteira: conv.numeroCarteira, numero_variacao: conv.numeroVariacaoCarteira,
        registrado_por: userId,
      }).select("id").single()
      if (errIns || !linha) { resultados.push({ boletoId: id, ok: false, erro: "capt_boletos_bb: " + (errIns?.message || "falha") }); continue }

      const requisicao = montarRequisicao(b, conv, linha.id)
      try {
        const res = await fetchBB(`${urls.api}/boletos?gw-dev-app-key=${encodeURIComponent(appKey)}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify(requisicao),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          const erro = mensagemErroBB(data, res.status)
          console.error("[bb-registrar-boleto] BB recusou", id, res.status, erro)
          await db.from("capt_boletos_bb").update({
            status: "erro", numero_titulo_cliente: requisicao.numeroTituloCliente, requisicao, erro: { status: res.status, ...data },
          }).eq("id", linha.id)
          resultados.push({ boletoId: id, ok: false, erro })
          continue
        }
        await db.from("capt_boletos_bb").update({
          status: "registrado",
          numero_titulo_cliente: data.numero || requisicao.numeroTituloCliente,
          linha_digitavel: data.linhaDigitavel ?? null,
          codigo_barras: data.codigoBarraNumerico ?? null,
          url_imagem_boleto: data.urlImagemBoleto ?? null,
          qrcode_url: data.qrCode?.url ?? null,
          qrcode_txid: data.qrCode?.txId ?? null,
          qrcode_emv: data.qrCode?.emv ?? null,
          beneficiario: data.beneficiario ?? null,
          requisicao, resposta: data,
          registrado_em: new Date().toISOString(),
        }).eq("id", linha.id)
        resultados.push({
          boletoId: id, ok: true, nossoNumero: data.numero || requisicao.numeroTituloCliente,
          linhaDigitavel: data.linhaDigitavel, observacao: data.observacao || undefined,
        })
      } catch (e) {
        const erro = (e as Error).message
        await db.from("capt_boletos_bb").update({ status: "erro", requisicao, erro: { mensagem: erro } }).eq("id", linha.id)
        resultados.push({ boletoId: id, ok: false, erro })
      }
    }

    return json({ ok: true, ambiente, resultados })
  } catch (err) {
    console.error("[bb-registrar-boleto]", (err as Error).message)
    return json({ ok: false, error: (err as Error).message }, 500)
  }
})
