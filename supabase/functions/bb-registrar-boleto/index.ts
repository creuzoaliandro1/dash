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
//   BB_AGENCIA / BB_CONTA -> opcionais, agência e conta do beneficiário (sem dígito) para a
//                        consulta GET /boletos; padrão 3515 / 7790
//   BB_PAGADOR_TESTE  -> opcional, só fora de produção: "CPF ou CNPJ;Nome" de teste do
//                        Portal Developers BB, que substitui o pagador real.
//                        Pagadores aceitos na homologação do BB:
//                          CNPJ 74910037000193 TECIDOS FARIA DUARTE
//                          CNPJ 98959112000179 LIVRARIA CUNHA DA CUNHA
//                          CNPJ 92862701000158 DOCERIA BARBOSA DE ALMEIDA
//                          CNPJ 94491202000127 DEPOSITO ALVES BRAGA
//                          CNPJ 97257206000133 PAPELARIA FILARDES GARRIDO
//                          CPF  96050176876 VALERIO DE AGUIAR ZORZATO
//                          CPF  88398158808 JOAO DA COSTA ANTUNES
//                          CPF  71943984190 VALERIO ALVES BARROS
//                          CPF  97965940132 JOAO DA COSTA ANTUNES
//                          CPF  75069056123 JOAO DA COSTA ANTUNES
//                          CNPJ alfanumérico CNPJJOAO180280 LIVRARIA CUNHA FERNANDES
//                          CNPJ alfanumérico MHWXJ9YFDPJ217 CINE PESSOA AMORIM
//                          CNPJ alfanumérico X6JSIZ13MI0V80 ACOUGUE LEITE MANASSES
//                        Ex.: BB_PAGADOR_TESTE = 74910037000193;TECIDOS FARIA DUARTE
//
// Tabela: database/capt_boletos_bb.sql (rodar antes do deploy)
// Deploy: supabase functions deploy bb-registrar-boleto   (verify_jwt ligado)
//
// Entrada:  POST { boletoIds: string[] }   (uuid de capt_boletos ou "ope_<NUM_LANCAMENTO>"
//           para título só na OPEITE; até 50 por chamada)
//
// Nosso Número: convênio (7) + COD_CEDENTE (4) + CEDENTE.NN_CEFSR11 (6). Boleto
// importado já tem o NN reservado no Firebird (firebird-nosso-numero): reaproveita o
// sequencial; senão incrementa no Firebird aqui (secrets FIREBIRD_API_KEY/URL).
// Saída:    { ok, ambiente, resultados: [{ boletoId, ok, jaRegistrado?, nossoNumero?,
//             linhaDigitavel?, erro? }] }  ou  { ok: false, error }
//
// Consulta: POST { acao: "listar", situacao?, vencimentoInicio?, ... } lista os boletos do
// convênio direto no BB (GET /boletos), com o estado atual de cada um (ver listarBoletosBB).

import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { montarRequisicao, numeroTituloCliente, validarBoleto, type Convenio } from "./payload.ts"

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

// ------------------------------------------------------------- Firebird (API ContaCapt)
// Mesma API usada pela firebird-proxy (secrets FIREBIRD_API_KEY / FIREBIRD_API_URL).
// deno-lint-ignore no-explicit-any
async function firebird(method: string, table: string, id: string, body?: unknown): Promise<any> {
  const key = Deno.env.get("FIREBIRD_API_KEY")
  if (!key) throw new Error("FIREBIRD_API_KEY não configurada: sem ela não há como gerar o Nosso Número")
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

// Próximo sequencial do Nosso Número do cedente: lê CEDENTE.NN_CEFSR11 no Firebird,
// soma 1 e grava de volta ANTES de usar (o número fica consumido mesmo se o BB recusar,
// nunca é reaproveitado). Confere a gravação relendo o registro.
async function proximoSequencialCedente(codCedente: number): Promise<number> {
  // Mesma trava por cedente da firebird-nosso-numero (importação de boletos).
  let travado = false
  for (let i = 0; i < 40 && !travado; i++) {
    await db.from("firebird_nn_lock").delete().eq("cod_cedente", codCedente).lt("ate", new Date().toISOString())
    const { error } = await db.from("firebird_nn_lock").insert({ cod_cedente: codCedente, ate: new Date(Date.now() + 60000).toISOString() })
    if (!error) travado = true
    else await new Promise((r) => setTimeout(r, 500))
  }
  if (!travado) throw new Error("Outra geração de Nosso Número deste cedente está em andamento; tente de novo em instantes")
  try { return await reservarSequencial(codCedente) }
  finally { await db.from("firebird_nn_lock").delete().eq("cod_cedente", codCedente) }
}

async function reservarSequencial(codCedente: number): Promise<number> {
  const id = String(codCedente)
  // deno-lint-ignore no-explicit-any
  const ler = async () => { const d: any = await firebird("GET", "CEDENTE", id); return d?.row ?? d }
  const cedente = await ler()
  if (!cedente || cedente.NN_CEFSR11 === undefined) throw new Error(`CEDENTE ${id} sem o campo NN_CEFSR11 no Firebird`)
  const atual = parseInt(String(cedente.NN_CEFSR11 ?? 0), 10) || 0
  const proximo = atual + 1
  await firebird("PUT", "CEDENTE", id, { NN_CEFSR11: proximo })
  const conferido = await ler()
  if ((parseInt(String(conferido?.NN_CEFSR11 ?? 0), 10) || 0) < proximo) {
    throw new Error(`Firebird não gravou CEDENTE.NN_CEFSR11 = ${proximo} (cedente ${id})`)
  }
  return proximo
}

// deno-lint-ignore no-explicit-any
const mensagemErroBB = (data: any, status: number) => {
  const erros = data?.erros || data?.errors
  if (Array.isArray(erros) && erros.length) {
    return erros.map((e) => [e.mensagem || e.message, e.providencia].filter(Boolean).join(" — ")).join("; ")
  }
  return data?.message || data?.error_description || data?.error || `HTTP ${status}`
}

// ------------------------------------------------------------- Listagem (GET /boletos)
// Entrada: { acao: "listar", situacao?: "A" | "B" | "todos", vencimentoInicio?, vencimentoFim?,
//            registroInicio?, registroFim? }   (datas "aaaa-mm-dd")
//   A = em ser (em aberto)  ·  B = baixados / liquidados / protestados
// Agência e conta do beneficiário: secrets BB_AGENCIA / BB_CONTA (sem dígito),
// padrão 3515 / 7790 (convênio 3687748).
// Saída: { ok, ambiente, total, truncado, boletos: [...] } — cada boleto vem do BB e é
// enriquecido com o registro local (capt_boletos_bb), o pagador e o cedente.
const MAX_PAGINAS = 40 // 300 boletos por página no BB
const dataBB = (iso?: string) => {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[3]}.${m[2]}.${m[1]}` : ""
}
const dataIso = (bb?: string) => {
  const m = String(bb || "").match(/^(\d{2})\.(\d{2})\.(\d{4})/)
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null
}

// deno-lint-ignore no-explicit-any
async function listarBoletosBB(urls: { api: string; oauth: string }, ambiente: string, body: any) {
  const appKey = env("BB_APP_KEY")
  const agencia = (Deno.env.get("BB_AGENCIA") || "3515").replace(/\D/g, "")
  const conta = (Deno.env.get("BB_CONTA") || "7790").replace(/\D/g, "")
  const carteira = Deno.env.get("BB_CARTEIRA") || ""
  const variacao = Deno.env.get("BB_VARIACAO") || ""
  const sit = String(body?.situacao || "todos").toUpperCase()
  const situacoes = sit === "A" || sit === "B" ? [sit] : ["A", "B"]

  const token = await obterToken(urls.oauth)
  // deno-lint-ignore no-explicit-any
  const boletos: any[] = []
  let truncado = false

  for (const situacao of situacoes) {
    let indice = 0
    for (let pagina = 0; ; pagina++) {
      if (pagina >= MAX_PAGINAS) { truncado = true; break }
      const qs = new URLSearchParams({
        "gw-dev-app-key": appKey,
        indicadorSituacao: situacao,
        agenciaBeneficiario: agencia,
        contaBeneficiario: conta,
      })
      if (carteira) qs.set("carteiraConvenio", carteira)
      if (variacao) qs.set("variacaoCarteiraConvenio", variacao)
      const filtros: [string, string][] = [
        ["dataInicioVencimento", dataBB(body?.vencimentoInicio)],
        ["dataFimVencimento", dataBB(body?.vencimentoFim)],
        ["dataInicioRegistro", dataBB(body?.registroInicio)],
        ["dataFimRegistro", dataBB(body?.registroFim)],
      ]
      for (const [k, v] of filtros) if (v) qs.set(k, v)
      if (indice) qs.set("indice", String(indice))

      const res = await fetchBB(`${urls.api}/boletos?${qs}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      })
      const data = await res.json().catch(() => ({}))
      // 404 = nenhum boleto para o filtro
      if (res.status === 404) break
      if (!res.ok) throw new Error(`BB recusou a consulta (${situacao === "A" ? "em ser" : "baixados"}): ${mensagemErroBB(data, res.status)}`)
      for (const b of data.boletos ?? []) boletos.push({ ...b, indicadorSituacao: situacao })
      if (String(data.indicadorContinuidade || "N").toUpperCase() !== "S" || !data.proximoIndice) break
      indice = Number(data.proximoIndice)
    }
  }

  // Enriquecimento com o que foi registrado pelo sistema (capt_boletos_bb).
  const numeros = [...new Set(boletos.map((b) => String(b.numeroBoletoBB || "")).filter(Boolean))]
  // deno-lint-ignore no-explicit-any
  const locais = new Map<string, any>()
  for (let i = 0; i < numeros.length; i += 200) {
    const { data } = await db.from("capt_boletos_bb")
      .select("numero_titulo_cliente, boleto_id, num_lancamento, cod_cedente, status, registrado_em, linha_digitavel, pagador_nome:requisicao->pagador->>nome, pagador_doc:requisicao->pagador->>numeroInscricao, seu_numero:requisicao->>numeroTituloBeneficiario")
      .eq("ambiente", ambiente).in("numero_titulo_cliente", numeros.slice(i, i + 200))
    for (const r of data ?? []) locais.set(String(r.numero_titulo_cliente), r)
  }
  const boletoIds = [...new Set([...locais.values()].map((r) => r.boleto_id).filter(Boolean))]
  // deno-lint-ignore no-explicit-any
  const captPorId = new Map<string, any>()
  for (let i = 0; i < boletoIds.length; i += 200) {
    const { data } = await db.from("capt_boletos")
      .select("id, sacado_nome, sacado_cic, numero_documento")
      .in("id", boletoIds.slice(i, i + 200))
    for (const r of data ?? []) captPorId.set(String(r.id), r)
  }
  // Cedente a partir do Nosso Número (convênio 7 + COD_CEDENTE 4 + sequencial 6).
  const cedDe = (nn: string, local?: { cod_cedente?: number }) => {
    if (local?.cod_cedente != null) return Number(local.cod_cedente)
    const d = nn.replace(/\D/g, "")
    return d.length === 17 ? Number(d.slice(7, 11)) : null
  }
  const cedentes = [...new Set(boletos.map((b) => cedDe(String(b.numeroBoletoBB || ""), locais.get(String(b.numeroBoletoBB)))).filter((v): v is number => v != null))]
  const { data: contasCed } = cedentes.length
    ? await db.from("CONTAS").select("cod_cedente, nome_correntista").in("cod_cedente", cedentes)
    : { data: [] }
  const nomeCed = new Map((contasCed ?? []).map((c) => [Number(c.cod_cedente), c.nome_correntista]))

  const lista = boletos.map((b) => {
    const nn = String(b.numeroBoletoBB || "")
    const local = locais.get(nn)
    const capt = local?.boleto_id ? captPorId.get(String(local.boleto_id)) : null
    const ced = cedDe(nn, local)
    return {
      nossoNumero: nn,
      indicadorSituacao: b.indicadorSituacao,
      estado: b.estadoTituloCobranca ?? null,
      codigoEstado: b.codigoEstadoTituloCobranca ?? null,
      dataRegistro: dataIso(b.dataRegistro),
      dataVencimento: dataIso(b.dataVencimento),
      dataMovimento: dataIso(b.dataMovimento),
      dataCredito: dataIso(b.dataCreditoLiquidacao),
      valorOriginal: b.valorOriginal ?? null,
      valorAtual: b.valorAtual ?? null,
      valorPago: b.valorPago ?? null,
      carteira: b.carteiraConvenio ?? null,
      variacao: b.variacaoCarteiraConvenio ?? null,
      contrato: b.contrato ?? null,
      // Registro local (se o boleto foi registrado pelo sistema)
      noSistema: !!local,
      boletoId: local?.boleto_id ?? null,
      numLancamento: local?.num_lancamento ?? null,
      seuNumero: capt?.numero_documento ?? local?.seu_numero ?? null,
      pagadorNome: capt?.sacado_nome ?? local?.pagador_nome ?? null,
      pagadorDoc: capt?.sacado_cic ?? local?.pagador_doc ?? null,
      linhaDigitavel: local?.linha_digitavel ?? null,
      codCedente: ced,
      cedenteNome: ced != null ? nomeCed.get(ced) ?? null : null,
    }
  })
  lista.sort((a, b) => String(b.dataRegistro || "").localeCompare(String(a.dataRegistro || "")) || b.nossoNumero.localeCompare(a.nossoNumero))

  return { ok: true, ambiente, agencia, conta, total: lista.length, truncado, boletos: lista }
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

    const body = await req.json().catch(() => ({}))

    // Consulta (GET /boletos): lista os boletos do convênio direto no BB, com o estado atual.
    if (body?.acao === "listar") {
      return json(await listarBoletosBB(urls, ambiente, body))
    }

    const conv: Convenio = {
      numeroConvenio: Number(env("BB_CONVENIO")),
      numeroCarteira: Number(env("BB_CARTEIRA")),
      numeroVariacaoCarteira: Number(env("BB_VARIACAO")),
    }
    const appKey = env("BB_APP_KEY")

    const ids: string[] = [...new Set((body?.boletoIds ?? []).map(String).filter(Boolean))]
    if (!ids.length) return json({ ok: false, error: "Informe boletoIds" }, 400)
    if (ids.length > MAX_POR_CHAMADA) return json({ ok: false, error: `Máximo de ${MAX_POR_CHAMADA} boletos por chamada` }, 400)

    // Dois tipos de id: uuid de capt_boletos, ou "ope_<NUM_LANCAMENTO>" para título
    // que está só na OPEITE (sem capt_boletos).
    const lancDeId = (id: string) => { const m = id.match(/^ope_(\d+)$/); return m ? Number(m[1]) : null }
    const idsCapt = ids.filter((id) => lancDeId(id) == null)
    const lancsOpe = ids.map(lancDeId).filter((n): n is number => n != null)

    // Título normalizado (campos de capt_boletos) + cedente + lançamento.
    // deno-lint-ignore no-explicit-any
    type Titulo = { dados: Record<string, any>; codCedente: number | null; numLancamento: number | null; boletoId: string | null }
    const titulos = new Map<string, Titulo>()

    if (idsCapt.length) {
      // Lê os boletos com o token do usuário (respeita a RLS de capt_boletos).
      const dbUser = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_ANON_KEY")!, {
        global: { headers: { Authorization: `Bearer ${jwt}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      })
      const { data: boletos, error: errBol } = await dbUser.from("capt_boletos").select("*").in("id", idsCapt)
      if (errBol) throw new Error("capt_boletos: " + errBol.message)
      const contaIds = [...new Set((boletos ?? []).map((b) => b.conta_id).filter((v) => v != null))]
      const { data: contasCed } = contaIds.length
        ? await db.from("CONTAS").select("id, cod_cedente").in("id", contaIds)
        : { data: [] }
      const cedPorConta = new Map((contasCed ?? []).map((c) => [String(c.id), c.cod_cedente]))
      for (const b of boletos ?? []) {
        const ced = cedPorConta.get(String(b.conta_id))
        titulos.set(String(b.id), {
          dados: b,
          codCedente: ced != null ? Number(ced) : null,
          numLancamento: b.num_lancamento != null ? Number(b.num_lancamento) : null,
          boletoId: String(b.id),
        })
      }
    }

    if (lancsOpe.length) {
      const { data: opes, error: errOpe } = await db.from("OPEITE").select("*").in("NUM_LANCAMENTO", lancsOpe)
      if (errOpe) throw new Error("OPEITE: " + errOpe.message)
      const codSacados = [...new Set((opes ?? []).map((o) => o.COD_SACADO).filter((v) => v != null))]
      const { data: sacados } = codSacados.length
        ? await db.from("SACADO").select("*").in("COD_SACADO", codSacados)
        : { data: [] }
      const sacPorCod = new Map((sacados ?? []).map((s) => [String(s.COD_SACADO), s]))
      for (const o of opes ?? []) {
        const s = sacPorCod.get(String(o.COD_SACADO)) || {}
        titulos.set(`ope_${o.NUM_LANCAMENTO}`, {
          dados: {
            valor: o.VR_FACE,
            data_vencimento: o.DT_VENCI_NOVO || o.DT_VENCI,
            data_emissao: o.DT_LANCA,
            numero_documento: o.NUM_TITULO || String(o.NUM_LANCAMENTO),
            sacado_cic: s.CIC,
            sacado_nome: s.NOME_CORRENTISTA,
            sacado_endereco: s.ENDERECO,
            sacado_bairro: s.BAIRRO,
            sacado_cidade: s.CIDADE,
            sacado_uf: s.UF,
            sacado_cep: s.CEP,
            avalista_cic: o.CIC_AVALISTA,
            avalista_nome: o.NOME_AVALISTA,
          },
          codCedente: o.COD_CEDENTE != null ? Number(o.COD_CEDENTE) : null,
          numLancamento: Number(o.NUM_LANCAMENTO),
          boletoId: null,
        })
      }
    }

    // Já registrados neste ambiente (pelo boleto ou pelo lançamento da OPEITE).
    const { data: jaRegBol } = idsCapt.length
      ? await db.from("capt_boletos_bb").select("boleto_id, num_lancamento, numero_titulo_cliente, linha_digitavel")
        .eq("ambiente", ambiente).eq("status", "registrado").in("boleto_id", idsCapt)
      : { data: [] }
    const lancsTodos = [...new Set([...titulos.values()].map((t) => t.numLancamento).filter((n): n is number => n != null))]
    const { data: jaRegLanc } = lancsTodos.length
      ? await db.from("capt_boletos_bb").select("boleto_id, num_lancamento, numero_titulo_cliente, linha_digitavel")
        .eq("ambiente", ambiente).eq("status", "registrado").in("num_lancamento", lancsTodos)
      : { data: [] }
    const regPorBoleto = new Map((jaRegBol ?? []).map((r) => [String(r.boleto_id), r]))
    const regPorLanc = new Map((jaRegLanc ?? []).map((r) => [String(r.num_lancamento), r]))

    const token = await obterToken(urls.oauth)
    const resultados = []

    for (const id of ids) {
      const t = titulos.get(id)
      if (!t) { resultados.push({ boletoId: id, ok: false, erro: "Título não encontrado em capt_boletos nem na OPEITE" }); continue }

      const ja = (t.boletoId && regPorBoleto.get(t.boletoId)) || (t.numLancamento != null && regPorLanc.get(String(t.numLancamento)))
      if (ja) {
        resultados.push({ boletoId: id, ok: true, jaRegistrado: true, nossoNumero: ja.numero_titulo_cliente, linhaDigitavel: ja.linha_digitavel })
        continue
      }

      const problemas = validarBoleto(t.dados)
      if (t.codCedente == null) problemas.push("sem COD_CEDENTE (conta do boleto sem cedente)")
      if (problemas.length) { resultados.push({ boletoId: id, ok: false, erro: problemas.join("; ") }); continue }

      // Nosso Número: o boleto importado já nasce com o NN do padrão BB (17 dígitos,
      // reservado no Firebird pela firebird-nosso-numero): reaproveita o sequencial.
      // Sem ele (título só na OPEITE ou boleto antigo), reserva agora no Firebird.
      let nossoNumero: string, sequencial: number
      try {
        const nnAtual = String(t.dados.nosso_numero ?? "").replace(/\D/g, "")
        if (nnAtual.length === 17 && nnAtual.startsWith("3687748") && Number(nnAtual.slice(7, 11)) === t.codCedente) {
          sequencial = Number(nnAtual.slice(11))
        } else {
          sequencial = await proximoSequencialCedente(t.codCedente!)
        }
        nossoNumero = numeroTituloCliente(conv.numeroConvenio, t.codCedente!, sequencial)
      } catch (e) {
        const erro = (e as Error).message
        console.error("[bb-registrar-boleto] Nosso Número", id, erro)
        resultados.push({ boletoId: id, ok: false, erro: "Nosso Número: " + erro })
        continue
      }

      // Tentativa anterior com o mesmo Nosso Número que não registrou (erro): libera o
      // número nela (fica como histórico) para a nova tentativa poder usá-lo.
      await db.from("capt_boletos_bb").update({ numero_titulo_cliente: null })
        .eq("ambiente", ambiente).eq("numero_titulo_cliente", nossoNumero).neq("status", "registrado")

      const { data: linha, error: errIns } = await db.from("capt_boletos_bb").insert({
        boleto_id: t.boletoId, num_lancamento: t.numLancamento, cod_cedente: t.codCedente,
        sequencial_cedente: sequencial, numero_titulo_cliente: nossoNumero,
        ambiente, numero_convenio: conv.numeroConvenio,
        numero_carteira: conv.numeroCarteira, numero_variacao: conv.numeroVariacaoCarteira,
        registrado_por: userId,
      }).select("id").single()
      if (errIns || !linha) { resultados.push({ boletoId: id, ok: false, erro: "capt_boletos_bb: " + (errIns?.message || "falha") }); continue }

      const requisicao = montarRequisicao(t.dados, conv, nossoNumero)
      // Homologação/sandbox do BB só aceitam os pagadores fictícios do Portal Developers:
      // fora de produção, BB_PAGADOR_TESTE ("CPF ou CNPJ;Nome") substitui o pagador real.
      const pagadorTeste = ambiente !== "producao" ? (Deno.env.get("BB_PAGADOR_TESTE") || "").trim() : ""
      if (pagadorTeste) {
        const [cicTeste, nomeTeste] = pagadorTeste.split(";").map((s) => s.trim())
        // CPF (11 dígitos) ou CNPJ (14 caracteres, numérico ou alfanumérico)
        const insc = (cicTeste || "").toUpperCase().replace(/[^0-9A-Z]/g, "")
        if (/^\d{11}$/.test(insc) || insc.length === 14) {
          requisicao.pagador.numeroInscricao = insc
          requisicao.pagador.tipoInscricao = insc.length === 11 ? 1 : 2
          if (nomeTeste) requisicao.pagador.nome = nomeTeste.toUpperCase().slice(0, 60)
        }
        // Beneficiário final (avalista) real também é recusado na homologação.
        delete requisicao.beneficiarioFinal
      }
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
            status: "erro", requisicao, erro: { status: res.status, ...data },
          }).eq("id", linha.id)
          resultados.push({ boletoId: id, ok: false, erro })
          continue
        }
        await db.from("capt_boletos_bb").update({
          status: "registrado",
          numero_titulo_cliente: data.numero || nossoNumero,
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
          boletoId: id, ok: true, nossoNumero: data.numero || nossoNumero,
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
