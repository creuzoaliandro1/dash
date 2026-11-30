// Consulta CPF (Dabra, só com o número): leitura da planilha, normalização do CPF,
// montagem das linhas do resultado e exportação (Excel/PDF).

import * as XLSX from 'xlsx'
import jsPDF from 'jspdf'
import autoTable from 'jspdf-autotable'

// ---------------------------------------------------------------- CPF

export function cpfValido(cpf) {
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false
  const dv = (n) => {
    let soma = 0
    for (let i = 0; i < n; i++) soma += Number(cpf[i]) * (n + 1 - i)
    const r = (soma * 10) % 11
    return r === 10 ? 0 : r
  }
  return dv(9) === Number(cpf[9]) && dv(10) === Number(cpf[10])
}

/**
 * Aceita 97719943368, 977.199.433-68, 977199433-68, espaços, célula numérica e
 * CPF que perdeu os zeros à esquerda (completa até 11 dígitos).
 * @returns {{ cpf: string, erro: string|null, vazio?: boolean }}
 */
export function normalizarCpf(valor) {
  if (valor == null || String(valor).trim() === '') return { cpf: '', erro: 'CPF vazio', vazio: true }
  if (typeof valor === 'number' && (!Number.isInteger(valor) || valor < 0)) return { cpf: '', erro: 'CPF inválido (número)' }
  let txt = String(valor).trim()
  // Notação científica ou ".0"/",0" no final (artefatos de exportação)
  if (/^\d+(?:[.,]\d+)?e\+?\d+$/i.test(txt)) txt = String(Number(txt.replace(',', '.')))
  if (/^\d{4,}[.,]0+$/.test(txt)) txt = txt.replace(/[.,]0+$/, '')

  const digitos = txt.replace(/\D/g, '')
  if (!digitos) return { cpf: '', erro: 'CPF inválido (sem números)' }
  if (digitos.length > 11) return { cpf: digitos, erro: digitos.length === 14 ? 'CNPJ, não é CPF' : 'CPF inválido (mais de 11 dígitos)' }
  if (digitos.length < 3) return { cpf: digitos, erro: 'CPF inválido (poucos dígitos)' }
  const cpf = digitos.padStart(11, '0')
  return cpfValido(cpf) ? { cpf, erro: null } : { cpf, erro: 'CPF inválido (dígito verificador)' }
}

export const fmtCpf = (cpf) =>
  /^\d{11}$/.test(cpf || '') ? cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : cpf || ''

// ---------------------------------------------------------------- datas

// aaaa-mm-dd -> dd/mm/aaaa (qualquer outro valor volta como veio)
const fmtDataApi = (d) => String(d || '').replace(/^(\d{4})-(\d{2})-(\d{2})(?=$|[T ])/, '$3/$2/$1')

// ---------------------------------------------------------------- planilha

const semAcento = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
const cheia = (v) => v != null && String(v).trim() !== ''

export async function lerPlanilha(file) {
  if (!/\.(xlsx|xls|xlsm)$/i.test(file.name)) throw new Error('Selecione um arquivo Excel (.xlsx ou .xls).')
  const wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array' })
  const abas = wb.SheetNames.map((nome) => {
    const ws = wb.Sheets[nome]
    // blankrows mantém a numeração igual à do Excel; o range pode não começar em A1
    const linhas = ws['!ref'] ? XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true }) : []
    const ini = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']).s : { r: 0, c: 0 }
    return { nome, linhas, linhaInicial: ini.r, colInicial: ini.c }
  }).filter((a) => a.linhas.some((l) => l.some(cheia)))
  if (abas.length === 0) throw new Error('A planilha está vazia.')
  return abas
}

/**
 * Linha de cabeçalho sugerida (índice em aba.linhas, ou -1 = sem cabeçalho):
 * a que tem um título "CPF"; sem ele, a linha preenchida antes do primeiro CPF válido.
 */
export function sugerirCabecalho(aba) {
  const limite = Math.min(aba.linhas.length, 50)
  // Exige 2+ células preenchidas para não confundir com um título solto ("Relação de CPF")
  let soTitulo = -1
  for (let i = 0; i < limite; i++) {
    const l = aba.linhas[i]
    if (l.some((v) => typeof v === 'string' && /\bcpf|\bcic\b/.test(semAcento(v)) && normalizarCpf(v).erro && v.trim().length <= 40)) {
      if (l.filter(cheia).length > 1) return i
      if (soTitulo < 0) soTitulo = i
    }
  }
  for (let i = 0; i < limite; i++) {
    if (aba.linhas[i].some((v) => cheia(v) && !normalizarCpf(v).erro)) {
      for (let j = i - 1; j >= 0; j--) if (aba.linhas[j].some(cheia)) return j
      return -1
    }
  }
  return soTitulo >= 0 ? soTitulo : aba.linhas.findIndex((l) => l.some(cheia))
}

/** Colunas da aba, com amostra e a coluna provável de CPF. */
export function analisarColunas(aba, cabecalho) {
  const dados = aba.linhas.slice(cabecalho + 1)
  const n = aba.linhas.reduce((m, l) => Math.max(m, l.length), 0)
  const colunas = []
  for (let c = 0; c < n; c++) {
    const valores = dados.map((l) => l[c]).filter(cheia)
    const titulo = cabecalho >= 0 ? String(aba.linhas[cabecalho]?.[c] ?? '').trim() : ''
    if (!valores.length && !titulo) continue
    const t = semAcento(titulo)
    const parte = valores.slice(0, 200)
    const pct = (ok) => (parte.length ? parte.filter(ok).length / parte.length : 0)
    const pctCpf = pct((v) => !normalizarCpf(v).erro)
    colunas.push({
      idx: c,
      letra: XLSX.utils.encode_col(aba.colInicial + c),
      titulo,
      preenchidas: valores.length,
      amostra: valores.slice(0, 3).map((v) => String(v).trim()),
      pctCpf,
      notaCpf: pctCpf + (/\bcpf\b|\bcic\b/.test(t) ? 0.6 : /cpf|documento/.test(t) ? 0.2 : 0),
    })
  }
  const top = colunas.reduce((m, c) => (c.notaCpf > (m?.notaCpf ?? 0) ? c : m), null)
  return { colunas, colCpf: top && top.notaCpf >= 0.5 ? top.idx : '' }
}

/**
 * Uma linha por linha da planilha com CPF preenchido. `chave` (o CPF) identifica
 * a consulta, então repetidos compartilham o resultado.
 */
export function montarLinhas(aba, cabecalho, colCpf) {
  const linhas = []
  const vistos = new Set()
  let vazias = 0
  aba.linhas.forEach((l, i) => {
    if (i <= cabecalho) return
    const c = normalizarCpf(l[colCpf])
    if (c.vazio) { if (l.some(cheia)) vazias++; return }
    const chave = c.erro ? null : c.cpf
    linhas.push({
      id: i,
      linha: aba.linhaInicial + i + 1,
      original: String(l[colCpf]).trim(),
      cpf: c.cpf,
      erro: c.erro,
      chave,
      duplicado: !!chave && vistos.has(chave),
    })
    if (chave) vistos.add(chave)
  })
  return {
    linhas,
    vazias,
    chaves: [...vistos],
    invalidos: linhas.filter((r) => r.erro).length,
    duplicados: linhas.filter((r) => r.duplicado).length,
  }
}

// ---------------------------------------------------------------- resultado

// Campos documentados da Dabra (receita-federal-pf). Qualquer campo novo que vier
// na resposta entra como coluna extra (ver colunasResultado).
const COLS_PLANILHA = [
  { key: 'linha', label: 'Linha' },
  { key: 'cpf', label: 'CPF' },
  { key: 'resultado', label: 'Resultado' },
]
const COLS_API = [
  { key: 'api.nomePessoaFisica', label: 'Nome' },
  { key: 'api.nomeSocial', label: 'Nome social' },
  { key: 'api.situacaoCadastral', label: 'Situação cadastral' },
  { key: 'api.dataNascimento', label: 'Nascimento' },
  { key: 'api.dataInscricao', label: 'Data de inscrição' },
  { key: 'api.dataInscricaoAnterior1990', label: 'Inscrição anterior a 1990' },
  { key: 'api.possuiObito', label: 'Óbito' },
  { key: 'api.anoObito', label: 'Ano do óbito' },
  { key: 'api.digitoVerificador', label: 'Dígito verificador' },
  { key: 'api.dataEmissao', label: 'Emissão' },
  { key: 'api.codigoControleComprovante', label: 'Código de controle' },
  { key: 'api.link_validacao', label: 'Link de validação' },
]
const COLS_FIM = [
  { key: 'origem', label: 'Origem' },
  { key: 'consultadoEm', label: 'Consultado em' },
]

function achatar(obj, prefixo, saida) {
  for (const [k, v] of Object.entries(obj || {})) {
    const chave = `${prefixo}.${k}`
    if (v && typeof v === 'object' && !Array.isArray(v)) achatar(v, chave, saida)
    else saida[chave] = v == null ? '' : typeof v === 'boolean' ? (v ? 'Sim' : 'Não') : Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? JSON.stringify(x) : x)).join('; ') : String(v)
  }
  return saida
}

const rotuloCampo = (key) =>
  key.replace(/^api\./, '').split('.').map((p) => p.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase())).join(' / ')

/** Junta a linha da planilha com o resultado da consulta (valores já em texto). */
export function linhaResultado(r, res) {
  const api = res?.dados ? achatar(res.dados, 'api', {}) : {}
  // numeroCPF é o próprio CPF, que já tem coluna
  if (api['api.numeroCPF']?.replace(/\D/g, '').padStart(11, '0') === r.cpf) delete api['api.numeroCPF']
  for (const k of ['api.dataNascimento', 'api.dataInscricao', 'api.dataEmissao']) if (api[k]) api[k] = fmtDataApi(api[k])
  let resultado, tipo
  if (r.erro) { resultado = r.erro; tipo = 'invalido' }
  else if (!res) { resultado = 'Não consultado'; tipo = 'pendente' }
  else if (res.exemplo) { resultado = 'EXEMPLO da chave de teste (não é dado real)'; tipo = 'pendente' }
  else if (res.ok) { resultado = 'Encontrado'; tipo = 'ok' }
  else { resultado = res.error || 'Erro na consulta'; tipo = 'erro' }
  const fonte = res?.cache ? 'Já consultado (salvo)' : res?.status ? 'Dabra' : ''
  return {
    id: r.id,
    tipo,
    linha: String(r.linha),
    cpf: /^\d{11}$/.test(r.cpf) ? fmtCpf(r.cpf) : r.original,
    resultado,
    origem: [fonte, r.duplicado ? 'CPF repetido' : ''].filter(Boolean).join(' · '),
    consultadoEm: res?.consultadoEm ? new Date(res.consultadoEm).toLocaleString('pt-BR') : '',
    ...api,
  }
}

export function colunasResultado(rows) {
  const conhecidas = new Set(COLS_API.map((c) => c.key))
  const extras = []
  for (const r of rows) {
    for (const k of Object.keys(r)) {
      if (k.startsWith('api.') && !conhecidas.has(k)) { conhecidas.add(k); extras.push({ key: k, label: rotuloCampo(k) }) }
    }
  }
  return [...COLS_PLANILHA, ...COLS_API, ...extras, ...COLS_FIM]
}

/** Pesquisa em qualquer coluna; ignora acento e caixa, e acha CPF/data com ou sem pontuação. */
export function filtrarLinhas(rows, cols, texto) {
  const t = semAcento(texto).trim()
  if (!t) return rows
  const digitos = /^[\d.\-/\s]+$/.test(t) ? t.replace(/\D/g, '') : ''
  return rows.filter((r) => cols.some((c) => {
    const v = semAcento(r[c.key])
    return v.includes(t) || (digitos.length >= 3 && /^[\d.\-/]+$/.test(v) && v.replace(/\D/g, '').includes(digitos))
  }))
}

// ---------------------------------------------------------------- exportação

export function exportarConsultaExcel(rows, cols, nomeArquivo) {
  const aoa = [cols.map((c) => c.label), ...rows.map((r) => cols.map((c) => String(r[c.key] ?? '')))]
  const ws = XLSX.utils.aoa_to_sheet(aoa) // tudo texto: mantém os zeros do CPF
  ws['!cols'] = cols.map((c) => ({ wch: Math.min(45, rows.reduce((m, r) => Math.max(m, String(r[c.key] ?? '').length), c.label.length) + 2) }))
  ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: aoa.length - 1, c: cols.length - 1 } }) }
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Consulta CPF')
  XLSX.writeFile(wb, nomeArquivo)
}

export function exportarConsultaPdf(rows, cols, nomeArquivo) {
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' })
  doc.setFontSize(11); doc.setFont(undefined, 'bold')
  doc.text('Consulta CPF', 10, 12)
  doc.setFont(undefined, 'normal'); doc.setFontSize(8)
  doc.text(`Registros: ${rows.length} · Emitido em ${new Date().toLocaleString('pt-BR')} · Contém dados pessoais (LGPD)`, 10, 18)
  autoTable(doc, {
    startY: 22,
    rowPageBreak: 'avoid',
    margin: { left: 10, right: 10 },
    head: [cols.map((c) => c.label)],
    body: rows.map((r) => cols.map((c) => String(r[c.key] ?? ''))),
    styles: { fontSize: 6, cellPadding: 0.8, overflow: 'linebreak', textColor: [0, 0, 0], lineColor: [200, 200, 200], lineWidth: 0.1 },
    headStyles: { fillColor: [230, 230, 230], textColor: [0, 0, 0], fontStyle: 'bold' },
    alternateRowStyles: { fillColor: [245, 245, 245] },
    columnStyles: {
      [cols.findIndex((c) => c.key === 'cpf')]: { cellWidth: 20 },
      [cols.findIndex((c) => c.key === 'api.link_validacao')]: { cellWidth: 28 },
    },
    theme: 'grid',
  })
  const paginas = doc.getNumberOfPages()
  for (let p = 1; p <= paginas; p++) {
    doc.setPage(p); doc.setFontSize(7)
    doc.text(`Página ${p} de ${paginas}`, doc.internal.pageSize.getWidth() - 10, doc.internal.pageSize.getHeight() - 5, { align: 'right' })
  }
  doc.save(nomeArquivo)
}
