// Boleto no padrão Banco do Brasil (banco 001) — ficha de compensação FEBRABAN.
// Os dados vêm do registro feito na API Cobranças v2 (tabela capt_boletos_bb,
// gravada pela Edge Function bb-registrar-boleto): linha digitável, código de
// barras e Nosso Número são os devolvidos pelo BB, nunca calculados aqui.
import JsBarcode from 'jsbarcode'
import { supabase } from '../lib/supabase'

// Beneficiário do convênio de cobrança BB (convênio 3687748, carteira 17/019).
export const BB_BENEFICIARIO = {
  nome: 'CAPT ADMINISTRAÇÃO DE PAGAMENTOS LTDA',
  cnpj: '08.035.579/0001-30',
  agencia: '3515-7',
  conta: '7790-9',
}

export class BoletoNaoRegistradoBBError extends Error {
  constructor(boleto) {
    const doc = boleto?.numero_documento ? `O boleto ${boleto.numero_documento}` : 'O boleto'
    super(`${doc} ainda não foi registrado no Banco do Brasil. Use Ações → Registrar (ou Solicitar registro) antes de gerar o PDF.`)
    this.name = 'BoletoNaoRegistradoBBError'
  }
}

// Escolhe o registro que vale: o de PRODUÇÃO tem prioridade sobre os de teste
// (homologação/sandbox); entre os do mesmo tipo, o mais recente (a lista vem desc).
// Registro de fato ('registrado') vale mais que a solicitação ('solicitado', ainda
// aguardando um Master confirmar), que já traz código de barras e linha digitável.
const melhorRegistro = (atual, novo) => {
  if (!atual) return novo
  const reg = (r) => r.status !== 'solicitado'
  if (reg(novo) !== reg(atual)) return reg(novo) ? novo : atual
  return novo.ambiente === 'producao' && atual.ambiente !== 'producao' ? novo : atual
}

// Registros BB dos boletos ('registrado' ou 'solicitado'): o registrado de produção,
// senão o mais recente. Solicitação pendente fica com status 'solicitado'.
// Retorna Map<boletoId, registro>.
export const getRegistrosBB = async (boletoIds) => {
  const ids = [...new Set((boletoIds || []).map(String).filter(id => /^[0-9a-f-]{36}$/i.test(id)))]
  const mapa = new Map()
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase
      .from('capt_boletos_bb')
      .select('boleto_id, ambiente, numero_carteira, numero_variacao, numero_titulo_cliente, linha_digitavel, codigo_barras, beneficiario, requisicao, registrado_em, status, solicitado_em')
      .in('status', ['registrado', 'solicitado'])
      .in('boleto_id', ids.slice(i, i + 200))
      .order('created_at', { ascending: false })
    if (error) throw new Error('Erro ao buscar registro no Banco do Brasil: ' + error.message)
    for (const r of data || []) mapa.set(String(r.boleto_id), melhorRegistro(mapa.get(String(r.boleto_id)), r))
  }
  return mapa
}

// Registros BB de títulos da OPEITE, por NUM_LANCAMENTO -> Map(lancamento -> registro).
export const getRegistrosBBPorLancamento = async (lancamentos) => {
  const lancs = [...new Set((lancamentos || []).map(Number).filter(n => Number.isFinite(n) && n > 0))]
  const mapa = new Map()
  for (let i = 0; i < lancs.length; i += 200) {
    const { data, error } = await supabase
      .from('capt_boletos_bb')
      .select('boleto_id, num_lancamento, ambiente, numero_carteira, numero_variacao, numero_titulo_cliente, linha_digitavel, codigo_barras, beneficiario, requisicao, registrado_em, status, solicitado_em')
      .in('status', ['registrado', 'solicitado'])
      .in('num_lancamento', lancs.slice(i, i + 200))
      .order('created_at', { ascending: false })
    if (error) throw new Error('Erro ao buscar registro no Banco do Brasil: ' + error.message)
    for (const r of data || []) mapa.set(String(r.num_lancamento), melhorRegistro(mapa.get(String(r.num_lancamento)), r))
  }
  return mapa
}

// ---------------------------------------------------------------- formatação
const dig = (v) => String(v ?? '').replace(/\D/g, '')

const formatMoeda = (v) => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(',', '.'))
  return (Number.isFinite(n) ? n : 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

// "05.12.2026" (formato da API do BB) ou ISO -> "05/12/2026"
const formatData = (v) => {
  if (!v) return ''
  const s = String(v)
  let m = s.match(/^(\d{2})\.(\d{2})\.(\d{4})/)
  if (m) return `${m[1]}/${m[2]}/${m[3]}`
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (m) return `${m[3]}/${m[2]}/${m[1]}`
  const d = v instanceof Date ? v : new Date(s)
  return isNaN(d) ? '' : d.toLocaleDateString('pt-BR')
}

// 47 dígitos -> "00190.00009 03687.748009 00000.042172 1 15400000150050"
export const formatLinhaDigitavelBB = (linha) => {
  const d = dig(linha)
  if (d.length !== 47) return String(linha || '')
  return `${d.slice(0, 5)}.${d.slice(5, 10)} ${d.slice(10, 15)}.${d.slice(15, 21)} ` +
    `${d.slice(21, 26)}.${d.slice(26, 32)} ${d.slice(32, 33)} ${d.slice(33)}`
}

// Nosso Número impresso: convênio de 7 dígitos + sequencial (17 dígitos, sem o '000').
export const nossoNumeroImpresso = (numeroTituloCliente) => {
  const d = dig(numeroTituloCliente)
  return d.length === 20 && d.startsWith('000') ? d.slice(3) : d
}

// Nosso Número a exibir: o do Banco do Brasil quando o título está registrado no BB
// (17 dígitos), senão o nosso_numero de origem.
export const nossoNumeroExibido = (boleto) =>
  boleto?._registroBB?.numero_titulo_cliente
    ? nossoNumeroImpresso(boleto._registroBB.numero_titulo_cliente)
    : (boleto?.nosso_numero || '')

const cpfCnpj = (v) => {
  const d = dig(v)
  if (d.length === 11) return d.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4')
  if (d.length === 14) return d.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5')
  return String(v || '')
}

// Agência/Código do Beneficiário: o do convênio; se o BB devolver outra agência
// (ex.: dados de teste do sandbox), mostra a que veio do BB.
const agenciaCodigo = (reg) => {
  const ag = reg?.beneficiario?.agencia
  const cc = reg?.beneficiario?.contaCorrente
  if (ag && Number(ag) !== Number(dig(BB_BENEFICIARIO.agencia).slice(0, -1))) {
    return `${ag}${cc ? ` / ${cc}` : ''}`
  }
  return `${BB_BENEFICIARIO.agencia} / ${BB_BENEFICIARIO.conta}`
}

// Linhas de instrução a partir do que foi registrado no BB.
const instrucoes = (req) => {
  const linhas = []
  const msg = String(req?.mensagemBloquetoOcorrencia || '')
  for (let i = 0; i < msg.length; i += 55) {
    const l = msg.slice(i, i + 55).trim()
    if (l) linhas.push(l)
  }
  const j = req?.jurosMora
  if (j?.tipo === 1 && j.valor > 0) linhas.push(`APÓS O VENCIMENTO, MORA DE R$ ${formatMoeda(j.valor)} POR DIA DE ATRASO`)
  if (j?.tipo === 2 && j.porcentagem > 0) linhas.push(`APÓS O VENCIMENTO, JUROS DE ${formatMoeda(j.porcentagem)}% AO MÊS`)
  const mu = req?.multa
  if (mu?.tipo === 1 && mu.valor > 0) linhas.push(`A PARTIR DE ${formatData(mu.data)}, MULTA DE R$ ${formatMoeda(mu.valor)}`)
  if (mu?.tipo === 2 && mu.porcentagem > 0) linhas.push(`A PARTIR DE ${formatData(mu.data)}, MULTA DE ${formatMoeda(mu.porcentagem)}%`)
  const de = req?.desconto
  if (de?.tipo === 1 && de.valor > 0) linhas.push(`ATÉ ${formatData(de.dataExpiracao)}, DESCONTO DE R$ ${formatMoeda(de.valor)}`)
  if (de?.tipo === 2 && de.porcentagem > 0) linhas.push(`ATÉ ${formatData(de.dataExpiracao)}, DESCONTO DE ${formatMoeda(de.porcentagem)}%`)
  return linhas
}

const desenharCodigoBarras = (doc, codigo, x, y, w, h) => {
  const canvas = document.createElement('canvas')
  JsBarcode(canvas, dig(codigo), {
    format: 'ITF', displayValue: false, width: 2, height: 100, margin: 0,
    background: '#ffffff', lineColor: '#000000',
  })
  doc.addImage(canvas.toDataURL('image/png'), 'PNG', x, y, w, h)
}

// ------------------------------------------------------------------- render
// Desenha a ficha de compensação BB a partir de startY (mm). Ocupa ~106 mm.
export const renderFichaCompensacaoBB = async (doc, boleto, reg, startY) => {
  const M = 10, CW = 190
  const RX = M + CW - 48          // início da coluna da direita
  const RW = 48
  const ROW = 7
  const req = reg.requisicao || {}

  const label = (t, x, y) => { doc.setFont('helvetica', 'normal'); doc.setFontSize(5.5); doc.text(t, x + 1, y + 2.3) }
  const valor = (t, x, y, opts = {}) => {
    doc.setFont('helvetica', opts.bold ? 'bold' : 'normal'); doc.setFontSize(opts.size || 8)
    if (opts.right) doc.text(String(t ?? ''), x - 1, y + 5.6, { align: 'right' })
    else doc.text(String(t ?? ''), x + 1, y + 5.6, { maxWidth: opts.maxWidth })
  }

  doc.setDrawColor(0); doc.setTextColor(0, 0, 0); doc.setLineWidth(0.2)
  let y = startY

  // Cabeçalho: Banco do Brasil | 001-9 | linha digitável
  doc.setFont('helvetica', 'bold'); doc.setFontSize(12)
  doc.text('Banco do Brasil', M, y + 6)
  doc.setLineWidth(0.5)
  doc.line(M + 36, y + 1, M + 36, y + 8)
  doc.line(M + 54, y + 1, M + 54, y + 8)
  doc.setFontSize(14)
  doc.text('001-9', M + 45, y + 6.3, { align: 'center' })
  doc.setFontSize(10.5)
  doc.text(formatLinhaDigitavelBB(reg.linha_digitavel), M + CW, y + 6.3, { align: 'right' })
  doc.line(M, y + 8.5, M + CW, y + 8.5)
  doc.setLineWidth(0.2)
  y += 8.5

  const topo = y
  const hLinha = (yy, x1 = M) => doc.line(x1, yy, M + CW, yy)

  // Local de pagamento | Vencimento
  label('Local de pagamento', M, y)
  valor('PAGÁVEL EM QUALQUER BANCO ATÉ O VENCIMENTO', M, y)
  label('Vencimento', RX, y)
  valor(formatData(req.dataVencimento || boleto.data_vencimento), M + CW, y, { bold: true, right: true })
  y += ROW; hLinha(y)

  // Beneficiário | Agência/Código do Beneficiário
  label('Beneficiário', M, y)
  valor(`${BB_BENEFICIARIO.nome} - CNPJ ${BB_BENEFICIARIO.cnpj}`, M, y, { size: 7.5, maxWidth: RX - M - 2 })
  label('Agência/Código do Beneficiário', RX, y)
  valor(agenciaCodigo(reg), M + CW, y, { right: true })
  y += ROW; hLinha(y)

  // Data doc | Nº doc | Espécie doc | Aceite | Data processamento | Nosso número
  const lw = RX - M
  const c = [0, 0.2, 0.45, 0.62, 0.74].map(f => M + lw * f)
  label('Data do documento', c[0], y); valor(formatData(req.dataEmissao || boleto.data_emissao), c[0], y)
  label('Nº do documento', c[1], y); valor(req.numeroTituloBeneficiario || boleto.numero_documento || '', c[1], y)
  label('Espécie doc.', c[2], y); valor('DM', c[2], y)
  label('Aceite', c[3], y); valor(req.codigoAceite || 'N', c[3], y)
  label('Data processamento', c[4], y); valor(formatData(reg.registrado_em || reg.solicitado_em), c[4], y)
  label('Nosso número', RX, y); valor(nossoNumeroImpresso(reg.numero_titulo_cliente), M + CW, y, { right: true })
  for (const x of c.slice(1)) doc.line(x, y, x, y + ROW)
  y += ROW; hLinha(y)

  // Uso do banco | Carteira | Espécie | Quantidade | Valor | (=) Valor do documento
  const carteira = `${reg.numero_carteira ?? req.numeroCarteira ?? ''}/${String(reg.numero_variacao ?? req.numeroVariacaoCarteira ?? '').padStart(3, '0')}`
  label('Uso do banco', c[0], y)
  label('Carteira', c[1], y); valor(carteira, c[1], y)
  label('Espécie', c[2], y); valor('R$', c[2], y)
  label('Quantidade', c[3], y)
  label('Valor', c[4], y)
  label('(=) Valor do documento', RX, y)
  valor(formatMoeda(req.valorOriginal ?? boleto.valor), M + CW, y, { bold: true, right: true })
  for (const x of c.slice(1)) doc.line(x, y, x, y + ROW)
  y += ROW; hLinha(y)

  // Instruções | deduções e acréscimos (boleto só com código de barras, sem QR Pix)
  const INST_H = ROW * 5
  label('Instruções (texto de responsabilidade do beneficiário)', M, y)
  doc.setFont('helvetica', 'normal'); doc.setFontSize(7)
  let iy = y + 6
  for (const l of instrucoes(req)) {
    doc.text(l, M + 1, iy, { maxWidth: RX - M - 3 }); iy += 3.4
    if (iy > y + INST_H - 1) break
  }
  const colDir = ['(-) Desconto / Abatimento', '(-) Outras deduções', '(+) Mora / Multa', '(+) Outros acréscimos', '(=) Valor cobrado']
  colDir.forEach((t, i) => {
    label(t, RX, y + ROW * i)
    if (i > 0) hLinha(y + ROW * i, RX)
  })
  y += INST_H; hLinha(y)

  // Linha vertical da coluna da direita (do topo até aqui)
  doc.line(RX, topo, RX, y)

  // Pagador
  label('Pagador', M, y)
  const end = [boleto.sacado_endereco, boleto.sacado_numero, boleto.sacado_complemento].filter(Boolean).join(', ')
  const cidade = [
    boleto.sacado_bairro,
    [boleto.sacado_cidade, boleto.sacado_uf].filter(Boolean).join(' - '),
    boleto.sacado_cep ? `CEP ${boleto.sacado_cep}` : '',
  ].filter(Boolean).join(', ')
  doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5)
  doc.text(`${String(boleto.sacado_nome || req.pagador?.nome || '').toUpperCase()} - CPF/CNPJ: ${cpfCnpj(boleto.sacado_cic || req.pagador?.numeroInscricao)}`, M + 1, y + 5.5, { maxWidth: CW - 2 })
  doc.setFont('helvetica', 'normal'); doc.setFontSize(7)
  if (end) doc.text(end.toUpperCase(), M + 1, y + 9, { maxWidth: CW - 2 })
  if (cidade) doc.text(cidade.toUpperCase(), M + 1, y + 12.3, { maxWidth: CW - 2 })
  y += 14; hLinha(y)

  // Sacador/Avalista (beneficiário final, se informado no registro)
  const bf = req.beneficiarioFinal
  label('Sacador/Avalista', M, y)
  if (bf?.nome) {
    doc.setFont('helvetica', 'normal'); doc.setFontSize(7)
    doc.text(`${bf.nome} - CPF/CNPJ: ${cpfCnpj(bf.numeroInscricao)}`, M + 25, y + 2.6)
  }
  y += 4; hLinha(y)

  // Código de barras (ITF 2 de 5, ~103 x 13 mm) + autenticação mecânica
  doc.setFont('helvetica', 'normal'); doc.setFontSize(6)
  doc.text('Autenticação mecânica - Ficha de Compensação', M + CW, y + 2.5, { align: 'right' })
  if (dig(reg.codigo_barras).length === 44) {
    desenharCodigoBarras(doc, reg.codigo_barras, M, y + 2, 103, 13)
  }

  if (reg.ambiente && reg.ambiente !== 'producao') {
    doc.setFont('helvetica', 'bold'); doc.setFontSize(7); doc.setTextColor(200, 0, 0)
    doc.text(`AMBIENTE DE TESTE BB (${String(reg.ambiente).toUpperCase()}) - SEM VALOR`, M + CW, y + 12, { align: 'right' })
    doc.setTextColor(0, 0, 0)
  }
}
