// Reserva Nosso Número no padrão BB a partir do Firebird (fonte da verdade).
//
// POST { contaId, quantidade? } com o JWT do usuário logado.
// Lê CONTAS.cod_cedente, soma `quantidade` a CEDENTE.NN_CEFSR11 no Firebird
// (gravando ANTES de devolver: números reservados nunca são reaproveitados) e
// devolve { nossosNumeros: ["36877480402005447", ...], codCedente, sequenciais }.
//
// Nosso Número (17 dígitos) = convênio 3687748 (7) + COD_CEDENTE (4) + sequencial (6).
// Secrets: FIREBIRD_API_KEY, FIREBIRD_API_URL (opcional), BB_CONVENIO_PRODUCAO (opcional).
import { createClient } from "npm:@supabase/supabase-js@2"

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } })

const CONVENIO = Number(Deno.env.get("BB_CONVENIO_PRODUCAO") || 3687748)
const MAX = 2000

// deno-lint-ignore no-explicit-any
async function firebird(method: string, table: string, id: string, body?: unknown): Promise<any> {
  const key = Deno.env.get("FIREBIRD_API_KEY")
  if (!key) throw new Error("FIREBIRD_API_KEY não configurada")
  const base = (Deno.env.get("FIREBIRD_API_URL") ?? "https://dash.contacapt.com.br/api/firebird").replace(/\/+$/, "")
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 32000)
  try {
    const res = await fetch(`${base}/${encodeURIComponent(table)}/${encodeURIComponent(id)}`, {
      method,
      headers: { "X-API-Key": key, ...(body != null ? { "Content-Type": "application/json" } : {}) },
      body: body != null ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    })
    const text = await res.text()
    let data: unknown = null
    try { data = text ? JSON.parse(text) : null } catch { data = text }
    if (!res.ok) {
      // deno-lint-ignore no-explicit-any
      const d = data as any
      throw new Error(`Firebird ${method} ${table}/${id} (HTTP ${res.status}): ${d?.error ?? d?.message ?? (res.status >= 500 ? "Firebird fora do ar" : "erro")}`)
    }
    return data
  } catch (e) {
    if ((e as Error).name === "AbortError") throw new Error("Timeout ao contatar o Firebird")
    throw e
  } finally {
    clearTimeout(timer)
  }
}

const espera = (ms: number) => new Promise((r) => setTimeout(r, ms))

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors })

  const url = Deno.env.get("SUPABASE_URL")!
  const userClient = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") || "" } },
  })
  const { data: u } = await userClient.auth.getUser()
  if (!u?.user?.id) return json({ error: "Sessão expirada. Faça login novamente." }, 401)

  const db = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!)

  let body: Record<string, unknown> = {}
  try { body = await req.json() } catch { /* sem corpo */ }
  const contaId = body.contaId
  const qtd = Math.floor(Number(body.quantidade ?? 1))
  if (contaId == null || contaId === "") return json({ error: "contaId não informado" }, 400)
  if (!(qtd >= 1 && qtd <= MAX)) return json({ error: `quantidade deve ser de 1 a ${MAX}` }, 400)

  const { data: conta, error: errConta } = await db.from("CONTAS").select("id, cod_cedente").eq("id", contaId).maybeSingle()
  if (errConta) return json({ error: "CONTAS: " + errConta.message }, 500)
  if (!conta) return json({ error: "Conta não encontrada" }, 404)
  if (conta.cod_cedente == null) return json({ error: "Conta sem COD_CEDENTE: não há como gerar o Nosso Número" }, 400)
  const ced = Number(conta.cod_cedente)
  if (String(ced).length > 4) return json({ error: `COD_CEDENTE ${ced} não cabe em 4 dígitos do Nosso Número` }, 400)

  // Trava por cedente (evita duas reservas simultâneas lerem o mesmo NN_CEFSR11).
  let travado = false
  for (let i = 0; i < 40 && !travado; i++) {
    await db.from("firebird_nn_lock").delete().eq("cod_cedente", ced).lt("ate", new Date().toISOString())
    const { error } = await db.from("firebird_nn_lock").insert({ cod_cedente: ced, ate: new Date(Date.now() + 60000).toISOString() })
    if (!error) travado = true
    else await espera(500)
  }
  if (!travado) return json({ error: "Outra geração de Nosso Número deste cedente está em andamento; tente de novo em instantes." }, 409)

  try {
    const id = String(ced)
    // deno-lint-ignore no-explicit-any
    const ler = async () => { const d: any = await firebird("GET", "CEDENTE", id); return d?.row ?? d }
    const cedente = await ler()
    if (!cedente || cedente.NN_CEFSR11 === undefined) throw new Error(`CEDENTE ${id} sem o campo NN_CEFSR11 no Firebird`)
    const atual = parseInt(String(cedente.NN_CEFSR11 ?? 0), 10) || 0
    const ultimo = atual + qtd
    if (String(ultimo).length > 6) throw new Error(`Sequencial do cedente ${id} passaria de 6 dígitos (${ultimo})`)
    await firebird("PUT", "CEDENTE", id, { NN_CEFSR11: ultimo })
    const conferido = parseInt(String((await ler())?.NN_CEFSR11 ?? 0), 10) || 0
    if (conferido !== ultimo) {
      throw new Error(`Firebird CEDENTE.NN_CEFSR11 = ${conferido}, esperado ${ultimo} (cedente ${id}); outra rotina pode ter usado o sequencial`)
    }
    const sequenciais = Array.from({ length: qtd }, (_, k) => atual + 1 + k)
    const nossosNumeros = sequenciais.map((s) => String(CONVENIO).padStart(7, "0") + String(ced).padStart(4, "0") + String(s).padStart(6, "0"))
    console.log(`[firebird-nosso-numero] conta ${contaId} cedente ${ced}: ${atual + 1}..${ultimo}`)
    return json({ codCedente: ced, sequenciais, nossosNumeros })
  } catch (e) {
    console.error("[firebird-nosso-numero]", (e as Error).message)
    return json({ error: (e as Error).message }, 502)
  } finally {
    await db.from("firebird_nn_lock").delete().eq("cod_cedente", ced)
  }
})
