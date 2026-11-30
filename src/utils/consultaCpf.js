// Consulta CPF (Serpro): leitura da planilha, normalização de CPF/data de
// nascimento, montagem das linhas do resultado e exportação (Excel/PDF).
//
// A API Consulta CPF v3 exige CPF + data de nascimento (Portaria RFB 667/2026);
// consulta só com o CPF não existe mais. Por isso a planilha precisa das duas
// colunas, e linha sem data válida não é consultada.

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

function dataOk(ano, mes, dia) {
  const d = new Date(Date.UTC(ano, mes - 1, dia))
  if (d.getUTCFullYear() !== ano || d.getUTCMonth() !== mes - 1 || d.getUTCDate() !== dia) return false
  return ano >= 1900 && d.getTime() <= Date.now()
}
const ddmmaaaa = (ano, mes, dia) => `${String(dia).padStart(2, '0')}${String(mes).padStart(2, '0')}${ano}`

/**
 * Converte a célula em DDMMAAAA (formato da API). Aceita data do Excel,
 * dd/mm/aaaa, dd-mm-aaaa, dd.mm.aaaa, aaaa-mm-dd, DDMMAAAA e AAAAMMDD.
 * Ano com 2 dígitos é recusado: errar o século gera consulta cobrada (404).
 * @returns {{ nasc: string, erro: string|null, vazio?: boolean }}
 */
export function normalizarNascimento(valor, date1904 = false) {
  if (valor == null || String(valor).trim() === '') return { nasc: '', erro: 'Sem data de nascimento', vazio: true }
  const invalida = { nasc: '', erro: 'Data de nascimento inválida' }

  // Número pequeno = data serial do Excel; número grande = DDMMAAAA sem zero à esquerda
  if (typeof valor === 'number' && valor < 1000000) {
    const d = new Date(Date.UTC(1899, 11, 30) + (Math.floor(valor) + (date1904 ? 1462 : 0)) * 86400000)
    const [a, m, dia] = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]
    return valor > 0 && dataOk(a, m, dia) ? { nasc: ddmmaaaa(a, m, dia), erro: null } : invalida
  }

  const txt = String(valor).trim()
  let m = txt.match(/^(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{4})(?:[\sT].*)?$/)
  if (m) return dataOk(+m[3], +m[2], +m[1]) ? { nasc: ddmmaaaa(+m[3], +m[2], +m[1]), erro: null } : invalida
  m = txt.match(/^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})(?:[\sT].*)?$/)
  if (m) return dataOk(+m[1], +m[2], +m[3]) ? { nasc: ddmmaaaa(+m[1], +m[2], +m[3]), erro: null } : invalida
  if (/^\d{1,2}[/.-]\d{1,2}[/.-]\d{2}$/.test(txt)) return { nasc: '', erro: 'Data de nascimento com ano de 2 dígitos' }
  if (/^\d{7,8}$/.test(txt)) {
    const d = txt.padStart(8, '0')
    if (dataOk(+d.slice(4), +d.slice(2, 4), +d.slice(0, 2))) return { nasc: d, erro: null }
    if (dataOk(+d.slice(0, 4), +d.slice(4, 6), +d.slice(6))) return { nasc: ddmmaaaa(+d.slice(0, 4), +d.slice(4, 6), +d.slice(6)), erro: null }
  }
  return invalida
}

// DDMMAAAA -> dd/mm/aaaa (qualquer outro valor volta como veio)
export const fmtDataApi = (d) => (/^\d{8}$/.test(d || '') ? `${d.slice(0, 2)}/${d.slice(2, 4)}/${d.slice(4)}` : d || '')

// ---------------------------------------------------------------- planilha

const semAcento = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
const cheia = (v) => v != null && String(v).trim() !== ''

export async function lerPlanilha(file) {
  if (!/\.(xlsx|xls|xlsm)$/i.test(file.name)) throw new Error('Selecione um arquivo Excel (.xlsx ou .xls).')
  const wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array' })
  const date1904 = !!wb.Workbook?.WBProps?.date1904
  const abas = wb.SheetNames.map((nome) => {
    const ws = wb.Sheets[nome]
    // blankrows mantém a numeração igual à do Excel; o range pode não começar em A1
    const linhas = ws['!ref'] ? XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true }) : []
    const ini = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']).s : { r: 0, c: 0 }
    return { nome, linhas, linhaInicial: ini.r, colInicial: ini.c, date1904 }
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

/** Colunas da aba, com amostra e a coluna provável de CPF e de nascimento. */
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
    const ehNasc = /nasc|birth|\bdn\b/.test(t)
    colunas.push({
      idx: c,
      letra: XLSX.utils.encode_col(aba.colInicial + c),
      titulo,
      preenchidas: valores.length,
      amostra: valores.slice(0, 3).map((v) => {
        const d = ehNasc ? normalizarNascimento(v, aba.date1904) : null
        return d && !d.erro ? fmtDataApi(d.nasc) : String(v).trim()
      }),
      pctCpf,
      notaCpf: pctCpf + (/\bcpf\b|\bcic\b/.test(t) ? 0.6 : /cpf|documento/.test(t) ? 0.2 : 0),
      // Só o título decide: outra data (emissão, vencimento) geraria consultas cobradas à toa
      notaNasc: ehNasc ? 1 + pct((v) => !normalizarNascimento(v, aba.date1904).erro) : 0,
    })
  }
  const melhor = (campo, minimo) => {
    const top = colunas.reduce((m, c) => (c[campo] > (m?.[campo] ?? 0) ? c : m), null)
    return top && top[campo] >= minimo ? top.idx : ''
  }
  return { colunas, colCpf: melhor('notaCpf', 0.5), colNasc: melhor('notaNasc', 1) }
}

/**
 * Uma linha por linha da planilha com CPF preenchido. `chave` (cpf|nascimento)
 * identifica a consulta, então repetidos compartilham o resultado. CPF repetido
 * sem data herda a data da outra linha, quando só houver uma.
 */
export function montarLinhas(aba, cabecalho, colCpf, colNasc) {
  const linhas = []
  let vazias = 0
  aba.linhas.forEach((l, i) => {
    if (i <= cabecalho) return
    const c = normalizarCpf(l[colCpf])
    if (c.vazio) { if (l.some(cheia)) vazias++; return }
    const n = normalizarNascimento(colNasc === '' ? null : l[colNasc], aba.date1904)
    linhas.push({
      id: i,
      linha: aba.linhaInicial + i + 1,
      original: String(l[colCpf]).trim(),
      cpf: c.cpf,
      erroCpf: c.erro,
      nasc: n.nasc,
      erroNasc: n.erro,
      semNasc: !!n.vazio,
    })
  })

  const datas = new Map()
  for (const r of linhas) {
    if (r.erroCpf || !r.nasc) continue
    if (!datas.has(r.cpf)) datas.set(r.cpf, new Set())
    datas.get(r.cpf).add(r.nasc)
  }
  const vistos = new Set()
  for (const r of linhas) {
    if (!r.erroCpf && r.semNasc && datas.get(r.cpf)?.size === 1) {
      r.nasc = [...datas.get(r.cpf)][0]
      r.erroNasc = null
    }
    r.erro = r.erroCpf || r.erroNasc || null
    r.chave = r.erro ? null : `${r.cpf}|${r.nasc}`
    r.duplicado = !!r.chave && vistos.has(r.chave)
    if (r.chave) vistos.add(r.chave)
  }
  return {
    linhas,
    vazias,
    chaves: [...vistos],
    cpfsUnicos: datas.size,
    invalidos: linhas.filter((r) => r.erroCpf).length,
    semData: linhas.filter((r) => !r.erroCpf && r.erroNasc).length,
    duplicados: linhas.filter((r) => r.duplicado).length,
  }
}

// ---------------------------------------------------------------- resultado

// Campos documentados da API (consulta-cpf-df v3). Qualquer campo novo que o
// Serpro devolver entra como coluna extra (ver colunasResultado).
const COLS_PLANILHA = [
  { key: 'linha', label: 'Linha' },
  { key: 'cpf', label: 'CPF' },
  { key: 'nascPlanilha', label: 'Nasc. (planilha)' },
  { key: 'resultado', label: 'Resultado' },
]
const COLS_API = [
  { key: 'api.nome', label: 'Nome' },
  { key: 'api.nomeSocial', label: 'Nome social' },
  { key: 'api.situacao.codigo', label: 'Cód. situação' },
  { key: 'api.situacao.descricao', label: 'Situação cadastral' },
  { key: 'api.nascimento', label: 'Nascimento' },
  { key: 'api.dataInscricao', label: 'Data de inscrição' },
]
const COLS_FIM = [
  { key: 'origem', label: 'Origem' },
  { key: 'consultadoEm', label: 'Consultado em' },
]

function achatar(obj, prefixo, saida) {
  for (const [k, v] of Object.entries(obj || {})) {
    const chave = `${prefixo}.${k}`
    if (v && typeof v === 'object' && !Array.isArray(v)) achatar(v, chave, saida)
    else saida[chave] = v == null ? '' : Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? JSON.stringify(x) : x)).join('; ') : String(v)
  }
  return saida
}

const rotuloCampo = (key) =>
  key.replace(/^api\./, '').split('.').map((p) => p.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase())).join(' / ')

/** Junta a linha da planilha com o resultado da consulta (valores já em texto). */
export function linhaResultado(r, res) {
  const api = res?.dados ? achatar(res.dados, 'api', {}) : {}
  // `ni` é o próprio CPF, que já tem coluna
  if (api['api.ni'] && api['api.ni'].replace(/\D/g, '') === r.cpf) delete api['api.ni']
  for (const k of ['api.nascimento', 'api.dataInscricao']) if (api[k]) api[k] = fmtDataApi(api[k])
  let resultado, tipo
  if (r.erro) { resultado = r.erro; tipo = 'invalido' }
  else if (!res) { resultado = 'Não consultado'; tipo = 'pendente' }
  else if (res.ok) { resultado = res.status === 206 ? 'Encontrado (dados parciais)' : 'Encontrado'; tipo = 'ok' }
  else { resultado = res.error || 'Erro na consulta'; tipo = 'erro' }
  const fonte = res?.cache ? 'Já consultado (salvo)' : res?.status ? 'Serpro' : ''
  return {
    id: r.id,
    tipo,
    linha: String(r.linha),
    cpf: /^\d{11}$/.test(r.cpf) ? fmtCpf(r.cpf) : r.original,
    nascPlanilha: fmtDataApi(r.nasc),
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
  doc.text('Consulta CPF — Serpro / Receita Federal', 10, 12)
  doc.setFont(undefined, 'normal'); doc.setFontSize(8)
  doc.text(`Registros: ${rows.length} · Emitido em ${new Date().toLocaleString('pt-BR')} · Contém dados pessoais (LGPD)`, 10, 18)
  autoTable(doc, {
    startY: 22,
    rowPageBreak: 'avoid',
    margin: { left: 10, right: 10 },
    head: [cols.map((c) => c.label)],
    body: rows.map((r) => cols.map((c) => String(r[c.key] ?? ''))),
    styles: { fontSize: 6.5, cellPadding: 1, overflow: 'linebreak', textColor: [0, 0, 0], lineColor: [200, 200, 200], lineWidth: 0.1 },
    headStyles: { fillColor: [230, 230, 230], textColor: [0, 0, 0], fontStyle: 'bold' },
    alternateRowStyles: { fillColor: [245, 245, 245] },
    columnStyles: { [cols.findIndex((c) => c.key === 'cpf')]: { cellWidth: 22 } },
    theme: 'grid',
  })
  const paginas = doc.getNumberOfPages()
  for (let p = 1; p <= paginas; p++) {
    doc.setPage(p); doc.setFontSize(7)
    doc.text(`Página ${p} de ${paginas}`, doc.internal.pageSize.getWidth() - 10, doc.internal.pageSize.getHeight() - 5, { align: 'right' })
  }
  doc.save(nomeArquivo)
}
