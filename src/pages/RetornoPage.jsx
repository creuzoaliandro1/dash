import { useState, useRef, useEffect } from 'react'
import jsPDF from 'jspdf'
import { lerEntradasZip } from '../utils/zipEntries'
import RetDownloadModal from '../components/Retorno/RetDownloadModal'
import { prepararNovasRemessas, gerarNovasRemessas } from '../services/novasRemessasRet'
import autoTable from 'jspdf-autotable'
import { supabase } from '../lib/supabase'
import { vincularRetornoOpeite, gravarRetContacapt, getRetContacapt, vincularRetPorTituloValor, vincularRetPorVencTitulo, vincularRetPorCaptRegistrado, realinharLancaPorNossoNumero, syncTrocaCedentePorCaptRegistrado, getAllContas, resolverCorrentistaRet, backfillCorrentistaRet, uploadRetFiles, getDownloadUrlRet, retFileStorageKey, getOpeiteStatusMap, recomputarStatusRet, getContaInfo } from '../services/boletoService'

// ─── CNAB400 BMP — posições 1-indexed ────────────────────────────────────────
// Retorno Tipo 1 (registro de transação):
//   Pos 1        : Tipo = "1"
//   Pos 21       : Zero
//   Pos 22-24    : Carteira (3)
//   Pos 25-29    : Agência  (5)
//   Pos 30-36    : Conta corrente (7)
//   Pos 37       : DV conta (1)
//   Pos 38-52    : Controle participante / seu número (15)
//   Pos 53-62    : Complemento (10)
//   Pos 71-81    : Nosso número sem DV (11)
//   Pos 82       : DV nosso número (suprimido no retorno)
//   Pos 109-110  : Código de ocorrência (2)
//   Pos 111-116  : Data ocorrência DDMMAA (6)
//   Pos 117-126  : Número do documento (10)
//   Pos 127-146  : Nosso número banco (20)
//   Pos 147-152  : Data vencimento DDMMAA (6)
//   Pos 153-165  : Valor do título (13 = R$ com 2 decimais implícitos)
//   Pos 254-266  : Valor pago (13)
//   Pos 319-328  : Motivos das ocorrências (10 = 5×2)
//   Pos 395-400  : Sequencial (6)

const g = (line, s, e) => (line.substring(s - 1, e) || '').trim()
const gn = (line, s, e, dec = 0) => {
  const n = parseInt(line.substring(s - 1, e), 10) || 0
  return dec > 0 ? n / Math.pow(10, dec) : n
}

// Corrige defeito do banco emissor: em algumas ocorrencias (ex.: 02 Entrada Confirmada)
// a carteira sai com 2 digitos (deveria 3) e a agencia com 4 (deveria 5) -- um zero a
// menos em cada -- e o bloco e completado com 2 espacos antes do nosso numero p/ manter 400.
// Detecta pelos espacos nas posicoes 36-37 (que no formato correto sao digitos) e
// reconstroi o bloco 18-37; tudo a partir da posicao 38 ja vem alinhado.
const normalizarLinhaBug = (line) => {
  if (!line || line.length < 400 || line[0] !== '1') return line
  if (/\d/.test(line[35]) && /\d/.test(line[36])) return line   // ja correto
  const bloco = line.substring(17, 37)                            // posicoes 18-37 (20 chars)
  if (!bloco.endsWith('  ')) return line                          // padrao esperado do defeito
  const filler = bloco.substring(0, 4)
  const cart   = bloco.substring(4, 6)                            // carteira veio com 2 (deveria 3)
  const ag     = bloco.substring(6, 10)                           // agencia veio com 4 (deveria 5)
  const conta  = bloco.substring(10, 18)                          // conta 8 digitos
  const novoBloco = filler + cart.padStart(3, '0') + ag.padStart(5, '0') + conta
  return line.substring(0, 17) + novoBloco + line.substring(37)
}

const parseTipo1 = (line, arquivoNome, arquivoKey) => {
  const linhaOriginal = line
  line = normalizarLinhaBug(line)
  const motivosRaw = g(line, 319, 328)
  const motivosList = []
  for (let i = 0; i < 5; i++) {
    const m = (motivosRaw.substring(i * 2, i * 2 + 2) || '').trim()
    if (m && m !== '00') motivosList.push(m)
  }

  // Nosso número: retorno suprime zeros à esquerda e DV
  const nossoNumRaw = g(line, 71, 82)               // 12 chars
  const nossoNumSemDV = g(line, 71, 81)              // 11 chars sem DV
  // Normaliza para chave de lookup no DB (sem zeros à esquerda)
  const nossoNumeroBD = nossoNumSemDV.replace(/^0+/, '') || nossoNumSemDV

  return {
    tipo: '1',
    carteira: g(line, 22, 24),
    agencia: g(line, 25, 29),
    conta: g(line, 30, 36),
    controleParticipante: g(line, 38, 52),
    nossoNumeroRaw: nossoNumRaw,
    nossoNumero: nossoNumSemDV,
    nossoNumeroBD,
    codigoOcorrencia: g(line, 109, 110),
    dataOcorrencia: g(line, 111, 116),
    numeroDocumento: g(line, 117, 126),
    nossoNumeroBanco: g(line, 127, 146),
    dataVencimento: g(line, 147, 152),
    valorTitulo: gn(line, 153, 165, 2),
    valorPago: gn(line, 254, 266, 2),
    motivosList,
    // Campos completos p/ RET_CONTACAPT (posicoes fornecidas pelo cliente)
    tipoSacado: g(line, 2, 3),
    contaCedente: g(line, 30, 37),
    carteiraRet: g(line, 23, 24),
    bcoPgo: g(line, 166, 168),
    agenciaPgo: g(line, 170, 173),
    despesaCob: gn(line, 176, 188, 2),
    juros: gn(line, 202, 214, 2),
    abatimento: gn(line, 228, 240, 2),
    desconto: gn(line, 241, 253, 2),
    mora: gn(line, 267, 279, 2),
    outros: gn(line, 280, 292, 2),
    dataCredito: g(line, 296, 301),
    avalistaCic: g(line, 329, 342),
    avalistaNome: g(line, 343, 387),
    motivoRaw: line.substring(318, 328),
    sequencial: g(line, 395, 400),
    // Chave de igualdade entre RETs: posicoes 19-395 (ignora cedente 1-18 e sequencial 396-400)
    dedupKey: (line || '').substring(18, 395),
    // CAPT CAPITAL: linha inicia com 10259849652000148 (posicoes 1-18)
    isCaptCap: (line || '').startsWith('10259849652000148'),
    linhaRaw: linhaOriginal,
    arquivoNome,
    arquivoKey: arquivoKey || arquivoNome,
    // Identidade única da linha entre arquivos (inclui a chave de conteúdo do
    // arquivo, então arquivos de mesmo nome não colidem nos maps internos).
    _rid: (arquivoKey || arquivoNome) + '|' + g(line, 395, 400),
  }
}

const parseHeader = (line) => ({
  tipo: '0',
  tipoArquivo: g(line, 2, 2),       // "2" = retorno
  nomeCedente: g(line, 47, 76),
  dataGravacao: g(line, 95, 100),
})

const parseCNAB400Retorno = (text, arquivoNome, arquivoKey) => {
  const lines = text.split(/\r?\n/).filter(l => l.length >= 100)
  let header = null
  let trailer = null
  const registros = []

  for (const line of lines) {
    const tipo = line.charAt(0)
    if (tipo === '0') {
      header = parseHeader(line)
    } else if (tipo === '1') {
      registros.push(parseTipo1(line, arquivoNome, arquivoKey))
    } else if (tipo === '9') {
      trailer = { tipo: '9' }
    }
  }

  return { header, trailer, registros }
}

// ─── Ocorrências BMP ───────────────────────────────────────────────────────────
const OCORRENCIAS = {
  '02': 'Entrada confirmada',
  '03': 'Entrada rejeitada',
  '06': 'Liquidação normal',
  '09': 'Baixado automaticamente',
  '10': 'Baixado pelo banco',
  '11': 'Em ser (pendente)',
  '12': 'Abatimento concedido',
  '13': 'Abatimento cancelado',
  '14': 'Protesto do título',
  '16': 'Protesto rejeitado',
  '17': 'Liquidação após baixa',
  '18': 'Acerto depositária',
  '21': 'Acerto controle participante',
  '22': 'Pagamento cancelado',
  '24': 'Rejeitado - CEP irregular',
  '27': 'Baixa rejeitada',
  '28': 'Débito tarifas/custas',
  '29': 'Ocorrências do pagador',
  '32': 'Instrução rejeitada',
  '40': 'Estorno de pagamento',
}

const MOTIVOS_02 = {
  '00': 'Aceita', '01': 'Código banco inválido', '04': 'Código movimento não permitido',
  '15': 'Características incompatíveis', '17': 'Vencimento anterior à emissão',
  '21': 'Espécie inválida', '24': 'Data emissão inválida', '45': 'Nome pagador inválido',
  '46': 'Tipo/nº inscrição inválido', '47': 'Endereço não informado',
  '48': 'CEP inválido', '53': 'CPF/CNPJ inválido', '54': 'Pagador não informado',
  '86': 'Seu número inválido',
}
const MOTIVOS_03 = {
  '02': 'Código registro inválido',
  '03': 'Código ocorrência inválido',
  '04': 'Ocorrência não permitida para a carteira',
  '05': 'Código ocorrência não numérico',
  '06': 'Dados cadastrais do beneficiário incompletos',
  '07': 'Agência/conta/DV inválido',
  '08': 'Nosso número inválido',
  '09': 'Nosso número duplicado',
  '10': 'Carteira inválida',
  '11': 'Cadastro rejeitado',
  '13': 'Identificação emissão do boleto inválida',
  '16': 'Data de vencimento inválida',
  '18': 'Vencimento fora do prazo de operação',
  '20': 'Valor do título inválido',
  '21': 'Espécie do título inválida',
  '22': 'Espécie não permitida para a carteira',
  '23': 'Tipo pagamento não contratado',
  '24': 'Data de emissão inválida',
  '27': 'Valor/taxa de juros mora inválido',
  '28': 'Código do desconto inválido',
  '29': 'Valor desconto maior/igual ao valor do título',
  '30': 'Boleto não pode ter mais de três descontos',
  '31': 'Código de desconto deve ser igual em todos os registros',
  '32': 'Não pode haver mais de uma ocorrência de desconto para o mesmo código',
  '34': 'Valor do abatimento maior/igual ao valor do título',
  '35': 'Código juros título inválido',
  '36': 'Código multa título inválido',
  '37': 'UF do pagador inválido',
  '38': 'UF do beneficiário inválido',
  '39': 'Datas de desconto não podem se repetir no grupo',
  '40': 'Data de desconto anterior à data de emissão',
  '44': 'Código da moeda inválido',
  '45': 'Nome do pagador não informado',
  '46': 'Tipo/nº inscrição do pagador inválidos',
  '47': 'Endereço do pagador não informado',
  '48': 'CEP inválido',
  '49': 'CEP sem praça de cobrança',
  '50': 'CEP irregular — banco correspondente',
  '51': 'Tipo sacador/avalista inválido',
  '52': 'Identificador do sacador/avalista inválido',
  '53': 'Nome/razão social do sacador/avalista não informado',
  '59': 'Valor/percentual da multa inválido',
  '61': 'Parceiro não autorizado para esta conta',
  '62': 'Operador sem permissão para registrar boleto nessa conta',
  '63': 'Entrada para título já cadastrado',
  '65': 'Limite excedido',
  '79': 'Data de juros de mora inválida',
  '80': 'Data do desconto inválida',
  '86': 'Seu número inválido',
  '87': 'Data de multa inválida',
  '88': 'Documento do beneficiário inválido',
  '89': 'Boleto de proposta/depósito deve ser isento de juros',
  '90': 'Boleto de proposta/depósito deve ser isento de multa',
  '91': 'Boleto híbrido exige chave PIX cadastrada na conta',
  '92': 'Boleto híbrido: vencimento deve ser maior que a data atual',
  '93': 'Boleto híbrido: expiração deve ser maior que o vencimento',
  '94': 'Boleto híbrido: desconto deve ser entre hoje e o vencimento',
  '95': 'Saldo insuficiente para registrar o boleto',
  '96': 'Código de juros % dias corridos não permitido para modelo 01',
  '97': 'Código de barras já utilizado',
  '98': 'Conteúdo do texto informativo do beneficiário inválido',
  '99': 'Erro genérico',
}
const MOTIVOS_GENERICO = {
  '00': 'Aceita', '10': 'Baixa comandada pelo cliente',
  '15': 'Crédito indisponível',
  '16': 'Baixa por decurso prazo', '18': 'Pagamento parcial',
}

// Motivos de rejeição da ocorrência 32 (BMP MoneyPlus 274) — posições 319-328.
// Fonte: layout BMP CNAB400 (bmpdocs.moneyp.com.br) + layout 274 Grafeno.
// Obs.: '14' aqui NÃO é protesto; é rejeição por título já cedido a outro cedente.
const MOTIVOS_32 = {
  '00': 'Ocorrência aceita',
  '01': 'Código do banco inválido',
  '02': 'Código registro detalhe inválido',
  '04': 'Código de ocorrência não permitido para a carteira',
  '05': 'Código da ocorrência não numérico',
  '07': 'Agência/conta/DV inválido',
  '08': 'Nosso número inválido',
  '09': 'Nosso número duplicado',
  '10': 'Carteira inválida',
  '14': 'Boleto cedido para outro cedente',
  '15': 'Características da cobrança incompatíveis',
  '16': 'Data de vencimento inválida',
  '17': 'Data de vencimento anterior à data de emissão',
  '18': 'Vencimento fora do prazo de operação',
  '19': 'Título não protestável',
  '20': 'Valor do título inválido',
  '21': 'Espécie do título inválida',
  '22': 'Espécie não permitida para a carteira',
  '23': 'Tipo de pagamento não contratado',
  '24': 'Data de emissão inválida',
  '26': 'Código juros de mora inválido',
  '27': 'Valor/taxa juros de mora inválido',
  '28': 'Código de desconto inválido',
  '29': 'Valor do desconto maior/igual ao valor do título',
  '30': 'Desconto a conceder não confere',
  '31': 'Concessão de desconto — já existe desconto anterior',
  '33': 'Valor do abatimento inválido',
  '34': 'Valor do abatimento maior/igual ao valor do título',
  '36': 'Concessão de abatimento — já existe abatimento anterior',
  '41': 'Título com ordem de protesto emitida',
  '43': 'Título em cartório',
  '45': 'Nome do pagador não informado',
  '46': 'Tipo/número de inscrição do pagador inválidos',
  '47': 'Endereço do pagador não informado',
  '48': 'CEP inválido',
  '50': 'CEP referente a um banco correspondente',
  '52': 'Unidade da Federação inválida',
  '53': 'Tipo de inscrição do pagador/avalista inválidos',
  '60': 'Movimento para título não cadastrado',
  '65': 'Limite excedido',
  '66': 'Número de autorização inexistente',
  '85': 'Título com pagamento vinculado',
  '86': 'Seu número inválido',
  '99': 'Erro genérico',
}

const getMotivoDesc = (ocorrencia, motivo) => {
  if (!motivo) return ''
  const t = ocorrencia === '02' ? MOTIVOS_02 : ocorrencia === '03' ? MOTIVOS_03 : ocorrencia === '32' ? MOTIVOS_32 : MOTIVOS_GENERICO
  return t[motivo] || `Motivo ${motivo}`
}

// Quebra o campo MOTIVO (ate 5 codigos de 2 digitos, ex.: "5224534800") em "codigo - nome",
// ignorando "00"/vazios. Retorna array (um item por motivo).
const motivosDeLinha = (raw, ocorrencia) => {
  const str = String(raw || '')
  const out = []
  for (let i = 0; i < 5; i++) {
    const m = (str.substring(i * 2, i * 2 + 2) || '').trim()
    if (m && m !== '00') out.push(`${m} - ${getMotivoDesc(ocorrencia, m)}`)
  }
  return out
}

const ocorrenciaBadge = (cod) => {
  if (cod === '02') return 'bg-green-900/40 text-green-400 border-green-800'
  if (['03', '24'].includes(cod)) return 'bg-red-900/40 text-red-400 border-red-800'
  if (['06', '17'].includes(cod)) return 'bg-blue-900/40 text-blue-400 border-blue-800'
  if (cod === '11') return 'bg-yellow-900/40 text-yellow-400 border-yellow-800'
  if (['09', '10'].includes(cod)) return 'bg-orange-900/40 text-orange-400 border-orange-800'
  return 'bg-[#1a1a1a] text-[#d1d1d1] border-[#2a2a2a]'
}

// ─── Formatadores ──────────────────────────────────────────────────────────────
const parseDDMMAA = (s) => {
  if (!s || s.length !== 6 || !/^\d{6}$/.test(s)) return null
  const dd = s.slice(0, 2), mm = s.slice(2, 4), aa = s.slice(4, 6)
  const d = parseInt(dd, 10), m = parseInt(mm, 10)
  if (d < 1 || d > 31 || m < 1 || m > 12) return null   // data invalida (ex.: 000000, campos zerados/lixo)
  return `20${aa}-${mm}-${dd}`
}

const formatDataBR = (iso) => {
  if (!iso) return '—'
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[3]}/${m[2]}/${m[1].slice(2)}` : iso
}

const formatValorBR = (v) =>
  (v == null || isNaN(v)) ? '—' : Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2 })
const moneyDash = (v) => (v && Number(v) > 0) ? formatValorBR(v) : '—'
const txtDash = (v) => (String(v ?? '').trim() || '—')

// Monta a linha completa da RET_CONTACAPT a partir de um registro do .ret
const montarLinhaRet = (reg, arquivoNome, numLanca, metodo, arquivoKey) => {
  const nn = (reg.nossoNumeroRaw || '').trim().slice(0, 12)
  const dtOco = parseDDMMAA(reg.dataOcorrencia)
  const venc = parseDDMMAA(reg.dataVencimento)
  const dtCred = parseDDMMAA(reg.dataCredito)
  const num = numLanca != null ? String(numLanca) : null
  return {
    RETORNO: arquivoNome || null,
    ARQUIVO_KEY: arquivoKey || reg.arquivoKey || null,
    TIPO_SACADO: reg.tipoSacado || null,
    CONTA_CEDENTE: reg.contaCedente || null,
    CARTEIRA: reg.carteiraRet || null,
    NOSSO_NUMERO: nn || null,
    OCORRENCIA: reg.codigoOcorrencia || null,
    DT_OCORRENCIA: dtOco,
    NUM_TITULO: reg.numeroDocumento || null,
    IDENTIFICACAO: reg.nossoNumeroBanco || null,
    VENCIMENTO: venc,
    VR_TITULO: reg.valorTitulo ?? null,
    BCO_PGO: reg.bcoPgo || null,
    AGENCIA_PGO: reg.agenciaPgo || null,
    DESPESA_COB: reg.despesaCob ?? null,
    JUROS: reg.juros ?? null,
    ABATIMENTO: reg.abatimento ?? null,
    DESCONTO: reg.desconto ?? null,
    VR_PAGO: reg.valorPago ?? null,
    MORA: reg.mora ?? null,
    OUTROS: reg.outros ?? null,
    DT_CREDITO: dtCred,
    MOTIVO: reg.motivoRaw || null,
    AVALISTA_CIC: reg.avalistaCic || null,
    AVALISTA_NOME: reg.avalistaNome || null,
    NOME_CORRENTISTA: null,
    CIC_CORRENTISTA: null,
    STATUS: null,
    LINHA: reg.linhaRaw || null,
    LINHA_DIGITAVEL: null,
    NUM_LANCA: num,
    link_metodo: num != null ? (metodo || 'valor+venc+cic') : null,
    link_score: num != null ? (metodo === 'valor+venc+cic' ? 100 : metodo === 'valor+venc+titulo' ? 80 : 50) : null,
    hash_dedup: reg.dedupKey ? ('L|' + reg.dedupKey) : [arquivoNome || '', nn, reg.codigoOcorrencia || '', dtOco || '', Math.round((reg.valorTitulo || 0) * 100), reg.numeroDocumento || ''].join('|'),
  }
}

// ─── Consulta capt_boletos com matching hierárquico ───────────────────────────
// capt_boletos.nosso_numero é gravado SEM zeros à esquerda e SEM DV,
// formato idêntico ao nossoNumeroBD extraído do arquivo de retorno.
// Hierarquia: triple (nn+venc+valor) → dual (nn+valor) → single (nn)

const normNN = (n) => String(n || '').replace(/^0+/, '') || String(n)

const buscarBoletosDB = async (registros) => {
  const nossoNums = [...new Set(registros.map(r => r.nossoNumeroBD).filter(Boolean))]
  if (!nossoNums.length) return { mapaTriple: {}, mapaDual: {}, mapaSingle: {}, total: 0 }

  const { data, error } = await supabase
    .from('capt_boletos')
    .select('id, nosso_numero, data_vencimento, valor, sacado_nome, sacado_cic, numero_documento')
    .in('nosso_numero', nossoNums)

  if (error) console.warn('[RetornoPage] capt_boletos error:', error.message)
  console.log(`[RetornoPage] capt_boletos: ${nossoNums.length} nosso_numeros consultados → ${(data||[]).length} linha(s) retornadas`)
  if ((data||[]).length > 0) {
    console.log('[RetornoPage] amostra:', data.slice(0,3).map(r => `${r.nosso_numero} | ${r.sacado_nome}`))
  }

  const mapaTriple = {}
  const mapaDual   = {}
  const mapaSingle = {}

  for (const row of (data || [])) {
    const nn    = normNN(row.nosso_numero)
    const venc  = (row.data_vencimento || '').substring(0, 10)
    const cents = Math.round((parseFloat(row.valor) || 0) * 100)

    const kT = `${nn}_${venc}_${cents}`
    const kD = `${nn}_${cents}`
    const kS = nn

    if (!mapaTriple[kT]) mapaTriple[kT] = row
    if (!mapaDual[kD])   mapaDual[kD]   = row
    if (!mapaSingle[kS]) mapaSingle[kS] = row
  }

  return { mapaTriple, mapaDual, mapaSingle, total: (data || []).length }
}

// Cache em memória (sobrevive à navegação entre páginas e à remontagem do
// componente): os dados capturados dos .RET continuam aparecendo ao voltar à tela.
let _retArquivosCache = []
let _retBoletosDBCache = { mapaTriple: {}, mapaDual: {}, mapaSingle: {}, total: 0 }

// ─── Componente ───────────────────────────────────────────────────────────────
export default function RetornoPage() {
  // Usuário logado / perfil ativo — controla acesso (só Master anexa retorno) e
  // filtro por conta na tabela "Gravados em RET_CONTACAPT" (Master vê todas as contas).
  const user = JSON.parse(localStorage.getItem('user') || '{}')
  const userType = user.tipo || 'U'
  const isMaster = userType === 'M'
  const getActiveContaId = useRef(() => {
    const stored = localStorage.getItem('activeContaId')
    if (stored) return stored
    const u = JSON.parse(localStorage.getItem('user') || '{}')
    return u.id
  }).current
  const [contaDataRet, setContaDataRet] = useState(null)
  useEffect(() => {
    if (isMaster) return
    const activeId = getActiveContaId()
    if (!activeId) return
    getContaInfo(activeId).then(({ data }) => setContaDataRet(data || null)).catch(() => {})
  }, [])

  const [isDragging, setIsDragging] = useState(false)
  const [loading, setLoading] = useState(false)
  // Cada elemento: { nome, header, trailer, registros }
  const [arquivos, setArquivos] = useState(_retArquivosCache)
  const [boletosDB, setBoletosDB] = useState(_retBoletosDBCache)
  // Mantém o cache em memória sincronizado, para reidratar ao remontar a tela.
  useEffect(() => { _retArquivosCache = arquivos }, [arquivos])
  useEffect(() => { _retBoletosDBCache = boletosDB }, [boletosDB])
  const [dbDebug, setDbDebug] = useState('')   // info de debug do lookup
  const [searchTerm, setSearchTerm] = useState('')
  const [filtroOcorrencia, setFiltroOcorrencia] = useState('todos')
  const [filtroArquivo, setFiltroArquivo] = useState('todos')
  const [selectedRows, setSelectedRows] = useState(new Set())
  const [openActionsMenu, setOpenActionsMenu] = useState(false)
  const [showDownloadRet, setShowDownloadRet] = useState(false)
  const [vinculos, setVinculos] = useState({})       // chave -> { numLanca, cic }
  const [processandoRet, setProcessandoRet] = useState(false)
  const [retSalvos, setRetSalvos] = useState([])
  const [retSalvosAll, setRetSalvosAll] = useState([])   // sem filtro de conta (só usado internamente)
  const [loadingSalvos, setLoadingSalvos] = useState(false)
  const [opeiteStatusMap, setOpeiteStatusMap] = useState({})
  const loadSalvos = async () => {
    setLoadingSalvos(true)
    const { data } = await getRetContacapt()
    setRetSalvosAll(data || [])
    setLoadingSalvos(false)
  }
  useEffect(() => { loadSalvos() }, [])

  // Contas p/ resolver nome do cedente no filtro
  const [allContasRet, setAllContasRet] = useState([])
  useEffect(() => { getAllContas().then(({ data }) => setAllContasRet(data || [])).catch(() => {}) }, [])
  const normContaRet = (v) => { const t = String(v == null ? '' : v).trim(); return t.replace(/^0+/, '') || t }
  const nomeCedenteRet = (ced) => {
    const key = normContaRet(ced)
    const hit = allContasRet.find(c => normContaRet(c.conta) === key || normContaRet(c.cedente) === key)
    return hit ? hit.nome_correntista : ''
  }

  // Restringe a tabela "Gravados em RET_CONTACAPT" à conta do perfil logado — Master vê todas.
  useEffect(() => {
    let rows = retSalvosAll
    if (!isMaster) {
      const contaKey = contaDataRet ? normContaRet(contaDataRet.conta || contaDataRet.cedente) : null
      rows = contaKey ? rows.filter(r => normContaRet(r.CONTA_CEDENTE) === contaKey) : []
    }
    setRetSalvos(rows)
    ;(async () => {
      try {
        const lancas = [...new Set(rows.map(r => r.NUM_LANCA).filter(Boolean))]
        setOpeiteStatusMap(await getOpeiteStatusMap(lancas))
      } catch (e) { console.warn('[RetornoPage] getOpeiteStatusMap:', e?.message) }
    })()
  }, [retSalvosAll, contaDataRet, isMaster])

  // Busca livre + filtros da tabela Gravados em RET_CONTACAPT
  const [buscaSalvos, setBuscaSalvos] = useState('')
  const [showFiltroSalvos, setShowFiltroSalvos] = useState(false)
  const [svVencIni, setSvVencIni] = useState(''); const [svVencFim, setSvVencFim] = useState('')
  const [svDtOcoIni, setSvDtOcoIni] = useState(''); const [svDtOcoFim, setSvDtOcoFim] = useState('')
  const [svLancIni, setSvLancIni] = useState(''); const [svLancFim, setSvLancFim] = useState('')
  const [svVrIni, setSvVrIni] = useState(''); const [svVrFim, setSvVrFim] = useState('')
  const [svCedente, setSvCedente] = useState(''); const [svOcorrencia, setSvOcorrencia] = useState('')
  const [filtroLanc, setFiltroLanc] = useState(true)  // marcado=todos; desmarcado=só sem Nº Lançamento
  const svCedenteOptions = [...new Set(retSalvos.map(r => (r.CONTA_CEDENTE == null ? '' : String(r.CONTA_CEDENTE)).trim()).filter(Boolean))].sort()
  const svOcorrenciaOptions = [...new Set([
    ...Object.keys(OCORRENCIAS),
    ...retSalvos.map(r => (r.OCORRENCIA == null ? '' : String(r.OCORRENCIA)).trim()).filter(Boolean),
  ])].sort()

  // ── Seleção / ordenação / PDF da tabela RET_CONTACAPT ─────────────────────
  const [selSalvos, setSelSalvos] = useState(new Set())
  const [sortSalvos, setSortSalvos] = useState({ col: 'created_at', dir: 'desc' })
  const [openSalvosMenu, setOpenSalvosMenu] = useState(false)
  const [openSyncMenu, setOpenSyncMenu] = useState(false)
  const [vincTitVal, setVincTitVal] = useState(false)
  const handleVincTitVal = async () => {
    setVincTitVal(true)
    try {
      const res = await vincularRetPorTituloValor()
      await loadSalvos()
      alert(`Vínculo por Nº Título + Valor:\nRegistros sem lançamento: ${res.total}\nVinculados agora: ${res.atualizados}\nSem correspondência: ${res.semMatch}${res.falhas ? `\nFalhas: ${res.falhas}` : ''}`)
    } catch (e) {
      alert('Erro ao vincular: ' + (e?.message || e))
    } finally {
      setVincTitVal(false)
    }
  }
  const [vincVencTit, setVincVencTit] = useState(false)
  const handleVincVencTit = async () => {
    setVincVencTit(true)
    try {
      const res = await vincularRetPorVencTitulo()
      await loadSalvos()
      alert(`Vínculo por Vencimento + Nº Título:\nRegistros sem lançamento: ${res.total}\nVinculados agora: ${res.atualizados}\nSem correspondência: ${res.semMatch}${res.falhas ? `\nFalhas: ${res.falhas}` : ''}`)
    } catch (e) {
      alert('Erro ao vincular: ' + (e?.message || e))
    } finally {
      setVincVencTit(false)
    }
  }
  // Sincronizar › Num Lançamento + Digitável: roda nos registros JÁ gravados a mesma rotina do
  // "Vincular OPEITE + gravar", aproveitando antes o capt_registrado.num_lanca (por nosso número),
  // e ajusta TROCA_CEDENTE pelo capt_registrado.status (ativo -> true; devolvido -> false).
  const [vincLancDig, setVincLancDig] = useState(false)
  const handleNumLancaDigitavel = async () => {
    setOpenSyncMenu(false)
    setVincLancDig(true)
    try {
      const r0 = await vincularRetPorCaptRegistrado()
      if (r0.error) throw r0.error
      const r1 = await vincularRetPorTituloValor()
      const r2 = await vincularRetPorVencTitulo()
      const ra = await realinharLancaPorNossoNumero()
      const bf = await backfillCorrentistaRet()
      const st = await recomputarStatusRet()
      const tc = await syncTrocaCedentePorCaptRegistrado()
      await loadSalvos()
      alert(`Num Lançamento + Digitável:
Registros sem lançamento: ${r0.total}
Vinculados via Conta Capt (capt_registrado): ${r0.atualizados}${r0.ambiguos ? ` · ambíguos (nosso número com mais de um lançamento): ${r0.ambiguos}` : ''}
Nº Título+Valor: ${r1.atualizados} · Vencimento+Nº Título: ${r2.atualizados}
Realinhados ao lançamento ativo do mesmo nosso número (antes DC/CO): ${ra.atualizados}${ra.ambiguos ? ` · ambíguos (mais de um lançamento ativo): ${ra.ambiguos}` : ''}
Correntista / Linha digitável preenchidos: ${bf.atualizados}. STATUS atualizado: ${st.atualizados}.
Troca de Cedente — marcados (ativo): ${tc.marcados} · desmarcados (devolvido): ${tc.desmarcados}${tc.conflitos ? ` · não alterados (nosso número com ativo e devolvido): ${tc.conflitos}` : ''}${tc.error ? ` · erro: ${tc.error.message}` : ''}.${(r0.falhas || r1.falhas || r2.falhas || ra.falhas || bf.falhas || tc.falhas) ? `
Falhas: ${(r0.falhas || 0) + (r1.falhas || 0) + (r2.falhas || 0) + (ra.falhas || 0) + (bf.falhas || 0) + (tc.falhas || 0)}` : ''}`)
    } catch (e) {
      alert('Erro em Num Lançamento + Digitável: ' + (e?.message || e))
    } finally {
      setVincLancDig(false)
    }
  }
  const keySalvo = (r) => r.hash_dedup || [r.RETORNO, r.NOSSO_NUMERO, r.OCORRENCIA, r.VENCIMENTO, r.VR_TITULO, r.created_at].join('|')
  const salvoCols = [
    { key: 'NUM_LANCA', label: 'Nº Lança' },
    { key: 'NOSSO_NUMERO', label: 'Nosso Nº' },
    { key: 'NUM_TITULO', label: 'Nº Título' },
    { key: 'VENCIMENTO', label: 'Vencimento', type: 'date' },
    { key: 'VR_TITULO', label: 'Valor', type: 'num', align: 'right' },
    { key: 'CONTA_CEDENTE', label: 'Conta' },
    { key: 'NOME_CORRENTISTA', label: 'Correntista' },
    { key: 'CIC_CORRENTISTA', label: 'CIC' },
    { key: 'OCORRENCIA', label: 'Ocorrência' },
    { key: 'MOTIVO', label: 'Motivo' },
    { key: 'STATUS', label: 'Status' },
    { key: 'created_at', label: 'Gravado', type: 'date' },
    { key: 'OPEITE_STATUS', label: 'St. OPEITE' },
    { key: 'RETORNO', label: 'Arquivo' },
  ]
  const cmpSalvo = (a, b, col, type) => {
    let va = a[col], vb = b[col]
    if (type === 'num') { return (Number(va) || 0) - (Number(vb) || 0) }
    if (type === 'date') { return (va ? new Date(va).getTime() : 0) - (vb ? new Date(vb).getTime() : 0) }
    return String(va || '').localeCompare(String(vb || ''), 'pt-BR', { numeric: true })
  }
  const salvosFiltrados = retSalvos.filter(r => {
    // Busca livre em todas as colunas exibidas
    if (buscaSalvos.trim()) {
      const term = buscaSalvos.toLowerCase()
      const hay = [r.RETORNO, r.CONTA_CEDENTE, r.NOME_CORRENTISTA, r.CIC_CORRENTISTA, r.NOSSO_NUMERO, r.NUM_TITULO, r.OCORRENCIA, motivosDeLinha(r.MOTIVO, String(r.OCORRENCIA || '').trim()).join(' '), r.STATUS, r.VENCIMENTO, r.VR_TITULO, r.NUM_LANCA, r.created_at]
        .map(v => (v == null ? '' : String(v))).join(' | ').toLowerCase()
      if (!hay.includes(term)) return false
    }
    // Vencimento (intervalo) — coluna date 'YYYY-MM-DD'
    if (svVencIni && !(r.VENCIMENTO && r.VENCIMENTO >= svVencIni)) return false
    if (svVencFim && !(r.VENCIMENTO && r.VENCIMENTO <= svVencFim)) return false
    // Dt. Ocorrência (intervalo)
    if (svDtOcoIni && !(r.DT_OCORRENCIA && r.DT_OCORRENCIA >= svDtOcoIni)) return false
    if (svDtOcoFim && !(r.DT_OCORRENCIA && r.DT_OCORRENCIA <= svDtOcoFim)) return false
    // Nº de Lançamento (intervalo)
    if (svLancIni !== '' && !(r.NUM_LANCA != null && Number(r.NUM_LANCA) >= Number(svLancIni))) return false
    if (svLancFim !== '' && !(r.NUM_LANCA != null && Number(r.NUM_LANCA) <= Number(svLancFim))) return false
    // VR Título (intervalo)
    if (svVrIni !== '' && !(r.VR_TITULO != null && Number(r.VR_TITULO) >= Number(svVrIni))) return false
    if (svVrFim !== '' && !(r.VR_TITULO != null && Number(r.VR_TITULO) <= Number(svVrFim))) return false
    // Cedente
    if (svCedente !== '' && String(r.CONTA_CEDENTE || '').trim() !== svCedente) return false
    // Ocorrência
    if (svOcorrencia !== '' && String(r.OCORRENCIA || '').trim() !== svOcorrencia) return false
    // Lançamento: desmarcado mostra só os SEM correspondência de Nº Lançamento
    if (!filtroLanc && r.NUM_LANCA != null && String(r.NUM_LANCA).trim() !== '') return false
    return true
  })
  const salvosOrdenados = [...salvosFiltrados].sort((a, b) => {
    const col = salvoCols.find(c => c.key === sortSalvos.col)
    const r = cmpSalvo(a, b, sortSalvos.col, col?.type)
    return sortSalvos.dir === 'asc' ? r : -r
  })
  const toggleSortSalvos = (key) => setSortSalvos(cur => cur.col === key ? { col: key, dir: cur.dir === 'asc' ? 'desc' : 'asc' } : { col: key, dir: 'asc' })
  const toggleSelSalvo = (k) => setSelSalvos(prev => { const n = new Set(prev); n.has(k) ? n.delete(k) : n.add(k); return n })
  const allSalvosKeys = salvosOrdenados.map(keySalvo)
  const allSelSalvos = allSalvosKeys.length > 0 && allSalvosKeys.every(k => selSalvos.has(k))
  const toggleSelAllSalvos = () => setSelSalvos(() => allSelSalvos ? new Set() : new Set(allSalvosKeys))
  // Ações › Gerar novas remessas: um .REM (ocorrência 01) por conta com os títulos
  // marcados, cada um no seu .zip, todos baixados juntos num único .zip.
  const [gerandoNR, setGerandoNR] = useState('')
  const gerarNovasRemessasSalvos = async () => {
    setOpenSalvosMenu(false)
    const alvo = salvosOrdenados.filter(r => selSalvos.has(keySalvo(r)))
    if (!alvo.length) { alert('Marque ao menos um título.'); return }
    setGerandoNR('Buscando os títulos...')
    try {
      const { grupos, faltas } = await prepararNovasRemessas(alvo, allContasRet)
      const avisoFaltas = faltas.length ? `\n\nFicam de fora ${faltas.length} título(s):\n${faltas.slice(0, 15).join('\n')}${faltas.length > 15 ? `\n... e mais ${faltas.length - 15}` : ''}` : ''
      if (!grupos.length) { alert('Nenhuma remessa a gerar.' + avisoFaltas); return }
      const resumo = grupos.map(g => `• ${g.conta.conta || g.conta.cedente} — ${g.conta.nome_correntista || ''}: ${g.boletos.length} título(s)`).join('\n')
      if (!window.confirm(`Gerar ${grupos.length} remessa(s) CNAB400 (registro, ocorrência 01), uma por conta:\n\n${resumo}${avisoFaltas}\n\nO contador de remessas de cada conta será incrementado. Continuar?`)) return
      const res = await gerarNovasRemessas(grupos, setGerandoNR)
      const lista = res.arquivos.map(a => `• ${a.remName} — ${a.conta} (${a.quantidade})`).join('\n')
      alert(`${res.zipName ? `Arquivo ${res.zipName} baixado com ${res.arquivos.length} remessa(s):\n${lista}` : 'Nenhuma remessa gerada.'}${res.erros.length ? `\n\nErros:\n${res.erros.join('\n')}` : ''}`)
    } catch (e) {
      alert('Erro ao gerar novas remessas: ' + (e?.message || e))
    } finally {
      setGerandoNR('')
    }
  }
  const gerarPdfSalvos = () => {
    setOpenSalvosMenu(false)
    const alvo = selSalvos.size > 0 ? salvosOrdenados.filter(r => selSalvos.has(keySalvo(r))) : salvosOrdenados
    if (!alvo.length) { alert('Nenhum registro para gerar PDF'); return }
    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' })
    doc.setFillColor(255, 255, 255); doc.rect(0, 0, 297, 210, 'F')
    doc.setTextColor(0, 0, 0); doc.setFontSize(11); doc.setFont(undefined, 'bold')
    doc.text('RET_CONTACAPT — Registros gravados', 14, 13)
    doc.setFont(undefined, 'normal'); doc.setFontSize(8)
    doc.text(`Registros: ${alvo.length}`, 14, 19)
    autoTable(doc, {
      startY: 24,
      margin: { left: 14, right: 10 },
      head: [['Nº Lança', 'Nosso Nº', 'Nº Título', 'Vencimento', 'Valor', 'Conta', 'Correntista', 'CIC', 'Ocorrência', 'Motivo', 'Status', 'Gravado', 'Arquivo']],
      body: alvo.map(r => [
        r.NUM_LANCA || '—',
        (r.NOSSO_NUMERO || '').trim() || '—',
        (r.NUM_TITULO || '').trim() || '—',
        formatDataBR(r.VENCIMENTO),
        r.VR_TITULO != null ? formatValorBR(r.VR_TITULO) : '—',
        (r.CONTA_CEDENTE || '').trim() || '—',
        (r.NOME_CORRENTISTA || '').trim() || '—',
        (r.CIC_CORRENTISTA || '').trim() || '—',
        (() => { const oc = (r.OCORRENCIA || '').trim(); return oc ? (OCORRENCIAS[oc] ? `${oc} - ${OCORRENCIAS[oc]}` : oc) : '—' })(),
        motivosDeLinha(r.MOTIVO, (r.OCORRENCIA || '').trim()).join('\n') || '—',
        (r.STATUS || '').trim() || '—',
        r.created_at ? new Date(r.created_at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—',
        (r.RETORNO || '').replace(/\.[^.]+$/, '') || '—',
      ]),
      styles: { fontSize: 7, cellPadding: { top: 0.8, bottom: 0.8, left: 1, right: 1 }, overflow: 'linebreak', textColor: [0, 0, 0], fillColor: [255, 255, 255], lineColor: [200, 200, 200], lineWidth: 0.1 },
      headStyles: { fillColor: [230, 230, 230], textColor: [0, 0, 0], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [245, 245, 245] },
      columnStyles: { 4: { halign: 'right' } },
      theme: 'grid',
    })
    const now = new Date()
    const stamp = `${String(now.getDate()).padStart(2, '0')}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getFullYear()).slice(-2)}`
    doc.save(`ret_contacapt_${stamp}.pdf`)
  }
  const [erros, setErros] = useState([])
  const fileInputRef = useRef(null)

  // Todos os registros de todos os arquivos em uma lista plana
  const todosRegistros = arquivos.flatMap(a => a.registros)

  const processarArquivos = async (files) => {
    const arr = Array.from(files)
    const rets = arr.filter(f => /\.ret$/i.test(f.name))
    const zips = arr.filter(f => /\.zip$/i.test(f.name))
    if (!rets.length && !zips.length) {
      setErros(['Selecione arquivo(s) .RET ou um .ZIP contendo arquivos .RET'])
      return
    }

    setLoading(true)
    setErros([])

    const errosLista = []
    // Monta a lista de entradas { nome, text } a partir dos .RET soltos e dos .RET dentro dos .ZIP
    const entradas = []
    for (const f of rets) {
      try { entradas.push({ nome: f.name, text: await f.text() }) }
      catch (e) { errosLista.push(`${f.name}: ${e.message}`) }
    }
    for (const zf of zips) {
      try {
        // Lê entrada por entrada do diretório central: o banco envia zips com
        // arquivos de MESMO NOME e conteúdo diferente (o JSZip indexava por nome
        // e descartava os repetidos). Aqui todos são mantidos.
        const retEntries = lerEntradasZip(await zf.arrayBuffer()).filter(e => /\.ret$/i.test(e.name))
        if (!retEntries.length) { errosLista.push(`${zf.name}: nenhum arquivo .RET dentro do .zip`); continue }
        const dec = new TextDecoder('utf-8')
        for (const e of retEntries) {
          const base = e.name.split('/').pop()
          entradas.push({ nome: base, text: dec.decode(e.data) })
        }
      } catch (e) { errosLista.push(`${zf.name}: falha ao abrir o .zip — ${e.message}`) }
    }

    const novosArquivos = []
    for (const ent of entradas) {
      try {
        // Chave ÚNICA POR CONTEÚDO: arquivos de mesmo nome mas conteúdo diferente
        // recebem chaves diferentes e são tratados/gravados SEPARADAMENTE.
        const key = retFileStorageKey(ent.nome, ent.text)
        const { header, trailer, registros } = parseCNAB400Retorno(ent.text, ent.nome, key)
        if (!header) throw new Error('Header não encontrado')
        if (!registros.length) throw new Error('Sem registros de transação')
        novosArquivos.push({ nome: ent.nome, key, text: ent.text, header, trailer, registros })
      } catch (e) {
        errosLista.push(`${ent.nome}: ${e.message}`)
      }
    }

    if (errosLista.length) setErros(errosLista)

    // Acumula com arquivos já carregados, ignorando duplicatas apenas por CONTEÚDO
    // (mesma chave = mesmo nome E mesmo conteúdo). Arquivos homônimos com conteúdo
    // diferente têm chaves diferentes e ambos permanecem.
    // O Set também deduplica DENTRO do próprio lote (mesmo nome + mesmo conteúdo
    // repetido no zip ou entre zips), evitando linhas duplicadas na grade.
    const keysExistentes = new Set(arquivos.map(a => a.key || a.nome))
    const novosUnicos = novosArquivos.filter(a => {
      if (keysExistentes.has(a.key)) return false
      keysExistentes.add(a.key)
      return true
    })
    const listaFinal = [...arquivos, ...novosUnicos]
    setArquivos(listaFinal)
    setSelectedRows(new Set())

    // Busca em capt_registrado para todos os registros acumulados
    const todosRegs = listaFinal.flatMap(a => a.registros)
    const mapa = await buscarBoletosDB(todosRegs)
    setBoletosDB(mapa)

    setLoading(false)
  }

  const handleDrop = (e) => {
    e.preventDefault()
    setIsDragging(false)
    processarArquivos(Array.from(e.dataTransfer.files))
  }

  const handleFileInput = (e) => {
    processarArquivos(Array.from(e.target.files))
    e.target.value = ''
  }

  const removerArquivo = (chave) => {
    const novo = arquivos.filter(a => (a.key || a.nome) !== chave)
    setArquivos(novo)
    setSelectedRows(new Set())
    if (filtroArquivo === chave) setFiltroArquivo('todos')
    // Recalcula mapa
    const regs = novo.flatMap(a => a.registros)
    buscarBoletosDB(regs).then(setBoletosDB)
  }

  // ─── Enriquece registro com dados de capt_registrado (match hierárquico) ──
  const enriquecer = (reg) => {
    const vencISO = parseDDMMAA(reg.dataVencimento)
    const cents   = Math.round(reg.valorTitulo * 100)
    const kT = `${reg.nossoNumeroBD}_${vencISO || ''}_${cents}`
    const kD = `${reg.nossoNumeroBD}_${cents}`
    const kS = reg.nossoNumeroBD
    const db = boletosDB.mapaTriple?.[kT]
            || boletosDB.mapaDual?.[kD]
            || boletosDB.mapaSingle?.[kS]
            || {}
    const motivosDesc = reg.motivosList.map(m => getMotivoDesc(reg.codigoOcorrencia, m)).filter(Boolean)
    return {
      ...reg,
      nomeExibir: db.sacado_nome || '—',
      sacadoCic: db.sacado_cic || '',
      numeroTitulo: db.numero_documento || reg.numeroDocumento || reg.controleParticipante || '—',
      valorExibir: reg.valorTitulo,
      vencimentoExibir: formatDataBR(vencISO),
      ocorrenciaDesc: OCORRENCIAS[reg.codigoOcorrencia] || `Código ${reg.codigoOcorrencia}`,
      dataOcorrenciaFmt: formatDataBR(parseDDMMAA(reg.dataOcorrencia)),
      motivosDesc,
      achouNoDB: !!db.id,
    }
  }

  const getLista = () => {
    let list = todosRegistros.map(enriquecer)
    if (filtroArquivo !== 'todos') list = list.filter(r => r.arquivoKey === filtroArquivo)
    if (filtroOcorrencia !== 'todos') list = list.filter(r => r.codigoOcorrencia === filtroOcorrencia)
    const term = searchTerm.trim().toLowerCase()
    if (term) list = list.filter(r =>
      r.nomeExibir.toLowerCase().includes(term) ||
      r.numeroTitulo.toLowerCase().includes(term) ||
      r.nossoNumeroBD.toString().includes(term) ||
      r.ocorrenciaDesc.toLowerCase().includes(term) ||
      r.arquivoNome.toLowerCase().includes(term)
    )
    return list
  }

  const toggleRow = (key) => {
    const next = new Set(selectedRows)
    next.has(key) ? next.delete(key) : next.add(key)
    setSelectedRows(next)
  }

  const toggleAll = () => {
    const lista = getLista()
    if (selectedRows.size === lista.length && lista.length > 0) setSelectedRows(new Set())
    else setSelectedRows(new Set(lista.map(r => r._rid)))
  }

  // ─── Contadores globais ──────────────────────────────────────────────────────
  const contadores = todosRegistros.reduce((acc, r) => {
    acc[r.codigoOcorrencia] = (acc[r.codigoOcorrencia] || 0) + 1
    return acc
  }, {})
  const ocorrenciasPresentes = Object.keys(contadores).sort()

  // ─── Exportar PDF ──────────────────────────────────────────────────────────
  const handleExportarPDF = () => {
    const lista = getLista()
    const paraExportar = selectedRows.size > 0
      ? lista.filter(r => selectedRows.has(r._rid))
      : lista
    if (!paraExportar.length) { alert('Nenhum registro para exportar'); return }
    setOpenActionsMenu(false)

    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' })
    // Fundo branco explícito
    doc.setFillColor(255, 255, 255)
    doc.rect(0, 0, 210, 297, 'F')

    const nomeArqs = [...new Set(paraExportar.map(r => r.arquivoNome))].join(', ')
    doc.setTextColor(0, 0, 0)
    doc.setFontSize(11)
    doc.setFont(undefined, 'bold')
    doc.text('RETORNO CNAB 400 — BMP MONEYPLUS', 14, 13)
    doc.setFont(undefined, 'normal')
    doc.setFontSize(8)
    doc.text(`Arquivo(s): ${nomeArqs.substring(0, 90)}`, 14, 19)
    doc.text(`Registros: ${paraExportar.length}`, 14, 24)

    // Largura útil retrato A4 = 210 − 14 (esq) − 10 (dir) = 186 mm
    // Colunas fixas: Nome(48) + Título(20) + NossoNº(20) + Vencto(16) + Valor(20) + Ocorr(30) + DtOcorr(16) = 170
    // Motivo: 186 − 170 = 16 … mas overflow:linebreak vai expandir a linha; sum deixar auto
    autoTable(doc, {
      startY: 28,
      margin: { left: 14, right: 10 },
      head: [['Nome / Sacado', 'Nº Título', 'Nosso Nº', 'Vencto.', 'Valor (R$)', 'Ocorrência', 'Dt. Ocorr.', 'Motivo']],
      body: paraExportar.map(r => [
        r.nomeExibir,
        r.numeroTitulo,
        r.nossoNumeroBD,
        r.vencimentoExibir,
        r.valorExibir > 0 ? formatValorBR(r.valorExibir) : '—',
        `${r.codigoOcorrencia} – ${r.ocorrenciaDesc}`,
        r.dataOcorrenciaFmt,
        r.motivosDesc.join('; ') || '—',   // texto completo, sem substring
      ]),
      styles: {
        fontSize: 6.5,
        cellPadding: { top: 0.8, bottom: 0.8, left: 1, right: 1 },
        overflow: 'linebreak',             // quebra de linha para Motivo aparecer completo
        textColor: [0, 0, 0],
        fillColor: [255, 255, 255],
        lineColor: [200, 200, 200],
        lineWidth: 0.1,
      },
      headStyles: { fillColor: [230, 230, 230], textColor: [0, 0, 0], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [245, 245, 245] },
      columnStyles: {
        0: { cellWidth: 48 },             // Nome / Sacado
        1: { cellWidth: 20 },             // Nº Título
        2: { cellWidth: 20 },             // Nosso Nº
        3: { cellWidth: 16 },             // Vencto.
        4: { cellWidth: 20, halign: 'right' }, // Valor
        5: { cellWidth: 30 },             // Ocorrência
        6: { cellWidth: 16 },             // Dt. Ocorr.
        7: { cellWidth: 'auto' },         // Motivo — ocupa o restante e quebra linha se necessário
      },
      theme: 'grid',
    })

    const now = new Date()
    const stamp = `${String(now.getDate()).padStart(2,'0')}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getFullYear()).slice(-2)}`
    doc.save(`retorno_${stamp}.pdf`)
  }

  // ─── Importar: grava em RET_CONTACAPT SOMENTE os dados vindos dos .ret ─────────
  // Não vincula OPEITE, não resolve correntista, não roda sincronizações nem STATUS.
  const handleImportar = async () => {
    setOpenActionsMenu(false)
    const base = getLista()
    const alvo = selectedRows.size > 0
      ? base.filter(r => selectedRows.has(r._rid))
      : base
    if (!alvo.length) { alert('Nenhum registro para importar.'); return }
    // Descarta linhas iguais entre RETs (mesmas posicoes 19-395), mantendo a da CAPT CAPITAL
    const vistos = new Map()
    for (const r of alvo) {
      const k = r.dedupKey || r._rid
      const atual = vistos.get(k)
      if (!atual) { vistos.set(k, r); continue }
      if (r.isCaptCap && !atual.isCaptCap) vistos.set(k, r)
    }
    const alvoUnico = [...vistos.values()]
    const descartados = alvo.length - alvoUnico.length
    setProcessandoRet(true)
    try {
      // Sem Nº Lançamento/método: NUM_LANCA, link_*, correntista, STATUS e LINHA_DIGITAVEL ficam nulos
      const rows = alvoUnico.map(r => montarLinhaRet(r, r.arquivoNome, null, null, r.arquivoKey))
      try {
        const porChave = new Map()
        for (const r of alvoUnico) {
          if (porChave.has(r.arquivoKey)) continue
          const f = arquivos.find(a => (a.key || a.nome) === r.arquivoKey)
          if (f && f.text) porChave.set(r.arquivoKey, { key: r.arquivoKey, nome: r.arquivoNome, text: f.text })
        }
        const entradas = [...porChave.values()]
        if (entradas.length) await uploadRetFiles(entradas)
      } catch (e) { console.warn('[RetornoPage] uploadRetFiles:', e?.message) }
      const grav = await gravarRetContacapt(rows)
      loadSalvos()
      if (grav.error) {
        alert(`Erro ao importar: ${grav.error.message}`)
      } else {
        alert(`Importados ${rows.length} registro(s)${descartados ? ` (${descartados} descartado(s) por duplicidade entre RETs)` : ''}.\nGravados em RET_CONTACAPT: ${grav.inseridos}${grav.pulados ? ` (já existiam: ${grav.pulados})` : ''}${grav.falhas ? ` · falhas: ${grav.falhas}` : ''}.`)
      }
    } catch (e) {
      console.error('[RetornoPage] importar:', e)
      alert('Erro ao importar: ' + (e?.message || e))
    } finally {
      setProcessandoRet(false)
    }
  }

  // ─── Vincular OPEITE (valor+venc+cic) e gravar em RET_CONTACAPT ──────────────
  const handleVincularGravar = async () => {
    setOpenActionsMenu(false)
    const base = getLista()
    const alvo = selectedRows.size > 0
      ? base.filter(r => selectedRows.has(r._rid))
      : base
    if (!alvo.length) { alert('Nenhum registro para processar.'); return }
    // Descarta linhas iguais entre RETs (mesmas posicoes 19-395), mantendo a da CAPT CAPITAL
    const vistos = new Map()
    for (const r of alvo) {
      const k = r.dedupKey || r._rid
      const atual = vistos.get(k)
      if (!atual) { vistos.set(k, r); continue }
      if (r.isCaptCap && !atual.isCaptCap) vistos.set(k, r)   // prioridade CAPT CAPITAL
    }
    const alvoUnico = [...vistos.values()]
    const descartados = alvo.length - alvoUnico.length
    setProcessandoRet(true)
    try {
      const registros = alvoUnico.map(r => ({
        chave: r._rid,
        nossoNumeroBD: r.nossoNumeroBD,
        nossoNumeroRaw: (r.nossoNumeroRaw || r.nossoNumero || '').trim(),
        valorCents: Math.round((r.valorTitulo || 0) * 100),
        vencISO: parseDDMMAA(r.dataVencimento) || '',
        titulo: r.numeroDocumento,
      }))
      const res = await vincularRetornoOpeite(registros)
      const novo = { ...vinculos }
      const numByChave = {}
      const metByChave = {}
      let comLanc = 0
      res.forEach(x => { novo[x.chave] = { numLanca: x.numLanca, cic: x.cic, metodo: x.metodo }; numByChave[x.chave] = x.numLanca; metByChave[x.chave] = x.metodo; if (x.numLanca != null) comLanc++ })
      setVinculos(novo)
      const rows = alvoUnico.map(r => montarLinhaRet(r, r.arquivoNome, numByChave[r._rid], metByChave[r._rid], r.arquivoKey))
      // Resolve NOME_CORRENTISTA / CIC_CORRENTISTA cruzando OPEITE+SACADO / capt_boletos / capt_registrado / REGISTRADOS / REMESSAS
      try {
        const itens = alvoUnico.map(r => ({ key: r._rid, nosso: r.nossoNumeroBD, numLanca: numByChave[r._rid] }))
        const corr = await resolverCorrentistaRet(itens)
        rows.forEach((row, idx) => {
          const c = corr[alvoUnico[idx]._rid]
          if (c) { row.NOME_CORRENTISTA = c.nome; row.CIC_CORRENTISTA = c.cic; row.LINHA_DIGITAVEL = c.barcode }
        })
      } catch (e) { console.warn('[RetornoPage] resolverCorrentistaRet:', e?.message) }
      // Salva os arquivos .ret no Storage (bucket 'retornos') para download posterior.
      // Chaveado por CONTEÚDO (arquivoKey): arquivos homônimos ficam separados.
      try {
        const porChave = new Map()
        for (const r of alvoUnico) {
          if (porChave.has(r.arquivoKey)) continue
          const f = arquivos.find(a => (a.key || a.nome) === r.arquivoKey)
          if (f && f.text) porChave.set(r.arquivoKey, { key: r.arquivoKey, nome: r.arquivoNome, text: f.text })
        }
        const entradas = [...porChave.values()]
        if (entradas.length) await uploadRetFiles(entradas)
      } catch (e) { console.warn('[RetornoPage] uploadRetFiles:', e?.message) }
      const grav = await gravarRetContacapt(rows)
      // Alimenta NUM_LANCA dos gravados sem lançamento rodando as duas rotinas de sincronização
      let syncMsg = ''
      if (!grav.error) {
        try {
          const r1 = await vincularRetPorTituloValor()
          const r2 = await vincularRetPorVencTitulo()
          const ra = await realinharLancaPorNossoNumero()
          const bf = await backfillCorrentistaRet()
          const st = await recomputarStatusRet()
          syncMsg = `\nSincronização Nº Lançamento — Nº Título+Valor: ${r1.atualizados} vinculado(s); Vencimento+Nº Título: ${r2.atualizados} vinculado(s).${ra.atualizados ? `\nRealinhados ao lançamento ativo do mesmo nosso número (antes DC/CO): ${ra.atualizados} registro(s) em ${ra.grupos} boleto(s).` : ''}\nCorrentista preenchido (nome/CIC): ${bf.atualizados}. STATUS atualizado: ${st.atualizados}.`
        } catch (e) { console.warn('[RetornoPage] sync NUM_LANCA:', e?.message) }
      }
      loadSalvos()
      if (grav.error) {
        alert(`Vinculados ${comLanc}/${registros.length} ao OPEITE. Erro ao gravar: ${grav.error.message}`)
      } else {
        alert(`Processados ${rows.length} registro(s)${descartados ? ` (${descartados} descartado(s) por duplicidade entre RETs)` : ''}.\nVinculados ao OPEITE (Nº Lançamento): ${comLanc}.\nGravados em RET_CONTACAPT: ${grav.inseridos}${grav.pulados ? ` (já existiam: ${grav.pulados})` : ''}${grav.falhas ? ` · falhas: ${grav.falhas}` : ''}.${syncMsg}`)
      }
    } catch (e) {
      console.error('[RetornoPage] vincular/gravar:', e)
      alert('Erro ao processar: ' + (e?.message || e))
    } finally {
      setProcessandoRet(false)
    }
  }

  // storageKey = ARQUIVO_KEY do registro (chave por conteúdo); para registros
  // antigos sem ARQUIVO_KEY, cai no próprio nome (RETORNO). nome = rótulo do download.
  const handleDownloadRet = async (storageKey, nome) => {
    const chave = storageKey || nome
    if (!chave) return
    try {
      const { data, error } = await getDownloadUrlRet(chave, nome)
      if (error || !data) { alert('Arquivo .ret não encontrado no armazenamento. Ele passa a ser salvo a partir de novos processamentos.'); return }
      const a = document.createElement('a'); a.href = data; a.download = nome || chave
      document.body.appendChild(a); a.click(); a.remove()
    } catch (e) { alert('Erro ao baixar o .ret: ' + (e?.message || e)) }
  }

  const lista = getLista()
  const multiArquivo = arquivos.length > 1

  return (
    <div className="flex flex-col gap-4 flex-1 min-h-0 overflow-y-auto">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-white">Retorno CNAB400</h1>
          <p className="text-sm text-[#b3b3b3] mt-1">Processamento de arquivos de retorno BMP MoneyPlus</p>
        </div>
        {isMaster && (
          <button
            onClick={() => setShowDownloadRet(true)}
            className="p-2 text-[#d1d1d1] hover:text-white border border-[#2a2a2a] hover:border-[#444444] rounded transition"
            title="Baixar arquivos de retorno (.RET) salvos"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
            </svg>
          </button>
        )}
      </div>
      {showDownloadRet && <RetDownloadModal onClose={() => setShowDownloadRet(false)} />}

      {/* Upload — restrito a usuários Master */}
      {!isMaster && (
        <div className="bg-[#0a0a0a] border border-[#1f1f1f] rounded-lg px-6 py-3 text-xs text-[#b3b3b3]">
          Apenas usuários Master podem anexar/importar arquivos de retorno.
        </div>
      )}
      {isMaster && (
      <div
        onDragOver={(e) => { e.preventDefault(); setIsDragging(true) }}
        onDragLeave={(e) => { e.preventDefault(); setIsDragging(false) }}
        onDrop={handleDrop}
        className={`bg-[#0a0a0a] border-2 border-dashed rounded-lg px-6 py-4 transition ${
          isDragging ? 'border-white bg-[#111111]' : 'border-[#2a2a2a] hover:border-[#333333]'
        } ${loading ? 'opacity-50 pointer-events-none' : ''}`}
      >
        <div className="flex items-center gap-4">
          <svg className="w-5 h-5 text-[#b3b3b3] shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
          </svg>
          <div className="flex-1 min-w-0">
            <span className="text-white font-semibold text-sm">Importar Arquivo(s) de Retorno</span>
            <span className="text-[#b3b3b3] text-xs ml-2 hidden sm:inline">
              Arraste um ou mais .RET (ou um .ZIP com .RET) ou clique em Selecionar
            </span>
          </div>
          <label className="shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".ret,.zip"
              onChange={handleFileInput}
              disabled={loading}
              className="hidden"
            />
            <span className="px-4 py-1.5 bg-white text-black text-xs font-medium rounded hover:opacity-90 transition cursor-pointer inline-block whitespace-nowrap">
              {loading ? 'Processando...' : 'Selecionar arquivo(s)'}
            </span>
          </label>
        </div>

        {/* Lista de arquivos carregados */}
        {arquivos.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2 max-h-[50vh] overflow-y-auto">
            {arquivos.map((a) => (
              <div key={a.key || a.nome} className="flex items-center gap-2 bg-[#111111] border border-[#2a2a2a] rounded px-2.5 py-1">
                <svg className="w-3 h-3 text-[#b3b3b3]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
                <span className="text-white text-xs">{a.nome}</span>
                <span className="text-[#aaaaaa] text-xs">({a.registros.length} reg.)</span>
                <button
                  onClick={() => removerArquivo(a.key || a.nome)}
                  className="text-[#aaaaaa] hover:text-white transition ml-1"
                  title="Remover"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}

        {erros.length > 0 && (
          <div className="mt-2 flex flex-col gap-0.5">
            {erros.map((e, i) => (
              <span key={i} className="text-xs text-red-400 flex items-center gap-1">
                <svg className="w-3 h-3 shrink-0" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd"/>
                </svg>
                {e}
              </span>
            ))}
          </div>
        )}
      </div>
      )}

      {/* Resumo cards */}
      {arquivos.length > 0 && (
        <div className="shrink-0 flex flex-wrap gap-3 max-h-[25vh] overflow-y-auto">
          {arquivos.map((a) => (
            <div key={a.key || a.nome} className="bg-[#0a0a0a] border border-[#1f1f1f] rounded-lg px-4 py-2 flex flex-col min-w-0">
              <span className="text-[10px] text-[#b3b3b3] uppercase tracking-wider truncate max-w-[160px]" title={a.nome}>{a.nome}</span>
              <div className="flex items-center gap-3 mt-0.5">
                <span className="text-white text-xs font-medium">{a.registros.length} registros</span>
                {a.header?.dataGravacao && (
                  <span className="text-[#b3b3b3] text-xs">{formatDataBR(parseDDMMAA(a.header.dataGravacao))}</span>
                )}
              </div>
              {a.header?.nomeCedente && (
                <span className="text-[#aaaaaa] text-xs truncate max-w-[180px]">{a.header.nomeCedente}</span>
              )}
            </div>
          ))}
          {ocorrenciasPresentes.map(cod => (
            <div key={cod} className="bg-[#0a0a0a] border border-[#1f1f1f] rounded-lg px-4 py-2 flex flex-col">
              <span className="text-[10px] text-[#b3b3b3] uppercase tracking-wider whitespace-nowrap">{OCORRENCIAS[cod] || `Ocorr. ${cod}`}</span>
              <span className={`text-xs font-bold mt-0.5 ${
                cod === '02' ? 'text-green-400' :
                ['03','24'].includes(cod) ? 'text-red-400' :
                ['06','17'].includes(cod) ? 'text-blue-400' :
                cod === '11' ? 'text-yellow-400' : 'text-[#d1d1d1]'
              }`}>{contadores[cod]}</span>
            </div>
          ))}
        </div>
      )}

      {/* Filtros */}
      {todosRegistros.length > 0 && (
        <div className="flex gap-3 items-center flex-wrap">
          <div className="flex-1 min-w-48 relative">
            <input
              type="text"
              placeholder="Buscar por nome, título, nosso número..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full px-4 py-2 bg-[#111111] border border-[#2a2a2a] rounded-md text-white placeholder-[#b3b3b3] focus:border-white outline-none transition text-sm"
            />
            <svg className="absolute right-3 top-2.5 w-4 h-4 text-[#b3b3b3]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
          </div>

          {multiArquivo && (
            <select
              value={filtroArquivo}
              onChange={(e) => setFiltroArquivo(e.target.value)}
              className="px-3 py-2 bg-[#111111] border border-[#2a2a2a] rounded text-white text-sm focus:border-white outline-none"
            >
              <option value="todos">Todos os arquivos</option>
              {arquivos.map(a => {
                const dup = arquivos.filter(x => x.nome === a.nome).length > 1
                const suf = dup ? ` · #${(a.key || '').slice(-12, -8)}` : ''
                return <option key={a.key || a.nome} value={a.key || a.nome}>{a.nome}{suf}</option>
              })}
            </select>
          )}

          <select
            value={filtroOcorrencia}
            onChange={(e) => setFiltroOcorrencia(e.target.value)}
            className="px-3 py-2 bg-[#111111] border border-[#2a2a2a] rounded text-white text-sm focus:border-white outline-none"
          >
            <option value="todos">Todas ocorrências</option>
            {ocorrenciasPresentes.map(cod => (
              <option key={cod} value={cod}>{cod} – {OCORRENCIAS[cod] || cod}</option>
            ))}
          </select>

          <div className="relative ml-auto">
            <button
              onClick={() => setOpenActionsMenu(!openActionsMenu)}
              className="px-4 py-2 text-sm font-medium rounded transition bg-[#1a1a1a] text-white border border-[#2a2a2a] hover:bg-[#222222]"
            >
              Ações {selectedRows.size > 0 && `(${selectedRows.size})`}
            </button>
            {openActionsMenu && (
              <div className="absolute right-0 top-full mt-1 bg-[#1a1a1a] border border-[#2a2a2a] rounded shadow-lg z-50 min-w-52">
                <button
                  onClick={handleExportarPDF}
                  className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#2a2a2a] transition"
                >
                  📑 Exportar PDF {selectedRows.size > 0 ? `(${selectedRows.size} sel.)` : '(todos)'}
                </button>
                <button
                  onClick={handleImportar}
                  disabled={processandoRet}
                  className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#2a2a2a] transition disabled:opacity-50 border-t border-[#2a2a2a]"
                >
                  {processandoRet ? '\u23f3 Processando...' : `\ud83d\udce5 Importar ${selectedRows.size > 0 ? `(${selectedRows.size} sel.)` : '(todos)'}`}
                </button>
                <button
                  onClick={handleVincularGravar}
                  disabled={processandoRet}
                  className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#2a2a2a] transition disabled:opacity-50 border-t border-[#2a2a2a]"
                >
                  {processandoRet ? '\u23f3 Processando...' : `\ud83d\udd17 Vincular OPEITE + gravar RET_CONTACAPT ${selectedRows.size > 0 ? `(${selectedRows.size} sel.)` : '(todos)'}`}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tabela */}
      {todosRegistros.length > 0 && (
        <div className="shrink-0 max-h-[60vh] overflow-auto bg-[#0a0a0a] border border-[#1f1f1f] rounded-lg">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-[#111111] border-b border-[#2a2a2a] z-10">
              <tr className="[&>th]:px-3 [&>th]:py-2 [&>th]:text-left [&>th]:text-xs [&>th]:font-semibold [&>th]:text-white [&>th]:whitespace-nowrap">
                <th className="!text-center w-8">
                  <input type="checkbox"
                    checked={lista.length > 0 && selectedRows.size === lista.length}
                    onChange={toggleAll}
                    className="w-4 h-4 cursor-pointer accent-white"
                  />
                </th>
                {multiArquivo && <th>Arquivo</th>}
                <th>#</th>
                <th>Tipo Sac.</th>
                <th>Conta (030-037)</th>
                <th>Carteira</th>
                <th>Nosso Nº (071-082)</th>
                <th>Nº Lançamento</th>
                <th>Nome / Sacado</th>
                <th>Nº Título</th>
                <th>Identificação</th>
                <th>Ocorrência</th>
                <th>Dt. Ocorr.</th>
                <th>Vencimento</th>
                <th className="!text-right">VR Título</th>
                <th className="!text-right">VR Pago</th>
                <th>Bco Pgo</th>
                <th>Ag. Pgo</th>
                <th className="!text-right">Despesa</th>
                <th className="!text-right">Juros</th>
                <th className="!text-right">Abatim.</th>
                <th className="!text-right">Desconto</th>
                <th className="!text-right">Mora</th>
                <th className="!text-right">Outros</th>
                <th>Dt. Créd.</th>
                <th>Motivo</th>
                <th>Avalista CIC</th>
                <th>Avalista Nome</th>
              </tr>
            </thead>
            <tbody>
              {lista.map((r) => {
                const key = r._rid
                const sel = selectedRows.has(key)
                const nl = vinculos[key]?.numLanca
                return (
                  <tr
                    key={key}
                    onClick={() => toggleRow(key)}
                    className={`border-b border-[#1a1a1a] hover:bg-[#111111] transition cursor-pointer [&>td]:px-3 [&>td]:py-2 [&>td]:text-xs [&>td]:whitespace-nowrap ${sel ? 'bg-[#111111]' : ''}`}
                  >
                    <td className="!text-center">
                      <input type="checkbox" checked={sel}
                        onChange={() => toggleRow(key)}
                        onClick={e => e.stopPropagation()}
                        className="w-4 h-4 cursor-pointer accent-white"
                      />
                    </td>
                    {multiArquivo && (
                      <td className="text-[#aaaaaa] truncate max-w-[100px]" title={r.arquivoNome}>
                        {r.arquivoNome.replace(/\.[^.]+$/, '')}
                      </td>
                    )}
                    <td className="text-[#aaaaaa] font-mono">{r.sequencial}</td>
                    <td className="text-[#d1d1d1] font-mono">{txtDash(r.tipoSacado)}</td>
                    <td className="text-[#d1d1d1] font-mono">{txtDash(r.contaCedente)}</td>
                    <td className="text-[#d1d1d1] font-mono">{txtDash(r.carteiraRet)}</td>
                    <td className="text-[#d1d1d1] font-mono">{r.nossoNumeroBD}</td>
                    <td className="font-mono">
                      {nl != null
                        ? <span className="text-green-400">{nl}</span>
                        : (vinculos[key] ? <span className="text-[#aaaaaa]">—</span> : <span className="text-[#999999]"></span>)}
                    </td>
                    <td className="max-w-xs truncate" title={r.nomeExibir}>
                      <span className={r.achouNoDB ? 'text-white' : 'text-[#aaaaaa] italic'}>{r.nomeExibir}</span>
                    </td>
                    <td className="text-[#d1d1d1] font-mono">{txtDash(r.numeroDocumento)}</td>
                    <td className="text-[#d1d1d1] font-mono">{txtDash(r.nossoNumeroBanco)}</td>
                    <td>
                      <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs border font-medium ${ocorrenciaBadge(r.codigoOcorrencia)}`}>
                        {r.codigoOcorrencia} {r.ocorrenciaDesc}
                      </span>
                    </td>
                    <td className="text-[#d1d1d1]">{r.dataOcorrenciaFmt}</td>
                    <td className="text-[#d1d1d1]">{r.vencimentoExibir}</td>
                    <td className="text-white font-mono !text-right">{r.valorExibir > 0 ? formatValorBR(r.valorExibir) : '—'}</td>
                    <td className="text-[#d1d1d1] font-mono !text-right">{moneyDash(r.valorPago)}</td>
                    <td className="text-[#d1d1d1] font-mono">{txtDash(r.bcoPgo)}</td>
                    <td className="text-[#d1d1d1] font-mono">{txtDash(r.agenciaPgo)}</td>
                    <td className="text-[#d1d1d1] font-mono !text-right">{moneyDash(r.despesaCob)}</td>
                    <td className="text-[#d1d1d1] font-mono !text-right">{moneyDash(r.juros)}</td>
                    <td className="text-[#d1d1d1] font-mono !text-right">{moneyDash(r.abatimento)}</td>
                    <td className="text-[#d1d1d1] font-mono !text-right">{moneyDash(r.desconto)}</td>
                    <td className="text-[#d1d1d1] font-mono !text-right">{moneyDash(r.mora)}</td>
                    <td className="text-[#d1d1d1] font-mono !text-right">{moneyDash(r.outros)}</td>
                    <td className="text-[#d1d1d1]">{formatDataBR(parseDDMMAA(r.dataCredito))}</td>
                    <td className="max-w-[200px] whitespace-normal">
                      {r.motivosDesc.length > 0 ? (
                        <span className={['03','24','27','32'].includes(r.codigoOcorrencia) ? 'text-red-400' : 'text-[#d1d1d1]'}>
                          {r.motivosDesc.join(' · ')}
                        </span>
                      ) : <span className="text-[#999999]">—</span>}
                    </td>
                    <td className="text-[#d1d1d1] font-mono">{txtDash(r.avalistaCic)}</td>
                    <td className="text-[#d1d1d1] max-w-[200px] truncate" title={r.avalistaNome}>{txtDash(r.avalistaNome)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {loading && (
        <div className="flex-1 flex items-center justify-center py-16">
          <div className="text-center">
            <div className="animate-spin mb-3 mx-auto">
              <svg className="w-6 h-6 text-white" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/>
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/>
              </svg>
            </div>
            <p className="text-[#b3b3b3] text-sm">Processando arquivo(s)...</p>
          </div>
        </div>
      )}

      {/* Footer */}
      {todosRegistros.length > 0 && (
        <div className="flex items-center justify-between text-xs text-[#b3b3b3] px-1">
          <span>
            {lista.length} registro(s) exibido(s) de {todosRegistros.length} total
            {selectedRows.size > 0 && ` · ${selectedRows.size} selecionado(s)`}
          </span>
          <span>{arquivos.length} arquivo(s) · {boletosDB.total ?? 0} reg. encontrado(s) no DB</span>
        </div>
      )}

      {/* Registros já gravados em RET_CONTACAPT */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-white">
            Gravados em RET_CONTACAPT <span className="text-[#b3b3b3] font-normal">({retSalvos.length})</span>
            {selSalvos.size > 0 && <span className="text-[#b3b3b3] font-normal"> · {selSalvos.size} sel.</span>}
          </h2>
          <div className="flex items-center gap-2">
            {/* Busca livre — filtra ao digitar em todas as colunas */}
            <input
              type="text"
              value={buscaSalvos}
              onChange={(e) => setBuscaSalvos(e.target.value)}
              placeholder="Pesquisar..."
              className="w-56 px-3 py-1 bg-[#111111] border border-[#2a2a2a] rounded text-white placeholder-[#b3b3b3] text-xs focus:border-white outline-none transition"
            />
            {/* Filtro */}
            <div className="relative">
              <button
                onClick={() => setShowFiltroSalvos(v => !v)}
                className="text-xs text-[#d1d1d1] hover:text-white border border-[#2a2a2a] rounded px-2.5 py-1 transition"
              >
                Filtro ▾
              </button>
              {showFiltroSalvos && (
                <div className="absolute right-0 mt-1 w-72 bg-[#111111] border border-[#2a2a2a] rounded-lg shadow-lg z-20 p-4 max-h-[70vh] overflow-y-auto">
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">Vencimento</label>
                    <div className="flex gap-2">
                      <input type="date" value={svVencIni} onChange={(e) => setSvVencIni(e.target.value)} className="flex-1 px-2 py-1.5 bg-[#111111] border border-[#2a2a2a] rounded text-white text-xs focus:border-white outline-none transition" title="Início" />
                      <input type="date" value={svVencFim} onChange={(e) => setSvVencFim(e.target.value)} className="flex-1 px-2 py-1.5 bg-[#111111] border border-[#2a2a2a] rounded text-white text-xs focus:border-white outline-none transition" title="Final" />
                    </div>
                  </div>
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">Dt. Ocorrência</label>
                    <div className="flex gap-2">
                      <input type="date" value={svDtOcoIni} onChange={(e) => setSvDtOcoIni(e.target.value)} className="flex-1 px-2 py-1.5 bg-[#111111] border border-[#2a2a2a] rounded text-white text-xs focus:border-white outline-none transition" title="Início" />
                      <input type="date" value={svDtOcoFim} onChange={(e) => setSvDtOcoFim(e.target.value)} className="flex-1 px-2 py-1.5 bg-[#111111] border border-[#2a2a2a] rounded text-white text-xs focus:border-white outline-none transition" title="Final" />
                    </div>
                  </div>
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">Nº de Lançamento</label>
                    <div className="flex gap-2">
                      <input type="number" value={svLancIni} onChange={(e) => setSvLancIni(e.target.value)} placeholder="De" className="flex-1 px-2 py-1.5 bg-[#111111] border border-[#2a2a2a] rounded text-white text-xs focus:border-white outline-none transition" />
                      <input type="number" value={svLancFim} onChange={(e) => setSvLancFim(e.target.value)} placeholder="Até" className="flex-1 px-2 py-1.5 bg-[#111111] border border-[#2a2a2a] rounded text-white text-xs focus:border-white outline-none transition" />
                    </div>
                  </div>
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">VR Título (R$)</label>
                    <div className="flex gap-2">
                      <input type="number" step="0.01" value={svVrIni} onChange={(e) => setSvVrIni(e.target.value)} placeholder="Mín" className="flex-1 px-2 py-1.5 bg-[#111111] border border-[#2a2a2a] rounded text-white text-xs focus:border-white outline-none transition" />
                      <input type="number" step="0.01" value={svVrFim} onChange={(e) => setSvVrFim(e.target.value)} placeholder="Máx" className="flex-1 px-2 py-1.5 bg-[#111111] border border-[#2a2a2a] rounded text-white text-xs focus:border-white outline-none transition" />
                    </div>
                  </div>
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">Cedente</label>
                    <select value={svCedente} onChange={(e) => setSvCedente(e.target.value)} className="w-full px-2 py-1.5 bg-[#111111] border border-[#2a2a2a] rounded text-white text-xs focus:border-white outline-none transition">
                      <option value="">Todos</option>
                      {svCedenteOptions.map(ced => {
                        const nome = nomeCedenteRet(ced)
                        return <option key={ced} value={ced}>{nome ? `${ced} — ${nome}` : ced}</option>
                      })}
                    </select>
                  </div>
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">Ocorrência</label>
                    <select value={svOcorrencia} onChange={(e) => setSvOcorrencia(e.target.value)} className="w-full px-2 py-1.5 bg-[#111111] border border-[#2a2a2a] rounded text-white text-xs focus:border-white outline-none transition">
                      <option value="">Todas</option>
                      {svOcorrenciaOptions.map(cod => (
                        <option key={cod} value={cod}>{OCORRENCIAS[cod] ? `${cod} — ${OCORRENCIAS[cod]}` : cod}</option>
                      ))}
                    </select>
                  </div>
                  <div className="mb-3 pt-3 border-t border-[#2a2a2a]">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={filtroLanc} onChange={(e) => setFiltroLanc(e.target.checked)} className="w-4 h-4 cursor-pointer accent-white" />
                      <span className="text-xs text-white">Lançamento</span>
                    </label>
                    <p className="text-[10px] text-[#b3b3b3] mt-1">Desmarque para ver só os registros SEM Nº de Lançamento.</p>
                  </div>
                  <button
                    onClick={() => { setSvVencIni(''); setSvVencFim(''); setSvDtOcoIni(''); setSvDtOcoFim(''); setSvLancIni(''); setSvLancFim(''); setSvVrIni(''); setSvVrFim(''); setSvCedente(''); setSvOcorrencia(''); setBuscaSalvos(''); setFiltroLanc(true) }}
                    className="w-full px-3 py-1.5 text-xs text-[#b3b3b3] border border-[#2a2a2a] rounded hover:text-white hover:border-[#444444] transition"
                  >
                    Limpar filtros
                  </button>
                </div>
              )}
            </div>
            <div className="relative">
              <button
                onClick={() => setOpenSalvosMenu(o => !o)}
                className="text-xs text-[#d1d1d1] hover:text-white border border-[#2a2a2a] rounded px-2.5 py-1 transition"
              >
                {gerandoNR ? 'Gerando remessas...' : 'Ações ▾'}
              </button>
              {gerandoNR && <div className="absolute right-0 mt-1 w-72 bg-[#111111] border border-[#2a2a2a] rounded-lg shadow-lg z-20 px-3 py-2 text-xs text-[#d1d1d1]">{gerandoNR}</div>}
              {openSalvosMenu && !gerandoNR && (
                <div className="absolute right-0 mt-1 w-56 bg-[#111111] border border-[#2a2a2a] rounded-lg shadow-lg z-20">
                  <button
                    onClick={gerarPdfSalvos}
                    className="block w-full text-left px-3 py-2 text-xs text-[#d1d1d1] hover:bg-[#1a1a1a] hover:text-white transition"
                  >
                    📄 Gerar PDF {selSalvos.size > 0 ? `(${selSalvos.size} sel.)` : '(todos)'}
                  </button>
                  {selSalvos.size > 0 && (
                    <button
                      onClick={gerarNovasRemessasSalvos}
                      disabled={!!gerandoNR}
                      className="block w-full text-left px-3 py-2 text-xs text-[#d1d1d1] hover:bg-[#1a1a1a] hover:text-white transition disabled:opacity-50"
                      title="Gera um arquivo .REM por conta com os títulos marcados e baixa tudo num único .zip"
                    >
                      📦 Gerar novas remessas ({selSalvos.size} sel.)
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="relative">
              <button
                onClick={() => setOpenSyncMenu(o => !o)}
                disabled={vincTitVal || vincVencTit || vincLancDig}
                className="text-xs text-[#d1d1d1] hover:text-white border border-[#2a2a2a] rounded px-2.5 py-1 transition disabled:opacity-50"
              >
                {(vincTitVal || vincVencTit || vincLancDig) ? 'Vinculando...' : 'Sincronizar ▾'}
              </button>
              {openSyncMenu && (
                <div className="absolute right-0 mt-1 w-56 bg-[#111111] border border-[#2a2a2a] rounded-lg shadow-lg z-20">
                  <button
                    onClick={() => { setOpenSyncMenu(false); handleVincTitVal() }}
                    disabled={vincTitVal}
                    className="block w-full text-left px-3 py-2 text-xs text-[#d1d1d1] hover:bg-[#1a1a1a] hover:text-white transition disabled:opacity-50"
                    title="Vincular NUM_LANCA por Valor + Nº Título (para registros sem lançamento)"
                  >
                    {vincTitVal ? 'Vinculando...' : 'Num Tit + Valor'}
                  </button>
                  <button
                    onClick={() => { setOpenSyncMenu(false); handleVincVencTit() }}
                    disabled={vincVencTit}
                    className="block w-full text-left px-3 py-2 text-xs text-[#d1d1d1] hover:bg-[#1a1a1a] hover:text-white transition disabled:opacity-50"
                    title="Vincular NUM_LANCA por Vencimento + Nº Título (para registros sem lançamento)"
                  >
                    {vincVencTit ? 'Vinculando...' : 'Vencimento + Num Titulo'}
                  </button>
                  <button
                    onClick={handleNumLancaDigitavel}
                    disabled={vincLancDig}
                    className="block w-full text-left px-3 py-2 text-xs text-[#d1d1d1] hover:bg-[#1a1a1a] hover:text-white transition disabled:opacity-50"
                    title="Preenche NUM_LANCA (via Conta Capt e OPEITE), correntista, linha digitável, STATUS e Troca de Cedente dos registros gravados"
                  >
                    {vincLancDig ? 'Processando...' : 'Num Lançamento + Digitável'}
                  </button>
                </div>
              )}
            </div>
            <button
              onClick={loadSalvos}
              className="text-xs text-[#d1d1d1] hover:text-white border border-[#2a2a2a] rounded px-2.5 py-1 transition"
            >
              {loadingSalvos ? 'Atualizando...' : 'Atualizar'}
            </button>
          </div>
        </div>
        <div className="shrink-0 overflow-auto bg-[#0a0a0a] border border-[#1f1f1f] rounded-lg max-h-[50vh]">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-[#111111] border-b border-[#2a2a2a] z-10">
              <tr>
                <th className="px-1.5 py-1 text-left w-6">
                  <input type="checkbox" checked={allSelSalvos} onChange={toggleSelAllSalvos} className="accent-green-500 cursor-pointer align-middle" />
                </th>
                {salvoCols.map(c => (
                  <th key={c.key}
                    onClick={() => toggleSortSalvos(c.key)}
                    className={`px-1.5 py-1 text-[11px] leading-tight font-semibold text-white whitespace-nowrap cursor-pointer select-none hover:text-green-400 ${c.align === 'right' ? 'text-right' : 'text-left'}`}>
                    {c.label}{sortSalvos.col === c.key ? (sortSalvos.dir === 'asc' ? ' ▲' : ' ▼') : ''}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {salvosOrdenados.length === 0 && (
                <tr><td colSpan={15} className="px-1.5 py-3 text-center text-[#aaaaaa] text-[11px]">Nenhum registro gravado ainda.</td></tr>
              )}
              {salvosOrdenados.map((r, i) => {
                const k = keySalvo(r)
                return (
                <tr key={k + '|' + i} className="border-b border-[#1a1a1a] hover:bg-[#111111] transition">
                  <td className="px-1.5 py-1 leading-tight">
                    <input type="checkbox" checked={selSalvos.has(k)} onChange={() => toggleSelSalvo(k)} className="accent-green-500 cursor-pointer align-middle" />
                  </td>
                  <td className="px-1.5 py-1 leading-tight font-mono text-[11px] whitespace-nowrap">{r.NUM_LANCA ? <span className="text-green-400">{r.NUM_LANCA}</span> : <span className="text-[#aaaaaa]">—</span>}</td>
                  <td className="px-1.5 py-1 leading-tight text-[#d1d1d1] font-mono text-[11px] whitespace-nowrap">{(r.NOSSO_NUMERO || '').trim() || '—'}</td>
                  <td className="px-1.5 py-1 leading-tight text-[#d1d1d1] font-mono text-[11px] whitespace-nowrap">{(r.NUM_TITULO || '').trim() || '—'}</td>
                  <td className="px-1.5 py-1 leading-tight text-[#d1d1d1] text-[11px] whitespace-nowrap">{formatDataBR(r.VENCIMENTO)}</td>
                  <td className="px-1.5 py-1 leading-tight text-white font-mono text-right text-[11px] whitespace-nowrap">{r.VR_TITULO != null ? formatValorBR(r.VR_TITULO) : '—'}</td>
                  <td className="px-1.5 py-1 leading-tight text-[#d1d1d1] font-mono text-[11px] whitespace-nowrap">{(r.CONTA_CEDENTE || '').trim() || '—'}</td>
                  <td className="px-1.5 py-1 leading-tight text-[#d1d1d1] text-[11px] max-w-[110px] truncate" title={(r.NOME_CORRENTISTA || '').trim() || '—'}>{(r.NOME_CORRENTISTA || '').trim() || '—'}</td>
                  <td className="px-1.5 py-1 leading-tight text-[#d1d1d1] font-mono text-[11px] whitespace-nowrap">{(r.CIC_CORRENTISTA || '').trim() || '—'}</td>
                  <td className="px-1.5 py-1 leading-tight text-[#d1d1d1] text-[11px] max-w-[130px] truncate" title={(() => { const oc = (r.OCORRENCIA || '').trim(); return oc ? (OCORRENCIAS[oc] ? `${oc} - ${OCORRENCIAS[oc]}` : oc) : '—' })()}>{(() => { const oc = (r.OCORRENCIA || '').trim(); return oc ? (OCORRENCIAS[oc] ? `${oc} - ${OCORRENCIAS[oc]}` : oc) : '—' })()}</td>
                  <td className="px-1.5 py-1 leading-tight text-[#d1d1d1] text-[11px] max-w-[150px]">
                    {(() => {
                      const ms = motivosDeLinha(r.MOTIVO, (r.OCORRENCIA || '').trim())
                      return ms.length ? ms.map((m, mi) => <div key={mi} className="truncate" title={m}>{m}</div>) : '—'
                    })()}
                  </td>
                  <td className="px-1.5 py-1 leading-tight text-[11px] whitespace-nowrap font-medium">
                    {(() => {
                      const st = (r.STATUS || '').trim()
                      const cor = st === 'Pago' ? 'text-green-400' : st === 'Cancelado' ? 'text-red-400' : st === 'Registrado' ? 'text-blue-400' : 'text-[#aaaaaa]'
                      return <span className={cor}>{st || '—'}</span>
                    })()}
                  </td>
                  <td className="px-1.5 py-1 leading-tight text-[#b3b3b3] text-[11px] whitespace-nowrap">
                    {r.created_at ? new Date(r.created_at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'}
                  </td>
                  <td className="px-1.5 py-1 leading-tight text-[#d1d1d1] text-[11px] whitespace-nowrap">{opeiteStatusMap[String(r.NUM_LANCA || '').trim()] || '—'}</td>
                  <td className="px-1.5 py-1 leading-tight text-[11px] whitespace-nowrap">
                    {r.RETORNO
                      ? <button onClick={() => handleDownloadRet(r.ARQUIVO_KEY || r.RETORNO, r.RETORNO)} className="text-blue-400 hover:text-blue-300 hover:underline cursor-pointer" title={`Baixar ${r.RETORNO}`}>{(r.RETORNO || '').replace(/\.[^.]+$/, '')}</button>
                      : <span className="text-[#aaaaaa]">—</span>}
                  </td>
                </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
