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
//
// Solicitação de registro (qualquer usuário, só títulos do próprio cedente; Master, todos):
//   { acao: "solicitar", boletoIds }  -> linha 'solicitado' em capt_boletos_bb, com o Nosso
//   Número reservado, a requisição pronta e código de barras/linha digitável calculados
//   (o PDF já sai). Bola Registro amarela até um Master confirmar.
// Pendências (só Master):
//   { acao: "pendentes" }                         -> lista as solicitações
//   { acao: "editar", id, campo: "pagador.nome", valor } -> altera um campo da requisição
//        (menos o Nosso Número) e espelha em capt_boletos e na OPEITE (Firebird + réplica)
//   { acao: "excluir", ids }                      -> apaga as solicitações
//   { acao: "confirmar", ids }                    -> confere o que falta e registra no BB;
//        com sucesso a linha vira 'registrado' (bola verde); recusada, segue pendente com o erro
//   { acao: "contar" }                            -> { solicitados, prorrogacoes } (alerta do cabeçalho)
//   { acao: "prorrogar", ids }                    -> prorrogação na OPEITE de título já registrado:
//        altera o vencimento no BB (PATCH /boletos/{id}) e atualiza código de barras/linha

import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import {
  codigoBarrasComVencimento, codigoBarrasDaRequisicao, isoDeDataBB, montarRequisicao, numeroTituloCliente, textoBB,
  validarBoleto, validarRequisicao, type Convenio,
} from "./payload.ts"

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
      const err = new Error(`Firebird ${method} ${table}/${id} (HTTP ${res.status}): ${d?.error ?? d?.message ?? (res.status >= 500 ? "Firebird fora do ar" : "erro")}`)
      // deno-lint-ignore no-explicit-any
      ;(err as any).status = res.status
      throw err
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

// ------------------------------------------------------------- Títulos (capt_boletos / OPEITE)
// Título normalizado (campos de capt_boletos) + cedente + lançamento.
// deno-lint-ignore no-explicit-any
type Titulo = { dados: Record<string, any>; codCedente: number | null; numLancamento: number | null; boletoId: string | null }

// Dois tipos de id: uuid de capt_boletos, ou "ope_<NUM_LANCAMENTO>" para título
// que está só na OPEITE (sem capt_boletos).
const lancDeId = (id: string) => { const m = id.match(/^ope_(\d+)$/); return m ? Number(m[1]) : null }

async function carregarTitulos(ids: string[], jwt: string): Promise<Map<string, Titulo>> {
  const titulos = new Map<string, Titulo>()
  const idsCapt = ids.filter((id) => lancDeId(id) == null)
  const lancsOpe = ids.map(lancDeId).filter((n): n is number => n != null)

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
  return titulos
}

// Nosso Número: o boleto importado já nasce com o NN do padrão BB (17 dígitos,
// reservado no Firebird pela firebird-nosso-numero): reaproveita o sequencial.
// Sem ele (título só na OPEITE ou boleto antigo), reserva agora no Firebird.
async function nossoNumeroDoTitulo(t: Titulo, conv: Convenio) {
  const nnAtual = String(t.dados.nosso_numero ?? "").replace(/\D/g, "")
  const sequencial = (nnAtual.length === 17 && nnAtual.startsWith(String(conv.numeroConvenio)) && Number(nnAtual.slice(7, 11)) === t.codCedente)
    ? Number(nnAtual.slice(11))
    : await proximoSequencialCedente(t.codCedente!)
  return { sequencial, nossoNumero: numeroTituloCliente(conv.numeroConvenio, t.codCedente!, sequencial) }
}

// Registros já feitos / solicitados de títulos (pelo boleto ou pelo lançamento da OPEITE).
async function registrosDosTitulos(titulos: Titulo[], status: string, ambiente?: string) {
  const sel = "id, boleto_id, num_lancamento, numero_titulo_cliente, linha_digitavel, ambiente, status"
  const bols = titulos.map((t) => t.boletoId).filter((v): v is string => !!v)
  const lancs = [...new Set(titulos.map((t) => t.numLancamento).filter((n): n is number => n != null))]
  let q1 = db.from("capt_boletos_bb").select(sel).eq("status", status)
  let q2 = db.from("capt_boletos_bb").select(sel).eq("status", status)
  if (ambiente) { q1 = q1.eq("ambiente", ambiente); q2 = q2.eq("ambiente", ambiente) }
  const { data: porBol } = bols.length ? await q1.in("boleto_id", bols) : { data: [] }
  const { data: porLanc } = lancs.length ? await q2.in("num_lancamento", lancs) : { data: [] }
  const mapaBol = new Map((porBol ?? []).map((r) => [String(r.boleto_id), r]))
  const mapaLanc = new Map((porLanc ?? []).map((r) => [String(r.num_lancamento), r]))
  return (t: Titulo) =>
    (t.boletoId && mapaBol.get(t.boletoId)) || (t.numLancamento != null && mapaLanc.get(String(t.numLancamento))) || null
}

// ------------------------------------------------------------- Envio ao BB
type CtxBB = { urls: { api: string; oauth: string }; appKey: string; ambiente: string; token?: string }

// Homologação/sandbox do BB só aceitam os pagadores fictícios do Portal Developers:
// fora de produção, BB_PAGADOR_TESTE ("CPF ou CNPJ;Nome") substitui o pagador real.
// deno-lint-ignore no-explicit-any
function prepararEnvio(requisicao: Record<string, any>, ambiente: string) {
  const r = structuredClone(requisicao)
  const pagadorTeste = ambiente !== "producao" ? (Deno.env.get("BB_PAGADOR_TESTE") || "").trim() : ""
  if (pagadorTeste) {
    const [cicTeste, nomeTeste] = pagadorTeste.split(";").map((s) => s.trim())
    // CPF (11 dígitos) ou CNPJ (14 caracteres, numérico ou alfanumérico)
    const insc = (cicTeste || "").toUpperCase().replace(/[^0-9A-Z]/g, "")
    if (/^\d{11}$/.test(insc) || insc.length === 14) {
      r.pagador = { ...(r.pagador || {}) }
      r.pagador.numeroInscricao = insc
      r.pagador.tipoInscricao = insc.length === 11 ? 1 : 2
      if (nomeTeste) r.pagador.nome = nomeTeste.toUpperCase().slice(0, 60)
    }
    // Beneficiário final (avalista) real também é recusado na homologação.
    delete r.beneficiarioFinal
  }
  return r
}

// deno-lint-ignore no-explicit-any
async function enviarAoBB(ctx: CtxBB, requisicao: Record<string, any>): Promise<{ ok: boolean; status: number; data: any; erro?: string }> {
  if (!ctx.token) ctx.token = await obterToken(ctx.urls.oauth)
  const res = await fetchBB(`${ctx.urls.api}/boletos?gw-dev-app-key=${encodeURIComponent(ctx.appKey)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${ctx.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(requisicao),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) return { ok: false, status: res.status, data, erro: mensagemErroBB(data, res.status) }
  return { ok: true, status: res.status, data }
}

// deno-lint-ignore no-explicit-any
const camposRegistrado = (data: any, nossoNumero: string, requisicao: unknown, ambiente: string) => ({
  status: "registrado",
  ambiente,
  numero_titulo_cliente: data.numero || nossoNumero,
  linha_digitavel: data.linhaDigitavel ?? null,
  codigo_barras: data.codigoBarraNumerico ?? null,
  url_imagem_boleto: data.urlImagemBoleto ?? null,
  qrcode_url: data.qrCode?.url ?? null,
  qrcode_txid: data.qrCode?.txId ?? null,
  qrcode_emv: data.qrCode?.emv ?? null,
  beneficiario: data.beneficiario ?? null,
  requisicao, resposta: data, erro: null,
  registrado_em: new Date().toISOString(),
})

// ------------------------------------------------------------- Solicitações de registro
// Usuário (não Master) pede o registro: o título fica 'solicitado' em capt_boletos_bb,
// já com o Nosso Número reservado, a requisição pronta e o código de barras/linha
// digitável calculados (o PDF do boleto já pode ser gerado). Um Master revisa e
// confirma na tela de pendências (ações pendentes/editar/excluir/confirmar).
const SEL_PENDENTE = "id, boleto_id, num_lancamento, cod_cedente, numero_titulo_cliente, ambiente, requisicao, linha_digitavel, codigo_barras, erro, solicitado_por, solicitado_em, created_at"

async function solicitar(ids: string[], jwt: string, conv: Convenio, ambiente: string, userId: string, cedenteDoUsuario: number | null) {
  const titulos = await carregarTitulos(ids, jwt)
  const lista = [...titulos.values()]
  const registrado = await registrosDosTitulos(lista, "registrado", ambiente)
  const solicitado = await registrosDosTitulos(lista, "solicitado")
  const resultados = []
  for (const id of ids) {
    const t = titulos.get(id)
    if (!t) { resultados.push({ boletoId: id, ok: false, erro: "Título não encontrado em capt_boletos nem na OPEITE" }); continue }
    // Usuário comum só pede registro de título do próprio cedente.
    if (cedenteDoUsuario != null && t.codCedente !== cedenteDoUsuario) {
      resultados.push({ boletoId: id, ok: false, erro: "Título de outro cedente" }); continue
    }
    const ja = registrado(t)
    if (ja) { resultados.push({ boletoId: id, ok: true, jaRegistrado: true, nossoNumero: ja.numero_titulo_cliente }); continue }
    const pend = solicitado(t)
    if (pend) { resultados.push({ boletoId: id, ok: true, jaSolicitado: true, nossoNumero: pend.numero_titulo_cliente }); continue }

    const problemas: string[] = []
    if (t.codCedente == null) problemas.push("sem COD_CEDENTE (conta do boleto sem cedente)")
    if (!(Number(t.dados.valor) > 0)) problemas.push("valor deve ser maior que zero")
    if (!t.dados.data_vencimento) problemas.push("sem data de vencimento")
    if (problemas.length) { resultados.push({ boletoId: id, ok: false, erro: problemas.join("; ") }); continue }

    let nn: { nossoNumero: string; sequencial: number }
    try { nn = await nossoNumeroDoTitulo(t, conv) } catch (e) {
      resultados.push({ boletoId: id, ok: false, erro: "Nosso Número: " + (e as Error).message }); continue
    }
    // Tentativa anterior com o mesmo Nosso Número que não registrou (erro): libera o número.
    await db.from("capt_boletos_bb").update({ numero_titulo_cliente: null })
      .eq("ambiente", ambiente).eq("numero_titulo_cliente", nn.nossoNumero).in("status", ["erro", "pendente"])

    const requisicao = montarRequisicao(t.dados, conv, nn.nossoNumero)
    const cb = codigoBarrasDaRequisicao(requisicao)
    const { error } = await db.from("capt_boletos_bb").insert({
      boleto_id: t.boletoId, num_lancamento: t.numLancamento, cod_cedente: t.codCedente,
      sequencial_cedente: nn.sequencial, numero_titulo_cliente: nn.nossoNumero,
      ambiente, numero_convenio: conv.numeroConvenio,
      numero_carteira: conv.numeroCarteira, numero_variacao: conv.numeroVariacaoCarteira,
      status: "solicitado", requisicao,
      codigo_barras: cb?.codigoBarras ?? null, linha_digitavel: cb?.linhaDigitavel ?? null,
      solicitado_por: userId, solicitado_em: new Date().toISOString(),
    })
    if (error) { resultados.push({ boletoId: id, ok: false, erro: "capt_boletos_bb: " + error.message }); continue }
    resultados.push({ boletoId: id, ok: true, solicitado: true, nossoNumero: nn.nossoNumero, linhaDigitavel: cb?.linhaDigitavel })
  }
  return { ok: true, ambiente, resultados }
}

async function listarPendentes() {
  const { data, error } = await db.from("capt_boletos_bb").select(SEL_PENDENTE)
    .eq("status", "solicitado").order("solicitado_em", { ascending: true })
  if (error) throw new Error("capt_boletos_bb: " + error.message)
  const linhas = data ?? []
  const ceds = [...new Set(linhas.map((l) => l.cod_cedente).filter((v) => v != null))]
  const { data: contas } = ceds.length
    ? await db.from("CONTAS").select("cod_cedente, nome_correntista").in("cod_cedente", ceds)
    : { data: [] }
  const nome = new Map((contas ?? []).map((c) => [Number(c.cod_cedente), c.nome_correntista]))
  const users = [...new Set(linhas.map((l) => l.solicitado_por).filter(Boolean))]
  const emails = new Map<string, string>()
  for (const u of users) {
    const { data: ud } = await db.auth.admin.getUserById(String(u)).catch(() => ({ data: null }))
    if (ud?.user?.email) emails.set(String(u), ud.user.email)
  }
  return {
    ok: true,
    pendentes: linhas.map((l) => ({
      ...l,
      cedente_nome: l.cod_cedente != null ? nome.get(Number(l.cod_cedente)) ?? null : null,
      solicitado_por_email: l.solicitado_por ? emails.get(String(l.solicitado_por)) ?? null : null,
      faltando: validarRequisicao(l.requisicao || {}),
    })),
  }
}

// ---- edição de um campo da requisição pendente
// deno-lint-ignore no-explicit-any
const getPath = (o: any, path: string[]) => path.reduce((a, k) => (a == null ? undefined : a[k]), o)
// deno-lint-ignore no-explicit-any
const setPath = (o: any, path: string[], v: unknown) => {
  let a = o
  for (const k of path.slice(0, -1)) { if (a[k] == null || typeof a[k] !== "object") a[k] = {}; a = a[k] }
  if (v === undefined) delete a[path[path.length - 1]]
  else a[path[path.length - 1]] = v
}

const CAMPOS_DATA = new Set(["dataVencimento", "dataEmissao", "data", "dataExpiracao", "dataMulta", "dataJuros"])
const CAMPOS_NUMERO = new Set([
  "numeroConvenio", "numeroCarteira", "numeroVariacaoCarteira", "codigoModalidade", "valorOriginal",
  "valorAbatimento", "codigoTipoTitulo", "tipo", "valor", "porcentagem", "tipoInscricao", "cep",
  "quantidadeDiasProtesto", "quantidadeDiasNegativacao", "orgaoNegativador",
])
const TAMANHO: Record<string, number> = {
  "pagador.nome": 60, "pagador.endereco": 60, "pagador.cidade": 30, "pagador.bairro": 30, "pagador.uf": 2,
  "beneficiarioFinal.nome": 30, numeroTituloBeneficiario: 15, mensagemBloquetoOcorrencia: 165,
}

const numeroBR = (v: string) => {
  const s = v.trim()
  const n = Number(s.includes(",") ? s.replace(/\./g, "").replace(",", ".") : s)
  if (!Number.isFinite(n)) throw new Error(`"${v}" não é um número`)
  return n
}

function normalizarValor(path: string[], valor: unknown, atual: unknown) {
  const chave = path[path.length - 1]
  const s = String(valor ?? "").trim()
  if (s === "") return undefined
  if (CAMPOS_DATA.has(chave)) {
    const m = s.match(/^(\d{2})[./-](\d{2})[./-](\d{4})$/) || s.match(/^(\d{4})-(\d{2})-(\d{2})$/)
    if (!m) throw new Error(`Data inválida: "${s}" (use dd/mm/aaaa)`)
    const [d, mo, y] = m[1].length === 4 ? [m[3], m[2], m[1]] : [m[1], m[2], m[3]]
    const dt = new Date(`${y}-${mo}-${d}T12:00:00Z`)
    if (isNaN(dt.getTime()) || dt.getUTCDate() !== Number(d)) throw new Error(`Data inválida: "${s}"`)
    return `${d}.${mo}.${y}`
  }
  if (chave === "numeroInscricao") return s.replace(/\D/g, "").replace(/^0+(?=.)/, "")
  if (chave === "telefone") return s.replace(/\D/g, "")
  if (chave === "cep") return Number(s.replace(/\D/g, ""))
  if (CAMPOS_NUMERO.has(chave) || typeof atual === "number") return numeroBR(s)
  if (chave === "mensagemBloquetoOcorrencia") return textoBB(s, 165)
  const max = TAMANHO[path.join(".")]
  if (max || path[0] === "pagador" || path[0] === "beneficiarioFinal") return textoBB(s, max || 60)
  return s.toUpperCase()
}

// Campo da requisição -> coluna de capt_boletos / OPEITE (espelho da edição).
// deno-lint-ignore no-explicit-any
const ESPELHO_CAPT: Record<string, (v: any) => Record<string, unknown>> = {
  dataVencimento: (v) => ({ data_vencimento: isoDeDataBB(v) || null }),
  dataEmissao: (v) => ({ data_emissao: isoDeDataBB(v) || null }),
  valorOriginal: (v) => ({ valor: v ?? null }),
  valorAbatimento: (v) => ({ valor_abatimento: v ?? null }),
  numeroTituloBeneficiario: (v) => ({ numero_documento: v ?? null }),
  codigoTipoTitulo: (v) => ({ especie_titulo: v ?? null }),
  "pagador.nome": (v) => ({ sacado_nome: v ?? null }),
  "pagador.numeroInscricao": (v) => ({ sacado_cic: v ?? null }),
  // O endereço vai inteiro para sacado_endereco (o número/complemento já estão nele).
  "pagador.endereco": (v) => ({ sacado_endereco: v ?? null, sacado_numero: null, sacado_complemento: null }),
  "pagador.cep": (v) => ({ sacado_cep: v != null ? String(v).padStart(8, "0") : null }),
  "pagador.cidade": (v) => ({ sacado_cidade: v ?? null }),
  "pagador.bairro": (v) => ({ sacado_bairro: v ?? null }),
  "pagador.uf": (v) => ({ sacado_uf: v ?? null }),
  "pagador.telefone": (v) => ({ sacado_telefone: v ?? null }),
  "beneficiarioFinal.nome": (v) => ({ avalista_nome: v ?? null }),
  "beneficiarioFinal.numeroInscricao": (v) => ({ avalista_cic: v ?? null }),
  "jurosMora.valor": (v) => ({ juros: v ?? null }),
  "multa.valor": (v) => ({ multa: v ?? null }),
  "desconto.valor": (v) => ({ desconto: v ?? null }),
  "desconto.dataExpiracao": (v) => ({ desconto_data: isoDeDataBB(v) || null }),
}
// deno-lint-ignore no-explicit-any
const ESPELHO_OPEITE: Record<string, (v: any, o: any) => Record<string, unknown>> = {
  valorOriginal: (v) => ({ VR_FACE: v ?? null }),
  // Vencimento prorrogado (DT_VENCI_NOVO) tem prioridade, como na leitura do título.
  dataVencimento: (v, o) => (o?.DT_VENCI_NOVO ? { DT_VENCI_NOVO: isoDeDataBB(v) || null } : { DT_VENCI: isoDeDataBB(v) || null }),
  numeroTituloBeneficiario: (v) => ({ NUM_TITULO: v ?? null }),
  "beneficiarioFinal.nome": (v) => ({ NOME_AVALISTA: v != null ? String(v).slice(0, 25) : null }),
  "beneficiarioFinal.numeroInscricao": (v) => ({ CIC_AVALISTA: v ?? null }),
}

// Grava no Firebird (fonte da verdade) e na réplica do Supabase. Se o Firebird estiver
// fora do ar, a escrita vai para a fila firebird_outbox (firebird-outbox-worker).
async function gravarOpeite(numLancamento: number, campo: string, valor: unknown): Promise<string | null> {
  const f = ESPELHO_OPEITE[campo]
  if (!f) return null
  const { data: o } = await db.from("OPEITE").select("COD_CEDENTE, COD_OPERACAO, NUM_LANCAMENTO, DT_VENCI_NOVO")
    .eq("NUM_LANCAMENTO", numLancamento).maybeSingle()
  if (!o) return `OPEITE: lançamento ${numLancamento} não encontrado`
  const campos = f(valor, o)
  const pk = `${o.COD_CEDENTE}~${o.COD_OPERACAO}~${o.NUM_LANCAMENTO}`
  let aviso: string | null = null
  try {
    await firebird("PUT", "OPEITE", pk, campos)
  } catch (e) {
    const msg = (e as Error).message
    // deno-lint-ignore no-explicit-any
    const status = (e as any).status as number | undefined
    if (!status || status >= 500) {
      await db.from("firebird_outbox").insert({ op: "PUT", fb_table: "OPEITE", fb_id: pk, payload: campos, status: "pending", motivo: msg })
      aviso = "Firebird fora do ar: a alteração da OPEITE foi para a fila e será gravada depois"
    } else {
      return "OPEITE no Firebird: " + msg
    }
  }
  const { error } = await db.from("OPEITE").update(campos).eq("NUM_LANCAMENTO", numLancamento)
  if (error) return (aviso ? aviso + "; " : "") + "réplica OPEITE: " + error.message
  return aviso
}

async function editarPendente(id: number, campo: string, valor: unknown) {
  const path = String(campo || "").split(".").filter(Boolean)
  if (!path.length) throw new Error("Informe o campo")
  if (path[0] === "numeroTituloCliente") throw new Error("O Nosso Número não pode ser alterado")
  const { data: linha, error } = await db.from("capt_boletos_bb").select(SEL_PENDENTE).eq("id", id).maybeSingle()
  if (error) throw new Error("capt_boletos_bb: " + error.message)
  if (!linha) throw new Error("Solicitação não encontrada")
  const req = structuredClone(linha.requisicao || {})
  const novo = normalizarValor(path, valor, getPath(req, path))
  setPath(req, path, novo)
  // CPF/CNPJ: o tipo de inscrição acompanha a quantidade de dígitos.
  if (path[path.length - 1] === "numeroInscricao" && typeof novo === "string") {
    const n = novo.replace(/\D/g, "").length
    if (n === 11 || n === 14) setPath(req, [...path.slice(0, -1), "tipoInscricao"], n === 11 ? 1 : 2)
  }
  const cb = codigoBarrasDaRequisicao(req)
  // A linha pode ter sido confirmada (registrada) por outro Master enquanto se editava.
  const { data: atualizada, error: errUpd } = await db.from("capt_boletos_bb").update({
    requisicao: req, codigo_barras: cb?.codigoBarras ?? null, linha_digitavel: cb?.linhaDigitavel ?? null, erro: null,
  }).eq("id", id).eq("status", "solicitado").select(SEL_PENDENTE).maybeSingle()
  if (errUpd) throw new Error("capt_boletos_bb: " + errUpd.message)
  if (!atualizada) throw new Error("A solicitação não está mais pendente (já foi registrada ou excluída)")

  const avisos: string[] = []
  const chave = path.join(".")
  const fCapt = ESPELHO_CAPT[chave]
  if (fCapt && linha.boleto_id) {
    const { error: e } = await db.from("capt_boletos").update({ ...fCapt(novo), updated_at: new Date().toISOString() }).eq("id", linha.boleto_id)
    if (e) avisos.push("capt_boletos: " + e.message)
  }
  if (linha.num_lancamento != null) {
    const a = await gravarOpeite(Number(linha.num_lancamento), chave, novo)
    if (a) avisos.push(a)
  }
  return { ok: true, linha: { ...atualizada, faltando: validarRequisicao(atualizada.requisicao || {}) }, avisos }
}

// Confirma (registra no BB) as solicitações pendentes informadas.
async function confirmarPendentes(ids: number[], ctx: CtxBB) {
  const { data: linhas, error } = await db.from("capt_boletos_bb").select(SEL_PENDENTE).in("id", ids).eq("status", "solicitado")
  if (error) throw new Error("capt_boletos_bb: " + error.message)
  const porId = new Map((linhas ?? []).map((l) => [Number(l.id), l]))
  const resultados = []
  for (const id of ids) {
    const l = porId.get(Number(id))
    if (!l) { resultados.push({ id, ok: false, erro: "Solicitação não está mais pendente" }); continue }
    resultados.push({ id, ...(await registrarLinhaSolicitada(l, ctx)) })
  }
  return { ok: true, ambiente: ctx.ambiente, resultados }
}

// deno-lint-ignore no-explicit-any
async function registrarLinhaSolicitada(l: Record<string, any>, ctx: CtxBB) {
  const faltando = validarRequisicao(l.requisicao || {})
  if (faltando.length) return { ok: false, erro: "Falta(m) ou está(ão) inválido(s): " + faltando.join(", ") }
  // Já registrado neste ambiente (por outro caminho)? Só descarta a solicitação.
  const t: Titulo = { dados: {}, codCedente: l.cod_cedente, numLancamento: l.num_lancamento, boletoId: l.boleto_id }
  const ja = (await registrosDosTitulos([t], "registrado", ctx.ambiente))(t)
  if (ja) {
    await db.from("capt_boletos_bb").delete().eq("id", l.id).eq("status", "solicitado")
    return { ok: true, jaRegistrado: true, nossoNumero: ja.numero_titulo_cliente, linhaDigitavel: ja.linha_digitavel }
  }
  const requisicao = prepararEnvio(l.requisicao, ctx.ambiente)
  try {
    const r = await enviarAoBB(ctx, requisicao)
    if (!r.ok) {
      console.error("[bb-registrar-boleto] BB recusou solicitação", l.id, r.status, r.erro)
      // Continua pendente, com o motivo, para corrigir na tela e confirmar de novo.
      await db.from("capt_boletos_bb").update({ erro: { status: r.status, mensagem: r.erro, ...r.data } }).eq("id", l.id)
      return { ok: false, erro: r.erro }
    }
    const nn = l.numero_titulo_cliente
    await db.from("capt_boletos_bb").update(camposRegistrado(r.data, nn, requisicao, ctx.ambiente)).eq("id", l.id)
    return { ok: true, nossoNumero: r.data.numero || nn, linhaDigitavel: r.data.linhaDigitavel, observacao: r.data.observacao || undefined }
  } catch (e) {
    const erro = (e as Error).message
    await db.from("capt_boletos_bb").update({ erro: { mensagem: erro } }).eq("id", l.id)
    return { ok: false, erro }
  }
}

// ------------------------------------------------------------- Prorrogações (OPEITE)
// Título registrado no BB cujo vencimento em vigor na OPEITE (DT_VENCI_NOVO, senão
// DT_VENCI) ficou diferente do registrado: o vencimento tem de ser alterado no BB
// (PATCH /boletos/{id}). Detectado pela função SQL bb_prorrogacoes_pendentes().
async function prorrogacoesPendentes(ambiente: string) {
  const { data, error } = await db.rpc("bb_prorrogacoes_pendentes")
  if (error) throw new Error("bb_prorrogacoes_pendentes: " + error.message)
  // Só as do ambiente em uso (a alteração vai para a API desse ambiente).
  // deno-lint-ignore no-explicit-any
  return (data ?? []).filter((p: any) => p.ambiente === ambiente)
}

// deno-lint-ignore no-explicit-any
async function comNomeCedente(linhas: any[]) {
  const ceds = [...new Set(linhas.map((l) => l.cod_cedente).filter((v) => v != null))]
  const { data: contas } = ceds.length
    ? await db.from("CONTAS").select("cod_cedente, nome_correntista").in("cod_cedente", ceds)
    : { data: [] }
  const nome = new Map((contas ?? []).map((c) => [Number(c.cod_cedente), c.nome_correntista]))
  return linhas.map((l) => ({ ...l, cedente_nome: l.cod_cedente != null ? nome.get(Number(l.cod_cedente)) ?? null : null }))
}

// Vencimento em vigor do lançamento lido no Firebird (fonte da verdade); se ele não
// responder, fica o da réplica.
// deno-lint-ignore no-explicit-any
async function vencimentoOpeite(p: any): Promise<string> {
  try {
    // deno-lint-ignore no-explicit-any
    const d: any = await firebird("GET", "OPEITE", `${p.cod_cedente}~${p.cod_operacao}~${p.num_lancamento}`)
    const row = d?.row ?? d
    const v = isoDeDataBB(row?.DT_VENCI_NOVO) || isoDeDataBB(row?.DT_VENCI)
    if (v) return v
  } catch (e) {
    console.warn("[bb-registrar-boleto] OPEITE no Firebird", p.num_lancamento, (e as Error).message)
  }
  return isoDeDataBB(p.venc_opeite)
}

async function prorrogar(ids: number[], ctx: CtxBB, conv: Convenio, userId: string) {
  const pend = await prorrogacoesPendentes(ctx.ambiente)
  // deno-lint-ignore no-explicit-any
  const porId = new Map(pend.map((p: any) => [Number(p.bb_id), p]))
  const resultados = []
  for (const id of ids) {
    // deno-lint-ignore no-explicit-any
    const p: any = porId.get(Number(id))
    if (!p) { resultados.push({ id, ok: false, erro: "Prorrogação não está mais pendente" }); continue }
    const novo = await vencimentoOpeite(p)
    const atual = isoDeDataBB(p.venc_bb)
    if (!novo) { resultados.push({ id, ok: false, erro: "OPEITE sem vencimento" }); continue }
    if (novo === atual) { resultados.push({ id, ok: true, semMudanca: true }); continue }
    const novaBB = `${novo.slice(8, 10)}.${novo.slice(5, 7)}.${novo.slice(0, 4)}`
    try {
      if (!ctx.token) ctx.token = await obterToken(ctx.urls.oauth)
      const res = await fetchBB(`${ctx.urls.api}/boletos/${encodeURIComponent(p.numero_titulo_cliente)}?gw-dev-app-key=${encodeURIComponent(ctx.appKey)}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${ctx.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          numeroConvenio: conv.numeroConvenio,
          indicadorNovaDataVencimento: "S",
          alteracaoData: { novaDataVencimento: novaBB },
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const erro = mensagemErroBB(data, res.status)
        console.error("[bb-registrar-boleto] BB recusou prorrogação", id, res.status, erro)
        await db.from("capt_boletos_bb").update({ prorrog_erro: { status: res.status, mensagem: erro, em: new Date().toISOString() } }).eq("id", id)
        resultados.push({ id, ok: false, erro })
        continue
      }
      // Registro local acompanha o BB: vencimento, código de barras e linha digitável.
      const { data: linha } = await db.from("capt_boletos_bb").select("requisicao, codigo_barras, alteracoes, boleto_id").eq("id", id).single()
      const cb = linha?.codigo_barras ? codigoBarrasComVencimento(linha.codigo_barras, novo) : null
      const requisicao = linha?.requisicao ? { ...linha.requisicao, dataVencimento: novaBB } : linha?.requisicao ?? null
      const alteracoes = [...(Array.isArray(linha?.alteracoes) ? linha.alteracoes : []), {
        tipo: "vencimento", de: atual, para: novo, em: new Date().toISOString(), por: userId, resposta: data,
      }]
      await db.from("capt_boletos_bb").update({
        requisicao, alteracoes, prorrog_erro: null,
        ...(cb ? { codigo_barras: cb.codigoBarras, linha_digitavel: cb.linhaDigitavel } : {}),
      }).eq("id", id)
      if (linha?.boleto_id) {
        await db.from("capt_boletos").update({ data_vencimento: novo, updated_at: new Date().toISOString() }).eq("id", linha.boleto_id)
      }
      resultados.push({ id, ok: true, de: atual, para: novo, linhaDigitavel: cb?.linhaDigitavel })
    } catch (e) {
      const erro = (e as Error).message
      await db.from("capt_boletos_bb").update({ prorrog_erro: { mensagem: erro, em: new Date().toISOString() } }).eq("id", id)
      resultados.push({ id, ok: false, erro })
    }
  }
  return { ok: true, ambiente: ctx.ambiente, resultados }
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

    const email = userData?.user?.email || ""
    const { data: contas, error: errConta } = await db
      .from("CONTAS")
      .select("tipo, cod_cedente")
      .ilike("email", email.replace(/[\\%_]/g, "\\$&"))
      .limit(1)
    if (errConta) console.error("[bb-registrar-boleto] CONTAS:", errConta.message)
    const isMaster = contas?.[0]?.tipo === "M"

    const body = await req.json().catch(() => ({}))
    const acao = String(body?.acao || "registrar")

    // Somente usuário Master (CONTAS.tipo = 'M') registra no BB e mexe nas pendências.
    // O usuário comum só pode SOLICITAR o registro dos títulos do próprio cedente.
    if (acao !== "solicitar" && !isMaster) {
      return json({ ok: false, error: "Somente usuários Master podem registrar boletos no Banco do Brasil" }, 403)
    }
    const cedenteDoUsuario = isMaster ? null : (contas?.[0]?.cod_cedente != null ? Number(contas[0].cod_cedente) : null)
    if (acao === "solicitar" && !isMaster && cedenteDoUsuario == null) {
      return json({ ok: false, error: "Sua conta não tem cedente: não é possível solicitar registro" }, 403)
    }

    const ambiente = (Deno.env.get("BB_AMBIENTE") || "sandbox").toLowerCase()
    const base = AMBIENTES[ambiente]
    if (!base) throw new Error(`BB_AMBIENTE "${ambiente}" não suportado (use sandbox, homologacao ou producao)`)
    // Endereços podem ser trocados por secret (ex.: host mTLS indicado pelo BB).
    const urls = {
      api: (Deno.env.get("BB_API_URL") || base.api).replace(/\/$/, ""),
      oauth: Deno.env.get("BB_OAUTH_URL") || base.oauth,
    }

    // Consulta (GET /boletos): lista os boletos do convênio direto no BB, com o estado atual.
    if (acao === "listar") return json(await listarBoletosBB(urls, ambiente, body))

    // Pendências (solicitações de registro feitas por usuários).
    if (acao === "pendentes") {
      return json({ ...(await listarPendentes()), prorrogacoes: await comNomeCedente(await prorrogacoesPendentes(ambiente)) })
    }
    if (acao === "contar") {
      const { count, error } = await db.from("capt_boletos_bb").select("id", { count: "exact", head: true }).eq("status", "solicitado")
      if (error) throw new Error("capt_boletos_bb: " + error.message)
      return json({ ok: true, solicitados: count || 0, prorrogacoes: (await prorrogacoesPendentes(ambiente)).length })
    }
    if (acao === "editar") return json(await editarPendente(Number(body?.id), String(body?.campo || ""), body?.valor))
    if (acao === "excluir") {
      const ids = (body?.ids ?? []).map(Number).filter((n: number) => Number.isFinite(n))
      if (!ids.length) return json({ ok: false, error: "Informe ids" }, 400)
      const { error } = await db.from("capt_boletos_bb").delete().in("id", ids).eq("status", "solicitado")
      if (error) throw new Error("capt_boletos_bb: " + error.message)
      return json({ ok: true, excluidos: ids.length })
    }

    const conv: Convenio = {
      numeroConvenio: Number(env("BB_CONVENIO")),
      numeroCarteira: Number(env("BB_CARTEIRA")),
      numeroVariacaoCarteira: Number(env("BB_VARIACAO")),
    }

    const ids: string[] = [...new Set((body?.boletoIds ?? []).map(String).filter(Boolean))]
    if (acao === "solicitar") {
      if (!ids.length) return json({ ok: false, error: "Informe boletoIds" }, 400)
      if (ids.length > MAX_POR_CHAMADA) return json({ ok: false, error: `Máximo de ${MAX_POR_CHAMADA} boletos por chamada` }, 400)
      return json(await solicitar(ids, jwt, conv, ambiente, userId, cedenteDoUsuario))
    }

    const ctx: CtxBB = { urls, appKey: env("BB_APP_KEY"), ambiente }

    if (acao === "confirmar") {
      const linhaIds = (body?.ids ?? []).map(Number).filter((n: number) => Number.isFinite(n))
      if (!linhaIds.length) return json({ ok: false, error: "Informe ids" }, 400)
      if (linhaIds.length > MAX_POR_CHAMADA) return json({ ok: false, error: `Máximo de ${MAX_POR_CHAMADA} por chamada` }, 400)
      return json(await confirmarPendentes(linhaIds, ctx))
    }
    if (acao === "prorrogar") {
      const linhaIds = (body?.ids ?? []).map(Number).filter((n: number) => Number.isFinite(n))
      if (!linhaIds.length) return json({ ok: false, error: "Informe ids" }, 400)
      if (linhaIds.length > MAX_POR_CHAMADA) return json({ ok: false, error: `Máximo de ${MAX_POR_CHAMADA} por chamada` }, 400)
      return json(await prorrogar(linhaIds, ctx, conv, userId))
    }

    // Registro direto (Master, Ações → Registrar).
    if (!ids.length) return json({ ok: false, error: "Informe boletoIds" }, 400)
    if (ids.length > MAX_POR_CHAMADA) return json({ ok: false, error: `Máximo de ${MAX_POR_CHAMADA} boletos por chamada` }, 400)

    const titulos = await carregarTitulos(ids, jwt)
    const lista = [...titulos.values()]
    const registrado = await registrosDosTitulos(lista, "registrado", ambiente)
    const solicitado = await registrosDosTitulos(lista, "solicitado")
    const resultados = []

    for (const id of ids) {
      const t = titulos.get(id)
      if (!t) { resultados.push({ boletoId: id, ok: false, erro: "Título não encontrado em capt_boletos nem na OPEITE" }); continue }

      const ja = registrado(t)
      if (ja) {
        resultados.push({ boletoId: id, ok: true, jaRegistrado: true, nossoNumero: ja.numero_titulo_cliente, linhaDigitavel: ja.linha_digitavel })
        continue
      }

      // Título com registro solicitado por usuário: registra a solicitação (mesmo Nosso
      // Número e requisição revisada), em vez de criar outra.
      const pend = solicitado(t)
      if (pend) {
        const { data: l } = await db.from("capt_boletos_bb").select(SEL_PENDENTE).eq("id", pend.id).maybeSingle()
        if (l) { resultados.push({ boletoId: id, ...(await registrarLinhaSolicitada(l, ctx)) }); continue }
      }

      const problemas = validarBoleto(t.dados)
      if (t.codCedente == null) problemas.push("sem COD_CEDENTE (conta do boleto sem cedente)")
      if (problemas.length) { resultados.push({ boletoId: id, ok: false, erro: problemas.join("; ") }); continue }

      let nossoNumero: string, sequencial: number
      try {
        ({ nossoNumero, sequencial } = await nossoNumeroDoTitulo(t, conv))
      } catch (e) {
        const erro = (e as Error).message
        console.error("[bb-registrar-boleto] Nosso Número", id, erro)
        resultados.push({ boletoId: id, ok: false, erro: "Nosso Número: " + erro })
        continue
      }

      // Tentativa anterior com o mesmo Nosso Número que não registrou (erro): libera o
      // número nela (fica como histórico) para a nova tentativa poder usá-lo.
      await db.from("capt_boletos_bb").update({ numero_titulo_cliente: null })
        .eq("ambiente", ambiente).eq("numero_titulo_cliente", nossoNumero).in("status", ["erro", "pendente"])

      const { data: linha, error: errIns } = await db.from("capt_boletos_bb").insert({
        boleto_id: t.boletoId, num_lancamento: t.numLancamento, cod_cedente: t.codCedente,
        sequencial_cedente: sequencial, numero_titulo_cliente: nossoNumero,
        ambiente, numero_convenio: conv.numeroConvenio,
        numero_carteira: conv.numeroCarteira, numero_variacao: conv.numeroVariacaoCarteira,
        registrado_por: userId,
      }).select("id").single()
      if (errIns || !linha) { resultados.push({ boletoId: id, ok: false, erro: "capt_boletos_bb: " + (errIns?.message || "falha") }); continue }

      const requisicao = prepararEnvio(montarRequisicao(t.dados, conv, nossoNumero), ambiente)
      try {
        const r = await enviarAoBB(ctx, requisicao)
        if (!r.ok) {
          console.error("[bb-registrar-boleto] BB recusou", id, r.status, r.erro)
          await db.from("capt_boletos_bb").update({
            status: "erro", requisicao, erro: { status: r.status, ...r.data },
          }).eq("id", linha.id)
          resultados.push({ boletoId: id, ok: false, erro: r.erro })
          continue
        }
        await db.from("capt_boletos_bb").update(camposRegistrado(r.data, nossoNumero, requisicao, ambiente)).eq("id", linha.id)
        resultados.push({
          boletoId: id, ok: true, nossoNumero: r.data.numero || nossoNumero,
          linhaDigitavel: r.data.linhaDigitavel, observacao: r.data.observacao || undefined,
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
