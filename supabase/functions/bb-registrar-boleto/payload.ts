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
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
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
