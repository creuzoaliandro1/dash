// Monta a requisição de registro do BB (POST /cobrancas/v2/boletos) a partir de
// um título (capt_boletos, ou OPEITE já convertido para os mesmos campos). Sem dependências: pode ser testado com Node/Deno.
// Ref: OpenAPI "Cobranças API" v2 do Banco do Brasil (RequisicaoRegistroBoletos).

export type Convenio = {
  numeroConvenio: number
  numeroCarteira: number
  numeroVariacaoCarteira: number
}

// deno-lint-ignore no-explicit-any
export type BoletoCapt = Record<string, any>

const digitos = (v: unknown) => String(v ?? "").replace(/\D/g, "")
const semZerosEsquerda = (s: string) => s.replace(/^0+(?=.)/, "")

// BB aceita só A-Z, 0-9, espaço, hífen e apóstrofo nos textos livres.
const textoBB = (v: unknown, max: number) =>
  String(v ?? "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9 '\-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim()

// "2026-12-05" -> "05.12.2026"
export const dataBB = (iso: unknown) => {
  const m = String(iso ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[3]}.${m[2]}.${m[1]}` : ""
}

const diaSeguinte = (iso: string) => {
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

const num = (v: unknown) => {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(",", "."))
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

// Nosso Número BB (17 dígitos) = convênio (7) + COD_CEDENTE (4) + sequencial do
// cedente (6, CEDENTE.NN_CEFSR11 no Firebird). Ex.: 3687748 0438 000082.
// Na API vai com '000' na frente (20 dígitos).
export const numeroTituloCliente = (convenio: number, codCedente: number, sequencial: number) => {
  const ced = String(codCedente), seq = String(sequencial)
  if (ced.length > 4) throw new Error(`COD_CEDENTE ${ced} não cabe em 4 dígitos do Nosso Número`)
  if (seq.length > 6) throw new Error(`Sequencial ${seq} do cedente ${ced} passou de 6 dígitos`)
  return "000" + String(convenio).padStart(7, "0") + ced.padStart(4, "0") + seq.padStart(6, "0")
}

// Devolve a lista de problemas que impedem o registro (vazia = ok).
export const validarBoleto = (b: BoletoCapt): string[] => {
  const erros: string[] = []
  if (!(num(b.valor) > 0)) erros.push("valor deve ser maior que zero")
  if (!dataBB(b.data_vencimento)) erros.push("sem data de vencimento")
  const cic = digitos(b.sacado_cic)
  if (cic.length !== 11 && cic.length !== 14) erros.push("CPF/CNPJ do sacado inválido")
  if (!String(b.sacado_nome ?? "").trim()) erros.push("sem nome do sacado")
  return erros
}

export const montarRequisicao = (b: BoletoCapt, conv: Convenio, nossoNumero: string) => {
  const cic = digitos(b.sacado_cic)
  const venc = String(b.data_vencimento).slice(0, 10)
  const hoje = new Date().toISOString().slice(0, 10)

  const endereco = [b.sacado_endereco, b.sacado_numero, b.sacado_complemento]
    .map((s) => String(s ?? "").trim()).filter(Boolean).join(" ")

  const mensagens = [b.mensagem1, b.mensagem2, b.mensagem3]
    .map((m) => textoBB(m, 55)).filter(Boolean)

  const juros = num(b.juros)
  const multa = num(b.multa)
  const desconto = num(b.desconto)

  // deno-lint-ignore no-explicit-any
  const req: Record<string, any> = {
    numeroConvenio: conv.numeroConvenio,
    numeroCarteira: conv.numeroCarteira,
    numeroVariacaoCarteira: conv.numeroVariacaoCarteira,
    codigoModalidade: 1, // simples
    dataEmissao: dataBB(b.data_emissao) || dataBB(hoje),
    dataVencimento: dataBB(venc),
    valorOriginal: num(b.valor),
    valorAbatimento: num(b.valor_abatimento),
    codigoAceite: "N",
    codigoTipoTitulo: Number(b.especie_titulo) || 2, // 2 = duplicata mercantil
    indicadorPermissaoRecebimentoParcial: "N",
    numeroTituloBeneficiario: textoBB(b.numero_documento, 15),
    numeroTituloCliente: nossoNumero,
    jurosMora: juros > 0 ? { tipo: 1, valor: juros } : { tipo: 0 },
    multa: multa > 0 ? { tipo: 1, data: dataBB(diaSeguinte(venc)), valor: multa } : { tipo: 0 },
    desconto: desconto > 0 && b.desconto_data
      ? { tipo: 1, dataExpiracao: dataBB(b.desconto_data), valor: desconto }
      : { tipo: 0 },
    pagador: {
      tipoInscricao: cic.length === 11 ? 1 : 2,
      numeroInscricao: semZerosEsquerda(cic), // BB: sem pontuação e sem zeros à esquerda
      nome: textoBB(b.sacado_nome, 60),
      endereco: textoBB(endereco, 60) || undefined,
      cep: digitos(b.sacado_cep).length === 8 ? Number(digitos(b.sacado_cep)) : undefined,
      cidade: textoBB(b.sacado_cidade, 30) || undefined,
      bairro: textoBB(b.sacado_bairro, 30) || undefined,
      uf: textoBB(b.sacado_uf, 2) || undefined,
      telefone: digitos(b.sacado_telefone) || undefined,
    },
    indicadorPix: "N", // sem QR Code Pix (custo): só boleto com código de barras
  }
  if (mensagens.length) req.mensagemBloquetoOcorrencia = mensagens.map((m) => m.padEnd(55, " ")).join("").trimEnd()

  const avalCic = digitos(b.avalista_cic)
  if ((avalCic.length === 11 || avalCic.length === 14) && b.avalista_nome) {
    req.beneficiarioFinal = {
      tipoInscricao: avalCic.length === 11 ? 1 : 2,
      numeroInscricao: semZerosEsquerda(avalCic),
      nome: textoBB(b.avalista_nome, 30),
    }
  }
  return req
}

export { textoBB }

// ------------------------------------------------------------ código de barras local
// Para o boleto SOLICITADO (ainda não registrado) já ter PDF: o BB monta o código de
// barras do convênio de 7 dígitos de forma determinística, então dá para calcular
// aqui o mesmo que ele devolve no registro:
//   001 9 DV fator(4) valor(10) | campo livre: 000000 + Nosso Número (17) + carteira (2)

// Fator de vencimento FEBRABAN: dias desde 07/10/1997; ao passar de 9999 recomeça em
// 1000 (22/02/2025 = 1000).
export const fatorVencimento = (iso: string) => {
  const m = String(iso ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return 0
  const dias = Math.round((Date.UTC(+m[1], +m[2] - 1, +m[3]) - Date.UTC(1997, 9, 7)) / 86400000)
  return dias < 1000 ? dias : ((dias - 1000) % 9000) + 1000
}

const modulo10 = (s: string) => {
  let soma = 0, peso = 2
  for (let i = s.length - 1; i >= 0; i--) {
    const p = Number(s[i]) * peso
    soma += p > 9 ? p - 9 : p
    peso = peso === 2 ? 1 : 2
  }
  return (10 - (soma % 10)) % 10
}

const modulo11Barras = (s: string) => {
  let soma = 0, peso = 2
  for (let i = s.length - 1; i >= 0; i--) {
    soma += Number(s[i]) * peso
    peso = peso === 9 ? 2 : peso + 1
  }
  const dv = 11 - (soma % 11)
  return dv === 0 || dv === 10 || dv === 11 ? 1 : dv
}

// "08.03.2027" (formato BB) ou ISO -> ISO
export const isoDeDataBB = (v: unknown) => {
  const s = String(v ?? "")
  const m = s.match(/^(\d{2})\.(\d{2})\.(\d{4})$/)
  if (m) return `${m[3]}-${m[2]}-${m[1]}`
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : ""
}

// Código de barras (44) e linha digitável (47) a partir da requisição montada.
export const codigoBarrasDaRequisicao = (req: BoletoCapt) => {
  const nn17 = digitos(req?.numeroTituloCliente).slice(-17)
  const venc = isoDeDataBB(req?.dataVencimento)
  const valor = Math.round(num(req?.valorOriginal) * 100)
  const carteira = String(req?.numeroCarteira ?? "").padStart(2, "0").slice(-2)
  if (nn17.length !== 17 || !venc || !(valor > 0) || valor > 9999999999) return null
  const fator = String(fatorVencimento(venc)).padStart(4, "0")
  const livre = "000000" + nn17 + carteira
  const semDv = "0019" + fator + String(valor).padStart(10, "0") + livre
  const cb = semDv.slice(0, 4) + modulo11Barras(semDv) + semDv.slice(4)
  return { codigoBarras: cb, linhaDigitavel: linhaDoCodigoBarras(cb) }
}

// Linha digitável (47) de um código de barras (44).
export const linhaDoCodigoBarras = (cb: string) => {
  const c1 = cb.slice(0, 4) + cb.slice(19, 24)
  const c2 = cb.slice(24, 34)
  const c3 = cb.slice(34, 44)
  return c1 + modulo10(c1) + c2 + modulo10(c2) + c3 + modulo10(c3) + cb[4] + cb.slice(5, 19)
}

// Código de barras com outro vencimento (prorrogação): troca o fator e refaz o DV.
export const codigoBarrasComVencimento = (cb: string, iso: string) => {
  const d = digitos(cb)
  if (d.length !== 44 || !isoDeDataBB(iso)) return null
  const semDv = d.slice(0, 4) + String(fatorVencimento(isoDeDataBB(iso))).padStart(4, "0") + d.slice(9)
  const novo = semDv.slice(0, 4) + modulo11Barras(semDv) + semDv.slice(4)
  return { codigoBarras: novo, linhaDigitavel: linhaDoCodigoBarras(novo) }
}

// Confere a requisição pronta (inclusive depois de editada na tela de pendências)
// antes de enviar ao BB. Devolve a lista do que falta ou está errado (vazia = ok).
export const validarRequisicao = (r: BoletoCapt): string[] => {
  const erros: string[] = []
  const p = r?.pagador || {}
  const data = (v: unknown) => /^\d{2}\.\d{2}\.\d{4}$/.test(String(v ?? ""))
  if (!r?.numeroConvenio) erros.push("convênio")
  if (!r?.numeroCarteira) erros.push("carteira")
  if (r?.numeroVariacaoCarteira == null || r?.numeroVariacaoCarteira === "") erros.push("variação da carteira")
  if (digitos(r?.numeroTituloCliente).length !== 20) erros.push("Nosso Número")
  if (!String(r?.numeroTituloBeneficiario ?? "").trim()) erros.push("número do documento (seu número)")
  if (!(num(r?.valorOriginal) > 0)) erros.push("valor")
  if (!data(r?.dataVencimento)) erros.push("data de vencimento")
  if (!data(r?.dataEmissao)) erros.push("data de emissão")
  if (data(r?.dataVencimento) && data(r?.dataEmissao) &&
      isoDeDataBB(r.dataVencimento) < isoDeDataBB(r.dataEmissao)) erros.push("vencimento antes da emissão")
  const cic = digitos(p.numeroInscricao)
  if (!cic || ![1, 2].includes(Number(p.tipoInscricao))) erros.push("CPF/CNPJ do pagador")
  if (!String(p.nome ?? "").trim()) erros.push("nome do pagador")
  if (!String(p.endereco ?? "").trim()) erros.push("endereço do pagador")
  if (String(digitos(p.cep)).length !== 8) erros.push("CEP do pagador")
  if (!String(p.cidade ?? "").trim()) erros.push("cidade do pagador")
  if (!String(p.bairro ?? "").trim()) erros.push("bairro do pagador")
  if (!/^[A-Z]{2}$/.test(String(p.uf ?? "").toUpperCase())) erros.push("UF do pagador")
  const bf = r?.beneficiarioFinal
  if (bf && (bf.nome || bf.numeroInscricao)) {
    const n = digitos(bf.numeroInscricao).length
    if (!String(bf.nome ?? "").trim()) erros.push("nome do sacador avalista")
    if (!n || ![1, 2].includes(Number(bf.tipoInscricao))) erros.push("CPF/CNPJ do sacador avalista")
  }
  if (Number(r?.multa?.tipo) > 0 && (!data(r?.multa?.data) || !(num(r?.multa?.valor ?? r?.multa?.porcentagem) > 0))) erros.push("multa (data e valor)")
  if (Number(r?.desconto?.tipo) > 0 && (!data(r?.desconto?.dataExpiracao) || !(num(r?.desconto?.valor ?? r?.desconto?.porcentagem) > 0))) erros.push("desconto (data e valor)")
  if (Number(r?.jurosMora?.tipo) > 0 && !(num(r?.jurosMora?.valor ?? r?.jurosMora?.porcentagem) > 0)) erros.push("juros (valor)")
  return erros
}
