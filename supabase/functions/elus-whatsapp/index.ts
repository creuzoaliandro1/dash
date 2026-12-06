// WhatsApp PRÓPRIO do usuário via Elus (QR embutido + envio de PDF).
// A chave do Elus fica só aqui (secret), nunca no navegador.
//
// Secrets da Edge Function:
//   ELUS_URL     URL base do Elus (ex.: https://xxxx.trycloudflare.com; provisória)
//   ELUS_WA_KEY  chave de API do Elus (cabeçalho x-api-key)
//
// POST { acao, ... } com o JWT do usuário logado:
//   conectar  → cria/reaproveita a sessão (referencia = id do usuário, modo login)
//               devolve { status, numero, paginaQr, urlBase }
//   status    → { status, numero, motivoFim } ('sem_sessao' se não houver)
//   manter    → sinal de vida (enquanto o usuário está logado no site)
//   enviar    → { telefone, pdfBase64, nome, legenda } envia o PDF pelo WhatsApp do usuário
//   encerrar  → desvincula o aparelho (logout)
import { createClient } from "npm:@supabase/supabase-js@2"

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } })

const ELUS_URL = (Deno.env.get("ELUS_URL") || "").replace(/\/$/, "")
const ELUS_KEY = Deno.env.get("ELUS_WA_KEY") || ""

const MENSAGENS: Record<number, string> = {
  400: "Dados inválidos (verifique o telefone com DDD)",
  401: "Chave do Elus inválida (avise o administrador)",
  404: "Sessão não encontrada ou o número de destino não tem WhatsApp",
  409: "Seu WhatsApp ainda não está conectado",
  413: "PDF vazio ou maior que 20 MB",
  415: "O arquivo não é PDF",
  429: "Muitos envios em pouco tempo; tente de novo em alguns segundos",
  502: "Falha ao enviar pelo WhatsApp; tente de novo em alguns segundos",
  503: "Serviço de WhatsApp desativado no Elus (avise o administrador)",
}

class ElusErro extends Error {
  constructor(public status: number, msg: string) { super(msg) }
}

async function elus(metodo: string, caminho: string, corpo?: unknown) {
  let r: Response
  try {
    r = await fetch(ELUS_URL + caminho, {
      method: metodo,
      headers: { "x-api-key": ELUS_KEY, ...(corpo ? { "content-type": "application/json" } : {}) },
      body: corpo ? JSON.stringify(corpo) : undefined,
    })
  } catch {
    throw new ElusErro(503, "Servidor do WhatsApp (Elus) fora do ar")
  }
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new ElusErro(r.status, MENSAGENS[r.status] ? `${MENSAGENS[r.status]}${j?.error ? ` (${j.error})` : ""}` : (j?.error || `Erro ${r.status} no Elus`))
  return j
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors })
  if (!ELUS_URL || !ELUS_KEY) return json({ error: "Elus não configurado (secrets ELUS_URL / ELUS_WA_KEY)" }, 500)

  const url = Deno.env.get("SUPABASE_URL")!
  const auth = req.headers.get("Authorization") || ""
  const userClient = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } })
  const { data: u } = await userClient.auth.getUser()
  const userId = u?.user?.id
  if (!userId) return json({ error: "Sessão expirada. Faça login novamente." }, 401)

  const db = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!)
  const salvar = async (sessao_id: string, status: string | null, numero: string | null) => {
    const { error } = await db.from("elus_wa_sessoes").upsert({ user_id: userId, sessao_id, status, numero, updated_at: new Date().toISOString() })
    if (error) console.error("[elus-whatsapp] falha ao salvar sessão:", error.message)
  }
  const quem = userId.slice(0, 8)
  const apagar = async (motivo: string) => {
    console.log(`[elus-whatsapp] ${quem} sessão removida: ${motivo}`)
    await db.from("elus_wa_sessoes").delete().eq("user_id", userId)
  }
  const minhaSessao = async () => {
    const { data } = await db.from("elus_wa_sessoes").select("sessao_id").eq("user_id", userId).maybeSingle()
    return data?.sessao_id as string | undefined
  }

  let body: Record<string, unknown> = {}
  try { body = await req.json() } catch { /* sem corpo */ }
  const acao = String(body.acao || "status")

  try {
    if (acao === "conectar") {
      const s = await elus("POST", "/api/wa-temp/sessoes", { referencia: userId, modo: "login" })
      console.log(`[elus-whatsapp] ${quem} conectar → ${s.status}${s.reutilizada ? " (reaproveitada)" : ""}`)
      await salvar(s.id, s.status, s.numero ?? null)
      return json({ status: s.status, numero: s.numero ?? null, paginaQr: s.paginaQr, urlBase: ELUS_URL })
    }

    const id = await minhaSessao()
    if (!id) {
      if (acao === "enviar") return json({ error: "Seu WhatsApp não está conectado. Clique no seu avatar → Conectar WhatsApp." }, 409)
      return json({ status: "sem_sessao" })
    }

    if (acao === "status") {
      try {
        const s = await elus("GET", `/api/wa-temp/sessoes/${id}`)
        console.log(`[elus-whatsapp] ${quem} status → ${s.status}${s.motivoFim ? ` (${s.motivoFim})` : ""}`)
        if (s.status === "encerrada") await apagar("encerrada: " + (s.motivoFim || "?"))
        else await salvar(id, s.status, s.numero ?? null)
        return json({ status: s.status, numero: s.numero ?? null, motivoFim: s.motivoFim ?? null })
      } catch (e) {
        if (e instanceof ElusErro && e.status === 404) { await apagar("status 404"); return json({ status: "sem_sessao" }) }
        throw e
      }
    }

    if (acao === "manter") {
      try { await elus("POST", `/api/wa-temp/sessoes/${id}/manter`) }
      catch (e) { if (e instanceof ElusErro && e.status === 404) { await apagar("manter 404"); return json({ status: "sem_sessao" }) } throw e }
      return json({ ok: true })
    }

    if (acao === "enviar") {
      let numero = String(body.telefone || "").replace(/\D/g, "")
      if (numero.length === 10 || numero.length === 11) numero = "55" + numero
      if (numero.length < 12) return json({ error: "Informe um telefone válido com DDD." }, 400)
      if (!body.pdfBase64) return json({ error: "PDF não informado" }, 400)
      try {
        await elus("POST", `/api/wa-temp/sessoes/${id}/enviar`, {
          numero,
          arquivo_base64: body.pdfBase64,
          nome: body.nome || "boleto.pdf",
          legenda: body.legenda ? String(body.legenda).slice(0, 1000) : undefined,
        })
      } catch (e) {
        // sessão sumiu (Elus reiniciou etc.): pede para conectar de novo
        if (e instanceof ElusErro && e.status === 404) {
          const s = await elus("GET", `/api/wa-temp/sessoes/${id}`).catch(() => null)
          if (!s || s.status === "encerrada") {
            await apagar("enviar: sessão encerrada")
            return json({ error: "Seu WhatsApp foi desconectado. Clique no seu avatar → Conectar WhatsApp." }, 409)
          }
        }
        throw e
      }
      console.log(`[elus-whatsapp] ${quem} PDF enviado`)
      return json({ ok: true })
    }

    if (acao === "encerrar") {
      await elus("DELETE", `/api/wa-temp/sessoes/${id}`).catch(() => {})
      await apagar("encerrar (Sair/Desconectar)")
      return json({ ok: true })
    }

    return json({ error: `Ação desconhecida: ${acao}` }, 400)
  } catch (e) {
    const status = e instanceof ElusErro ? e.status : 500
    console.error(`[elus-whatsapp] ${acao}:`, status, (e as Error).message)
    return json({ error: (e as Error).message }, status >= 400 && status < 600 ? status : 500)
  }
})
