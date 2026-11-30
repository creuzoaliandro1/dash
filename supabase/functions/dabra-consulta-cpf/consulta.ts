// Lógica da consulta de CPF na Dabra, separada do index.ts para poder ser testada
// fora do Deno (recebe fetch, env e banco por parâmetro).

const DEFAULT_URL = "https://app.dabradata.com/api/v1/consulta/receita-federal-pf"
const CACHE_DIAS = 30

export type Deps = {
  env: (nome: string) => string | undefined
  fetch: typeof fetch
  // id do usuário Master autenticado, ou null
  usuarioMaster: (req: Request) => Promise<string | null>
  cache: {
    ler: (cpf: string) => Promise<Record<string, any> | null>
    gravar: (linha: Record<string, unknown>) => Promise<void>
  }
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  })

function cpfValido(cpf: string): boolean {
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false
  const dv = (n: number) => {
    let soma = 0
    for (let i = 0; i < n; i++) soma += Number(cpf[i]) * (n + 1 - i)
    const r = (soma * 10) % 11
    return r === 10 ? 0 : r
  }
  return dv(9) === Number(cpf[9]) && dv(10) === Number(cpf[10])
}

const MENSAGENS: Record<number, string> = {
  400: "CPF recusado pela Dabra.",
  401: "Chave da Dabra inválida ou vencida.",
  402: "Saldo insuficiente na Dabra.",
  403: "Acesso negado pela Dabra (saldo, verificação da conta ou consulta não habilitada).",
  404: "CPF não encontrado.",
  429: "Limite de consultas da Dabra atingido. Tente novamente em instantes.",
  451: "Dados suprimidos a pedido do titular.",
  500: "Falha na consulta da Dabra. Tente novamente.",
  503: "Receita Federal ou Dabra indisponível no momento. Tente novamente.",
}
// Chave, saldo ou conta: todas as próximas consultas falhariam igual
const FATAIS = new Set([401, 402, 403])

export function criarHandler(deps: Deps) {
  return async function handler(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders })
    if (req.method !== "POST") return json({ ok: false, error: "Método não permitido" }, 405)

    try {
      const usuario = await deps.usuarioMaster(req)
      if (!usuario) return json({ ok: false, fatal: true, error: "Consulta de CPF é exclusiva de usuários Master." }, 403)

      const KEY = deps.env("DABRA_API_KEY")
      if (!KEY) return json({ ok: false, fatal: true, error: "A chave da Dabra (DABRA_API_KEY) não está cadastrada no servidor." })
      const URL_API = deps.env("DABRA_CPF_URL") ?? DEFAULT_URL

      const body = await req.json().catch(() => ({}))
      const cpf = String(body?.cpf ?? "").replace(/\D/g, "")
      if (!cpfValido(cpf)) return json({ ok: false, error: "CPF inválido." })

      // 1) Já consultado e dentro da validade? Reaproveita sem nova consulta.
      if (!body?.ignorarCache) {
        const salvo = await deps.cache.ler(cpf)
        if (salvo) return json({ ...salvo.resposta, cache: true, consultadoEm: salvo.consultado_em })
      }

      // POST: o CPF vai no corpo e não aparece em URL/log
      const res = await deps.fetch(URL_API, {
        method: "POST",
        headers: { "X-API-Key": KEY, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ cpf }),
        signal: AbortSignal.timeout(90000),
      })
      const status = res.status
      const corpo: any = await res.json().catch(() => null)
      const consultadoEm = new Date().toISOString()
      // Chave de teste devolve um exemplo fixo, não o dado do CPF
      const exemplo = res.headers.get("X-Example") === "true" || KEY.startsWith("dabra_test_") || KEY.startsWith("fd_test_")

      let resposta: Record<string, unknown>
      let naoEncontrado = false
      if (status === 200 && corpo && typeof corpo === "object" && corpo.consta !== false && !corpo.error) {
        const devolvido = String(corpo.numeroCPF ?? "").replace(/\D/g, "")
        if (!exemplo && devolvido && devolvido.padStart(11, "0") !== cpf) {
          console.error("Dabra CPF: resposta de outro CPF")
          return json({ ok: false, error: "A Dabra devolveu os dados de outro CPF; resultado descartado." })
        }
        resposta = { ok: true, status, dados: corpo }
      } else {
        const codigo = typeof corpo?.error?.code === "string" ? corpo.error.code : null
        // Log sem CPF nem corpo da resposta (dado pessoal)
        console.error(`Dabra CPF HTTP ${status} ${codigo ?? ""}`)
        // 404 sem o envelope de erro documentado = endereço errado, não CPF inexistente
        const rotaErrada = status === 404 && !corpo?.error
        naoEncontrado = corpo?.consta === false || (status === 404 && !rotaErrada)
        resposta = {
          ok: false,
          status: naoEncontrado ? 404 : status,
          codigo,
          fatal: FATAIS.has(status) || rotaErrada,
          error: rotaErrada
            ? "Endereço da consulta não encontrado na Dabra (verifique DABRA_CPF_URL)."
            : naoEncontrado
              ? MENSAGENS[404]
              : codigo === "kyc_required"
                ? "A conta na Dabra ainda precisa de verificação (KYC)."
                : MENSAGENS[status] ?? `Erro na Dabra (HTTP ${status})`,
        }
      }

      // 2) Guarda respostas definitivas para não pagar de novo. Exemplo de teste nunca é guardado.
      if (!exemplo && (resposta.ok || naoEncontrado)) {
        await deps.cache.gravar({
          cpf,
          resposta,
          consultado_por: usuario,
          consultado_em: consultadoEm,
          expira_em: new Date(Date.now() + CACHE_DIAS * 86400000).toISOString(),
        })
      }
      return json({ ...resposta, exemplo, cache: false, consultadoEm })
    } catch (err: any) {
      console.error("dabra-consulta-cpf:", err?.name)
      const timeout = err?.name === "TimeoutError" || err?.name === "AbortError"
      return json({ ok: false, error: timeout ? "A Dabra demorou para responder. Tente novamente." : "Falha de comunicação com a Dabra. Tente novamente." })
    }
  }
}
