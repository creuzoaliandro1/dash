// Lógica da consulta de CPF, separada do index.ts para poder ser testada fora
// do Deno (recebe fetch, env e banco por parâmetro).

const GATEWAY = "https://gateway.apiserpro.serpro.gov.br"
const DEFAULT_BASE_URL = `${GATEWAY}/consulta-cpf-df/v3`
const CACHE_DIAS = 30

export type Deps = {
  env: (nome: string) => string | undefined
  fetch: typeof fetch
  // id do usuário Master autenticado, ou null
  usuarioMaster: (req: Request) => Promise<string | null>
  cache: {
    ler: (cpf: string, nascimento: string) => Promise<Record<string, any> | null>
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

function nascimentoValido(n: string): boolean {
  if (!/^\d{8}$/.test(n)) return false
  const [dia, mes, ano] = [Number(n.slice(0, 2)), Number(n.slice(2, 4)), Number(n.slice(4))]
  const d = new Date(Date.UTC(ano, mes - 1, dia))
  return d.getUTCDate() === dia && d.getUTCMonth() === mes - 1 && ano >= 1900 && d.getTime() <= Date.now()
}

const MENSAGENS: Record<number, string> = {
  400: "CPF ou data de nascimento recusados pelo Serpro.",
  401: "Falha de autenticação no Serpro (Consumer Key/Secret).",
  403: "Acesso negado pelo Serpro: a credencial não tem a API Consulta CPF contratada (ou a URL está errada).",
  404: "CPF não encontrado para essa data de nascimento.",
  406: "Formato de resposta recusado pelo Serpro.",
  410: "Versão da API desativada pelo Serpro.",
  422: "Titular menor de 18 anos: dados não disponibilizados.",
  429: "Limite de requisições do Serpro atingido. Tente novamente em instantes.",
  451: "Titular menor de 16 anos: dados não disponibilizados.",
  500: "Erro interno no Serpro. Tente novamente.",
  502: "Erro de integração no Serpro. Tente novamente.",
  504: "Serpro indisponível no momento (timeout). Tente novamente.",
}
const ERROS_API: Record<string, string> = {
  CPF_INVALIDO: "CPF inválido (Serpro).",
  DATA_NASCIMENTO_INVALIDA: "Data de nascimento inválida (Serpro).",
  CPF_INEXISTENTE: "CPF inexistente na Receita Federal.",
  DATA_NASCIMENTO_DIVERGENTE: "Data de nascimento diferente da que consta na Receita Federal.",
}
// Credencial, contrato ou URL: todas as próximas consultas falhariam igual
const FATAIS = new Set([401, 403, 406, 410])

export function criarHandler(deps: Deps) {
  // Token reaproveitado entre chamadas enquanto a instância estiver viva (~1h)
  let cachedToken: { value: string; expiresAt: number } | null = null

  async function getToken(key: string, secret: string, force = false): Promise<string> {
    if (!force && cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.value
    const res = await deps.fetch(deps.env("SERPRO_TOKEN_URL") ?? `${GATEWAY}/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`${key}:${secret}`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(20000),
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      throw Object.assign(new Error(`Falha ao autenticar no Serpro (HTTP ${res.status}).`), {
        fatal: [400, 401, 403].includes(res.status),
      })
    }
    if (!data?.access_token) throw new Error("Serpro não retornou access_token")
    const ttl = Number(data.expires_in) || 3600
    cachedToken = { value: data.access_token, expiresAt: Date.now() + (ttl - 60) * 1000 }
    return data.access_token
  }

  return async function handler(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders })
    if (req.method !== "POST") return json({ ok: false, error: "Método não permitido" }, 405)

    try {
      const usuario = await deps.usuarioMaster(req)
      if (!usuario) return json({ ok: false, fatal: true, error: "Consulta de CPF é exclusiva de usuários Master." }, 403)

      // Contrato próprio do CPF tem prioridade; sem ele, usa o da NF-e.
      // Key e secret saem sempre do mesmo par.
      const proprio = !!(deps.env("SERPRO_CPF_CONSUMER_KEY") && deps.env("SERPRO_CPF_CONSUMER_SECRET"))
      const KEY = deps.env(proprio ? "SERPRO_CPF_CONSUMER_KEY" : "SERPRO_CONSUMER_KEY")
      const SECRET = deps.env(proprio ? "SERPRO_CPF_CONSUMER_SECRET" : "SERPRO_CONSUMER_SECRET")
      const BASE_URL = (deps.env("SERPRO_CPF_BASE_URL") ?? DEFAULT_BASE_URL).replace(/\/+$/, "")
      if (!KEY || !SECRET) {
        return json({ ok: false, fatal: true, error: "Credenciais do Serpro não configuradas no servidor" })
      }

      const consultar = async (cpf: string, nasc: string) => {
        const chamar = (token: string) =>
          deps.fetch(`${BASE_URL}/cpf/${cpf}/${nasc}`, {
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "X-Request-Tag": "capt-consulta-cpf" },
            signal: AbortSignal.timeout(30000),
          })
        let res = await chamar(await getToken(KEY, SECRET))
        // Token expirado/revogado antes do previsto: renova uma vez
        if (res.status === 401) {
          await res.text().catch(() => "")
          res = await chamar(await getToken(KEY, SECRET, true))
        }
        const corpo: any = await res.json().catch(() => null)
        return { status: res.status, corpo }
      }

      const body = await req.json().catch(() => ({}))

      // Teste de acesso: CPF com dígito verificador errado. O Serpro responde 400 (não
      // cobrado) quando a credencial tem a API contratada e 401/403 (não cobrados) quando não.
      if (body?.acao === "testar") {
        const { status, corpo } = await consultar("11111111112", "01011990")
        if (status === 400 && corpo?.erro) return json({ ok: true, status, demo: BASE_URL.includes("-trial") })
        return json({ ok: false, status, fatal: FATAIS.has(status), error: MENSAGENS[status] ?? `Resposta inesperada do Serpro (HTTP ${status})` })
      }

      const cpf = String(body?.cpf ?? "").replace(/\D/g, "")
      const nascimento = String(body?.nascimento ?? "").replace(/\D/g, "")
      // Barra aqui o que não precisa ir ao Serpro
      if (!cpfValido(cpf)) return json({ ok: false, error: "CPF inválido." })
      if (!nascimentoValido(nascimento)) return json({ ok: false, error: "Data de nascimento inválida (DDMMAAAA)." })

      // 1) Já consultado e dentro da validade? Reaproveita sem cobrar.
      if (!body?.ignorarCache) {
        const salvo = await deps.cache.ler(cpf, nascimento)
        if (salvo) return json({ ...salvo.resposta, cache: true, consultadoEm: salvo.consultado_em })
      }

      const { status, corpo } = await consultar(cpf, nascimento)
      const consultadoEm = new Date().toISOString()

      let resposta: Record<string, unknown>
      if ((status === 200 || status === 206) && corpo) {
        resposta = { ok: true, status, dados: corpo }
      } else {
        // Log sem CPF nem corpo da resposta (dado pessoal)
        console.error(`Serpro CPF HTTP ${status} ${corpo?.erro ?? corpo?.code ?? ""}`)
        // 404 do gateway (rota errada) não traz `erro`: é configuração, não CPF inexistente
        const rotaErrada = status === 404 && !corpo?.erro
        resposta = {
          ok: false,
          status,
          codigo: corpo?.erro ?? null,
          fatal: FATAIS.has(status) || rotaErrada,
          error: rotaErrada
            ? "Endereço da API Consulta CPF não encontrado no Serpro (verifique SERPRO_CPF_BASE_URL)."
            : ERROS_API[corpo?.erro] ?? MENSAGENS[status] ?? `Erro no Serpro (HTTP ${status})`,
        }
      }

      // 2) 200, 206 e 404 são cobrados: guarda para não pagar de novo pela mesma consulta
      if (resposta.ok || (status === 404 && corpo?.erro)) {
        await deps.cache.gravar({
          cpf,
          nascimento,
          resposta,
          consultado_por: usuario,
          consultado_em: consultadoEm,
          expira_em: new Date(Date.now() + CACHE_DIAS * 86400000).toISOString(),
        })
      }
      return json({ ...resposta, cache: false, consultadoEm })
    } catch (err: any) {
      console.error("serpro-consulta-cpf:", err?.name, err?.message)
      const timeout = err?.name === "TimeoutError" || err?.name === "AbortError"
      return json({ ok: false, fatal: !!err?.fatal, error: timeout ? "O Serpro demorou para responder. Tente novamente." : err?.message ?? String(err) })
    }
  }
}
