import { supabase } from '../lib/supabase'
import { generateBarcodeFromBoleto } from '../utils/boleto'
import { getRegistrosBB, getRegistrosBBPorLancamento } from '../utils/boletoBB'
import { validarDadosSacado, erroDadosSacado, completarSacadoPeloPerfil, perfilParaSacado, numeroDoEndereco } from '../utils/validarSacado'
import { firebirdConfig } from '../config/firebird'
import { smartFrom } from './firebirdQuery'
import { criarAntecipacaoFirebird, retornarAntecipacaoFirebird } from './firebirdAntecipacao'
import { montarNossoNumeroAntecipacao } from './nossoNumeroAntecipacao'

// Calcula DV do nosso numero - algoritmo BMP274 CNAB400 (oficial)
// Algoritmo:
// 1. Prefixar com "0900" + nosso_numero (ex: 313500015 → 0900313500015)
// 2. Usar TODOS os 13 dígitos com pesos [2,7,6,5,4,3,2,7,6,5,4,3,2]
// 3. Multiplicar, somar, dividir por 11
// 4. Se resto=0: DV="0", Se resto=1: DV="P", Senão: DV=11-resto
const calcNossoNumeroDV = (nossoBase) => {
  const num = String(nossoBase || '').replace(/\D/g, '')

  // Prefixar com "0900" para o cálculo
  const prefixado = '0900' + num.padStart(9, '0')

  // Usar TODOS os 13 dígitos (não usar slice!)
  const base13 = prefixado

  // Pesos oficiais BMP274 - 13 pesos para 13 dígitos
  const pesos = [2, 7, 6, 5, 4, 3, 2, 7, 6, 5, 4, 3, 2]

  // Multiplicar e somar
  let soma = 0
  for (let i = 0; i < 13; i++) {
    soma += parseInt(base13.charAt(i), 10) * pesos[i]
  }

  // Dividir por 11 e calcular resto
  const quociente = Math.floor(soma / 11)
  const resto = soma - (quociente * 11)

  // Calcular DV conforme regra BMP274
  if (resto === 0) {
    return '0'
  } else if (resto === 1) {
    return 'P'
  } else {
    return String(11 - resto)
  }
}

// Função auxiliar para converter data DD/MM/YYYY para YYYY-MM-DD
const convertDateToPG = (dateStr) => {
  if (!dateStr) return new Date().toISOString().split('T')[0]

  // Já está em YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return dateStr
  }

  // Converter DD/MM/YYYY para YYYY-MM-DD
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(dateStr)) {
    const [day, month, year] = dateStr.split('/')
    return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
  }

  // Converter DD/MM/YY (ano de 2 dígitos) para YYYY-MM-DD assumindo 20YY
  if (/^\d{2}\/\d{2}\/\d{2}$/.test(dateStr)) {
    const [day, month, year] = dateStr.split('/')
    return `20${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
  }

  return new Date().toISOString().split('T')[0]
}

// Buscar todos os boletos do usuário (com paginação para suportar > 1000)
export const getBoletos = async (contaId) => {
  try {
    let allBoletos = []
    let page = 0
    const pageSize = 1000  // Hard limit do Supabase PostgREST

    while (true) {
      const start = page * pageSize
      const end = start + pageSize - 1

      let query = supabase
        .from('capt_boletos')
        .select('id, numero_documento, sacado_nome, sacado_cic, sacado_endereco, sacado_bairro, sacado_cidade, sacado_uf, sacado_cep, sacado_numero, sacado_complemento, sacado_telefone, sacado_email, data_emissao, data_vencimento, valor, nosso_numero, codigo_barras, status, situacao, created_at, num_lancamento, descricao, avalista_nome, avalista_cic, status_efactor, zapsign_status, zapsign_sign_url, zapsign_doc_token')
        .order('created_at', { ascending: false })
        .range(start, end)

      // contaId null/undefined = sem filtro de perfil (retorna todos os registros)
      if (contaId) {
        query = query.eq('conta_id', contaId)
      }

      const { data, error } = await query

      if (error) throw error

      if (!data || data.length === 0) break

      allBoletos = [...allBoletos, ...data]
      console.log(`[getBoletos] Carregou ${data.length} boletos. Total: ${allBoletos.length}`)

      if (data.length < pageSize) break
      page++
    }

    console.log(`[getBoletos] ✓ Total de boletos carregados: ${allBoletos.length}`)
    return { data: allBoletos, error: null }
  } catch (err) {
    console.error('Erro ao buscar boletos:', err)
    return { data: [], error: err }
  }
}

// Busca linhas COMPLETAS (todas as colunas, select('*')) de capt_boletos para um
// conjunto de ids — usado pelo relatório em Excel (Ações → Gerar Relatório → Excel),
// já que getBoletos() acima só traz um subconjunto de colunas para a tabela/tela.
export const getBoletosCompletos = async (ids) => {
  try {
    if (!ids || ids.length === 0) return { data: [], error: null }
    const { data, error } = await supabase
      .from('capt_boletos')
      .select('*')
      .in('id', ids)
    if (error) throw error
    return { data: data || [], error: null }
  } catch (err) {
    console.error('Erro ao buscar boletos completos:', err)
    return { data: [], error: err }
  }
}

// Nosso Número no padrão BB, reservado no Firebird (fonte da verdade):
// convênio 3687748 (7) + COD_CEDENTE (4) + CEDENTE.NN_CEFSR11 (6) = 17 dígitos.
// A Edge Function firebird-nosso-numero soma `quantidade` ao NN_CEFSR11 do cedente
// e devolve a faixa. Números reservados nunca são reaproveitados.
export const reservarNossosNumerosFirebird = async (contaId, quantidade = 1) => {
  const { data, error } = await supabase.functions.invoke('firebird-nosso-numero', {
    body: { contaId, quantidade },
  })
  if (error) {
    let msg = error.message
    try { const j = await error.context?.json?.(); if (j?.error) msg = j.error } catch { /* sem corpo */ }
    throw new Error(msg)
  }
  if (!Array.isArray(data?.nossosNumeros) || data.nossosNumeros.length !== quantidade) {
    throw new Error(data?.error || 'Firebird não devolveu o Nosso Número')
  }
  return data.nossosNumeros
}

// Próximo Nosso Número da conta (17 dígitos, padrão BB, via Firebird).
// A importação cria boletos em paralelo (lotes de 50): os pedidos da mesma conta
// feitos no mesmo instante são agrupados numa única reserva no Firebird.
const filaNossoNumero = new Map() // contaId -> [resolve, ...]
export const getNextNossoNumero = (contaId) => new Promise((resolve) => {
  const chave = String(contaId)
  let fila = filaNossoNumero.get(chave)
  if (!fila) {
    fila = []
    filaNossoNumero.set(chave, fila)
    setTimeout(async () => {
      filaNossoNumero.delete(chave)
      try {
        const nns = await reservarNossosNumerosFirebird(contaId, fila.length)
        fila.forEach((r, i) => r({ nossoNumero: nns[i], error: null }))
      } catch (err) {
        console.error('Erro ao gerar nosso numero (Firebird):', err)
        fila.forEach((r) => r({ nossoNumero: null, error: err }))
      }
    }, 50)
  }
  fila.push(resolve)
})

// Criar novo boleto
// opts.permitirSacadoIncompleto: grava mesmo sem endereço/contato completo
// (usado na geração do CNAB400, que já completou com o perfil o que deu).
export const createBoleto = async (contaId, boletoData, opts = {}) => {
  try {
    // Endereço e contato do sacado são obrigatórios (checado antes de consumir o nosso_numero)
    const erroSacado = opts.permitirSacadoIncompleto ? null : erroDadosSacado(boletoData)
    if (erroSacado) {
      console.warn('[BoletoService] Boleto bloqueado:', erroSacado.message)
      return { data: null, error: erroSacado }
    }

    // IMPORTANTE: SEMPRE gera novo nosso_numero no padrão BB, reservado no Firebird
    // (CEDENTE.NN_CEFSR11). Não usa NOSSO_NUMERO do arquivo importado.
    const { nossoNumero: gerado, error: nnErr } = await getNextNossoNumero(contaId)
    if (nnErr || !gerado) {
      const msg = nnErr?.message || 'erro desconhecido'
      console.error('[BoletoService] Erro ao gerar nosso_numero:', msg)
      throw new Error('Falha ao gerar nosso número da conta: ' + msg)
    }
    const nossoNumeroFinal = gerado
    console.log('[BoletoService] nosso_numero gerado:', nossoNumeroFinal, '(Firebird CEDENTE.NN_CEFSR11)')

    // Mapear dados para as colunas corretas da tabela capt_boletos
    const dataToInsert = {
      conta_id: contaId,
      numero_documento: boletoData.NUM_TITULO || boletoData.NUMERO_DOCUMENTO || '',
      sacado_nome: boletoData.SACADO_NOME || '',
      data_emissao: convertDateToPG(boletoData.EMISSAO || boletoData.DATA_EMISSAO),
      data_vencimento: convertDateToPG(boletoData.VENCIMENTO || boletoData.DATA_VENCIMENTO),
      valor: parseFloat(boletoData.VALOR || 0),
      nosso_numero: nossoNumeroFinal,
      status: boletoData.STATUS || 'pendente',
      // Novo boleto (importação OS, digitação ou Efactor) nasce como "Gravado".
      // Só vira "Registrado" via importação do relatório BTG (que passa SITUACAO explicitamente).
      situacao: boletoData.SITUACAO || 'Gravado',
      sacado_cic: boletoData.SACADO_CIC || '',
      sacado_endereco: boletoData.SACADO_ENDERECO || '',
      sacado_bairro: boletoData.SACADO_BAIRRO || '',
      sacado_cidade: boletoData.SACADO_CIDADE || '',
      sacado_uf: boletoData.SACADO_UF || '',
      sacado_cep: boletoData.SACADO_CEP || '',
      sacado_telefone: boletoData.SACADO_TELEFONE || '',
      sacado_email: boletoData.SACADO_EMAIL || '',
      avalista_nome: boletoData.AVALISTA || boletoData.AVALISTA_NOME || '',
      avalista_cic:  boletoData.AVALISTA_CIC  || '',
      valor_pagamento: parseFloat(boletoData.VALOR_PAGAMENTO || 0),
      data_pagamento: boletoData.DATA_PAGAMENTO ? convertDateToPG(boletoData.DATA_PAGAMENTO) : null,
      descricao: boletoData.DESCRICAO || '',
      // --- Campos BMP (Registrar Boleto) ---
      data_limite_pagamento: boletoData.DATA_LIMITE_PGTO ? convertDateToPG(boletoData.DATA_LIMITE_PGTO) : null,
      especie_titulo: boletoData.ESPECIE_TITULO != null && boletoData.ESPECIE_TITULO !== '' ? parseInt(boletoData.ESPECIE_TITULO, 10) : 2,
      numero_carteira: boletoData.NUMERO_CARTEIRA != null && boletoData.NUMERO_CARTEIRA !== '' ? parseInt(boletoData.NUMERO_CARTEIRA, 10) : 1,
      valor_abatimento: parseFloat(boletoData.ABATIMENTO || 0) || 0,
      tipo_registro: boletoData.TIPO_REGISTRO != null && boletoData.TIPO_REGISTRO !== '' ? parseInt(boletoData.TIPO_REGISTRO, 10) : 1,
      // pagador (sacado)
      sacado_tipo_pessoa: boletoData.SACADO_TIPO_PESSOA !== undefined && boletoData.SACADO_TIPO_PESSOA !== '' ? parseInt(boletoData.SACADO_TIPO_PESSOA, 10) : null,
      sacado_numero: boletoData.SACADO_NUMERO || '',
      sacado_complemento: boletoData.SACADO_COMPLEMENTO || '',
      // sacador avalista
      avalista_tipo: boletoData.AVALISTA_TIPO !== undefined && boletoData.AVALISTA_TIPO !== '' ? parseInt(boletoData.AVALISTA_TIPO, 10) : null,
      // juros BMP (separado do juros diario calculado em 'juros')
      juros_codigo: boletoData.JUROS_TIPO || null,
      juros_data: boletoData.JUROS_DATA ? convertDateToPG(boletoData.JUROS_DATA) : null,
      juros_valor: parseFloat(boletoData.JUROS_VALOR || 0) || 0,
      // multa BMP (reutiliza coluna 'multa' como valor)
      multa_codigo: boletoData.MULTA_TIPO || null,
      multa_data: boletoData.MULTA_DATA ? convertDateToPG(boletoData.MULTA_DATA) : null,
      multa: parseFloat(boletoData.MULTA_VALOR || 0) || 0,
      // desconto principal (reutiliza coluna 'desconto' como valor)
      desconto_codigo: boletoData.DESCONTO_TIPO || null,
      desconto_data: boletoData.DESCONTO_DATA ? convertDateToPG(boletoData.DESCONTO_DATA) : null,
      desconto: parseFloat(boletoData.DESCONTO_VALOR || 0) || 0,
      // descontos adicionais (faixas 2 e 3)
      desconto2_codigo: boletoData.DESCONTO2_TIPO || null,
      desconto2_data: boletoData.DESCONTO2_DATA ? convertDateToPG(boletoData.DESCONTO2_DATA) : null,
      desconto2_valor: parseFloat(boletoData.DESCONTO2_VALOR || 0) || 0,
      desconto3_codigo: boletoData.DESCONTO3_TIPO || null,
      desconto3_data: boletoData.DESCONTO3_DATA ? convertDateToPG(boletoData.DESCONTO3_DATA) : null,
      desconto3_valor: parseFloat(boletoData.DESCONTO3_VALOR || 0) || 0,
      // instrucoes ao beneficiario
      mensagem1: boletoData.MENSAGEM1 || '',
      mensagem2: boletoData.MENSAGEM2 || '',
      mensagem3: boletoData.MENSAGEM3 || '',
    }

    // Campos opcionais vindos da importação do Efactor (OPEITE)
    if (boletoData.NUM_LANCAMENTO !== undefined && boletoData.NUM_LANCAMENTO !== null && boletoData.NUM_LANCAMENTO !== '') {
      const numLanc = Number(boletoData.NUM_LANCAMENTO)
      if (!isNaN(numLanc)) dataToInsert.num_lancamento = numLanc
    }
    if (boletoData.STATUS_EFACTOR) {
      dataToInsert.status_efactor = boletoData.STATUS_EFACTOR
    }

    // Gerar codigo de barras automaticamente e calcular juros
    try {
      const { data: contaData, error: contaErr } = await supabase
        .from('CONTAS')
        .select('nome_correntista, cic, cedente, juros')
        .eq('id', contaId)
        .single()

      if (!contaErr && contaData) {
        const barcode = generateBarcodeFromBoleto(dataToInsert, contaData)
        dataToInsert.codigo_barras = barcode
        console.log('[BoletoService] Código de barras gerado:', barcode)

        // Calcular juros diário: (valor * juros_mensal / 30) / 100
        if (contaData.juros && dataToInsert.valor) {
          const jurosDiario = (dataToInsert.valor * contaData.juros) / 3000
          dataToInsert.juros = Math.round(jurosDiario * 100) / 100 // Arredondar para 2 casas decimais
          console.log(`[BoletoService] Juros calculado: valor=${dataToInsert.valor}, juros_mensal=${contaData.juros}, juros_diario=${dataToInsert.juros}`)
        }
      } else {
        console.warn('[BoletoService] Aviso ao gerar barcode - não encontrou conta:', contaErr)
        dataToInsert.codigo_barras = ''
      }
    } catch (err) {
      console.error('[BoletoService] Erro ao gerar codigo_barras:', err)
      dataToInsert.codigo_barras = ''
    }

    // Se veio a Linha digitável da importação (CODIGO_BARRAS), preserva-a em codigo_barras
    // (mantém a chave estável para deduplicação em reimportações)
    const cbImportado = String(boletoData.CODIGO_BARRAS || '').replace(/\D/g, '')
    if (cbImportado) {
      dataToInsert.codigo_barras = cbImportado
    }

    console.log('[BoletoService] Criando boleto com dados:', dataToInsert)

    const { data, error } = await supabase
      .from('capt_boletos')
      .insert([dataToInsert])
      .select()
      .single()

    if (error) {
      console.error('[BoletoService] Erro na resposta:', error)
      throw error
    }

    console.log('[BoletoService] Boleto criado com sucesso:', data?.id)
    return { data, error: null }
  } catch (err) {
    console.error('Erro ao criar boleto:', err)
    return { data: null, error: err }
  }
}

// Inserção EM LOTE (otimizada) — usada na importação Conta Capt.
// Lê CONTAS uma vez, gera nosso_numero/barcode/juros em memória e insere em lotes,
// em vez de chamar createBoleto (que faz ~4 queries por boleto).
export const createBoletosBulk = async (contaId, boletosData) => {
  try {
    if (!Array.isArray(boletosData) || boletosData.length === 0) {
      return { data: { imported: 0, errors: 0, total: 0 }, error: null }
    }

    // Endereço e contato do sacado obrigatórios: incompletos não são gravados
    const totalRecebido = boletosData.length
    const incompletos = []
    boletosData = boletosData.filter((b) => {
      const v = validarDadosSacado(b)
      if (!v.ok) incompletos.push({ numero_documento: b.NUM_TITULO || b.NUMERO_DOCUMENTO || '', sacado_nome: b.SACADO_NOME || '', faltando: v.mensagens })
      return v.ok
    })
    if (incompletos.length) console.warn(`[BoletoService][Bulk] ${incompletos.length} boleto(s) com dados do sacado incompletos não gravados`, incompletos)
    if (boletosData.length === 0) {
      return { data: { imported: 0, errors: incompletos.length, total: totalRecebido, incompletos }, error: null }
    }

    // 1) Lê a conta uma única vez (dados para barcode/juros)
    const { data: conta, error: contaErr } = await supabase
      .from('CONTAS')
      .select('id, nnumero, nnumero_dv, nome_correntista, cic, cedente, juros, conta')
      .eq('id', contaId)
      .single()
    if (contaErr || !conta) {
      return { data: null, error: contaErr || new Error('Conta não encontrada') }
    }

    // 1.1) Reserva no Firebird a faixa de Nosso Número (padrão BB) do lote todo.
    let nossosNumeros
    try {
      nossosNumeros = await reservarNossosNumerosFirebird(contaId, boletosData.length)
    } catch (e) {
      return { data: null, error: new Error('Falha ao gerar o Nosso Número no Firebird: ' + e.message) }
    }

    // 2) Monta todos os registros em memória
    const registros = boletosData.map((boletoData, idx) => {
      const dataToInsert = {
        conta_id: contaId,
        numero_documento: boletoData.NUM_TITULO || boletoData.NUMERO_DOCUMENTO || '',
        sacado_nome: boletoData.SACADO_NOME || '',
        data_emissao: convertDateToPG(boletoData.EMISSAO || boletoData.DATA_EMISSAO),
        data_vencimento: convertDateToPG(boletoData.VENCIMENTO || boletoData.DATA_VENCIMENTO),
        valor: parseFloat(boletoData.VALOR || 0),
        nosso_numero: nossosNumeros[idx],
        status: boletoData.STATUS || 'pendente',
        situacao: boletoData.SITUACAO || 'Gravado',
        sacado_cic: boletoData.SACADO_CIC || '',
        sacado_endereco: boletoData.SACADO_ENDERECO || '',
        sacado_bairro: boletoData.SACADO_BAIRRO || '',
        sacado_cidade: boletoData.SACADO_CIDADE || '',
        sacado_uf: boletoData.SACADO_UF || '',
        sacado_cep: boletoData.SACADO_CEP || '',
        sacado_telefone: boletoData.SACADO_TELEFONE || '',
        sacado_email: boletoData.SACADO_EMAIL || '',
        sacado_numero: boletoData.SACADO_NUMERO || '',
        sacado_complemento: boletoData.SACADO_COMPLEMENTO || '',
        avalista_nome: boletoData.AVALISTA_NOME || '',
        avalista_cic: boletoData.AVALISTA_CIC || '',
        valor_pagamento: parseFloat(boletoData.VALOR_PAGAMENTO || 0),
        data_pagamento: boletoData.DATA_PAGAMENTO ? convertDateToPG(boletoData.DATA_PAGAMENTO) : null,
        descricao: boletoData.DESCRICAO || '',
      }

      // Código de barras (gerado) — sobrescrito pela Linha digitável importada, se houver
      try {
        dataToInsert.codigo_barras = generateBarcodeFromBoleto(dataToInsert, conta)
      } catch (e) {
        dataToInsert.codigo_barras = ''
      }
      const cbImportado = String(boletoData.CODIGO_BARRAS || '').replace(/\D/g, '')
      if (cbImportado) dataToInsert.codigo_barras = cbImportado

      // Juros diário a partir de CONTAS.juros
      if (conta.juros && dataToInsert.valor) {
        dataToInsert.juros = Math.round(((dataToInsert.valor * conta.juros) / 3000) * 100) / 100
      }

      // Campos opcionais (Efactor)
      if (boletoData.NUM_LANCAMENTO !== undefined && boletoData.NUM_LANCAMENTO !== null && boletoData.NUM_LANCAMENTO !== '') {
        const n = Number(boletoData.NUM_LANCAMENTO)
        if (!isNaN(n)) dataToInsert.num_lancamento = n
      }
      if (boletoData.STATUS_EFACTOR) dataToInsert.status_efactor = boletoData.STATUS_EFACTOR

      return dataToInsert
    })

    // 3) Insere em lotes
    let imported = 0
    let errors = 0
    const batchSize = 500
    for (let i = 0; i < registros.length; i += batchSize) {
      const lote = registros.slice(i, i + batchSize)
      const { error } = await supabase.from('capt_boletos').insert(lote)
      if (error) {
        console.error('[BoletoService][Bulk] Erro ao inserir lote:', error.message)
        errors += lote.length
      } else {
        imported += lote.length
      }
    }

    // 4) O sequencial do cedente já foi avançado no Firebird no passo 1.1.

    console.log(`[BoletoService][Bulk] ${imported} inserido(s), ${errors} erro(s)`)
    return { data: { imported, errors: errors + incompletos.length, total: totalRecebido, incompletos }, error: null }
  } catch (err) {
    console.error('[BoletoService][Bulk] Erro geral:', err)
    return { data: null, error: err }
  }
}

// ============================================================================
// IMPORT CONTA CAPT → capt_registrado
// Regras:
//  - Grava sempre em capt_registrado (nunca em capt_boletos)
//  - Se já existe em capt_registrado (por num_linha_digtvl) → atualiza
//  - Se não existe → insere
//  - Se existe em capt_boletos (por codigo_barras = num_linha_digtvl) → exclui
// ============================================================================
export const importContaCaptToRegistrado = async (boletosData) => {
  try {
    if (!Array.isArray(boletosData) || boletosData.length === 0) {
      return { data: { inserted: 0, updated: 0, deletedFromBoletos: 0, errors: 0 }, error: null }
    }

    // Converte data (Excel serial, DD/MM/YYYY ou YYYY-MM-DD) para YYYY-MM-DD
    const toISO = (v) => {
      if (!v) return null
      if (typeof v === 'number') {
        const d = new Date(Math.round((v - 25569) * 86400 * 1000))
        return isNaN(d) ? null : d.toISOString().slice(0, 10)
      }
      const s = String(v).trim()
      if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) {
        const [dd, mm, yyyy] = s.split('/')
        return `${yyyy}-${mm}-${dd}`
      }
      if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
      return null
    }

    const toNum = (v) => {
      if (v === null || v === undefined) return null
      if (typeof v === 'number') return v
      const s = String(v).trim()
      if (!s || s === '- - -') return null
      const c = s.replace(/[^\d.,-]/g, '')
      const n = c.includes(',')
        ? parseFloat(c.replace(/\./g, '').replace(',', '.'))
        : parseFloat(c)
      return isNaN(n) ? null : n
    }

    // Texto: normaliza placeholders do relatório ('- - -', vazio) para null
    const txt = (v) => {
      if (v === null || v === undefined) return null
      const s = String(v).trim()
      return (!s || s === '- - -') ? null : s
    }
    // Só dígitos (CPF/CNPJ, CEP, linha digitável)
    const dig = (v) => {
      const s = txt(v)
      const d = s ? s.replace(/\D/g, '') : ''
      return d || null
    }

    // Cabeçalho do Relatório de Gestão de Boletos (BTG) -> coluna em capt_registrado
    const HEADER_TO_COL = {
      'Documento federal do titular da conta': 'doc_federal_titular',
      'Nome do titular da conta': 'nome_titular',
      'Código cedente do titular da conta': 'cod_cedente_titular',
      'Banco do titular': 'banco_titular',
      'Agência do titular': 'agencia_titular',
      'Número da conta do titular': 'conta_titular',
      'Status do boleto': 'situacao_boleto',
      'Nosso número': 'identd_nosso_num',
      'Seu número': 'num_doc_tit',
      'Número do documento': 'numero_documento',
      'Nome do pagador': 'nom_rz_soc_pagdr',
      'Documento federal do pagador': 'cnpj_cpf_pagdr',
      'CEP do pagador': 'cep_pagdr',
      'Logradouro do pagador': 'lograd_pagdr',
      'Número do endereço do pagador': 'numero_endereco_pagdr',
      'Complemento do endereço do pagador': 'complemento_endereco_pagdr',
      'Cidade do pagador': 'cid_pagdr',
      'UF do pagador': 'uf_pagdr',
      'Email do pagador': 'email_pagdr',
      'Telefone do pagador': 'telefone_pagdr',
      'Data de emissão': 'dt_ems_tit',
      'Data de registro': 'dt_inclusao',
      'Valor do título': 'vlr_tit',
      'Data de vencimento': 'dt_venc_tit',
      'Data limite de pagamento': 'dt_lim_pgto_tit',
      'Tipo de boleto': 'tipo_boleto',
      'Linha digitável': 'num_linha_digtvl',
      'PIX copia e cola': 'emv',
      'Carteira': 'cod_cart_tit',
      'Beneficiário final (sacador avalista)': 'nome_sacador_avalista',
      'Parametrização multa': 'parametrizacao_multa',
      'Valor de multa': 'valor_multa',
      'Data multa': 'data_multa',
      'Parametrização juros': 'cod_juros_tit',
      'Valor de juros': 'vlr_perc_juros_tit',
      'Data juros': 'dt_juros_tit',
      'Parametrização desconto (primeira faixa)': 'cod_desct_tit_1',
      'Valor de desconto (primeira faixa)': 'vlr_perc_desct_tit_1',
      'Data de desconto (primeira faixa)': 'dt_desct_tit_1',
      'Parametrização desconto (segunda faixa)': 'cod_desct_tit_2',
      'Valor de desconto (segunda faixa)': 'vlr_perc_desct_tit_2',
      'Data de desconto (segunda faixa)': 'dt_desct_tit_2',
      'Parametrização desconto (terceira faixa)': 'cod_desct_tit_3',
      'Valor de desconto (terceira faixa)': 'vlr_perc_desct_tit_3',
      'Data de desconto (terceira faixa)': 'dt_desct_tit_3',
      'Abatimento': 'vlr_abatt_tit',
      'Valor pago': 'vlr_baixa_operac_tit',
      'Data de pagamento': 'dt_pagamento',
      'Data do crédito': 'dt_credito_boleto',
      'Canal do pagamento': 'canal_pagamento',
      'Espécie': 'cod_esp_tit',
      'Modalidade': 'modalidade',
      'Descrição': 'descricao',
      'Cobrança compartilhada': 'cobranca_compartilhada',
      'Nome do beneficiário 1 de cobrança compartilhada': 'benef1_nome',
      'Documento federal do beneficiário 1 de cobrança compartilhada': 'benef1_doc_federal',
      'Código cedente de beneficiário 1': 'benef1_cod_cedente',
      'Conta do beneficiário 1 de cobrança compartilhada': 'benef1_conta',
      'Percentual para beneficiário 1': 'benef1_percentual',
      'Nome do beneficiário 2 de cobrança compartilhada': 'benef2_nome',
      'Documento federal do beneficiário 2 de cobrança compartilhada': 'benef2_doc_federal',
      'Código cedente de beneficiário 2': 'benef2_cod_cedente',
      'Conta do beneficiário 2 de cobrança compartilhada': 'benef2_conta',
      'Percentual para beneficiário 2': 'benef2_percentual',
      'Nome do beneficiário 3 de cobrança compartilhada': 'benef3_nome',
      'Documento federal do beneficiário 3 de cobrança compartilhada': 'benef3_doc_federal',
      'Código cedente de beneficiário 3': 'benef3_cod_cedente',
      'Conta do beneficiário 3 de cobrança compartilhada': 'benef3_conta',
      'Percentual para beneficiário 3': 'benef3_percentual',
      'Nome do beneficiário 4 de cobrança compartilhada': 'benef4_nome',
      'Documento federal do beneficiário 4 de cobrança compartilhada': 'benef4_doc_federal',
      'Código cedente de beneficiário 4': 'benef4_cod_cedente',
      'Conta do beneficiário 4 de cobrança compartilhada': 'benef4_conta',
      'Percentual para beneficiário 4': 'benef4_percentual',
      'Nome do beneficiário 5 de cobrança compartilhada': 'benef5_nome',
      'Documento federal do beneficiário 5 de cobrança compartilhada': 'benef5_doc_federal',
      'Código cedente de beneficiário 5': 'benef5_cod_cedente',
      'Conta do beneficiário 5 de cobrança compartilhada': 'benef5_conta',
      'Percentual para beneficiário 5': 'benef5_percentual',
      'Status de negociação': 'status_negociacao',
      'Status da negociação': 'status_negociacao', // Relatório de Boletos Negociados
      'Data da última instrução': 'data_ultima_instrucao',
      'Canal de instrução': 'canal_instrucao',
      'Última instrução': 'ultima_instrucao',
      'Usuário da última instrução': 'usuario_ultima_instrucao',
    }
    const DATE_COLS = new Set(['dt_ems_tit','dt_inclusao','dt_venc_tit','dt_lim_pgto_tit','data_multa','dt_juros_tit','dt_desct_tit_1','dt_desct_tit_2','dt_desct_tit_3','dt_pagamento','dt_credito_boleto','data_ultima_instrucao'])
    const NUM_COLS = new Set(['vlr_tit','valor_multa','vlr_perc_juros_tit','vlr_perc_desct_tit_1','vlr_perc_desct_tit_2','vlr_perc_desct_tit_3','vlr_abatt_tit','vlr_baixa_operac_tit','benef1_percentual','benef2_percentual','benef3_percentual','benef4_percentual','benef5_percentual'])
    const DIGIT_COLS = new Set(['cnpj_cpf_pagdr','cep_pagdr','num_linha_digtvl'])

    // Cabeçalhos que existem NESTE arquivo. Só essas colunas são gravadas: o relatório
    // "Todos" e o "Negociados" têm colunas diferentes e um não pode apagar (null) o que o
    // outro trouxe. (Antes, no "Todos", 'Status da negociação' ausente zerava status_negociacao.)
    const headersPresentes = new Set()
    for (const b of boletosData) for (const h of Object.keys(b?.__raw || {})) headersPresentes.add(h)
    // O relatório de Boletos Negociados é a fonte principal do Status da negociação
    // (é o único que traz "Devolvida para o cedente anterior").
    const isNegociados = headersPresentes.has('Status da negociação')

    // Mapeia a linha do Excel -> capt_registrado (colunas presentes no relatório)
    const toRegistradoRow = (b) => {
      const src = b.__raw || {}
      const row = {}
      for (const [header, col] of Object.entries(HEADER_TO_COL)) {
        if (!headersPresentes.has(header)) continue
        const raw = src[header]
        if (DATE_COLS.has(col)) row[col] = toISO(raw)
        else if (NUM_COLS.has(col)) row[col] = toNum(raw)
        else if (DIGIT_COLS.has(col)) row[col] = dig(raw)
        else row[col] = txt(raw)
      }
      // Honra edições feitas no preview (Documento e Sacado são editáveis inline)
      if (b.NUMERO_DOCUMENTO !== undefined) row.numero_documento = txt(b.NUMERO_DOCUMENTO)
      if (b.SACADO_NOME !== undefined) row.nom_rz_soc_pagdr = txt(b.SACADO_NOME)
      // Linha digitável sempre só dígitos (chave de deduplicação)
      row.num_linha_digtvl = String(b.CODIGO_BARRAS || src['Linha digitável'] || '').replace(/\D/g, '') || null
      // 'devolvido' SÓ quando o relatório traz Status da negociação = "Devolvida para o
      // cedente anterior" (não aparece na tela de Boletos). Qualquer outro valor => 'ativo'.
      const stNeg = String(row.status_negociacao || '')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toLowerCase().replace(/\s+/g, ' ').trim()
      row.status = stNeg === 'devolvida para o cedente anterior' ? 'devolvido' : 'ativo'
      return row
    }

    const rows = boletosData.map(toRegistradoRow)
    // Conjunto de linhas digitáveis do lote (sempre só dígitos)
    const linhasDigitaveis = [...new Set(rows.map(r => r.num_linha_digtvl).filter(Boolean))]
    const linhasSet = new Set(linhasDigitaveis)

    // 1) Buscar registros existentes em capt_registrado varrendo TODAS as páginas.
    //    O campo num_linha_digtvl pode estar armazenado com formatação (espaços, pontos)
    //    ou só dígitos — por isso normalizamos os dois lados para comparar.
    //    existingMap: digits-only → { id, storedValue }
    const existingMap = new Map()

    // Lê uma tabela inteira em páginas. Descobre o total com count e busca as
    // páginas em paralelo, em vez de uma por vez.
    const lerTudo = async (tabela, colunas) => {
      const pageSize = 1000
      const { count, error: cErr } = await supabase.from(tabela).select('id', { count: 'exact', head: true })
      if (cErr) throw cErr
      const total = count || 0
      const paginas = []
      for (let from = 0; from < total; from += pageSize) {
        paginas.push(supabase.from(tabela).select(colunas).order('id').range(from, from + pageSize - 1))
      }
      const res = await Promise.all(paginas)
      const out = []
      for (const { data, error } of res) {
        if (error) throw error
        if (data) out.push(...data)
      }
      return out
    }

    // capt_registrado e capt_boletos são independentes: lidas ao mesmo tempo.
    const [regRows, bolRows] = await Promise.all([
      lerTudo('capt_registrado', 'id, num_linha_digtvl, status, status_negociacao').catch(e => {
        console.warn('[importContaCaptToRegistrado] Erro ao ler capt_registrado:', e.message); return null
      }),
      lerTudo('capt_boletos', 'id, codigo_barras').catch(e => {
        console.warn('[importContaCaptToRegistrado] Erro ao ler capt_boletos:', e.message); return []
      }),
    ])
    // Sem a leitura completa de capt_registrado não dá para separar inserir/atualizar:
    // aborta em vez de duplicar registros.
    if (regRows === null) throw new Error('Falha ao ler capt_registrado. Tente novamente.')
    // Títulos que NÃO vieram no relatório atual ficam como estão (sumir do relatório,
    // ex.: por pagamento, não é devolução).
    regRows.forEach(r => {
      const norm = String(r.num_linha_digtvl || '').replace(/\D/g, '')
      if (norm && linhasSet.has(norm)) existingMap.set(norm, r)
    })
    console.log(`[importContaCaptToRegistrado] ${existingMap.size} registro(s) já existente(s) em capt_registrado`)

    // 2) Excluir de capt_boletos qualquer registro cujo codigo_barras bata com
    //    uma das linhas digitáveis importadas (comparação em JS, evitando URLs
    //    longas que causam 400 ao usar .in() com strings de 47 dígitos).
    let deletedFromBoletos = 0
    {
      const idsParaExcluir = []
      bolRows.forEach(b => {
        const norm = String(b.codigo_barras || '').replace(/\D/g, '')
        if (norm && linhasSet.has(norm)) idsParaExcluir.push(b.id)
      })
      // Exclui em lotes de 100 IDs (UUIDs são curtos, sem risco de URL longa)
      const delBatch = 100
      for (let i = 0; i < idsParaExcluir.length; i += delBatch) {
        const chunk = idsParaExcluir.slice(i, i + delBatch)
        const { error: delErr } = await supabase.from('capt_boletos').delete().in('id', chunk)
        if (!delErr) deletedFromBoletos += chunk.length
        else console.warn('[importContaCaptToRegistrado] Erro ao excluir capt_boletos:', delErr.message)
      }
    }

    // 3) Separar em inserções e atualizações (por num_linha_digtvl normalizado)
    const toInsert = []
    const toUpdate = [] // [{id, row}]
    for (const row of rows) {
      const norm = String(row.num_linha_digtvl || '').replace(/\D/g, '')
      const existing = norm ? existingMap.get(norm) : null
      if (existing) {
        // Relatório que não é o de Negociados (ex.: "Todos") não sobrescreve o Status da
        // negociação / status (ativo|devolvido) que já veio do Negociados. Repete o valor
        // atual em vez de omitir a coluna: no upsert em lote, coluna ausente em só algumas
        // linhas vira NULL.
        if (!isNegociados && existing.status_negociacao) {
          row.status_negociacao = existing.status_negociacao
          row.status = existing.status || row.status
        }
        toUpdate.push({ id: existing.id, row })
      } else {
        toInsert.push(row)
      }
    }

    // 4) Inserir novos em lote
    let inserted = 0
    let errors = 0
    const BATCH = 500
    for (let i = 0; i < toInsert.length; i += BATCH) {
      const chunk = toInsert.slice(i, i + BATCH)
      const { error } = await supabase.from('capt_registrado').insert(chunk)
      if (error) {
        errors += chunk.length
        console.error('[importContaCaptToRegistrado] Erro ao inserir lote:', error.message)
      } else {
        inserted += chunk.length
      }
    }

    // 5) Atualizar existentes em lote: upsert por id (ON CONFLICT (id) DO UPDATE) atualiza
    //    centenas de linhas por requisição, em vez de um UPDATE por registro.
    //    Só as colunas enviadas são alteradas. Ids repetidos no mesmo lote fariam o
    //    Postgres recusar o upsert, então deduplica por id (vale a última linha).
    let updated = 0
    {
      const porId = new Map()
      for (const { id, row } of toUpdate) porId.set(id, { ...row, id })
      const updRows = [...porId.values()]
      const UPD_BATCH = 500
      const chunks = []
      for (let i = 0; i < updRows.length; i += UPD_BATCH) chunks.push(updRows.slice(i, i + UPD_BATCH))
      const UPD_CONCURRENCY = 3
      for (let i = 0; i < chunks.length; i += UPD_CONCURRENCY) {
        const slice = chunks.slice(i, i + UPD_CONCURRENCY)
        const results = await Promise.all(
          slice.map(chunk => supabase.from('capt_registrado').upsert(chunk, { onConflict: 'id' }))
        )
        results.forEach(({ error }, k) => {
          if (error) {
            errors += slice[k].length
            console.error('[importContaCaptToRegistrado] Erro ao atualizar lote:', error.message)
          } else {
            updated += slice[k].length
          }
        })
      }
    }

    // 6) Devolvidos do lote: só os que o relatório marcou "Devolvida para o cedente anterior".
    const devolvidos = rows.filter(r => r.status === 'devolvido').length

    // 7) Marca RET_CONTACAPT.TROCA_CEDENTE = 'true' quando a LINHA_DIGITAVEL do retorno
    //    existe em capt_registrado.num_linha_digtvl. Um 'true' NUNCA volta a 'false'
    //    (mesmo que o título depois seja devolvido/removido). Feito no banco via RPC.
    let trocaCedente = null
    try {
      const { data: tc, error: tcErr } = await supabase.rpc('sync_troca_cedente_ret_contacapt')
      if (tcErr) console.warn('[importContaCaptToRegistrado] Erro ao atualizar TROCA_CEDENTE:', tcErr.message)
      else trocaCedente = tc
    } catch (e) {
      console.warn('[importContaCaptToRegistrado] Falha ao atualizar TROCA_CEDENTE:', e.message)
    }

    console.log(`[importContaCaptToRegistrado] ${inserted} inserido(s), ${updated} atualizado(s), ${devolvidos} devolvido(s), ${deletedFromBoletos} removido(s) de capt_boletos, ${errors} erro(s)`)
    return { data: { inserted, updated, devolvidos, deletedFromBoletos, errors, trocaCedente }, error: null }
  } catch (err) {
    console.error('[importContaCaptToRegistrado] Erro geral:', err)
    return { data: null, error: err }
  }
}

// Buscar Lançamento (E-Factor): para os boletos SEM num_lancamento, pareia cada um
// com o melhor candidato OPEITE do MESMO sacado (CIC). Retorna linhas comparativas.
export const buscarLancamentos = async (boletos) => {
  try {
    const alvos = (boletos || []).filter(b => !b.num_lancamento)
    if (alvos.length === 0) return { data: [], error: null }

    const onlyDigits = (v) => String(v || '').replace(/\D/g, '')
    const normData = (d) => (d ? String(d).slice(0, 10) : '')
    const cicsAlvo = new Set(alvos.map(b => onlyDigits(b.sacado_cic)).filter(Boolean))

    // 1) SACADO: COD_SACADO -> CIC
    const cicPorCod = {}
    {
      let from = 0; const ps = 1000
      while (true) {
        const { data, error } = await smartFrom('SACADO').select('COD_SACADO, CIC').range(from, from + ps - 1)
        if (error) { console.warn('[buscarLancamentos] SACADO:', error.message); break }
        if (!data || data.length === 0) break
        data.forEach(s => { cicPorCod[s.COD_SACADO] = onlyDigits(s.CIC) })
        if (data.length < ps) break
        from += ps
      }
    }

    // 2) OPEITE agrupado por CIC (apenas dos sacados-alvo)
    const opeitePorCic = {}
    {
      let from = 0; const ps = 1000
      while (true) {
        const { data, error } = await smartFrom('OPEITE')
          .select('NUM_LANCAMENTO, NUM_TITULO, VR_FACE, DT_VENCI, COD_SACADO')
          .range(from, from + ps - 1)
        if (error) { console.warn('[buscarLancamentos] OPEITE:', error.message); break }
        if (!data || data.length === 0) break
        data.forEach(o => {
          const cic = cicPorCod[o.COD_SACADO]
          if (!cic || !cicsAlvo.has(cic)) return
          ;(opeitePorCic[cic] = opeitePorCic[cic] || []).push(o)
        })
        if (data.length < ps) break
        from += ps
      }
    }

    // 3) Melhor candidato por boleto (prefere valor+venc, depois valor, depois venc)
    const rows = alvos.map(b => {
      const cic = onlyDigits(b.sacado_cic)
      const valor = parseFloat(b.valor) || 0
      const venc = normData(b.data_vencimento)
      const cands = opeitePorCic[cic] || []
      let best = null, bestScore = -1
      for (const o of cands) {
        const mv = (parseFloat(o.VR_FACE) || 0) === valor
        const md = normData(o.DT_VENCI) === venc
        const score = (mv ? 2 : 0) + (md ? 1 : 0)
        if (score > bestScore) { bestScore = score; best = o }
      }
      return {
        boleto_id: b.id,
        boleto_num_lancamento: b.num_lancamento || '',
        opeite_num_lancamento: best ? (best.NUM_LANCAMENTO ?? '') : '',
        boleto_numero_documento: b.numero_documento || '',
        opeite_num_titulo: best ? (best.NUM_TITULO ?? '') : '',
        boleto_valor: valor,
        opeite_vr_face: best ? (parseFloat(best.VR_FACE) || 0) : '',
        boleto_vencimento: b.data_vencimento || '',
        opeite_dt_venci: best ? (best.DT_VENCI ?? '') : '',
        boleto_sacado_cic: cic,
        sacado_cic: best ? cic : '',
      }
    })

    return { data: rows, error: null }
  } catch (err) {
    console.error('[buscarLancamentos] Erro:', err)
    return { data: null, error: err }
  }
}

// Buscar Lançamento (E-Factor): retorna os lançamentos OPEITE do mesmo sacado (CIC)
// de um boleto. Usado para escolher manualmente o NUM_LANCAMENTO.
export const buscarOpeitePorCic = async (sacadoCic) => {
  try {
    const cic = String(sacadoCic || '').replace(/\D/g, '')
    if (!cic) return { data: [], error: null }

    // 1) COD_SACADO(s) com esse CIC
    const { data: sacados, error: e1 } = await smartFrom('SACADO')
      .select('COD_SACADO, CIC')
      .eq('CIC', cic)
    if (e1) throw e1
    const cods = (sacados || []).map(s => s.COD_SACADO)
    if (cods.length === 0) return { data: [], error: null }

    // 2) OPEITE desses sacados (paginado)
    let all = []
    const ps = 1000
    let from = 0
    while (true) {
      const { data, error } = await smartFrom('OPEITE')
        .select('NUM_LANCAMENTO, NUM_TITULO, VR_FACE, DT_VENCI, DT_VENCI_NOVO, STATUS, COD_SACADO')
        .in('COD_SACADO', cods)
        .in('STATUS', ['DO', 'PR', 'IN'])
        .range(from, from + ps - 1)
      if (error) throw error
      if (!data || data.length === 0) break
      all = all.concat(data)
      if (data.length < ps) break
      from += ps
    }
    // Regra: se STATUS=PR, usar DT_VENCI_NOVO no lugar de DT_VENCI
    all.forEach(o => {
      if (String(o.STATUS || '').trim().toUpperCase() === 'PR' && o.DT_VENCI_NOVO) {
        o.DT_VENCI = o.DT_VENCI_NOVO
      }
    })
    return { data: all, error: null }
  } catch (err) {
    console.error('[buscarOpeitePorCic] Erro:', err)
    return { data: null, error: err }
  }
}

// Monta conjuntos de valores/vencimentos do OPEITE por CIC.
// Usado para filtrar na E-Factor os boletos que têm valor/vencimento com correspondência no OPEITE.
export const getOpeiteMatchMaps = async () => {
  try {
    const cicPorCod = {}
    {
      let from = 0; const ps = 1000
      while (true) {
        const { data, error } = await smartFrom('SACADO').select('COD_SACADO, CIC').range(from, from + ps - 1)
        if (error) { console.warn('[getOpeiteMatchMaps] SACADO:', error.message); break }
        if (!data || data.length === 0) break
        data.forEach(s => { cicPorCod[s.COD_SACADO] = String(s.CIC || '').replace(/\D/g, '') })
        if (data.length < ps) break
        from += ps
      }
    }

    const valoresPorCic = {}      // cic -> Set(cents)
    const vencimentosPorCic = {}  // cic -> Set('YYYY-MM-DD')
    const porTitulo = {}          // `${cic}|${tituloNormalizado}` -> { cents, venc }
    {
      let from = 0; const ps = 1000
      while (true) {
        const { data, error } = await smartFrom('OPEITE').select('NUM_TITULO, VR_FACE, DT_VENCI, COD_SACADO').range(from, from + ps - 1)
        if (error) { console.warn('[getOpeiteMatchMaps] OPEITE:', error.message); break }
        if (!data || data.length === 0) break
        data.forEach(o => {
          const cic = cicPorCod[o.COD_SACADO]
          if (!cic) return
          const cents = Math.round((parseFloat(o.VR_FACE) || 0) * 100)
          ;(valoresPorCic[cic] = valoresPorCic[cic] || new Set()).add(cents)
          const dv = o.DT_VENCI ? String(o.DT_VENCI).slice(0, 10) : ''
          if (dv) (vencimentosPorCic[cic] = vencimentosPorCic[cic] || new Set()).add(dv)
          // Mapa por título (CIC + NUM_TITULO normalizado, só dígitos sem zeros à esquerda)
          const tit = String(o.NUM_TITULO || '').replace(/\D/g, '').replace(/^0+/, '')
          if (tit) porTitulo[`${cic}|${tit}`] = { cents, venc: dv }
        })
        if (data.length < ps) break
        from += ps
      }
    }

    return { data: { valoresPorCic, vencimentosPorCic, porTitulo }, error: null }
  } catch (err) {
    console.error('[getOpeiteMatchMaps] Erro:', err)
    return { data: null, error: err }
  }
}

// Atualizar boleto
export const updateBoleto = async (boletoId, updates) => {
  try {
    // Se campos que afetam o código de barras foram alterados, regenerar o barcode
    const barcodeRelatedFields = ['data_vencimento', 'valor', 'nosso_numero']
    const hasBarcodeDependentChanges = Object.keys(updates).some(key =>
      barcodeRelatedFields.includes(key)
    )

    if (hasBarcodeDependentChanges) {
      console.log('[updateBoleto] Detectado mudança em campo que afeta barcode, regenerando...')

      // Buscar o boleto atual para ter todos os dados
      const { data: boletoAtual, error: fetchErr } = await supabase
        .from('capt_boletos')
        .select('*')
        .eq('id', boletoId)
        .single()

      if (!fetchErr && boletoAtual) {
        // Mesclar atualizações com dados atuais
        const boletoMerged = { ...boletoAtual, ...updates }

        // Buscar dados da conta
        const { data: contaData, error: contaErr } = await supabase
          .from('CONTAS')
          .select('nome_correntista, cpf_cnpj, cic, cedente, convenio, juros')
          .eq('id', boletoMerged.conta_id)
          .single()

        if (!contaErr && contaData) {
          const barcode = generateBarcodeFromBoleto(boletoMerged, contaData)
          updates.codigo_barras = barcode
          console.log('[updateBoleto] Novo código de barras gerado:', barcode)

          // Recalcular juros se o valor foi alterado
          if (updates.valor && contaData.juros) {
            const jurosDiario = (updates.valor * contaData.juros) / 3000
            updates.juros = Math.round(jurosDiario * 100) / 100 // Arredondar para 2 casas decimais
            console.log(`[updateBoleto] Juros recalculado: valor=${updates.valor}, juros_mensal=${contaData.juros}, juros_diario=${updates.juros}`)
          }
        }
      }
    }

    const { data, error } = await supabase
      .from('capt_boletos')
      .update(updates)
      .eq('id', boletoId)
      .select()
      .single()

    if (error) throw error
    return { data, error: null }
  } catch (err) {
    console.error('Erro ao atualizar boleto:', err)
    return { data: null, error: err }
  }
}

// Atualiza múltiplos boletos por num_lancamento (útil após auto-import para ZapSign)
export const updateBoletosByLancamentos = async (contaId, lancamentos, updates) => {
  const nums = lancamentos.map(Number).filter(n => !isNaN(n) && n > 0)
  if (!nums.length) return { error: null }
  const { error } = await supabase
    .from('capt_boletos')
    .update(updates)
    .eq('conta_id', contaId)
    .in('num_lancamento', nums)
  if (error) console.error('[updateBoletosByLancamentos]', error.message)
  return { error }
}

/**
 * Remove de capt_boletos todos os registros cuja conta_id = contaId e cujo nosso_numero
 * já existe em capt_registrado (identd_nosso_num). Retorna { excluidos, error }.
 */
// ============================================================
// capt_assina — funções de serviço
// ============================================================

/**
 * Determina o valor de `lancamento` e `digitavel` para gravar em capt_assina,
 * com base na origem do boleto (OPEITE, CAPT ou REGISTRADO).
 */
export const resolverLancamentoAssina = (boleto) => {
  const origem = boleto._ORIGEM || (boleto.num_lancamento ? 'OPEITE' : 'CAPT')
  let lancamento = ''
  let digitavel = ''

  if (origem === 'OPEITE') {
    lancamento = String(boleto.num_lancamento || '')
    digitavel = boleto.codigo_barras || ''
  } else if (origem === 'REGISTRADO') {
    lancamento = boleto.num_linha_digtvl || String(boleto.nosso_numero || '')
    digitavel = boleto.num_linha_digtvl || ''
  } else {
    // CAPT (capt_boletos)
    lancamento = boleto.codigo_barras || String(boleto.nosso_numero || '')
    digitavel = boleto.codigo_barras || ''
  }
  return { lancamento, digitavel }
}

/**
 * Insere registros em capt_assina — um por boleto.
 * `docResp` = objeto retornado pela API ZapSign (doc_token, open_id, status, name, etc.)
 * `boletos` = array de boletos selecionados (do unified view)
 * `contaId` = UUID da conta
 */
export const insertCaptAssina = async (contaId, docResp, boletos) => {
  if (!docResp?.token || !boletos?.length) return { error: null }
  const rows = boletos.map((b) => {
    const { lancamento, digitavel } = resolverLancamentoAssina(b)
    return {
      conta_id: contaId,
      doc_token: docResp.token,
      open_id: docResp.open_id || null,
      status: 'pendente',
      nome_documento: docResp.name || '',
      original_file: docResp.original_file || null,
      signed_file: docResp.signed_file || null,
      zapsign_created_at: docResp.created_at || null,
      zapsign_updated_at: docResp.last_update_at || null,
      signers: docResp.signers || [],
      lancamento: lancamento || null,
      digitavel: digitavel || null,
    }
  })
  const { error } = await supabase.from('capt_assina').insert(rows)
  if (error) console.error('[insertCaptAssina]', error.message)
  return { error }
}

/**
 * Atualiza status (e signed_file) em capt_assina para todos os registros com doc_token.
 */
export const updateCaptAssinaStatus = async (docToken, status, signedFile) => {
  const updates = { status }
  if (signedFile) updates.signed_file = signedFile
  const { error } = await supabase
    .from('capt_assina')
    .update(updates)
    .eq('doc_token', docToken)
  if (error) console.error('[updateCaptAssinaStatus]', error.message)
  return { error }
}

export const deletarBoletosJaRegistrados = async (contaId) => {
  try {
    // 1. Boletos do perfil ativo (valor+vencimento+CIC para o cruzamento)
    const { data: boletos, error: bErr } = await supabase
      .from('capt_boletos')
      .select('id, valor, data_vencimento, sacado_cic')
      .eq('conta_id', contaId)
    if (bErr) return { excluidos: 0, error: bErr }
    if (!boletos || boletos.length === 0) return { excluidos: 0, error: null }

    // 2. Chaves (valor+vencimento+CIC) dos titulos JA registrados. Cruza por
    //    CHAVE, nao por Nosso Numero: na troca de cedente o BMP atribui um Nosso
    //    Numero novo, entao o do cliente nunca bateria. Mesma _matchKey usada na
    //    coloracao "Registrado" da tabela (getBoletosImportadosUnificados).
    const _valida = (valor, venc, cic) =>
      _toCents(valor) > 0 && !!_isoDate(venc) && !!_cicPadded(cic)
    const registrados = await getAllRegistrado()
    const registradoKeys = new Set(
      (registrados || [])
        .filter(r => _valida(r.vlr_tit, r.dt_venc_tit, r.cnpj_cpf_pagdr))
        .map(r => _matchKey(r.vlr_tit, r.dt_venc_tit, r.cnpj_cpf_pagdr))
    )
    if (registradoKeys.size === 0) return { excluidos: 0, error: null }

    // 3. IDs de capt_boletos cujo titulo ja consta em capt_registrado
    const idsParaExcluir = boletos
      .filter(b => _valida(b.valor, b.data_vencimento, b.sacado_cic) &&
                   registradoKeys.has(_matchKey(b.valor, b.data_vencimento, b.sacado_cic)))
      .map(b => b.id)
    if (idsParaExcluir.length === 0) return { excluidos: 0, error: null }

    const { data: deleted, error: delErr } = await supabase
      .from('capt_boletos')
      .delete()
      .in('id', idsParaExcluir)
      .select('id')
    if (delErr) return { excluidos: 0, error: delErr }

    return { excluidos: (deleted || []).length, error: null }
  } catch (err) {
    return { excluidos: 0, error: err }
  }
}

// Deletar boleto
export const deleteBoleto = async (boletoId) => {
  try {
    const { error } = await supabase
      .from('capt_boletos')
      .delete()
      .eq('id', boletoId)

    if (error) throw error
    return { error: null }
  } catch (err) {
    console.error('Erro ao deletar boleto:', err)
    return { error: err }
  }
}

// Buscar boletos por status
export const getBoletosByStatus = async (contaId, status) => {
  try {
    const { data, error } = await supabase
      .from('capt_boletos')
      .select('*')
      .eq('conta_id', contaId)
      .eq('status', status)
      .order('data_vencimento', { ascending: true })

    if (error) throw error
    return { data, error: null }
  } catch (err) {
    console.error('Erro ao buscar boletos por status:', err)
    return { data: [], error: err }
  }
}

// Buscar boletos vencidos
export const getBoletoVencidos = async (contaId) => {
  try {
    const today = new Date().toISOString().split('T')[0]
    const { data, error } = await supabase
      .from('capt_boletos')
      .select('*')
      .eq('conta_id', contaId)
      .neq('status', 'pago')
      .lt('data_vencimento', today)
      .order('data_vencimento', { ascending: true })

    if (error) throw error
    return { data, error: null }
  } catch (err) {
    console.error('Erro ao buscar boletos vencidos:', err)
    return { data: [], error: err }
  }
}

// Estatísticas de boletos
export const getBoletoStats = async (contaId) => {
  try {
    const { data, error } = await supabase
      .from('capt_boletos')
      .select('status, valor, data_vencimento')
      .eq('conta_id', contaId)

    if (error) throw error

    const stats = {
      total: data.length,
      pago: data.filter(b => b.status === 'pago').length,
      pendente: data.filter(b => b.status === 'pendente').length,
      atrasado: data.filter(b => b.status === 'atrasado').length,
      cancelado: data.filter(b => b.status === 'cancelado').length,
      valorTotal: data.reduce((sum, b) => sum + (parseFloat(b.valor) || 0), 0),
      valorPago: data
        .filter(b => b.status === 'pago')
        .reduce((sum, b) => sum + (parseFloat(b.valor) || 0), 0),
    }

    return { data: stats, error: null }
  } catch (err) {
    console.error('Erro ao buscar estatísticas:', err)
    return { data: null, error: err }
  }
}

// Fazer upload do arquivo CNAB400 (.REM) gerado para o Supabase Storage,
// para que fique disponível para reenvio/consulta posterior mesmo que o
// download local do usuário se perca.
// Bucket dedicado: 'remessas' (separado do bucket 'titulos' usado p/ anexos de boleto)
export const uploadRemessaCNAB400 = async (contaId, filename, blobOuTexto) => {
  try {
    if (!blobOuTexto) {
      throw new Error('Conteúdo do arquivo de remessa não informado')
    }

    const BUCKET_NAME = 'remessas'
    // Timestamp evita colisão caso a mesma sequência seja gerada mais de uma vez
    const timestamp = new Date().getTime()
    const caminho = `${contaId}/${timestamp}_${filename}`

    // Aceita tanto Blob quanto string (conteúdo puro do CNAB400)
    const blob = blobOuTexto instanceof Blob
      ? blobOuTexto
      : new Blob([blobOuTexto], { type: 'text/plain' })

    console.log('[RemessaService] Fazendo upload do CNAB400:', caminho, 'Tamanho:', blob.size, 'Bucket:', BUCKET_NAME)

    const { error: erroUpload } = await supabase.storage
      .from(BUCKET_NAME)
      .upload(caminho, blob, { upsert: false, contentType: 'text/plain' })

    if (erroUpload) {
      console.error('[RemessaService] Erro ao fazer upload do CNAB400:', erroUpload)
      throw erroUpload
    }

    console.log('[RemessaService] ✓ CNAB400 salvo no Supabase Storage:', caminho)
    return { data: { caminho }, error: null }
  } catch (err) {
    console.error('[RemessaService] Erro ao salvar CNAB400 no storage:', err)
    return { data: null, error: err }
  }
}

// ── Arquivos de RETORNO (.ret) no Storage (bucket 'retornos') ────────────────
// Sanitiza um identificador para uso como caminho no Storage.
export const retStorageKey = (nome) => String(nome || '').trim().replace(/[^\w.\-]+/g, '_') || 'retorno.ret'

// Hash curto (FNV-1a, 8 hex) do conteúdo — usado para diferenciar arquivos.
const _hash8Ret = (s) => {
  let h = 0x811c9dc5
  const str = String(s == null ? '' : s)
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) }
  return (h >>> 0).toString(16).padStart(8, '0')
}

// Chave de storage ÚNICA POR CONTEÚDO: "<nome sanitizado>__<hash8>.ret". Assim,
// dois arquivos de MESMO NOME mas conteúdo diferente são gravados SEPARADAMENTE
// (não se sobrescrevem); conteúdo idêntico gera a mesma chave (dedup real).
export const retFileStorageKey = (nome, texto) =>
  retStorageKey(String(nome || 'retorno.ret').replace(/\.ret$/i, '')) + '__' + _hash8Ret(texto) + '.ret'

// Salva o conteúdo bruto de um .ret no bucket 'retornos'. `chave` já deve ser a
// chave de storage final (ex.: retFileStorageKey). upsert só sobrescreve quando a
// chave é a mesma — e a chave inclui o hash do conteúdo, então só reescreve idêntico.
export const uploadRetFile = async (chave, texto) => {
  try {
    if (!texto) throw new Error('Conteúdo do arquivo .ret não informado')
    const key = retStorageKey(chave)
    const blob = texto instanceof Blob ? texto : new Blob([texto], { type: 'text/plain' })
    const { error } = await supabase.storage.from('retornos').upload(key, blob, { upsert: true, contentType: 'text/plain' })
    if (error) throw error
    return { data: { caminho: key }, error: null }
  } catch (err) {
    console.warn('[uploadRetFile]', err?.message || err)
    return { data: null, error: err }
  }
}

// Sobe vários .ret de uma vez: entradas = [{ key, nome, text }] (key = chave de storage por conteúdo).
export const uploadRetFiles = async (entradas) => {
  let ok = 0, falhas = 0
  for (const e of (entradas || [])) {
    const chave = e && (e.key || e.nome)
    if (!chave || !e.text) continue
    const { error } = await uploadRetFile(chave, e.text)
    if (error) falhas++; else ok++
  }
  return { ok, falhas }
}

// Nome mostrado ao usuário para uma chave do bucket (remove o "__<hash8>").
export const retDisplayName = (key) => String(key || '').replace(/__[0-9a-f]{8}\.ret$/i, '.ret')

// Lista TODOS os .ret do bucket 'retornos' (pagina de 1000 em 1000, sem limite).
// Retorna [{ key, nome, tamanho, data }] do mais recente para o mais antigo.
export const listRetFiles = async () => {
  try {
    const out = []
    const PAGE = 1000
    for (let offset = 0; ; offset += PAGE) {
      const { data, error } = await supabase.storage.from('retornos')
        .list('', { limit: PAGE, offset, sortBy: { column: 'created_at', order: 'desc' } })
      if (error) throw error
      for (const f of (data || [])) {
        if (!f.id || !/\.ret$/i.test(f.name)) continue   // ignora pastas e outros arquivos
        out.push({
          key: f.name,
          nome: retDisplayName(f.name),
          tamanho: f.metadata?.size ?? null,
          data: f.created_at || f.updated_at || null,
        })
      }
      if (!data || data.length < PAGE) break
    }
    return { data: out, error: null }
  } catch (err) {
    console.error('[listRetFiles]', err)
    return { data: [], error: err }
  }
}

// Baixa o conteúdo (Blob) de um .ret do bucket 'retornos'.
export const downloadRetFile = async (key) => {
  const { data, error } = await supabase.storage.from('retornos').download(key)
  if (error) return { data: null, error }
  return { data, error: null }
}

// Gera URL assinada de download. `storageKey` = chave no bucket (ARQUIVO_KEY do
// registro; para linhas antigas cai no nome sanitizado). `downloadName` = nome
// mostrado ao usuário no arquivo baixado.
export const getDownloadUrlRet = async (storageKey, downloadName) => {
  try {
    const key = retStorageKey(storageKey)
    const nome = downloadName || String(storageKey || key).replace(/__[0-9a-f]{8}\.ret$/i, '.ret')
    const { data, error } = await supabase.storage.from('retornos').createSignedUrl(key, 3600, { download: nome })
    if (error) throw error
    return { data: data.signedUrl, error: null }
  } catch (err) {
    console.warn('[getDownloadUrlRet]', err?.message || err)
    return { data: null, error: err }
  }
}

// Gerar URL de download para um arquivo de remessa CNAB400 salvo no storage
export const getDownloadUrlRemessa = async (caminhoStorage, downloadName) => {
  try {
    const { data, error } = await supabase.storage
      .from('remessas')
      .createSignedUrl(caminhoStorage, 3600, downloadName ? { download: downloadName } : undefined) // URL válida por 1 hora

    if (error) throw error

    return { data: data.signedUrl, error: null }
  } catch (err) {
    console.error('[RemessaService] Erro ao gerar URL de download da remessa:', err)
    return { data: null, error: err }
  }
}

// Lista TODAS as remessas CNAB400 geradas (tabela REMESSAS), mais recentes
// primeiro. Pagina de 1000 em 1000 (limite do PostgREST) e concatena.
export const getRemessas = async () => {
  try {
    const pageSize = 1000
    let from = 0
    let all = []
    while (true) {
      const { data, error } = await supabase
        .from('REMESSAS')
        .select('ID, ARQUIVO_REMESSA, DATA_REMESSA, DATA_ENVIO, STATUS, CONTA, AGENCIA, CAMINHO_STORAGE')
        .order('DATA_ENVIO', { ascending: false, nullsFirst: false })
        .range(from, from + pageSize - 1)
      if (error) { console.warn('[getRemessas]', error.message); break }
      if (!data || data.length === 0) break
      all = all.concat(data)
      if (data.length < pageSize) break
      from += pageSize
    }
    return { data: all, error: null }
  } catch (err) {
    console.error('[getRemessas] Erro:', err)
    return { data: [], error: err }
  }
}

// Criar registro de remessa CNAB400 na tabela REMESSAS
// IMPORTANTE: Apenas insere nos campos que existem na tabela
export const createRemessa = async (contaId, remessaData) => {
  try {
    // Buscar dados da conta para preencher CONTA e AGENCIA
    const { data: conta, error: contaErr } = await supabase
      .from('CONTAS')
      .select('cedente, agencia')
      .eq('id', contaId)
      .single()

    if (contaErr) {
      console.warn('[RemessaService] Erro ao buscar conta:', contaErr)
    }

    // Inserir apenas os campos que existem na tabela REMESSAS
    const dataToInsert = {
      ARQUIVO_REMESSA: remessaData.filename || '',
      DATA_REMESSA: new Date().toISOString().split('T')[0],
      DATA_ENVIO: new Date().toISOString(),
      STATUS: 'gerado',
      CONTA: conta?.cedente || '',
      AGENCIA: conta?.agencia || '',
      // Campos opcionais para rastreamento (se a tabela tiver)
      GERADO: new Date().toISOString().split('T')[0],
    }

    // Caminho do arquivo no Supabase Storage (se o upload foi feito com sucesso)
    if (remessaData.caminhoStorage) {
      dataToInsert.CAMINHO_STORAGE = remessaData.caminhoStorage
    }

    console.log('[RemessaService] Inserindo remessa:', dataToInsert)

    const { data, error } = await supabase
      .from('REMESSAS')
      .insert([dataToInsert])
      .select()
      .single()

    if (error) {
      // RLS policy pode bloquear, mas não é crítico - o arquivo já foi gerado
      console.warn('[RemessaService] Aviso ao criar remessa (não bloqueia):', error.message)
      // Retorna com aviso, não erro
      return { data: null, error: error, isWarning: true }
    }

    console.log('[RemessaService] Remessa criada com sucesso:', data?.ID)
    return { data, error: null }
  } catch (err) {
    // RLS policy pode bloquear, mas não é crítico
    console.warn('[RemessaService] Aviso ao criar remessa (não bloqueia):', err.message)
    // Retorna com aviso, não erro
    return { data: null, error: err, isWarning: true }
  }
}

// Atualizar CONTAS table com data e info da última remessa
export const updateContaLastRemessaDate = async (contaId, remessaFilename) => {
  try {
    const { data, error } = await supabase
      .from('CONTAS')
      .update({
        "cnab400": remessaFilename,
        "updated_at": new Date().toISOString()
      })
      .eq('id', contaId)
      .select()
      .single()

    if (error) throw error
    return { data, error: null }
  } catch (err) {
    console.error('Erro ao atualizar conta:', err)
    return { data: null, error: err }
  }
}

// ========== RECONCILIAÇÃO OTIMIZADA ==========

// Função auxiliar para paginar qualquer tabela (PostgREST tem hard limit de 1000)
const paginateTable = async (tableName, selectCols, filters = {}) => {
  let allData = []
  let page = 0
  const pageSize = 1000  // Hard limit do Supabase PostgREST

  while (true) {
    const start = page * pageSize
    const end = start + pageSize - 1

    let query = supabase
      .from(tableName)
      .select(selectCols)

    Object.entries(filters).forEach(([col, val]) => {
      query = query.eq(col, val)
    })

    query = query.range(start, end)

    const { data, error } = await query

    if (error) {
      console.error(`[Reconciliação] Erro ao buscar ${tableName} [${start}-${end}]:`, error)
      throw error
    }

    if (!data || data.length === 0) {
      console.log(`[Reconciliação] ${tableName}: fim dos registros`)
      break
    }

    allData = [...allData, ...data]
    console.log(`[Reconciliação] ${tableName}: página ${page} (+${data.length}, total: ${allData.length})`)

    // PostgREST retorna no máximo 1000 registros
    // Se retorna menos de 1000, chegou no fim
    if (data.length < pageSize) {
      console.log(`[Reconciliação] ${tableName}: última página atingida`)
      break
    }

    page++
  }

  console.log(`[Reconciliação] ✓ Total de ${tableName}: ${allData.length} registros`)
  return allData
}

// Reconciliar boletos com OPEITE/SACADO (OTIMIZADO - PARALELO + HASH MAP)
export const reconciliateOpeiteWithBoletos = async (contaId) => {
  try {
    console.log('[Reconciliação] ========== INICIANDO ==========')
    const globalStartTime = Date.now()

    // Carregar as 3 tabelas EM PARALELO (muito mais rápido)
    // PostgREST tem hard limit de 1000 por requisição, então pagina de 1000 em 1000
    console.log('[Reconciliação] Carregando 3 tabelas em paralelo (1000 registros por página)...\n')

    const loadStartTime = Date.now()
    let [boletos, allOpeite, allSacado] = await Promise.all([
      paginateTable('capt_boletos', 'id, numero_documento, num_lancamento, valor, data_vencimento, sacado_cic, status'),
      paginateTable('OPEITE', 'NUM_LANCAMENTO, NUM_TITULO, VR_FACE, DT_VENCI, DT_VENCI_NOVO, STATUS, COD_SACADO'),
      paginateTable('SACADO', 'COD_SACADO, CIC')
    ])

    // Regra: desconsiderar registros OPEITE com STATUS = 'DC'
    const totalAntesDC = allOpeite.length
    allOpeite = allOpeite.filter(o => String(o.STATUS || '').trim().toUpperCase() !== 'DC')
    if (totalAntesDC !== allOpeite.length) {
      console.log(`[Reconciliação] ${totalAntesDC - allOpeite.length} registro(s) OPEITE com STATUS=DC desconsiderado(s)`)
    }

    // Regra: se OPEITE.STATUS = 'PR', usar DT_VENCI_NOVO no lugar de DT_VENCI
    // (afeta matching exato, todos os índices e as 3 listas de divergências)
    allOpeite.forEach(o => {
      if (String(o.STATUS || '').trim().toUpperCase() === 'PR' && o.DT_VENCI_NOVO) {
        o.DT_VENCI = o.DT_VENCI_NOVO
      }
    })

    const loadTime = ((Date.now() - loadStartTime) / 1000).toFixed(2)
    console.log(`[Reconciliação] ✓ Dados carregados em ${loadTime}s\n`)

    // Regra: TODO boleto que já possui num_lancamento deve ficar com status_efactor='Antecipado'
    // (executado sempre que clicar em Reconciliar OPEITE, varrendo todos os registros)
    try {
      const { error: errSweepAntecipado } = await supabase
        .from('capt_boletos')
        .update({ status_efactor: 'Antecipado' })
        .not('num_lancamento', 'is', null)
      if (errSweepAntecipado) {
        console.warn('[Reconciliação] Aviso ao marcar status_efactor=Antecipado:', errSweepAntecipado.message)
      } else {
        console.log('[Reconciliação] ✓ status_efactor=Antecipado aplicado aos boletos com num_lancamento')
      }
    } catch (e) {
      console.warn('[Reconciliação] Falha no sweep de status_efactor:', e.message)
    }

    if (!boletos || boletos.length === 0) {
      return {
        success: true,
        totalProcessed: 0,
        totalMatched: 0,
        totalUpdated: 0,
        errors: []
      }
    }

    // Criar mapa de SACADO (COD_SACADO -> CIC)
    console.log('[Reconciliação] Criando mapa de SACADO...')
    const cicMap = {}
    allSacado.forEach(sacado => {
      cicMap[sacado.COD_SACADO] = sacado.CIC
    })
    console.log(`[Reconciliação] ✓ ${Object.keys(cicMap).length} SACADO únicos\n`)

    // OTIMIZAÇÃO: Criar 4 índices de OPEITE para lookup O(1) de diferentes tipos de divergência
    console.log('[Reconciliação] Criando índices de OPEITE para 3 tipos de divergência...')
    const indexStartTime = Date.now()

    // Índice 1: valor|data|cic -> NUM_LANCAMENTO (para matching perfeito)
    const opiteIndex = {}

    // Índice 2: valor|data -> OPEITE (para divergências de CIC)
    const opiteIndexValueDate = {}

    // Índice 3: cic|data -> OPEITE (para divergências de Valor)
    const opiteIndexCicDate = {}

    // Índice 4: cic|valor -> OPEITE (para divergências de Vencimento)
    const opiteIndexCicValor = {}

    allOpeite.forEach(opeite => {
      const opeiteCic = cicMap[opeite.COD_SACADO] || ''
      const keyExact = `${opeite.VR_FACE}|${opeite.DT_VENCI}|${opeiteCic}`
      const keyValueDate = `${opeite.VR_FACE}|${opeite.DT_VENCI}`
      const keyCicDate = `${opeiteCic}|${opeite.DT_VENCI}`
      const keyCicValor = `${opeiteCic}|${opeite.VR_FACE}`

      // Índice exato
      if (!opiteIndex[keyExact]) {
        opiteIndex[keyExact] = []
      }
      opiteIndex[keyExact].push({
        NUM_LANCAMENTO: opeite.NUM_LANCAMENTO,
        NUM_TITULO: opeite.NUM_TITULO,
        DT_VENCI: opeite.DT_VENCI,
        VR_FACE: opeite.VR_FACE,
        COD_SACADO: opeite.COD_SACADO,
        OPEITE_CIC: opeiteCic
      })

      // Índice valor+data (para divergências de CIC)
      if (!opiteIndexValueDate[keyValueDate]) {
        opiteIndexValueDate[keyValueDate] = []
      }
      opiteIndexValueDate[keyValueDate].push(opeite)

      // Índice cic+data (para divergências de Valor)
      if (!opiteIndexCicDate[keyCicDate]) {
        opiteIndexCicDate[keyCicDate] = []
      }
      opiteIndexCicDate[keyCicDate].push(opeite)

      // Índice cic+valor (para divergências de Vencimento)
      if (!opiteIndexCicValor[keyCicValor]) {
        opiteIndexCicValor[keyCicValor] = []
      }
      opiteIndexCicValor[keyCicValor].push(opeite)
    })

    const indexTime = ((Date.now() - indexStartTime) / 1000).toFixed(2)
    console.log(`[Reconciliação] ✓ Índices criados em ${indexTime}s`)
    console.log(`[Reconciliação] ✓ ${Object.keys(opiteIndex).length} chaves únicas (exatas)\n`)

    // Iniciar matching
    console.log('[Reconciliação] Iniciando matching...')
    console.log(`[Reconciliação] - Boletos: ${boletos.length}`)
    console.log(`[Reconciliação] - OPEITE: ${allOpeite.length}`)
    console.log(`[Reconciliação] - SACADO: ${allSacado.length}\n`)

    let totalMatched = 0
    let totalUpdated = 0
    let totalDivergenciasCIC = 0
    let totalDivergenciasValor = 0
    let totalDivergenciasVencimento = 0
    const errors = []
    const updatesToApply = []  // Batch updates
    const divergenciasCIC = []     // Divergências de CIC (valor+data OK)
    const divergenciasValor = []   // Divergências de Valor (cic+data OK)
    const divergenciasVencimento = [] // Divergências de Vencimento (cic+valor OK)

    // Controle de duplicidades: OPEITE já consumidos nesta execução e boletos pendentes para 2ª passada
    const numLancamentosConsumidos = new Set()
    const pendentesDuplicidade = []

    const matchStartTime = Date.now()

    // FASE 1: Matching (identificar quais boletos atualizar e 3 tipos de divergências)
    console.log('[Reconciliação] Fase 1: Identificando boletos para atualizar e 3 tipos de divergência...')
    for (let idx = 0; idx < boletos.length; idx++) {
      const boleto = boletos[idx]

      try {
        // Lookup O(1) para match exato (valor+data+cic)
        const keyExact = `${boleto.valor}|${boleto.data_vencimento}|${boleto.sacado_cic}`
        const exactMatches = opiteIndex[keyExact] || []

        // Debug dos primeiros 5 boletos
        if (idx < 5) {
          console.log(`[Debug] Boleto ${idx}: valor=${boleto.valor}, data=${boleto.data_vencimento}, cic=${boleto.sacado_cic}, matches=${exactMatches.length}`)
        }

        // Se EXATAMENTE 1 correspondência EXATA
        if (exactMatches.length === 1) {
          updatesToApply.push({
            id: boleto.id,
            num_lancamento: exactMatches[0].NUM_LANCAMENTO
          })
          numLancamentosConsumidos.add(exactMatches[0].NUM_LANCAMENTO)
          continue
        }

        // Se MÚLTIPLAS correspondências exatas (duplicidade):
        // desempatar comparando capt_boletos.numero_documento com OPEITE.NUM_TITULO
        if (exactMatches.length > 1) {
          // Normaliza: só dígitos, sem zeros à esquerda (ex: "000000000670201" ≈ "6702-01")
          const normDoc = (v) => String(v || '').replace(/\D/g, '').replace(/^0+/, '')
          const docBoleto = normDoc(boleto.numero_documento)
          const candidatos = docBoleto
            ? exactMatches.filter(m => normDoc(m.NUM_TITULO) === docBoleto)
            : []

          if (candidatos.length === 1) {
            updatesToApply.push({
              id: boleto.id,
              num_lancamento: candidatos[0].NUM_LANCAMENTO
            })
            numLancamentosConsumidos.add(candidatos[0].NUM_LANCAMENTO)
          } else {
            // Sem correspondência de documento (ou ainda ambíguo):
            // guardar para 2ª passada, após os desempates por título consumirem os OPEITE
            pendentesDuplicidade.push({ boleto, exactMatches })
          }
          continue
        }

        // Se nenhuma correspondência exata, procurar divergências

        // 1. DIVERGÊNCIA CIC: valor + data OK, mas CIC diferente
        const keyValueDate = `${boleto.valor}|${boleto.data_vencimento}`
        const matchesPorValorData = opiteIndexValueDate[keyValueDate] || []

        if (matchesPorValorData.length === 1) {
          const opeiteMatch = matchesPorValorData[0]
          const opeiteeCic = cicMap[opeiteMatch.COD_SACADO] || ''
          if (opeiteeCic !== boleto.sacado_cic) {
            divergenciasCIC.push({
              boleto_num_lancamento: boleto.num_lancamento,
              boleto_numero_documento: boleto.numero_documento,
              boleto_id: boleto.id,
              boleto_valor: boleto.valor,
              boleto_data_vencimento: boleto.data_vencimento,
              boleto_sacado_cic: boleto.sacado_cic,
              status_banco: boleto.status,
              opeite_num_lancamento: opeiteMatch.NUM_LANCAMENTO,
              opeite_vr_face: opeiteMatch.VR_FACE,
              opeite_dt_venci: opeiteMatch.DT_VENCI,
              opeite_cic: opeiteeCic,
              opeite_num_titulo: opeiteMatch.NUM_TITULO
            })
            totalDivergenciasCIC++
            continue
          }
        }

        // 2. DIVERGÊNCIA VALOR: cic + data OK, mas Valor diferente
        const keyCicDate = `${boleto.sacado_cic}|${boleto.data_vencimento}`
        const matchesPorCicData = opiteIndexCicDate[keyCicDate] || []

        if (matchesPorCicData.length === 1) {
          const opeiteMatch = matchesPorCicData[0]
          const opeiteeCic = cicMap[opeiteMatch.COD_SACADO] || ''
          if (parseFloat(opeiteMatch.VR_FACE) !== parseFloat(boleto.valor)) {
            divergenciasValor.push({
              boleto_num_lancamento: boleto.num_lancamento,
              boleto_numero_documento: boleto.numero_documento,
              boleto_id: boleto.id,
              boleto_valor: boleto.valor,
              boleto_data_vencimento: boleto.data_vencimento,
              boleto_sacado_cic: boleto.sacado_cic,
              status_banco: boleto.status,
              opeite_num_lancamento: opeiteMatch.NUM_LANCAMENTO,
              opeite_vr_face: opeiteMatch.VR_FACE,
              opeite_dt_venci: opeiteMatch.DT_VENCI,
              opeite_cic: opeiteeCic,
              opeite_num_titulo: opeiteMatch.NUM_TITULO
            })
            totalDivergenciasValor++
            continue
          }
        }

        // 3. DIVERGÊNCIA VENCIMENTO: cic + valor OK, mas Data diferente
        const keyCicValor = `${boleto.sacado_cic}|${boleto.valor}`
        const matchesPorCicValor = opiteIndexCicValor[keyCicValor] || []

        if (matchesPorCicValor.length === 1) {
          const opeiteMatch = matchesPorCicValor[0]
          const opeiteeCic = cicMap[opeiteMatch.COD_SACADO] || ''
          if (opeiteMatch.DT_VENCI !== boleto.data_vencimento) {
            divergenciasVencimento.push({
              boleto_num_lancamento: boleto.num_lancamento,
              boleto_numero_documento: boleto.numero_documento,
              boleto_id: boleto.id,
              boleto_valor: boleto.valor,
              boleto_data_vencimento: boleto.data_vencimento,
              boleto_sacado_cic: boleto.sacado_cic,
              status_banco: boleto.status,
              opeite_num_lancamento: opeiteMatch.NUM_LANCAMENTO,
              opeite_vr_face: opeiteMatch.VR_FACE,
              opeite_dt_venci: opeiteMatch.DT_VENCI,
              opeite_cic: opeiteeCic,
              opeite_num_titulo: opeiteMatch.NUM_TITULO
            })
            totalDivergenciasVencimento++
            continue
          }
        }

      } catch (err) {
        errors.push({
          boletoId: boleto.id,
          message: err.message
        })
      }
    }

    // FASE 1.5: Segunda passada nas duplicidades não resolvidas.
    // Após os desempates por NUM_TITULO consumirem seus OPEITE, reaplica a regra
    // dos 3 iguais (valor+vencimento+cic) apenas entre os OPEITE ainda não consumidos.
    if (pendentesDuplicidade.length > 0) {
      console.log(`[Reconciliação] Fase 1.5: Reprocessando ${pendentesDuplicidade.length} duplicidade(s) com OPEITE restantes...`)
      for (const { boleto, exactMatches } of pendentesDuplicidade) {
        const restantes = exactMatches.filter(m => !numLancamentosConsumidos.has(m.NUM_LANCAMENTO))
        if (restantes.length === 1) {
          updatesToApply.push({
            id: boleto.id,
            num_lancamento: restantes[0].NUM_LANCAMENTO
          })
          numLancamentosConsumidos.add(restantes[0].NUM_LANCAMENTO)
        } else {
          // Ainda ambíguo (0 ou 2+ OPEITE restantes) - ignorar
          totalMatched++
        }
      }
    }

    console.log(`[Reconciliação] ✓ Fase 1 concluída: ${updatesToApply.length} boletos para atualizar\n`)

    // FASE 2: Atualizar em lotes (batch)
    console.log('[Reconciliação] Fase 2: Atualizando no banco de dados (batch)...')
    const batchSize = 100
    for (let i = 0; i < updatesToApply.length; i += batchSize) {
      const batch = updatesToApply.slice(i, i + batchSize)

      // Fazer update em paralelo para este lote
      const updatePromises = batch.map(update =>
        supabase
          .from('capt_boletos')
          // Ao reconciliar com OPEITE: grava o num_lancamento e marca como 'Antecipado'
          .update({ num_lancamento: update.num_lancamento, status_efactor: 'Antecipado' })
          .eq('id', update.id)
      )

      const results = await Promise.all(updatePromises)

      // Contar sucessos e erros
      results.forEach((result, idx) => {
        if (result.error) {
          errors.push({
            boletoId: batch[idx].id,
            message: `Erro: ${result.error.message}`
          })
        } else {
          totalUpdated++
        }
      })

      const percentage = (((i + batchSize) / updatesToApply.length) * 100).toFixed(0)
      console.log(`[Reconciliação] Progresso: ${percentage}% (${Math.min(i + batchSize, updatesToApply.length)}/${updatesToApply.length})`)
    }

    console.log(`[Reconciliação] ✓ Fase 2 concluída: ${totalUpdated} boletos atualizados`)
    console.log(`[Reconciliação] ✓ Divergências CIC (valor+data OK): ${totalDivergenciasCIC}`)
    console.log(`[Reconciliação] ✓ Divergências Valor (cic+data OK): ${totalDivergenciasValor}`)
    console.log(`[Reconciliação] ✓ Divergências Vencimento (cic+valor OK): ${totalDivergenciasVencimento}\n`)

    const matchTime = ((Date.now() - matchStartTime) / 1000).toFixed(2)
    console.log(`\n[Reconciliação] ✓ Matching concluído em ${matchTime}s`)

    const totalTime = ((Date.now() - globalStartTime) / 1000).toFixed(2)
    console.log(`[Reconciliação] ✓ TEMPO TOTAL: ${totalTime}s`)
    console.log('[Reconciliação] ========== CONCLUÍDO ==========')

    return {
      success: true,
      totalProcessed: boletos.length,
      totalMatched,
      totalUpdated,
      totalDivergenciasCIC,
      totalDivergenciasValor,
      totalDivergenciasVencimento,
      divergenciasCIC,
      divergenciasValor,
      divergenciasVencimento,
      errors
    }

  } catch (err) {
    console.error('Erro na reconciliação:', err)
    return {
      success: false,
      error: err.message,
      totalProcessed: 0,
      totalMatched: 0,
      totalUpdated: 0,
      errors: []
    }
  }
}

// Soma VR_FACE dos registros OPEITE com STATUS='IN' para um dado COD_CEDENTE.
// Usado no card Inadimplentes do Dashboard.
export const getOPEITEInadimplentesTotal = async (codCedente) => {
  if (!codCedente) return 0
  try {
    let total = 0
    let from = 0
    const pageSize = 1000
    while (true) {
      const { data, error } = await smartFrom('OPEITE')
        .select('VR_FACE')
        .eq('COD_CEDENTE', codCedente)
        .eq('STATUS', 'IN')
        .range(from, from + pageSize - 1)
      if (error) { console.warn('[getOPEITEInadimplentesTotal]', error.message); break }
      if (!data || data.length === 0) break
      data.forEach(o => { total += parseFloat(o.VR_FACE) || 0 })
      if (data.length < pageSize) break
      from += pageSize
    }
    return total
  } catch (err) {
    console.warn('[getOPEITEInadimplentesTotal] Exceção:', err)
    return 0
  }
}

// Soma VR_FACE de OPEITE onde STATUS IN ('IN','PR','DO') — boletos em aberto no Efactor
export const getOPEITEAbertoTotal = async (codCedente) => {
  if (!codCedente) return 0
  try {
    let total = 0
    let from = 0
    const pageSize = 1000
    while (true) {
      const { data, error } = await smartFrom('OPEITE')
        .select('VR_FACE')
        .eq('COD_CEDENTE', codCedente)
        .in('STATUS', ['IN', 'PR', 'DO'])
        .range(from, from + pageSize - 1)
      if (error) { console.warn('[getOPEITEAbertoTotal]', error.message); break }
      if (!data || data.length === 0) break
      data.forEach(o => { total += parseFloat(o.VR_FACE) || 0 })
      if (data.length < pageSize) break
      from += pageSize
    }
    return total
  } catch (err) {
    console.warn('[getOPEITEAbertoTotal] Exceção:', err)
    return 0
  }
}

// Buscar registros OPEITE filtrando por COD_CEDENTE (para origem Efactor)
export const getOPEITEByCedente = async (codCedente) => {
  try {
    console.log('[BoletoService] Buscando OPEITE para COD_CEDENTE:', codCedente, '(TIPO_TITULO=DUP, STATUS em [DO,IN,PR])')

    let allOpeite = []
    let page = 0
    const pageSize = 1000

    while (true) {
      const start = page * pageSize
      const end = start + pageSize - 1

      const { data, error } = await smartFrom('OPEITE')
        .select('NUM_LANCAMENTO, DT_LANCA, NUM_TITULO, VR_FACE, DT_VENCI, DT_VENCI_NOVO, STATUS, COD_SACADO, COD_CEDENTE, NOME_AVALISTA, CIC_AVALISTA')
        .eq('COD_CEDENTE', codCedente)
        .eq('TIPO_TITULO', 'DUP')
        .in('STATUS', ['DO', 'IN', 'PR'])
        .range(start, end)

      if (error) {
        console.error('[BoletoService] Erro ao buscar OPEITE:', error)
        throw error
      }

      if (!data || data.length === 0) {
        console.log('[BoletoService] OPEITE: fim dos registros')
        break
      }

      allOpeite = [...allOpeite, ...data]
      console.log(`[BoletoService] OPEITE: página ${page} (+${data.length}, total: ${allOpeite.length})`)

      if (data.length < pageSize) {
        break
      }

      page++
    }

    console.log(`[BoletoService] ✓ Total de OPEITE: ${allOpeite.length} registros`)

    // Regra: havendo DT_VENCI_NOVO, ele é o vencimento em vigor (qualquer STATUS
    // carregado: PR, e também IN/DO quando a prorrogação venceu ou foi revertida).
    // Sem isso, um PR que virou IN volta ao DT_VENCI antigo, deixa de casar com o
    // capt_registrado (já no vencimento novo) e a bolinha Antecipa fica vermelha
    // com o título ainda em carteira. DC/CO nem são carregados (ficam vermelhos).
    // O DT_VENCI original é guardado: se a prorrogação nunca chegou ao banco, o
    // capt_registrado continua nele e o casamento usa essa data (ver opeiteRecs).
    allOpeite.forEach(o => {
      if (o.DT_VENCI_NOVO) {
        o._DT_VENCI_ORIG = o.DT_VENCI
        o.DT_VENCI = o.DT_VENCI_NOVO
      }
    })

    // Buscar dados de SACADO para pegar NOME_CORRENTISTA
    const codSacadoSet = new Set(allOpeite.map(o => o.COD_SACADO).filter(Boolean))
    const sacadoMap = {}

    if (codSacadoSet.size > 0) {
      const codSacadoArray = Array.from(codSacadoSet)

      for (let i = 0; i < codSacadoArray.length; i += pageSize) {
        const batch = codSacadoArray.slice(i, i + pageSize)

        const { data: sacados, error: sacadoError } = await smartFrom('SACADO')
          .select('COD_SACADO, NOME_CORRENTISTA, CIC')
          .in('COD_SACADO', batch)

        if (!sacadoError && sacados) {
          sacados.forEach(s => {
            sacadoMap[s.COD_SACADO] = {
              NOME_CORRENTISTA: s.NOME_CORRENTISTA,
              CIC: s.CIC
            }
          })
        }
      }
    }

    // Mapear dados para o padrão de boleto (snake_case para compatibilidade com capt_boletos)
    const boletosMapeados = allOpeite.map(opeite => {
      const sacado = sacadoMap[opeite.COD_SACADO] || {}
      return {
        num_titulo: opeite.NUM_TITULO || '',
        data_emissao: opeite.DT_LANCA || '',
        data_vencimento: opeite.DT_VENCI || '',
        _data_vencimento_original: opeite._DT_VENCI_ORIG || null,
        valor: parseFloat(opeite.VR_FACE) || 0,
        // Documento = número do título (NUM_TITULO), NUNCA o lançamento (NUM_LANCAMENTO,
        // usado só em num_lancamento/coluna LANC) — eram iguais aqui por engano.
        numero_documento: opeite.NUM_TITULO || '',
        sacado_nome: sacado.NOME_CORRENTISTA || '',
        sacado_cic: sacado.CIC || '',
        avalista_nome: opeite.NOME_AVALISTA || '',
        avalista_cic: opeite.CIC_AVALISTA || '',
        status: 'pendente',
        status_efactor: 'Registrado',
        num_lancamento: opeite.NUM_LANCAMENTO || '',
        created_at: new Date().toISOString(), // Data da busca
        // Metadados para rastreamento
        _ORIGEM: 'OPEITE',
        _COD_CEDENTE: opeite.COD_CEDENTE,
        _COD_SACADO: opeite.COD_SACADO,
      }
    })

    return { data: boletosMapeados, error: null }
  } catch (err) {
    console.error('[BoletoService] Erro ao carregar OPEITE:', err)
    return { data: [], error: err }
  }
}

// ============================================================================
// VISÃO UNIFICADA "IMPORTADOS": une capt_boletos + capt_registrado + OPEITE.
// Faz o matching por VALOR + VENCIMENTO + CIC. Quando o mesmo título aparece
// em 2 ou 3 fontes, exibe APENAS UM registro, priorizando os dados de
// capt_registrado, depois OPEITE, depois capt_boletos. Registros sem
// correspondência aparecem individualmente.
// Vínculos por cedente:
//   capt_boletos.conta_id            = CONTAS.id
//   capt_registrado.cod_cedente_titular = CONTAS.cedente  (texto, ex. "1124527")
//   OPEITE.COD_CEDENTE               = CONTAS.cod_cedente (inteiro, ex. 462)
// ============================================================================

// Normalizações usadas na chave de matching
const _digitsOnly = (v) => String(v ?? '').replace(/\D/g, '')
const _toCents = (v) => Math.round((parseFloat(v) || 0) * 100)
const _isoDate = (d) => (d ? String(d).slice(0, 10) : '')
// Alguns campos de origem (ex.: RET_CONTACAPT.CIC_CORRENTISTA, quando o CPF do
// pagador começa com zero) chegam sem o zero à esquerda — provavelmente por
// terem passado por algum ponto que trata o valor como número. Isso faz o CIC
// "perder" 1 dígito e nunca bater com o CNPJ/CPF de 11 (CPF) ou 14 (CNPJ)
// dígitos vindo de capt_registrado/capt_boletos/SACADO, quebrando o match.
// Preenchemos com zeros à esquerda até o tamanho correto (11 ou 14) para que
// a comparação funcione independente de onde o zero foi perdido. Não altera
// CICs já corretos (padStart em string do tamanho certo é um no-op).
const _cicPadded = (v) => {
  const d = _digitsOnly(v)
  if (!d) return ''
  return d.length <= 11 ? d.padStart(11, '0') : d.padStart(14, '0')
}
const _matchKey = (valor, venc, cic) => `${_toCents(valor)}|${_isoDate(venc)}|${_cicPadded(cic)}`

// Carrega TODA a capt_registrado (a tabela é registrada sob a conta-mãe CAPT, então o
// vínculo com um título do perfil é feito pela CHAVE valor+vencimento+cic, e não pelo
// cedente). Mantém cod_cedente_titular e situacao_boleto para as regras de exibição.
const getAllRegistrado = async () => {
  let all = []
  let page = 0
  const pageSize = 1000
  while (true) {
    const start = page * pageSize
    const { data, error } = await supabase
      .from('capt_registrado')
      .select('id, created_at, dt_inclusao, dt_ems_tit, numero_documento, num_doc_tit, vlr_tit, dt_venc_tit, nom_rz_soc_pagdr, cnpj_cpf_pagdr, situacao_boleto, identd_nosso_num, num_linha_digtvl, cod_cedente_titular, num_lanca, status')
      .range(start, start + pageSize - 1)
    if (error) {
      console.error('[getAllRegistrado] erro:', error.message)
      break
    }
    if (!data || data.length === 0) break
    all = all.concat(data)
    if (data.length < pageSize) break
    page++
  }
  return all
}

// Carrega VR_TITULO/VENCIMENTO/CIC_CORRENTISTA/OCORRENCIA de todos os registros
// do módulo de Retornos (RET_CONTACAPT) — usado para saber se um título já
// "apareceu nos retornos", independente de qual conta/cedente processou o
// retorno.
//
// IMPORTANTE: o cruzamento NÃO pode usar Nosso Número. Quando um título passa
// por troca de cedente, o BMP atribui um Nosso Número novo (sequencial, sob a
// carteira/cedente da CAPT CAPITAL) — o Nosso Número original do cliente não
// é reaproveitado. Isso vale para QUALQUER cliente que passe por troca de
// cedente, não só os que geram Nosso Número "aleatório". Por isso usamos a
// mesma chave robusta (valor+vencimento+CIC) já usada para cruzar
// capt_registrado/OPEITE/capt_boletos entre si (_matchKey), que não muda com
// a troca de cedente.
const getAllRetContacaptKeys = async () => {
  let all = []
  let page = 0
  const pageSize = 1000
  while (true) {
    const start = page * pageSize
    const { data, error } = await supabase
      .from('RET_CONTACAPT')
      .select('VR_TITULO, VENCIMENTO, CIC_CORRENTISTA, OCORRENCIA, MOTIVO')
      .range(start, start + pageSize - 1)
    if (error) {
      console.error('[getAllRetContacaptKeys] erro:', error.message)
      break
    }
    if (!data || data.length === 0) break
    all = all.concat(data)
    if (data.length < pageSize) break
    page++
  }
  return all
}

// Normaliza "Nosso Número" para comparação entre fontes (remove tudo que não é
// dígito e tira zeros à esquerda — mesmo critério usado no parser de retorno).
const normNossoNumero = (v) => {
  const s = String(v == null ? '' : v).replace(/\D/g, '')
  return s.replace(/^0+/, '') || s
}

// Extrai a CONTA (base, 7 dígitos sem DV) da LINHA DIGITÁVEL (47 dígitos) do BMP 274.
// O campo livre do código de barras é: agência(4) + "09" + nossoNúmero(11) + conta(8),
// e a conta usa os 7 primeiros dígitos de CONTAS.conta (o 8º é o DV, gravado como 0).
// Na linha digitável de 47 dígitos, esses 7 dígitos ficam nas posições 23–29 (0-based).
// Ex.: 27490.00101 90038.640000 43096.046701 1 15400001901331 -> "0960467" (conta 09604679).
// Usado para descobrir de qual PERFIL é um registro de capt_registrado (que é sempre
// gravado sob a conta-mãe CAPT CAPITAL no cod_cedente_titular, logo esse campo não serve).
const _contaBaseFromLinha = (linha) => {
  const d = String(linha == null ? '' : linha).replace(/\D/g, '')
  if (d.length < 30) return ''
  return d.substring(23, 30)
}

// Situações de capt_registrado que DEVEM aparecer no modo Importados: apenas os
// títulos ativos ("A Vencer" e "Vencido"). Pagos e cancelados (pelo cedente ou por
// data limite) não entram como linha de registrado avulso.
const _REG_SITUACAO_VISIVEL = new Set(['a vencer', 'vencido'])
const _regSituacaoAtiva = (s) => _REG_SITUACAO_VISIVEL.has(String(s == null ? '' : s).trim().toLowerCase())

// Motivos da ocorrência 03 (entrada rejeitada) que PROVAM que o título já está
// registrado (rejeição por duplicidade): 09 (nosso número duplicado), 63 (entrada
// para título já cadastrado) e 97 (código de barras já utilizado). O campo MOTIVO
// vem como até 5 códigos de 2 dígitos concatenados (ex.: "9700000000" = 97);
// testamos cada par de 2 dígitos, não substring. Retorna true se algum for de duplicidade.
const _MOTIVOS_JA_REGISTRADO = new Set(['09', '63', '97'])
const _motivoJaRegistrado = (motivo) => {
  const s = String(motivo == null ? '' : motivo)
  for (let i = 0; i + 2 <= s.length; i += 2) {
    if (_MOTIVOS_JA_REGISTRADO.has(s.substring(i, i + 2))) return true
  }
  return false
}

// Indexa um array de registros (já no formato unificado) por _key
const _indexByKey = (arr) => {
  const m = new Map()
  for (const rec of arr) {
    if (!m.has(rec._key)) m.set(rec._key, [])
    m.get(rec._key).push(rec)
  }
  return m
}

export const getBoletosImportadosUnificados = async (contaData) => {
  try {
    const contaId = contaData?.id ?? null
    const cedenteTxt = contaData?.cedente ? String(contaData.cedente).trim() : ''
    // Conta (base, 7 dígitos sem DV) do PERFIL ativo — usada para filtrar os registros
    // avulsos de capt_registrado por perfil (via linha digitável, ver _contaBaseFromLinha).
    const perfilContaBase = String(contaData?.conta || '').replace(/\D/g, '').substring(0, 7)
    const codCedente = contaData?.cod_cedente ?? null

    // Carrega as fontes em paralelo. capt_registrado é carregada inteira pois o
    // vínculo é por chave (valor+venc+cic), não por cedente (ver getAllRegistrado).
    // retKeyRows e captCapitalRes alimentam a coluna "Cedente" (troca de cedente).
    const [boletosRes, registrados, opeiteRes, retKeyRows, captCapitalRes] = await Promise.all([
      getBoletos(contaId),
      getAllRegistrado(),
      codCedente != null ? getOPEITEByCedente(codCedente) : Promise.resolve({ data: [] }),
      getAllRetContacaptKeys(),
      getContaCaptCapital(),
    ])

    const boletos = boletosRes?.data || []
    const opeite = opeiteRes?.data || []

    // Chaves (valor+vencimento+cic) presentes no módulo de Retornos com
    // OCORRENCIA = '02' (entrada confirmada) — qualquer conta/cedente. Quem define
    // "Registrado" é sempre o 02; um 03 (rejeitado) de motivo comum NÃO registra.
    const retMatchKeySet = new Set(
      retKeyRows
        .filter((r) => String(r.OCORRENCIA || '').trim() === '02')
        .map((r) => _matchKey(r.VR_TITULO, r.VENCIMENTO, r.CIC_CORRENTISTA))
        .filter(Boolean)
    )
    // Chaves cujo retorno PROVA que o título já está registrado, mesmo sem um 02 na
    // base (o 02 original pode não ter sido importado e o título pode não estar no
    // relatório BTG — cliente que não fez troca de cedente). São ocorrências 03
    // (entrada rejeitada) cujo MOTIVO é de duplicidade: 09 (nosso número duplicado),
    // 63 (entrada para título já cadastrado) ou 97 (código de barras já utilizado).
    // Contam como registrado (verde), igual a um 02. Demais motivos de 03 (ex.: 95
    // saldo insuficiente, erros de dados) são rejeição real e NÃO entram aqui.
    const retJaRegistradoKeySet = new Set(
      retKeyRows
        .filter((r) => String(r.OCORRENCIA || '').trim() === '03' && _motivoJaRegistrado(r.MOTIVO))
        .map((r) => _matchKey(r.VR_TITULO, r.VENCIMENTO, r.CIC_CORRENTISTA))
        .filter(Boolean)
    )
    // Nosso Números já registrados especificamente sob a CAPT CAPITAL (troca de
    // cedente concluída) — cruza capt_registrado.cod_cedente_titular com o cedente
    // da conta CAPT CAPITAL.
    const captCedente = String(captCapitalRes?.data?.cedente || '').trim()
    const captCedenteNossoNumSet = new Set(
      captCedente
        ? registrados
            .filter((r) => String(r.cod_cedente_titular || '').trim() === captCedente)
            .map((r) => normNossoNumero(r.identd_nosso_num))
            .filter(Boolean)
        : []
    )

    // Registro no Banco do Brasil (capt_boletos_bb): é o único que deixa a coluna
    // Registro verde no modo Importados — capt_registrado/retornos (ContaCapt) não contam.
    let registrosBB = new Map()
    let registrosBBLanc = new Map() // títulos da OPEITE registrados (por NUM_LANCAMENTO)
    try {
      registrosBB = await getRegistrosBB(boletos.map((b) => b.id))
      registrosBBLanc = await getRegistrosBBPorLancamento(opeite.map((o) => o.num_lancamento))
    } catch (e) {
      console.warn('[Importados] Falha ao buscar registros BB:', e?.message)
    }

    // --- Normaliza cada fonte para a forma usada pela BoletoTable ---
    const captRecs = boletos.map((b) => ({
      ...b,
      _ORIGEM: 'CAPT',
      _hasCapt: true,
      _key: _matchKey(b.valor, b.data_vencimento, b.sacado_cic),
    }))

    // Chave do OPEITE: vencimento em vigor (DT_VENCI_NOVO, se houver). Se só o
    // vencimento ORIGINAL casa com capt_boletos/capt_registrado (prorrogação ainda
    // não registrada no banco), usa o original — o título segue em carteira.
    const _keysOutrasFontes = new Set([
      ...captRecs.map((c) => c._key),
      ...registrados.map((r) => _matchKey(r.vlr_tit, r.dt_venc_tit, r.cnpj_cpf_pagdr)),
    ])
    const opeiteRecs = opeite.map((o) => {
      const k = _matchKey(o.valor, o.data_vencimento, o.sacado_cic)
      const kOrig = o._data_vencimento_original ? _matchKey(o.valor, o._data_vencimento_original, o.sacado_cic) : null
      return {
        ...o, // já vem em snake_case (getOPEITEByCedente) com _ORIGEM:'OPEITE'
        _key: (kOrig && !_keysOutrasFontes.has(k) && _keysOutrasFontes.has(kOrig)) ? kOrig : k,
      }
    })

    // LANC das linhas de capt_registrado. Quando há DUPLICIDADE (várias linhas de
    // capt_registrado com o mesmo valor+vencimento+CIC), TODAS as duplicatas aparecem
    // (cada uma como sua própria linha), mas o NUM_LANCAMENTO fica APENAS na linha do
    // registro MAIS ANTIGO (o primeiro incluído). As demais duplicatas aparecem sem
    // LANC. "Mais antigo" = menor dt_inclusao; desempate por created_at e nosso número.
    // Registro único (sem duplicidade) é o próprio "mais antigo" e exibe seu num_lanca.
    const _lancaNum = (v) => (v == null || v === '' || isNaN(Number(v))) ? null : Number(v)
    const _regOrd = (r) => [
      String(r.dt_inclusao || '9999-12-31'),
      String(r.created_at || '9999-12-31T23:59:59Z'),
      String(r.identd_nosso_num || '').padStart(24, '0'),
      String(r.id || ''),
    ].join('|')
    const _regLancaInfoByKey = new Map() // key -> { oldestId, lanca }
    {
      const byKey = new Map()
      for (const r of registrados) {
        const key = _matchKey(r.vlr_tit, r.dt_venc_tit, r.cnpj_cpf_pagdr)
        if (!byKey.has(key)) byKey.set(key, [])
        byKey.get(key).push(r)
      }
      for (const [key, arr] of byKey) {
        const oldest = arr.reduce((a, b) => (_regOrd(b) < _regOrd(a) ? b : a))
        // Lançamento do grupo: o do mais antigo; se ele não tiver, usa o menor
        // num_lanca não-nulo entre as duplicatas (o lançamento pertence ao mais antigo).
        let lanca = _lancaNum(oldest.num_lanca)
        if (lanca == null) {
          for (const r of arr) {
            const ln = _lancaNum(r.num_lanca)
            if (ln != null && (lanca == null || ln < lanca)) lanca = ln
          }
        }
        _regLancaInfoByKey.set(key, { oldestId: oldest.id, lanca })
      }
    }

    const regRecs = registrados.map((r) => {
      const _info = _regLancaInfoByKey.get(_matchKey(r.vlr_tit, r.dt_venc_tit, r.cnpj_cpf_pagdr))
      return {
      _registrado_id: r.id,
      id: `reg_${r.id}`,
      _ORIGEM: 'REGISTRADO',
      // NUM_LANCAMENTO só na duplicata mais antiga (as demais ficam sem LANC).
      // Quando há duas vezes em capt_registrado, ambas aparecem (cada uma sua linha).
      num_lancamento: (_info && _info.oldestId === r.id) ? _info.lanca : null,
      _numLanca: _lancaNum(r.num_lanca), // lançamento gravado neste registro (para parear com a OPEITE)
      created_at: r.created_at || r.dt_inclusao || null,
      data_emissao: r.dt_ems_tit || null,
      numero_documento: r.numero_documento || r.num_doc_tit || '',
      valor: parseFloat(r.vlr_tit) || 0,
      data_vencimento: r.dt_venc_tit || null,
      sacado_nome: r.nom_rz_soc_pagdr || '',
      sacado_cic: r.cnpj_cpf_pagdr || '',
      status: r.situacao_boleto || '',
      status_efactor: null,
      situacao: 'registrado', // dispara coluna CONTA = "Sim"
      zapsign_status: null,
      nosso_numero: r.identd_nosso_num || '',
      num_linha_digtvl: r.num_linha_digtvl || '',
      _situacaoReg: r.situacao_boleto || '',
      _devolvido: String(r.status || '').toLowerCase() === 'devolvido',
      _cedenteTitular: String(r.cod_cedente_titular ?? '').trim(),
      _contaLinha: _contaBaseFromLinha(r.num_linha_digtvl), // conta do perfil, extraída da linha digitável
      _key: _matchKey(r.vlr_tit, r.dt_venc_tit, r.cnpj_cpf_pagdr),
      }
    })

    const regByKey = _indexByKey(regRecs)
    const opeByKey = _indexByKey(opeiteRecs)
    const captByKey = _indexByKey(captRecs)

    // Monta um registro mesclado a partir das 3 fontes (qualquer uma pode faltar).
    // Exibição prioriza REGISTRADO > OPEITE > CAPT; ações usam o registro CAPT (se houver).
    const buildMerged = (R, O, C) => {
      // Um capt_registrado CANCELADO não representa mais um título ativo no banco:
      // não pode ditar exibição/status nem mascarar um capt_boletos/OPEITE que
      // precisa ser gerado (registrado) novamente. Tratamos como se não houvesse
      // registrado, deixando o boleto ativo reaparecer com CONTA="Não".
      // Só "anula" um registrado cancelado quando há uma fonte alternativa (OPEITE
      // ou capt_boletos) para assumir a exibição — evitando que um cancelado mascare
      // um título ativo que precisa ser re-registrado. Se o registrado for AVULSO
      // (sem OPEITE/capt), ele é exibido em qualquer situação (inclusive cancelado),
      // conforme a regra do modo Importados.
      const Rreg = (R && String(R._situacaoReg || '').toLowerCase() === 'cancelado' && (O || C)) ? null : R
      const primary = Rreg || O || C     // fonte dos campos de exibição (prioridade)
      const base = C || primary          // base p/ identidade e ações (capt é editável)
      const merged = { ...base }

      // Campos de exibição vêm da fonte prioritária
      merged.data_emissao = primary.data_emissao
      merged.numero_documento = primary.numero_documento
      merged.valor = primary.valor
      merged.data_vencimento = primary.data_vencimento
      merged.sacado_nome = primary.sacado_nome
      merged.sacado_cic = primary.sacado_cic
      // OPEITE (Firebird) é a fonte da verdade: só traz títulos em aberto (DO/IN/PR).
      // Se o capt_registrado (que fica desatualizado) disser Pago/Cancelado, vale a OPEITE
      // — senão a linha some nos filtros padrão e não aparece como no modo Efactor.
      merged.status = (O && /^(pago|cancelado)/i.test(String(primary.status || ''))) ? O.status : primary.status

      // Colunas cruzadas
      // LANC: do capt ou do OPEITE
      merged.num_lancamento = (C && C.num_lancamento) || (O && O.num_lancamento) || primary.num_lancamento || null
      // ANTECIPA: status_efactor do capt, senão do OPEITE
      merged.status_efactor = (C && C.status_efactor) || (O && O.status_efactor) || null
      // ASSINA: somente o capt possui ZapSign
      merged.zapsign_status = C ? C.zapsign_status : null
      merged.zapsign_sign_url = C ? C.zapsign_sign_url : null
      // CONTA: "registrado" se presente em capt_registrado
      merged.situacao = Rreg ? 'registrado' : (C ? C.situacao : (primary.situacao || ''))

      // Origem primária (para badge/guards) e disponibilidade do registro CAPT
      merged._ORIGEM = Rreg ? 'REGISTRADO' : (O ? 'OPEITE' : 'CAPT')
      merged._hasCapt = !!C
      // Lançamento da OPEITE (para registrar no BB quando a linha não tem capt_boletos,
      // inclusive quando o id exibido é o do capt_registrado: reg_...).
      merged._opeLancamento = O && O.num_lancamento != null ? O.num_lancamento : null
      merged._fontes = [R && 'REGISTRADO', O && 'OPEITE', C && 'CAPT'].filter(Boolean)
      // Devolvido ao cedente: propriedade do registrado (R), independente de Rreg
      merged._devolvido = !!(R && R._devolvido)

      // Rótulos das colunas (regras do modo Importados, baseadas na presença em cada fonte):
      // CONTA   = "Sim" se está em capt_registrado, senão "Não"
      // ANTECIPA= "Sim" se está em OPEITE (ou já antecipado); "Enviado" se a antecipação
      //           foi solicitada (capt.status_efactor='Enviado') aguardando aparecer em OPEITE; senão "Não"
      // STATUS  = "Vencer" se está em OPEITE E capt_registrado; senão "Pendente"
      const captStatusEfactor = C ? C.status_efactor : null

      // Cruza com o módulo de Retornos por valor+vencimento+CIC (não por Nosso
      // Número — ver comentário em getAllRetContacaptKeys).
      // Registrado pelo retorno: tem um 02 (retMatchKeySet) OU uma 03 de duplicidade
      // que prova registro prévio (retJaRegistradoKeySet: motivos 09/63/97).
      const emRetornos = retMatchKeySet.has(merged._key) || retJaRegistradoKeySet.has(merged._key)
      // Nosso Número em comum entre as fontes capt/registrado/OPEITE, usado só
      // para saber se o título já está registrado sob a própria CAPT CAPITAL
      // (comparação dentro da mesma família de fontes, sem depender de retornos).
      const nnKey = normNossoNumero((C && C.nosso_numero) || (Rreg && Rreg.nosso_numero) || (O && O.nosso_numero) || merged.nosso_numero)
      const cedenteCaptRegistrado = !!(nnKey && captCedenteNossoNumSet.has(nnKey))
      merged._emRetornos = emRetornos
      merged._cedenteCaptRegistrado = cedenteCaptRegistrado
      // Cedente (troca de cedente): verde se já registrado sob a CAPT CAPITAL, amarelo
      // se apareceu no módulo de Retornos mas ainda não sob a CAPT, vermelho caso
      // não tenha nenhum retorno.
      merged._cedenteLabel = cedenteCaptRegistrado ? 'Capt' : (emRetornos ? 'Retorno' : 'Não')

      // Registro (Importados): verde SOMENTE se registrado no Banco do Brasil
      // (capt_boletos_bb). Estar em capt_registrado/retornos (ContaCapt) não conta —
      // o título pode e deve ser registrado no BB mesmo assim.
      const regC = (C && registrosBB.get(String(C.id))) || null
      const regO = (O && O.num_lancamento != null && registrosBBLanc.get(String(O.num_lancamento))) || null
      // Registro de fato vale mais que solicitação pendente.
      const regBB = [regC, regO].find((r) => r && r.status !== 'solicitado') || regC || regO || null
      merged._registroBB = regBB || null
      // Solicitação de registro (usuário pediu, aguardando Master confirmar): amarelo.
      merged._contaLabel = regBB ? (regBB.status === 'solicitado' ? 'Solicitado' : 'BB') : 'Não'

      // Antecipado: verde se aparece em OPEITE (confirmado), amarelo se solicitado mas
      // ainda não está em OPEITE, vermelho se não solicitado.
      merged._antecipaLabel = O
        ? 'Sim'
        : (captStatusEfactor === 'Enviado' || captStatusEfactor === 'Antecipado'
          ? 'Aguardando'
          : 'Não')

      merged._statusLabel = (Rreg && O) ? 'Vencer' : 'Pendente'

      // Identidade: usa id do capt se existir; senão id estável da fonte prioritária
      if (C) {
        merged.id = C.id
        merged.conta_id = C.conta_id
      } else if (Rreg) {
        merged.id = Rreg.id // `reg_<id>`
      } else if (O) {
        merged.id = `ope_${O.num_lancamento || O._key}`
      }
      return merged
    }

    // Firebird (OPEITE) é a fonte da verdade sobre a baixa. capt_registrado vem do
    // relatório BTG/BMP e NÃO é atualizada quando o título some do relatório (pago/
    // baixado) — fica "Vencido" para sempre. Por isso, um registrado AVULSO cujo
    // num_lanca existe na OPEITE com STATUS fora de DO/IN/PR (ex.: CO = liquidado)
    // está baixado e não deve aparecer. Só consulta os candidatos a avulso do perfil.
    const _OPE_ABERTO = new Set(['DO', 'IN', 'PR'])
    const opeFechadoLancSet = new Set()
    {
      const lancsAbertosCarregados = new Set(opeiteRecs.map((o) => _lancaNum(o.num_lancamento)).filter((n) => n != null))
      const candidatos = [...new Set(regRecs
        .filter((r) => r._numLanca != null && !lancsAbertosCarregados.has(r._numLanca)
          && !!perfilContaBase && r._contaLinha === perfilContaBase
          && (_regSituacaoAtiva(r._situacaoReg) || r._devolvido))
        .map((r) => r._numLanca))]
      const CH = 500
      for (let i = 0; i < candidatos.length; i += CH) {
        const { data, error } = await smartFrom('OPEITE')
          .select('NUM_LANCAMENTO, STATUS')
          .in('NUM_LANCAMENTO', candidatos.slice(i, i + CH))
        if (error) { console.warn('[Unificado] OPEITE status dos registrados:', error.message); continue }
        for (const o of data || []) {
          const st = String(o.STATUS || '').trim().toUpperCase()
          if (st && !_OPE_ABERTO.has(st)) opeFechadoLancSet.add(_lancaNum(o.NUM_LANCAMENTO))
        }
      }
    }

    const todasKeys = new Set([...regByKey.keys(), ...opeByKey.keys(), ...captByKey.keys()])
    const rows = []
    for (const k of todasKeys) {
      const R = regByKey.get(k) || []
      const O = opeByKey.get(k) || []
      const C = captByKey.get(k) || []

      // Dentro de uma mesma chave (valor+vencimento+CIC), parear cada capt_boletos
      // com o capt_registrado do MESMO NOSSO NÚMERO. Só assim os dois viram UMA
      // linha (o título que foi gerado e depois apareceu registrado). Se o nosso
      // número não bater (ex.: título re-registrado com nosso novo), boleto e
      // registrado ficam em LINHAS SEPARADAS.
      const triples = [] // cada item: { R, O, C } (qualquer um pode faltar)
      const usedR = new Array(R.length).fill(false)
      for (const c of C) {
        const cn = normNossoNumero(c.nosso_numero)
        let idx = -1
        if (cn) idx = R.findIndex((r, i) => !usedR[i] && normNossoNumero(r.nosso_numero) === cn)
        if (idx >= 0) { usedR[idx] = true; triples.push({ R: R[idx], O: null, C: c }) }
        else triples.push({ R: null, O: null, C: c }) // boleto sem registrado de mesmo nosso
      }
      // capt_registrado que não casou com nenhum boleto (avulsos e duplicatas) — cada um vira linha.
      R.forEach((r, i) => { if (!usedR[i]) triples.push({ R: r, O: null, C: null }) })

      // OPEITE (Efactor) não tem nosso número: casa pela própria chave (valor+venc+CIC = k).
      // Ordem de preferência para cada lançamento:
      //   1) o par cujo capt_registrado já tem esse num_lanca gravado;
      //   2) um par sem registrado cancelado e sem num_lanca de outro lançamento;
      //   3) qualquer par ainda sem OPEITE cujo registrado não tenha outro num_lanca.
      // O que sobrar vira linha própria (OPEITE sempre aparece, tendo ou não correspondência).
      const _regCancelado = (r) => !!r && /cancelado/i.test(String(r._situacaoReg || ''))
      const _livre = (t) => !t.O
      const pendentesO = []
      for (const o of O) {
        const nl = _lancaNum(o.num_lancamento)
        const t = nl != null ? triples.find((x) => _livre(x) && x.R && x.R._numLanca === nl) : null
        if (t) t.O = o
        else pendentesO.push(o)
      }
      for (const o of pendentesO) {
        const semOutroLanc = (x) => !(x.R && x.R._numLanca != null)
        const t = triples.find((x) => _livre(x) && semOutroLanc(x) && !_regCancelado(x.R))
          || triples.find((x) => _livre(x) && semOutroLanc(x))
        if (t) t.O = o
        else triples.push({ R: null, O: o, C: null })
      }

      for (const t of triples) {
        const Ri = t.R || null
        const Oi = t.O || null
        const Ci = t.C || null

        // Visibilidade: mostra a linha se está em capt_boletos, OU em OPEITE, OU é um
        // registrado AVULSO (sem capt/OPEITE) DO PERFIL ATIVO. Como capt_registrado é
        // gravada sob a conta-mãe, o perfil dono do registro é descoberto pela CONTA
        // embutida na linha digitável (_contaLinha) comparada à conta do perfil
        // (perfilContaBase). Registrado de OUTRO perfil não vira linha (só entra se
        // casar com um capt_boletos/OPEITE do perfil, aí serve p/ marcar CONTA=Sim).
        // Só entra o registrado avulso ATIVO (A Vencer/Vencido) do perfil dono.
        // Pago e Cancelado (pelo cedente/por data limite) não aparecem.
        // Cancelado PELO CEDENTE: o título foi cancelado de propósito no banco e
        // não deve aparecer na listagem, mesmo que ainda exista em OPEITE/capt_boletos.
        // Exceção: se está na OPEITE (aberto no Firebird), aparece igual ao modo Efactor.
        if (Ri && !Oi && /cancelado pelo cedente/i.test(String(Ri._situacaoReg || ''))) continue

        const registradoAvulsoVisivel = !!Ri && !Oi && !Ci
          && !!perfilContaBase && Ri._contaLinha === perfilContaBase
          && (_regSituacaoAtiva(Ri._situacaoReg) || Ri._devolvido)
          && !(Ri._numLanca != null && opeFechadoLancSet.has(Ri._numLanca))
        if (!(Ci || Oi || registradoAvulsoVisivel)) continue

        rows.push(buildMerged(Ri, Oi, Ci))
      }
    }

    // Ordenação: sem LANC primeiro (topo), depois LANC decrescente (maior = mais recente)
    rows.sort((a, b) => {
      const la = a.num_lancamento || null
      const lb = b.num_lancamento || null
      if (!la && !lb) return 0
      if (!la) return -1   // sem LANC sobe ao topo
      if (!lb) return 1
      return lb - la        // decrescente
    })

    console.log(`[Unificado] capt=${captRecs.length} registrado=${regRecs.length} opeite=${opeiteRecs.length} -> ${rows.length} linha(s)`)
    return { data: rows, error: null }
  } catch (err) {
    console.error('[getBoletosImportadosUnificados] Erro:', err)
    return { data: [], error: err }
  }
}

// Buscar registros OPEITE disponíveis para a view "Efactor" da EfactorPage.
// - codCedente null => todos os registros (usuário Master sem perfil selecionado)
// - Exclui NUM_LANCAMENTO já inseridos em capt_boletos (num_lancamento)
// - Exclui títulos com DT_VENCI anterior à data de hoje
export const getOpeiteEfactorDisponiveis = async (codCedente = null) => {
  try {
    // Data de hoje (local) em YYYY-MM-DD
    const hoje = new Date()
    const hojeStr = `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}-${String(hoje.getDate()).padStart(2, '0')}`

    console.log('[BoletoService] Efactor OPEITE disponíveis. COD_CEDENTE:', codCedente || 'TODOS', '| DT_VENCI >=', hojeStr)

    let allOpeite = []
    let page = 0
    const pageSize = 1000

    while (true) {
      const start = page * pageSize
      const end = start + pageSize - 1

      let query = smartFrom('OPEITE')
        .select('NUM_LANCAMENTO, DT_LANCA, NUM_TITULO, VR_FACE, DT_VENCI, DT_VENCI_NOVO, STATUS, COD_SACADO, COD_CEDENTE, NOME_AVALISTA, CIC_AVALISTA')
        .eq('TIPO_TITULO', 'DUP')
        .in('STATUS', ['DO', 'IN', 'PR'])
        .range(start, end)

      if (codCedente) {
        query = query.eq('COD_CEDENTE', codCedente)
      }

      const { data, error } = await query
      if (error) throw error
      if (!data || data.length === 0) break

      allOpeite = [...allOpeite, ...data]
      if (data.length < pageSize) break
      page++
    }

    // Regra: se STATUS=PR, usar DT_VENCI_NOVO no lugar de DT_VENCI (antes de qualquer filtro por data)
    allOpeite.forEach(o => {
      if (String(o.STATUS || '').trim().toUpperCase() === 'PR' && o.DT_VENCI_NOVO) {
        o.DT_VENCI = o.DT_VENCI_NOVO
      }
    })

    // Aplicar filtro de vencimento >= hoje após substituição PR
    allOpeite = allOpeite.filter(o => (o.DT_VENCI || '') >= hojeStr)

    console.log(`[BoletoService] Efactor OPEITE: ${allOpeite.length} registros antes da exclusão de já inseridos`)

    // Excluir NUM_LANCAMENTO já existentes em capt_boletos
    const numLancamentos = [...new Set(allOpeite.map(o => o.NUM_LANCAMENTO).filter(Boolean))]
    const jaInseridos = new Set()
    const chunkSize = 500

    for (let i = 0; i < numLancamentos.length; i += chunkSize) {
      const chunk = numLancamentos.slice(i, i + chunkSize)
      const { data: existentes, error: exError } = await supabase
        .from('capt_boletos')
        .select('num_lancamento')
        .in('num_lancamento', chunk)

      if (exError) {
        console.error('[BoletoService] Erro ao verificar num_lancamento em capt_boletos:', exError)
        throw exError
      }
      ;(existentes || []).forEach(r => {
        if (r.num_lancamento != null) jaInseridos.add(String(r.num_lancamento).trim())
      })
    }

    const disponiveis = allOpeite.filter(o => !jaInseridos.has(String(o.NUM_LANCAMENTO).trim()))
    console.log(`[BoletoService] Efactor OPEITE: ${disponiveis.length} disponíveis (${jaInseridos.size} já inseridos em capt_boletos)`)

    // Buscar dados de SACADO para NOME_CORRENTISTA/CIC
    const codSacadoArray = [...new Set(disponiveis.map(o => o.COD_SACADO).filter(Boolean))]
    const sacadoMap = {}

    for (let i = 0; i < codSacadoArray.length; i += pageSize) {
      const batch = codSacadoArray.slice(i, i + pageSize)
      const { data: sacados, error: sacadoError } = await smartFrom('SACADO')
        .select('COD_SACADO, NOME_CORRENTISTA, CIC')
        .in('COD_SACADO', batch)

      if (!sacadoError && sacados) {
        sacados.forEach(s => {
          sacadoMap[s.COD_SACADO] = { NOME_CORRENTISTA: s.NOME_CORRENTISTA, CIC: s.CIC }
        })
      }
    }

    // Mapeamento para o padrão dos campos atuais (mesmo formato de getOPEITEByCedente)
    const boletosMapeados = disponiveis.map(opeite => {
      const sacado = sacadoMap[opeite.COD_SACADO] || {}
      return {
        num_titulo: opeite.NUM_TITULO || '',
        data_emissao: opeite.DT_LANCA || '',
        data_vencimento: opeite.DT_VENCI || '',
        valor: parseFloat(opeite.VR_FACE) || 0,
        // Documento = número do título (NUM_TITULO), NUNCA o lançamento (NUM_LANCAMENTO,
        // usado só em num_lancamento/coluna LANC) — eram iguais aqui por engano.
        numero_documento: opeite.NUM_TITULO || '',
        sacado_nome: sacado.NOME_CORRENTISTA || '',
        sacado_cic: sacado.CIC || '',
        avalista_nome: opeite.NOME_AVALISTA || '',
        avalista_cic: opeite.CIC_AVALISTA || '',
        status: 'pendente',
        status_efactor: 'Registrado',
        num_lancamento: opeite.NUM_LANCAMENTO || '',
        created_at: new Date().toISOString(),
        _ORIGEM: 'OPEITE',
        _COD_CEDENTE: opeite.COD_CEDENTE,
        _COD_SACADO: opeite.COD_SACADO,
      }
    })

    return { data: boletosMapeados, error: null }
  } catch (err) {
    console.error('[BoletoService] Erro ao carregar OPEITE disponíveis (Efactor):', err)
    return { data: [], error: err }
  }
}

// ============================================================================
// BORDERÔ: monta os dados do borderô (operação) de um título.
// Fluxo:
//   capt_boletos.num_lancamento = OPEITE.NUM_LANCAMENTO
//   -> OPEITE (linha do título) fornece COD_OPERACAO + COD_CEDENTE
//   -> OPECAB (header da operação, STATUS em BI/LC/LP) fornece os valores
//   -> CEDENTE (qualificação da empresa) por COD_CEDENTE
//   -> OPEITE (todos os títulos da mesma operação) compõem o borderô
//   -> SACADO fornece o nome do sacado de cada título
// Retorna { data: { cedente, cabecalho, titulos }, error }
// ============================================================================
export const getBorderoData = async (numLancamento) => {
  try {
    const numLanc = Number(numLancamento)
    if (!numLanc || isNaN(numLanc)) {
      return { data: null, error: new Error('Título sem num_lancamento (não vinculado ao Efactor).') }
    }

    // 1) Linha do título no OPEITE -> COD_OPERACAO + COD_CEDENTE
    const { data: itemRows, error: itemErr } = await smartFrom('OPEITE')
      .select('NUM_LANCAMENTO, COD_OPERACAO, COD_CEDENTE')
      .eq('NUM_LANCAMENTO', numLanc)
      .limit(1)
    if (itemErr) throw itemErr
    if (!itemRows || itemRows.length === 0) {
      return { data: null, error: new Error(`Nenhum lançamento OPEITE encontrado para NUM_LANCAMENTO ${numLanc}.`) }
    }
    const codOperacao = itemRows[0].COD_OPERACAO
    const codCedente = itemRows[0].COD_CEDENTE

    // 2) Header da operação (OPECAB) — STATUS BI/LC/LP
    const { data: cabRows, error: cabErr } = await smartFrom('OPECAB')
      .select('COD_CEDENTE, COD_OPERACAO, DATA, VR_FACE, VR_DESAGIO, VR_COMPRA, QTD_TITULOS, VR_IOF, VR_CPMF, VR_ADVALOREM, VR_ISS, VR_COBRANCA, VR_LIQUIDO, PRAZO_MEDIO, STATUS, STATUS_PAGAMENTO')
      .eq('COD_OPERACAO', codOperacao)
      .eq('COD_CEDENTE', codCedente)
      .in('STATUS', ['BI', 'LC', 'LP'])
      .limit(1)
    if (cabErr) throw cabErr
    if (!cabRows || cabRows.length === 0) {
      return { data: null, error: new Error(`Operação ${codOperacao} não disponível para borderô (status diferente de BI/LC/LP).`) }
    }
    const cabecalho = cabRows[0]

    // 3) Qualificação do CEDENTE
    const { data: cedRows, error: cedErr } = await smartFrom('CEDENTE')
      .select('COD_CEDENTE, RAZAO_SOCIAL, NOME_FANTASIA, ENDERECO, BAIRRO, CIDADE, UF, CEP, CIC, TELEFONE, ATIVIDADE')
      .eq('COD_CEDENTE', codCedente)
      .limit(1)
    if (cedErr) throw cedErr
    const cedente = (cedRows && cedRows[0]) || { COD_CEDENTE: codCedente, RAZAO_SOCIAL: '' }

    // 4) Todos os títulos da operação (OPEITE)
    const { data: titRows, error: titErr } = await smartFrom('OPEITE')
      .select('NUM_LANCAMENTO, NUM_TITULO, TIPO_TITULO, DT_VENCI, VR_FACE, COD_SACADO')
      .eq('COD_OPERACAO', codOperacao)
      .eq('COD_CEDENTE', codCedente)
    if (titErr) throw titErr

    // 5) Nomes dos sacados
    const codSacadoSet = Array.from(new Set((titRows || []).map(t => t.COD_SACADO).filter(Boolean)))
    const sacadoMap = {}
    if (codSacadoSet.length > 0) {
      const { data: sacados } = await smartFrom('SACADO')
        .select('COD_SACADO, NOME_CORRENTISTA, CIC')
        .in('COD_SACADO', codSacadoSet)
      ;(sacados || []).forEach(s => { sacadoMap[s.COD_SACADO] = { nome: s.NOME_CORRENTISTA || '', cic: s.CIC || '' } })
    }

    // Data do borderô (para cálculo de dias)
    const dataBordero = cabecalho.DATA ? new Date(cabecalho.DATA) : null

    const titulos = (titRows || []).map(t => {
      const venc = t.DT_VENCI ? new Date(t.DT_VENCI) : null
      let dias = ''
      if (dataBordero && venc && !isNaN(dataBordero.getTime()) && !isNaN(venc.getTime())) {
        dias = Math.round((venc - dataBordero) / (1000 * 60 * 60 * 24))
      }
      const sac = sacadoMap[t.COD_SACADO] || {}
      return {
        tipo: t.TIPO_TITULO || '',
        numero: t.NUM_TITULO || String(t.NUM_LANCAMENTO || ''),
        vencimento: t.DT_VENCI || '',
        valor: parseFloat(t.VR_FACE) || 0,
        nome: sac.nome || '',
        cic: sac.cic || '',
        dias,
      }
    })

    // Ordenar por vencimento
    titulos.sort((a, b) => String(a.vencimento).localeCompare(String(b.vencimento)))

    return { data: { cedente, cabecalho, titulos }, error: null }
  } catch (err) {
    console.error('[BoletoService] Erro ao montar borderô:', err)
    return { data: null, error: err }
  }
}

// Retorna TODOS os capt_boletos que pertencem à mesma operação (borderô) do título.
// Fluxo: num_lancamento -> OPEITE (COD_OPERACAO+COD_CEDENTE) -> todos os NUM_LANCAMENTO
// da operação -> capt_boletos com esses num_lancamento.
export const getBoletosDoBordero = async (numLancamento) => {
  try {
    const numLanc = Number(numLancamento)
    if (!numLanc || isNaN(numLanc)) return { data: [], error: new Error('Título sem num_lancamento.') }

    const { data: itemRows, error: e1 } = await smartFrom('OPEITE')
      .select('COD_OPERACAO, COD_CEDENTE')
      .eq('NUM_LANCAMENTO', numLanc)
      .limit(1)
    if (e1) throw e1
    if (!itemRows || itemRows.length === 0) return { data: [], error: new Error('Operação não encontrada.') }
    const { COD_OPERACAO, COD_CEDENTE } = itemRows[0]

    const { data: titRows, error: e2 } = await smartFrom('OPEITE')
      .select('NUM_LANCAMENTO')
      .eq('COD_OPERACAO', COD_OPERACAO)
      .eq('COD_CEDENTE', COD_CEDENTE)
    if (e2) throw e2
    const numLancs = Array.from(new Set((titRows || []).map(t => t.NUM_LANCAMENTO).filter(Boolean)))
    if (numLancs.length === 0) return { data: [], error: null }

    const { data: boletos, error: e3 } = await supabase
      .from('capt_boletos')
      .select('*')
      .in('num_lancamento', numLancs)
    if (e3) throw e3
    return { data: boletos || [], error: null }
  } catch (err) {
    console.error('[BoletoService] Erro ao buscar boletos do borderô:', err)
    return { data: [], error: err }
  }
}

// Importar registros do Efactor (OPEITE) para capt_boletos
// Mapeia OPEITE + SACADO + CONTAS -> capt_boletos, gerando nosso_numero novo.
// Pula registros cujo num_lancamento já exista em capt_boletos para a conta.
export const importOpeiteToBoletos = async (contaId, opeiteRecords) => {
  try {
    if (!contaId) {
      return { data: null, error: new Error('Conta não identificada') }
    }
    if (!Array.isArray(opeiteRecords) || opeiteRecords.length === 0) {
      return { data: { imported: 0, skipped: 0, errors: 0, total: 0, errorDetails: [] }, error: null }
    }

    console.log(`[Import OPEITE] Iniciando importação de ${opeiteRecords.length} registro(s) para conta ${contaId}`)

    // 1) Detectar duplicados: num_lancamento já existentes em capt_boletos para a conta
    const numLancamentos = opeiteRecords
      .map(r => Number(r.num_lancamento))
      .filter(n => !isNaN(n) && n > 0)

    const existentes = new Set()
    if (numLancamentos.length > 0) {
      const pageSize = 1000
      for (let i = 0; i < numLancamentos.length; i += pageSize) {
        const batch = numLancamentos.slice(i, i + pageSize)
        const { data: jaImportados, error: dupError } = await supabase
          .from('capt_boletos')
          .select('num_lancamento')
          .eq('conta_id', contaId)
          .in('num_lancamento', batch)
        if (dupError) {
          console.warn('[Import OPEITE] Aviso ao checar duplicados:', dupError.message)
        } else if (jaImportados) {
          jaImportados.forEach(b => existentes.add(Number(b.num_lancamento)))
        }
      }
    }
    console.log(`[Import OPEITE] ${existentes.size} num_lancamento já existem na conta (serão pulados)`)

    // 2) Buscar dados completos de SACADO (endereço/cidade/uf/cep) por COD_SACADO
    const codSacadoSet = new Set(opeiteRecords.map(r => r._COD_SACADO).filter(Boolean))
    const sacadoMap = {}
    if (codSacadoSet.size > 0) {
      const codArray = Array.from(codSacadoSet)
      const pageSize = 1000
      for (let i = 0; i < codArray.length; i += pageSize) {
        const batch = codArray.slice(i, i + pageSize)
        const { data: sacados, error: sacError } = await smartFrom('SACADO')
          .select('COD_SACADO, NOME_CORRENTISTA, CIC, ENDERECO, BAIRRO, CIDADE, UF, CEP')
          .in('COD_SACADO', batch)
        if (!sacError && sacados) {
          sacados.forEach(s => { sacadoMap[s.COD_SACADO] = s })
        } else if (sacError) {
          console.warn('[Import OPEITE] Aviso ao buscar SACADO:', sacError.message)
        }
      }
    }

    // SACADO do Efactor não tem e-mail nem telefone: completa com o perfil (CONTAS)
    // da conta, como na importação via CNAB400.
    const { data: contaPerfil } = await supabase
      .from('CONTAS')
      .select('endereco, bairro, cidade, uf, cep, email, telefone')
      .eq('id', contaId)
      .maybeSingle()
    const perfil = perfilParaSacado(contaPerfil)

    // 3) Importar cada registro (pulando duplicados) via createBoleto
    let imported = 0
    let skipped = 0
    let errors = 0
    const errorDetails = []

    for (const rec of opeiteRecords) {
      const numLanc = Number(rec.num_lancamento)
      if (!isNaN(numLanc) && numLanc > 0 && existentes.has(numLanc)) {
        skipped++
        continue
      }

      const sac = sacadoMap[rec._COD_SACADO] || {}
      const payload = {
        NUM_TITULO: rec.num_titulo || rec.numero_documento || '',
        EMISSAO: rec.data_emissao || null,
        VENCIMENTO: rec.data_vencimento || null,
        VALOR: rec.valor || 0,
        SACADO_NOME: sac.NOME_CORRENTISTA || rec.sacado_nome || '',
        SACADO_CIC: sac.CIC || rec.sacado_cic || '',
        SACADO_ENDERECO: sac.ENDERECO || '',
        SACADO_NUMERO: numeroDoEndereco(sac.ENDERECO),
        SACADO_BAIRRO: sac.BAIRRO || '',
        SACADO_CIDADE: sac.CIDADE || '',
        SACADO_UF: sac.UF || '',
        SACADO_CEP: sac.CEP || '',
        AVALISTA_NOME: rec.avalista_nome || '',
        AVALISTA_CIC: rec.avalista_cic || '',
        STATUS: 'pendente',
        // Importação do Efactor cria boleto como "Gravado" (ainda não registrado no banco)
        SITUACAO: 'Gravado',
        STATUS_EFACTOR: rec.status_efactor || 'Registrado',
        NUM_LANCAMENTO: rec.num_lancamento || '',
        DESCRICAO: '',
      }

      const { error } = await createBoleto(contaId, completarSacadoPeloPerfil(payload, perfil))
      if (error) {
        errors++
        errorDetails.push({ num_lancamento: rec.num_lancamento, message: error.message })
        console.error('[Import OPEITE] Erro ao importar num_lancamento', rec.num_lancamento, ':', error.message)
      } else {
        imported++
        if (!isNaN(numLanc) && numLanc > 0) existentes.add(numLanc) // evita duplicar dentro da própria seleção
      }
    }

    console.log(`[Import OPEITE] Concluído: ${imported} importados, ${skipped} pulados, ${errors} erros`)
    return {
      data: { imported, skipped, errors, total: opeiteRecords.length, errorDetails },
      error: null,
    }
  } catch (err) {
    console.error('[Import OPEITE] Erro geral:', err)
    return { data: null, error: err }
  }
}

// Auto-importa para capt_boletos os registros do modo Importados que ainda não têm entrada
// em capt_boletos (_hasCapt === false). Funciona tanto com registros de origem OPEITE quanto
// REGISTRADO (capt_registrado). Retorna os objetos capt_boletos criados para uso imediato
// na geração de remessa CNAB400.
// opts.perfilFallback (CNAB400): endereço/e-mail/telefone ausentes vêm do perfil
// (CONTAS) da conta e o boleto é gravado mesmo se ainda faltar algo.
export const autoImportarParaCapt = async (contaId, records, opts = {}) => {
  try {
    if (!contaId || !records || records.length === 0) {
      return { data: { imported: 0, skipped: 0, errors: 0, boletos: [] }, error: null }
    }

    let perfil = null
    if (opts.perfilFallback) {
      const { data: contaPerfil } = await supabase
        .from('CONTAS')
        .select('endereco, bairro, cidade, uf, cep, email, telefone')
        .eq('id', contaId)
        .maybeSingle()
      perfil = perfilParaSacado(contaPerfil)
    }

    console.log(`[autoImportarParaCapt] ${records.length} registro(s) sem capt_boletos para conta ${contaId}`)

    // Dedup por num_lancamento (OPEITE): verifica o que já existe em capt_boletos
    const numLancamentosOpeite = records
      .map(r => Number(r.num_lancamento))
      .filter(n => !isNaN(n) && n > 0)

    const existentes = new Set()
    if (numLancamentosOpeite.length > 0) {
      const { data: jaExistem } = await supabase
        .from('capt_boletos')
        .select('num_lancamento')
        .eq('conta_id', contaId)
        .in('num_lancamento', numLancamentosOpeite)
      if (jaExistem) jaExistem.forEach(b => existentes.add(Number(b.num_lancamento)))
    }

    // Buscar endereço completo dos sacados OPEITE (o modo unificado só carrega nome+CIC).
    // importOpeiteToBoletos já faz isso, então seguimos o mesmo padrão aqui.
    const codSacadoSet = new Set(records.map(r => r._COD_SACADO).filter(Boolean))
    const sacadoMap = {}
    if (codSacadoSet.size > 0) {
      const codArray = Array.from(codSacadoSet)
      for (let i = 0; i < codArray.length; i += 1000) {
        const batch = codArray.slice(i, i + 1000)
        const { data: sacados, error: sacErr } = await smartFrom('SACADO')
          .select('COD_SACADO, NOME_CORRENTISTA, CIC, ENDERECO, BAIRRO, CIDADE, UF, CEP')
          .in('COD_SACADO', batch)
        if (!sacErr && sacados) {
          sacados.forEach(s => { sacadoMap[s.COD_SACADO] = s })
        } else if (sacErr) {
          console.warn('[autoImportarParaCapt] Aviso ao buscar SACADO:', sacErr.message)
        }
      }
    }

    let imported = 0
    let skipped = 0
    let errors = 0
    let relinked = 0
    const boletos = []
    const errorDetails = []
    const onlyDigits = (v) => String(v || '').replace(/\D/g, '')

    for (const rec of records) {
      // Checar dedup por num_lancamento
      const numLanc = Number(rec.num_lancamento)
      let vincularNumLanc = true
      if (!isNaN(numLanc) && numLanc > 0 && existentes.has(numLanc)) {
        // Já existe um capt_boletos com este num_lancamento — buscar o existente
        const { data: existente } = await supabase
          .from('capt_boletos')
          .select('*')
          .eq('conta_id', contaId)
          .eq('num_lancamento', numLanc)
          .single()

        // Comparar o sacado (CIC/CPF-CNPJ, só dígitos). Se o sacado foi TROCADO no
        // OPEITE (difere do capt_boletos linkado), o título antigo será cancelado no
        // banco: NÃO reusar seus dados. Desvincula o num_lancamento do boleto antigo
        // e gera um boleto NOVO (nosso número novo) com os dados atuais do OPEITE,
        // que herda o lançamento.
        const sacExist     = sacadoMap[rec._COD_SACADO] || {}
        const cicOpeite    = onlyDigits(sacExist.CIC || rec.sacado_cic)
        const cicExistente = onlyDigits(existente && existente.sacado_cic)
        const sacadoTrocado = !!existente && !!cicOpeite && !!cicExistente && cicOpeite !== cicExistente

        if (!sacadoTrocado) {
          // Mesmo sacado — reusa o existente (comportamento padrão de dedup)
          if (existente) boletos.push(existente)
          skipped++
          continue
        }

        console.log(`[autoImportarParaCapt] Sacado alterado no OPEITE (LANC ${numLanc}): ` +
          `${cicExistente} -> ${cicOpeite}. Desvinculando boleto antigo ${existente.id} e gerando novo.`)
        const { error: unlinkErr } = await supabase
          .from('capt_boletos')
          .update({ num_lancamento: null })
          .eq('id', existente.id)
        if (unlinkErr) {
          // Não conseguiu liberar o lançamento do antigo: cria o novo SEM vínculo
          // para não arriscar conflito, e avisa no log.
          console.warn('[autoImportarParaCapt] Falha ao desvincular boleto antigo, criando novo sem num_lancamento:', unlinkErr.message)
          vincularNumLanc = false
        } else {
          existentes.delete(numLanc)
          relinked++
        }
        // segue o fluxo abaixo para criar o boleto novo com os dados do OPEITE
      }

      // Para registros OPEITE: preferir dados completos do SACADO (com endereço).
      // Para registros REGISTRADO: os campos já estão mapeados no objeto mesclado.
      const sac = sacadoMap[rec._COD_SACADO] || {}

      const payload = {
        NUM_TITULO:       rec.num_titulo || rec.numero_documento || '',
        EMISSAO:          rec.data_emissao  || null,
        VENCIMENTO:       rec.data_vencimento || null,
        VALOR:            rec.valor || 0,
        SACADO_NOME:      sac.NOME_CORRENTISTA || rec.sacado_nome || '',
        SACADO_CIC:       sac.CIC              || rec.sacado_cic  || '',
        SACADO_ENDERECO:  sac.ENDERECO         || rec.sacado_endereco || '',
        SACADO_BAIRRO:    sac.BAIRRO           || rec.sacado_bairro  || '',
        SACADO_CIDADE:    sac.CIDADE           || rec.sacado_cidade  || '',
        SACADO_UF:        sac.UF               || rec.sacado_uf      || '',
        SACADO_CEP:       sac.CEP              || rec.sacado_cep     || '',
        AVALISTA_NOME:    rec.avalista_nome  || '',
        AVALISTA_CIC:     rec.avalista_cic   || '',
        STATUS:           'pendente',
        SITUACAO:         'Gravado',
        STATUS_EFACTOR:   rec.status_efactor || (rec._ORIGEM === 'OPEITE' ? 'Registrado' : ''),
        NUM_LANCAMENTO:   (vincularNumLanc && !isNaN(numLanc) && numLanc > 0) ? numLanc : '',
        DESCRICAO:        '',
      }

      const { data: criado, error } = perfil
        ? await createBoleto(contaId, completarSacadoPeloPerfil(payload, perfil), { permitirSacadoIncompleto: true })
        : await createBoleto(contaId, payload)
      if (error) {
        errors++
        errorDetails.push({ numero_documento: payload.NUM_TITULO, sacado_nome: payload.SACADO_NOME, message: error.message })
        console.error('[autoImportarParaCapt] Erro ao criar boleto para registro', rec.num_lancamento || rec.numero_documento, ':', error.message)
      } else {
        imported++
        if (!isNaN(numLanc) && numLanc > 0) existentes.add(numLanc)
        if (criado) boletos.push(criado)
      }
    }

    console.log(`[autoImportarParaCapt] Concluído: ${imported} criados, ${skipped} já existiam, ${relinked} relinkados (sacado trocado), ${errors} erros`)
    return { data: { imported, skipped, errors, relinked, boletos, errorDetails }, error: null }
  } catch (err) {
    console.error('[autoImportarParaCapt] Erro geral:', err)
    return { data: null, error: err }
  }
}

// Converte uma "Linha digitável" (47 dígitos) no "Código de barras" (44 dígitos).
// Se já vier com 44 dígitos, retorna como está. Usado para casar o relatório BTG
// (que só traz a linha digitável) com capt_boletos.codigo_barras (que pode estar
// armazenado em qualquer um dos dois formatos).
export const linhaDigitavelParaBarcode = (valor) => {
  const d = String(valor || '').replace(/\D/g, '')
  if (d.length === 44) return d
  if (d.length !== 47) return ''
  // Mapeamento inverso de formatLinhaDigitavel():
  // barcode = banco/moeda(0-4) + DVgeral(32) + fator+valor(33-47) + campoLivre(4-9, 10-20, 21-31)
  return d.slice(0, 4) + d[32] + d.slice(33, 47) + d.slice(4, 9) + d.slice(10, 20) + d.slice(21, 31)
}

// Marca como "Registrado" qualquer boleto existente cujo codigo_barras corresponda
// a uma das variantes informadas (linha digitável de 47 e/ou código de barras de 44).
// Retorna { atualizado: boolean, ids: [...] }. Se nada foi atualizado, o chamador
// deve criar o boleto como "Registrado".
export const marcarRegistradoPorCodigoBarras = async (variantes) => {
  try {
    const vs = Array.from(new Set(
      (variantes || []).map(v => String(v || '').replace(/\D/g, '')).filter(Boolean)
    ))
    if (vs.length === 0) return { atualizado: false, ids: [] }

    // Atualiza em lotes pequenos para evitar URLs gigantes no filtro .in()
    const ids = []
    const chunk = 100
    for (let i = 0; i < vs.length; i += chunk) {
      const batch = vs.slice(i, i + chunk)
      const { data, error } = await supabase
        .from('capt_boletos')
        .update({ situacao: 'Registrado' })
        .in('codigo_barras', batch)
        .select('id')
      if (error) {
        console.error('[marcarRegistradoPorCodigoBarras] erro:', error.message)
        return { atualizado: ids.length > 0, ids, error }
      }
      if (data) data.forEach(d => ids.push(d.id))
    }
    return { atualizado: ids.length > 0, ids }
  } catch (err) {
    console.error('[marcarRegistradoPorCodigoBarras] exceção:', err)
    return { atualizado: false, ids: [], error: err }
  }
}

// Retorna um Set com TODOS os codigo_barras já cadastrados em capt_boletos
// (apenas dígitos). Faz uma leitura única paginada da coluna — bem mais rápido e
// seguro que enviar centenas de valores em .in() (que gera URLs gigantes e trava).
// O chamador checa a existência localmente com existentes.has(variante).
// `contaId` opcional restringe a busca a uma conta (mais leve quando informado).
export const buscarCodigosBarrasExistentes = async (codigos, contaId = null) => {
  const existentes = new Set()
  try {
    const pageSize = 1000
    let from = 0
    for (;;) {
      let query = supabase
        .from('capt_boletos')
        .select('codigo_barras')
        .not('codigo_barras', 'is', null)
        .neq('codigo_barras', '')
        .order('id', { ascending: true })
        .range(from, from + pageSize - 1)
      if (contaId) query = query.eq('conta_id', contaId)

      const { data, error } = await query
      if (error) {
        console.warn('[buscarCodigosBarrasExistentes] aviso:', error.message)
        break
      }
      if (!data || data.length === 0) break
      data.forEach(d => {
        const v = String(d.codigo_barras || '').replace(/\D/g, '')
        if (v) existentes.add(v)
      })
      if (data.length < pageSize) break
      from += pageSize
    }
  } catch (err) {
    console.error('[buscarCodigosBarrasExistentes] exceção:', err)
  }
  return existentes
}

// Converte "dd/mm/yyyy" em "yyyy-mm-dd" (formato Postgres). Retorna null se inválido.
const ddmmyyyyParaPG = (s) => {
  const m = String(s || '').trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null
}

// Reconciliação do relatório BTG: para cada registro do arquivo cujo codigo_barras
// corresponda a um boleto já existente, verifica se houve mudança e atualiza:
//   - situacao  → 'Registrado'
//   - status    → coluna G ("Status do boleto", já mapeado)
//   - valor_pagamento → coluna AU ("Valor pago")  — só quando há pagamento (> 0)
//   - data_pagamento  → coluna AV ("Data de pagamento") — só quando há pagamento
// Só grava quando algum campo realmente difere do que está em capt_boletos.
// `registros`: [{ variants:[barcodeDigitos...], isBTG, status, valorPago, dataPagamento }]
// Retorna { existentes:Set<barcodeDigitos>, atualizados:number }.
export const reconciliarBTGExistentes = async (registros) => {
  const result = { existentes: new Set(), atualizados: 0 }
  try {
    // 1) Mapa de boletos existentes (codigo_barras normalizado → linha), leitura paginada
    const mapa = new Map()
    const pageSize = 1000
    let from = 0
    for (;;) {
      const { data, error } = await supabase
        .from('capt_boletos')
        .select('id, codigo_barras, status, valor_pagamento, data_pagamento, situacao')
        .not('codigo_barras', 'is', null)
        .neq('codigo_barras', '')
        .order('id', { ascending: true })
        .range(from, from + pageSize - 1)
      if (error) {
        console.warn('[reconciliarBTGExistentes] aviso:', error.message)
        break
      }
      if (!data || data.length === 0) break
      data.forEach(r => {
        const k = String(r.codigo_barras || '').replace(/\D/g, '')
        if (k) { mapa.set(k, r); result.existentes.add(k) }
      })
      if (data.length < pageSize) break
      from += pageSize
    }

    // 2) Monta updates apenas para os que casaram E mudaram (somente BTG atualiza dados)
    const updates = []
    for (const reg of (registros || [])) {
      let row = null
      for (const v of (reg.variants || [])) {
        if (mapa.has(v)) { row = mapa.get(v); break }
      }
      if (!row || !reg.isBTG) continue

      const payload = {}
      if (String(row.situacao || '') !== 'Registrado') payload.situacao = 'Registrado'
      if (reg.status && reg.status !== row.status) payload.status = reg.status

      const vp = Number(reg.valorPago) || 0
      if (vp > 0) {
        if (Math.abs(vp - (parseFloat(row.valor_pagamento) || 0)) > 0.001) payload.valor_pagamento = vp
        const dp = ddmmyyyyParaPG(reg.dataPagamento)
        if (dp && dp !== (row.data_pagamento || null)) payload.data_pagamento = dp
      }

      if (Object.keys(payload).length > 0) updates.push({ id: row.id, payload })
    }

    // 3) Aplica os updates em paralelo, em lotes
    const BATCH = 25
    for (let i = 0; i < updates.length; i += BATCH) {
      const slice = updates.slice(i, i + BATCH)
      await Promise.all(slice.map(u =>
        supabase.from('capt_boletos').update(u.payload).eq('id', u.id)
      ))
      result.atualizados += slice.length
    }
  } catch (err) {
    console.error('[reconciliarBTGExistentes] exceção:', err)
  }
  return result
}

// Buscar dados completos da conta (incluindo logo, email, tipo)
export const getContaInfo = async (contaId) => {
    try {
          const { data, error } = await supabase
            .from('CONTAS')
            .select('*')
            .eq('id', contaId)
            .single()

      if (error) throw error
          return { data, error: null }
    } catch (err) {
          console.error('Erro ao buscar conta:', err)
          return { data: null, error: err }
    }
}

// Buscar todas as contas (usado pelo combobox de troca de perfil para usuarios tipo M)
// Agora inclui CNPJ para auto-preenchimento de avalista durante importação
export const getAllContas = async () => {
    try {
          const { data, error } = await supabase
            .from('CONTAS')
            .select('id, nome_correntista, conta, cedente, cic, cod_cedente')
            .order('nome_correntista', { ascending: true })

      if (error) throw error

      console.log('[getAllContas] Resultado da query:')
      console.log('  Total de contas:', data?.length || 0)
      if (data?.length > 0) {
        console.log('  Primeira conta - campos:', Object.keys(data[0]))
        console.log('  Exemplo:', data[0])
      }

          return { data: data || [], error: null }
    } catch (err) {
          console.error('[getAllContas] Erro ao buscar contas:', err)
          return { data: [], error: err }
    }
}

// Buscar a conta da CAPT CAPITAL (beneficiario recebedor da Troca de Cedente).
// Usada na geracao do CNAB400 de Troca de Cedente: independentemente do perfil
// logado, os dados de conta do HEADER (conta/nome) vem SEMPRE da CAPT CAPITAL.
// Busca por nome (robusto a mudanca de id entre ambientes).
export const getContaCaptCapital = async () => {
    try {
          const { data, error } = await supabase
            .from('CONTAS')
            .select('*')
            .ilike('nome_correntista', 'CAPT CAPITAL%')
            .order('id', { ascending: true })
            .limit(1)

          if (error) throw error
          const conta = (data && data[0]) || null
          if (!conta) {
                return { data: null, error: new Error('Conta CAPT CAPITAL nao encontrada em CONTAS') }
          }
          return { data: conta, error: null }
    } catch (err) {
          console.error('[getContaCaptCapital] Erro ao buscar conta CAPT CAPITAL:', err)
          return { data: null, error: err }
    }
}

// ===== GERENCIAMENTO DE ANEXOS =====

// Fazer upload de arquivo para um boleto
export const uploadAnexoBoleto = async (boletoId, file, contaId) => {
  try {
    if (!file) {
      throw new Error('Nenhum arquivo selecionado')
    }

    // Validar tipos de arquivo
    const tiposPermitidos = ['application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/xml', 'application/xml', 'application/pdf']
    if (!tiposPermitidos.includes(file.type)) {
      throw new Error(`Tipo de arquivo não permitido: ${file.type}. Permitidos: XML, Excel, PDF`)
    }

    // Gerar nome único para o arquivo
    const timestamp = new Date().getTime()
    const ext = file.name.split('.').pop()
    const nomeArquivo = `boleto_${boletoId}_${timestamp}.${ext}`
    const caminho = `anexos/${contaId}/${nomeArquivo}`
    const BUCKET_NAME = 'titulos'

    console.log('[BoletoService] Fazendo upload de anexo:', caminho, 'Tamanho:', file.size, 'Bucket:', BUCKET_NAME)

    // Upload para Storage (bucket deve existir em Supabase)
    const { error: erroUpload } = await supabase.storage
      .from(BUCKET_NAME)
      .upload(caminho, file, { upsert: false })

    if (erroUpload) {
      console.error('[BoletoService] Erro ao fazer upload:', erroUpload)
      throw erroUpload
    }

    // Registrar metadados do arquivo na tabela
    const { error: erroMetadados } = await supabase
      .from('capt_boletos_anexos')
      .insert([{
        boleto_id: boletoId,
        nome_arquivo: file.name,
        tipo_arquivo: file.type,
        tamanho_bytes: file.size,
        caminho_storage: caminho,
        data_upload: new Date().toISOString()
      }])

    if (erroMetadados) {
      console.error('[BoletoService] Erro ao registrar metadados:', erroMetadados)
      throw erroMetadados
    }

    console.log('[BoletoService] ✓ Arquivo anexado com sucesso')
    return { data: { caminho, nomeArquivo }, error: null }
  } catch (err) {
    console.error('[BoletoService] Erro ao anexar arquivo:', err)
    return { data: null, error: err }
  }
}

// Buscar anexos de um boleto
export const getAnexosBoleto = async (boletoId) => {
  try {
    const { data, error } = await supabase
      .from('capt_boletos_anexos')
      .select('*')
      .eq('boleto_id', boletoId)
      .order('data_upload', { ascending: false })

    if (error) throw error

    console.log('[BoletoService] Anexos do boleto', boletoId, ':', data?.length || 0)
    return { data: data || [], error: null }
  } catch (err) {
    console.error('[BoletoService] Erro ao buscar anexos:', err)
    return { data: [], error: err }
  }
}

// Deletar anexo de um boleto
export const deleteAnexoBoleto = async (anexoId, caminhoStorage) => {
  try {
    console.log('[BoletoService] Deletando anexo:', anexoId)

    // Deletar arquivo do storage
    const { error: erroStorage } = await supabase.storage
      .from('titulos')
      .remove([caminhoStorage])

    if (erroStorage) {
      console.warn('[BoletoService] Aviso ao deletar do storage:', erroStorage.message)
    }

    // Deletar registro de metadados
    const { error: erroMetadados } = await supabase
      .from('capt_boletos_anexos')
      .delete()
      .eq('id', anexoId)

    if (erroMetadados) {
      console.error('[BoletoService] Erro ao deletar metadados:', erroMetadados)
      throw erroMetadados
    }

    console.log('[BoletoService] ✓ Anexo deletado com sucesso')
    return { error: null }
  } catch (err) {
    console.error('[BoletoService] Erro ao deletar anexo:', err)
    return { error: err }
  }
}

// Retorna o Set de boleto_id (string) que possuem ao menos um anexo XML
// (nota fiscal) vinculado — usado para exibir/ocultar a opção "Nota Fiscal"
// no menu de ações da tabela de boletos sem precisar consultar um por um.
export const getBoletosComXMLAnexado = async (boletoIds) => {
  try {
    // boleto_id é UUID no banco. No modo Importados/Efactor a lista mistura ids
    // sintéticos (reg_..., ope_...) que NÃO são UUID e faziam o Postgres estourar
    // 22P02 (invalid input syntax for type uuid). Filtra só UUIDs válidos.
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    const ids = (boletoIds || []).filter(Boolean).map(String).filter((id) => UUID_RE.test(id))
    if (ids.length === 0) return { data: new Set(), error: null }

    const { data, error } = await supabase
      .from('capt_boletos_anexos')
      .select('boleto_id, nome_arquivo')
      .in('boleto_id', ids)
      .ilike('nome_arquivo', '%.xml')

    if (error) throw error

    const comXML = new Set((data || []).map((r) => String(r.boleto_id)))
    return { data: comXML, error: null }
  } catch (err) {
    console.error('[BoletoService] Erro ao buscar boletos com XML anexado:', err)
    return { data: new Set(), error: err }
  }
}

// Gerar URL de download para um anexo
export const getDownloadUrlAnexo = async (caminhoStorage) => {
  try {
    const { data, error } = await supabase.storage
      .from('titulos')
      .createSignedUrl(caminhoStorage, 3600) // URL válida por 1 hora

    if (error) throw error

    return { data: data.signedUrl, error: null }
  } catch (err) {
    console.error('[BoletoService] Erro ao gerar URL de download:', err)
    return { data: null, error: err }
  }
}

// Buscar o próximo COD_OPERACAO para um cedente
export const getProximoCodOperacao = async (codCedente) => {
  try {
    console.log('[BoletoService] Buscando próximo COD_OPERACAO para:', codCedente)

    const { data, error } = await smartFrom('OPECAB_WEB')
      .select('COD_OPERACAO')
      .eq('COD_CEDENTE', codCedente)
      .order('COD_OPERACAO', { ascending: false })
      .limit(1)

    if (error) throw error

    let proximo = 1
    if (data && data.length > 0) {
      const ultimoCod = parseInt(data[0].COD_OPERACAO || 0)
      proximo = ultimoCod + 1
    }

    console.log('[BoletoService] Próximo COD_OPERACAO:', proximo)
    return { data: proximo, error: null }
  } catch (err) {
    console.error('[BoletoService] Erro ao buscar COD_OPERACAO:', err)
    return { data: 1, error: err }
  }
}

// Buscar o próximo COD_BORDERO (global)
export const getProximoCodBordero = async () => {
  try {
    console.log('[BoletoService] Buscando próximo COD_BORDERO global...')

    const { data, error } = await smartFrom('OPECAB_WEB')
      .select('COD_BORDERO')
      .order('COD_BORDERO', { ascending: false })
      .limit(1)

    if (error) throw error

    let proximo = 1
    if (data && data.length > 0) {
      const ultimoCod = parseInt(data[0].COD_BORDERO || 0)
      proximo = ultimoCod + 1
    }

    console.log('[BoletoService] Próximo COD_BORDERO:', proximo)
    return { data: proximo, error: null }
  } catch (err) {
    console.error('[BoletoService] Erro ao buscar COD_BORDERO:', err)
    return { data: 1, error: err }
  }
}

// Buscar o próximo COD_TITULO da tabela OPEITE_WEB
export const getProximoCodTitulo = async () => {
  try {
    console.log('[BoletoService] Buscando próximo COD_TITULO de OPEITE_WEB...')

    const { data, error } = await smartFrom('OPEITE_WEB')
      .select('COD_TITULO')
      .order('COD_TITULO', { ascending: false })
      .limit(1)

    if (error) throw error

    let proximo = 1
    if (data && data.length > 0) {
      const ultimoCod = parseInt(data[0].COD_TITULO || 0)
      proximo = ultimoCod + 1
    }

    console.log('[BoletoService] Próximo COD_TITULO:', proximo)
    return { data: proximo, error: null }
  } catch (err) {
    console.error('[BoletoService] Erro ao buscar COD_TITULO:', err)
    return { data: 1, error: err }
  }
}

// Função auxiliar para truncar strings a um tamanho máximo
const truncarString = (str, maxLength = 25) => {
  if (!str) return ''
  const strOriginal = String(str)
  if (strOriginal.length > maxLength) {
    console.warn(`[BoletoService] Campo truncado de ${strOriginal.length} para ${maxLength} caracteres`)
    return strOriginal.substring(0, maxLength)
  }
  return strOriginal
}

// Criar antecipação: insere registros em OPECAB_WEB, SACADO_WEB e OPEITE_WEB
export const criarAntecipacao = async (boletosParaAntecipar, contaData) => {
  if (firebirdConfig.enabled) return criarAntecipacaoFirebird(boletosParaAntecipar, contaData)
  try {
    console.log('[BoletoService] Criando antecipação para', boletosParaAntecipar.length, 'boletos')

    if (!contaData || !contaData.cod_cedente) {
      throw new Error('Conta sem cod_cedente definido')
    }

    // 1. Obter próximos COD_OPERACAO, COD_BORDERO e COD_TITULO
    const { data: proximoCodOperacao } = await getProximoCodOperacao(contaData.cod_cedente)
    const { data: proximoCodBordero } = await getProximoCodBordero()
    const { data: proximoCodTituloInicial } = await getProximoCodTitulo()

    // 2. Preparar dados para OPECAB_WEB
    const agora = new Date()
    const dtRecepcao = agora.toISOString().split('T')[0] // YYYY-MM-DD
    const hrRecepcao = agora.toTimeString().split(' ')[0] // HH:mm:ss

    const registroOPECAB_WEB = {
      COD_CEDENTE: contaData.cod_cedente,
      COD_OPERACAO: proximoCodOperacao,
      DT_RECEPCAO: dtRecepcao,
      HR_RECEPCAO: hrRecepcao,
      COD_BORDERO: proximoCodBordero,
      STATUS: 'R'
    }

    console.log('[BoletoService] Inserindo OPECAB_WEB com STATUS=R:', registroOPECAB_WEB)

    // 3. Inserir em OPECAB_WEB
    const { error: erroOPECAB_WEB } = await smartFrom('OPECAB_WEB')
      .insert([registroOPECAB_WEB])

    if (erroOPECAB_WEB) {
      console.error('[BoletoService] Erro ao inserir OPECAB_WEB:', erroOPECAB_WEB)
      throw erroOPECAB_WEB
    }

    // 4. Preparar e inserir registros em SACADO_WEB para cada boleto
    console.log('[BoletoService] Preparando registros SACADO_WEB...')

    const registrosSACLADOWEB = boletosParaAntecipar.map(boleto => ({
      NOME_SACADO: boleto.sacado_nome || '',
      CIC_SACADO: boleto.sacado_cic || '',
      NOME_LOGRADOURO: boleto.sacado_endereco || '',
      CEP: boleto.sacado_cep || '',
      BAIRRO: boleto.sacado_bairro || '',
      LOCALIDADE: boleto.sacado_cidade || '',
      UF: boleto.sacado_uf || ''
    }))

    // Inserir em SACADO_WEB (pode gerar erro de duplicata, que é aceitável)
    const { error: erroSACADO_WEB } = await smartFrom('SACADO_WEB')
      .insert(registrosSACLADOWEB)

    if (erroSACADO_WEB) {
      console.warn('[BoletoService] Aviso ao inserir SACADO_WEB (pode ter duplicatas):', erroSACADO_WEB.message)
      // Não lançar erro, pois SACADO pode já existir
    }

    // 5. Preparar registros para OPEITE_WEB com COD_TITULO sequencial
    let codTituloAtual = proximoCodTituloInicial
    const registrosOPEITE_WEB = boletosParaAntecipar.map(boleto => {
      // NOSSO_NUMERO com prefixo (17 dígitos) — regra em nossoNumeroAntecipacao.js
      const nossoNumeroCompleto = montarNossoNumeroAntecipacao(boleto.nosso_numero, contaData.cod_cedente)

      // NUMERO é varchar(8): se for numérico, remove zeros à esquerda; pega os últimos 8
      const numeroDocRaw = String(boleto.numero_documento || '').trim()
      const numeroDoc = (/^\d+$/.test(numeroDocRaw) ? numeroDocRaw.replace(/^0+/, '') : numeroDocRaw).slice(-8) || '0'

      // CICs são varchar(14): mantém só dígitos e limita a 14
      const cicEmit = String(boleto.sacado_cic || '').replace(/\D/g, '').slice(0, 14)
      const cicAval = String(boleto.avalista_cic || '').replace(/\D/g, '').slice(0, 14)

      const registro = {
        COD_CEDENTE: contaData.cod_cedente,
        COD_BORDERO: proximoCodBordero,
        COD_TITULO: codTituloAtual++,
        TIPO: 'DUP',
        DT_BORDERO: dtRecepcao,
        VR_FACE: parseFloat(boleto.valor) || 0,
        DT_VENCIMENTO: boleto.data_vencimento || null,
        NUMERO: numeroDoc,                                  // varchar(8)
        NOME_EMITENTE: truncarString(boleto.sacado_nome, 60), // varchar(60)
        CIC_EMITENTE: cicEmit,                              // varchar(14)
        NOSSO_NUMERO: nossoNumeroCompleto.substring(0, 30), // varchar(30)
        NOME_AVALISTA: truncarString(boleto.avalista_nome, 25), // varchar(25)
        CIC_AVALISTA: cicAval,                              // varchar(14)
        STATUS: 'R'
      }

      console.log(`[BoletoService] NUMERO: ${numeroDocRaw} → ${numeroDoc} | NOSSO_NUMERO: ${boleto.nosso_numero || ''} → ${nossoNumeroCompleto}`)

      return registro
    })

    console.log('[BoletoService] Inserindo', registrosOPEITE_WEB.length, 'registros OPEITE_WEB com COD_TITULO sequencial')

    if (registrosOPEITE_WEB.length > 0) {
      console.log('[BoletoService] Exemplo de registro OPEITE_WEB:', JSON.stringify(registrosOPEITE_WEB[0], null, 2))
    }

    // 6. Inserir em OPEITE_WEB
    const { error: erroOPEITE_WEB } = await smartFrom('OPEITE_WEB')
      .insert(registrosOPEITE_WEB)

    if (erroOPEITE_WEB) {
      console.error('[BoletoService] Erro ao inserir OPEITE_WEB:', erroOPEITE_WEB)
      throw erroOPEITE_WEB
    }

    // Marca os boletos enviados para antecipação como status_efactor = 'Enviado'
    const idsBoletosEnviados = boletosParaAntecipar.map(b => b.id).filter(Boolean)
    if (idsBoletosEnviados.length > 0) {
      const { error: errStatusEfactor } = await supabase
        .from('capt_boletos')
        .update({ status_efactor: 'Enviado' })
        .in('id', idsBoletosEnviados)
      if (errStatusEfactor) {
        console.warn('[BoletoService] Aviso ao atualizar status_efactor=Enviado:', errStatusEfactor.message)
      } else {
        console.log(`[BoletoService] status_efactor='Enviado' atualizado em ${idsBoletosEnviados.length} boleto(s)`)
      }
    }

    console.log('[BoletoService] ✓ Antecipação criada com sucesso')
    return {
      data: {
        codBordero: proximoCodBordero,
        codOperacao: proximoCodOperacao,
        quantidadeBoletos: registrosOPEITE_WEB.length,
        codTituloInicio: proximoCodTituloInicial,
        codTituloFim: codTituloAtual - 1
      },
      error: null
    }
  } catch (err) {
    console.error('[BoletoService] Erro ao criar antecipação:', err)
    return { data: null, error: err }
  }
}

// Retornar (desfazer) antecipação: remove os registros gravados pelo Antecipar.
// Regra: se o título em OPEITE_WEB estiver com STATUS = 'R', NÃO é possível retornar.
// (condição isolada em STATUS_BLOQUEIA_RETORNO para fácil ajuste/inversão)
export const retornarAntecipacao = async (boletosParaRetornar, contaData) => {
  if (firebirdConfig.enabled) return retornarAntecipacaoFirebird(boletosParaRetornar, contaData)
  try {
    if (!contaData || !contaData.cod_cedente) {
      throw new Error('Conta sem cod_cedente definido')
    }

    const STATUS_PERMITE_RETORNO = 'R' // OPECAB_WEB.STATUS = 'R' => permite retornar

    // Monta as chaves NOSSO_NUMERO (mesma regra usada no criarAntecipacao)
    const chaves = (boletosParaRetornar || [])
      .map(b => montarNossoNumeroAntecipacao(b.nosso_numero, contaData.cod_cedente))
      .filter(Boolean)

    if (chaves.length === 0) {
      return { data: { retornados: 0, bloqueados: 0, naoEncontrados: (boletosParaRetornar || []).length, bloqueadosTitulos: [] }, error: null }
    }

    // 1) Localiza os títulos em OPEITE_WEB
    const { data: rows, error: errBusca } = await smartFrom('OPEITE_WEB')
      .select('ID, COD_BORDERO, NOSSO_NUMERO, NUMERO')
      .eq('COD_CEDENTE', contaData.cod_cedente)
      .in('NOSSO_NUMERO', chaves)

    if (errBusca) throw errBusca

    const encontrados = rows || []
    const chavesEncontradas = new Set(encontrados.map(r => r.NOSSO_NUMERO))
    const naoEncontrados = chaves.filter(c => !chavesEncontradas.has(c)).length

    if (encontrados.length === 0) {
      return { data: { retornados: 0, bloqueados: 0, naoEncontrados, bloqueadosTitulos: [] }, error: null }
    }

    // 2) Carrega o STATUS de OPECAB_WEB para cada borderô envolvido
    const borderos = [...new Set(encontrados.map(r => r.COD_BORDERO).filter(v => v != null))]
    const statusPorBordero = {}
    if (borderos.length > 0) {
      const { data: cabs, error: errCab } = await smartFrom('OPECAB_WEB')
        .select('COD_BORDERO, STATUS')
        .eq('COD_CEDENTE', contaData.cod_cedente)
        .in('COD_BORDERO', borderos)
      if (errCab) throw errCab
      ;(cabs || []).forEach(c => { statusPorBordero[c.COD_BORDERO] = c.STATUS })
    }

    // 3) Permite retornar quando OPECAB_WEB.STATUS = 'R'; caso contrário, bloqueia
    const permitidos = encontrados.filter(r => statusPorBordero[r.COD_BORDERO] === STATUS_PERMITE_RETORNO)
    const bloqueados = encontrados.filter(r => statusPorBordero[r.COD_BORDERO] !== STATUS_PERMITE_RETORNO)

    console.log(`[BoletoService] Retornar antecipação: ${encontrados.length} encontrados, ${permitidos.length} permitidos (OPECAB_WEB.STATUS=R), ${bloqueados.length} bloqueados`)

    let retornados = 0
    if (permitidos.length > 0) {
      // Remove os títulos permitidos de OPEITE_WEB
      const ids = permitidos.map(r => r.ID)
      const { error: errDel } = await smartFrom('OPEITE_WEB').delete().in('ID', ids)
      if (errDel) throw errDel
      retornados = permitidos.length

      // Remove o cabeçalho OPECAB_WEB do borderô quando não restarem títulos
      const borderosAfetados = [...new Set(permitidos.map(r => r.COD_BORDERO).filter(v => v != null))]
      for (const bordero of borderosAfetados) {
        const { count } = await smartFrom('OPEITE_WEB')
          .select('*', { count: 'exact', head: true })
          .eq('COD_CEDENTE', contaData.cod_cedente)
          .eq('COD_BORDERO', bordero)
        if (!count || count === 0) {
          const { error: errCabDel } = await smartFrom('OPECAB_WEB')
            .delete()
            .eq('COD_CEDENTE', contaData.cod_cedente)
            .eq('COD_BORDERO', bordero)
          if (errCabDel) console.warn('[BoletoService] Aviso ao remover OPECAB_WEB do borderô', bordero, errCabDel.message)
        }
      }
    }

    return {
      data: {
        retornados,
        bloqueados: bloqueados.length,
        naoEncontrados,
        bloqueadosTitulos: bloqueados.map(r => r.NUMERO),
      },
      error: null,
    }
  } catch (err) {
    console.error('[BoletoService] Erro ao retornar antecipação:', err)
    return { data: null, error: err }
  }
}

// Contar quantas remessas ja foram geradas para uma conta (pelo cedente)
// Usado como fallback quando cnab400 esta corrompido/nulo
export const getContaRemessaCount = async (cedente) => {
    try {
        if (!cedente) return { count: 0, error: null }
        const { count, error } = await supabase
            .from('REMESSAS')
            .select('*', { count: 'exact', head: true })
            .eq('CONTA', cedente)
        if (error) throw error
        return { count: count || 0, error: null }
    } catch (err) {
        console.error('Erro ao contar remessas:', err)
        return { count: 0, error: err }
    }
}

// Marcar boletos como "Remessa" (CNAB400 Registro gerado) para indicar que estão aguardando registro no banco.
// O ícone Registrado ficará amarelo até aparecer em capt_registrado (verde).
// Verifica quais boletos (por codigo_barras) já existem em capt_registrado.
// Retorna array de { boleto, num_titulo_registrado } para os que já estão registrados.
export const checkBoletosJaRegistrados = async (boletos) => {
  // Monta mapa: codigo_barras normalizado → boleto
  const normMap = new Map()
  for (const b of boletos) {
    const norm = String(b.codigo_barras || '').replace(/\D/g, '')
    if (norm) normMap.set(norm, b)
  }
  if (normMap.size === 0) return []

  const jaRegistrados = []
  const pageSize = 1000
  let from = 0
  while (true) {
    const { data, error } = await supabase
      .from('capt_registrado')
      .select('num_linha_digtvl, NUM_TITULO')
      .range(from, from + pageSize - 1)
    if (error) { console.warn('[checkBoletosJaRegistrados]', error.message); break }
    if (!data || data.length === 0) break
    data.forEach(r => {
      const norm = String(r.num_linha_digtvl || '').replace(/\D/g, '')
      if (norm && normMap.has(norm)) {
        jaRegistrados.push({ boleto: normMap.get(norm), num_titulo_registrado: r.NUM_TITULO })
      }
    })
    if (data.length < pageSize) break
    from += pageSize
  }
  return jaRegistrados
}

// Regenera nosso_numero + codigo_barras (e demais campos dependentes) de UM boleto
// já existente, reaproveitando a mesma rotina de gravação de boleto novo:
// 1) reserva um nosso_numero novo (Firebird, padrão BB)
// 2) grava via updateBoleto, que detecta a mudança em 'nosso_numero' e
//    regenera automaticamente codigo_barras (e juros, se valor também mudar)
// Verifica, lendo capt_boletos DIRETAMENTE do banco (não confia no campo
// 'situacao' já mesclado em memória pela view "Importados", que sobrescreve
// situacao para 'registrado' quando o título casa com capt_registrado — isso
// mascarava o 'Remessa' e fazia o aviso abaixo nunca disparar), quais dos
// boletos selecionados já possuem nosso_numero + codigo_barras + uma remessa
// CNAB400 (situacao='Remessa') gerados anteriormente.
// Retorna os boletos (com os dados atuais do banco) que já foram gerados.
export const checkBoletosJaGerados = async (boletos) => {
  const idsReais = boletos
    .filter(b => b._hasCapt !== false && b.id && !String(b.id).startsWith('reg_') && !String(b.id).startsWith('ope_'))
    .map(b => b.id)
  if (idsReais.length === 0) return []

  try {
    const { data, error } = await supabase
      .from('capt_boletos')
      .select('id, nosso_numero, codigo_barras, situacao')
      .in('id', idsReais)
    if (error) throw error

    const porId = new Map((data || []).map(d => [String(d.id), d]))
    const jaGerados = []
    for (const b of boletos) {
      const fresh = porId.get(String(b.id))
      if (fresh && fresh.nosso_numero && fresh.codigo_barras
        && String(fresh.situacao || '').toLowerCase() === 'remessa') {
        jaGerados.push({ ...b, nosso_numero: fresh.nosso_numero, codigo_barras: fresh.codigo_barras, situacao: fresh.situacao })
      }
    }
    return jaGerados
  } catch (err) {
    console.warn('[checkBoletosJaGerados] Erro:', err.message)
    return []
  }
}

export const regenerarNumeracaoBoleto = async (boleto, contaId) => {
  try {
    const { nossoNumero, error: nnErr } = await getNextNossoNumero(contaId)
    if (nnErr || !nossoNumero) {
      throw nnErr || new Error('Falha ao gerar novo nosso número')
    }
    console.log(`[regenerarNumeracaoBoleto] Boleto ${boleto.id}: nosso_numero ${boleto.nosso_numero} -> ${nossoNumero}`)
    const { data, error } = await updateBoleto(boleto.id, { nosso_numero: nossoNumero })
    if (error) throw error
    return { data, error: null }
  } catch (err) {
    console.error('[regenerarNumeracaoBoleto] Erro:', err)
    return { data: null, error: err }
  }
}

// Regenera nosso_numero/codigo_barras de VÁRIOS boletos (sequencial, para manter
// a reserva de nosso_numero consistente). Retorna { atualizados, erros }.
export const regenerarNumeracaoBoletos = async (boletos, contaId) => {
  const atualizados = []
  const erros = []
  for (const boleto of boletos) {
    const { data, error } = await regenerarNumeracaoBoleto(boleto, contaId)
    if (error || !data) {
      erros.push({ boleto, error })
    } else {
      atualizados.push(data)
    }
  }
  return { atualizados, erros }
}

export const markBoletosRemessa = async (ids) => {
  if (!ids || ids.length === 0) return { error: null }
  try {
    const { error } = await supabase
      .from('capt_boletos')
      .update({ situacao: 'Remessa' })
      .in('id', ids)
    if (error) throw error
    return { error: null }
  } catch (err) {
    console.error('[markBoletosRemessa] Erro:', err)
    return { error: err }
  }
}

// Incrementar contador cnab400 da conta apos gerar remessa
export const incrementContaCnab400 = async (contaId, nextSeq) => {
    try {
          const { error } = await supabase
            .from('CONTAS')
            .update({ cnab400: nextSeq })
            .eq('id', contaId)

      if (error) throw error
          return { error: null }
    } catch (err) {
          console.error('Erro ao atualizar cnab400 da conta:', err)
          return { error: err }
    }
}


// ============================================================================
// IMPORTADOS: união simples de capt_boletos + capt_registrado + OPEITE.
// Cada fonte é mapeada para as colunas atuais da BoletoTable. SEM dedup,
// SEM exclusão e SEM regra dos 3 — apenas apresentação dos registros.
// ============================================================================

// Mapeia uma linha de capt_registrado para o formato exibido na BoletoTable.
const mapRegistradoParaColuna = (r) => ({
  id: r.id,
  numero_documento: r.numero_documento || r.num_doc_tit || '',
  sacado_nome: r.nom_rz_soc_pagdr || '',
  sacado_cic: r.cnpj_cpf_pagdr || '',
  data_emissao: r.dt_ems_tit || '',
  data_vencimento: r.dt_venc_tit || '',
  valor: parseFloat(r.vlr_tit) || 0,
  nosso_numero: r.identd_nosso_num || '',
  status: 'pendente',
  situacao: 'Registrado',
  num_lancamento: '',
  created_at: r.dt_inclusao || r.created_at || '',
  _ORIGEM: 'REGISTRADO',
})

// Carrega capt_registrado (paginado) com os campos usados nas colunas.
const carregarCaptRegistrado = async () => {
  let all = []
  let page = 0
  const pageSize = 1000
  while (true) {
    const start = page * pageSize
    const { data, error } = await supabase
      .from('capt_registrado')
      .select('id, numero_documento, num_doc_tit, identd_nosso_num, nom_rz_soc_pagdr, cnpj_cpf_pagdr, dt_ems_tit, dt_inclusao, dt_venc_tit, vlr_tit, num_linha_digtvl, situacao_boleto, created_at')
      .order('created_at', { ascending: false })
      .range(start, start + pageSize - 1)
    if (error) throw error
    if (!data || data.length === 0) break
    all = [...all, ...data]
    if (data.length < pageSize) break
    page++
  }
  return all
}

// Extrai o código de 7 dígitos da CONTA embutido na linha digitável (posições 24-30,
// 1-based) — mesma regra do filtro por perfil usado na importação de arquivos.
const extractContaDaLinha = (linha) => {
  const d = String(linha || '').replace(/\D/g, '')
  if (d.length < 30) return null
  return d.substring(23, 30)
}

// União para o modo Importados: capt_boletos (perfil) + capt_registrado + OPEITE (cedente).
export const getImportadosUnificados = async (contaId, contaData, userType = 'U') => {
  try {
    const [boletosRes, registradosRaw] = await Promise.all([
      getBoletos(contaId),
      carregarCaptRegistrado(),
    ])
    const boletos = boletosRes?.data || []

    // Política de perfil: usuários NÃO master só veem registros de capt_registrado
    // cuja linha digitável pertence à conta do perfil ativo (CONTAS.conta).
    // Enquanto contaData não chegou (carga inicial), NÃO exibe nenhum registrado —
    // evita o "flash" mostrando todos os registros antes do perfil carregar.
    let registradosRelevantes = registradosRaw
    if (userType !== 'M') {
      const contaPerfil = (contaData && contaData.conta)
        ? String(contaData.conta).padStart(8, '0').substring(0, 7)
        : null
      registradosRelevantes = contaPerfil
        ? registradosRaw.filter((r) => extractContaDaLinha(r.num_linha_digtvl) === contaPerfil)
        : []
      console.log(`[Importados] Perfil não-master: capt_registrado filtrado por conta ${contaPerfil} (${registradosRelevantes.length}/${registradosRaw.length})`)
    }
    const registrados = registradosRelevantes.map(mapRegistradoParaColuna)

    let opeite = []
    if (contaData && contaData.cod_cedente) {
      const { data } = await getOPEITEByCedente(contaData.cod_cedente)
      opeite = data || []
    } else {
      console.warn('[Importados] Sem cod_cedente; OPEITE não incluído.')
    }

    const unificadoBruto = [...boletos, ...registrados, ...opeite]

    // Regra dos 3: agrupa por (CIC, valor, vencimento). Quando há correspondência
    // entre as fontes, colapsa em UMA única linha (remove duplicidades).
    const dig = (v) => String(v ?? '').replace(/\D/g, '')
    const chave3 = (r) => {
      const c = dig(r.sacado_cic)
      const cents = Math.round((parseFloat(r.valor) || 0) * 100)
      const v = r.data_vencimento ? String(r.data_vencimento).slice(0, 10) : ''
      return (c && cents && v) ? `${c}|${cents}|${v}` : null
    }
    const grupos = new Map()
    const semChave = []
    for (const r of unificadoBruto) {
      const k = chave3(r)
      if (!k) { semChave.push(r); continue }
      if (!grupos.has(k)) grupos.set(k, [])
      grupos.get(k).push(r)
    }
    const mesclados = []
    for (const rows of grupos.values()) {
      if (rows.length === 1) { mesclados.push(rows[0]); continue }
      // Prioridade da linha base: capt_boletos (editável) > capt_registrado > OPEITE
      const base = rows.find((r) => !r._ORIGEM) || rows.find((r) => r._ORIGEM === 'REGISTRADO') || rows[0]
      const merged = { ...base }
      // LANC: aproveita o num_lancamento de qualquer fonte (tipicamente OPEITE)
      const comLanc = rows.find((r) => r.num_lancamento)
      if (comLanc && comLanc.num_lancamento) {
        merged.num_lancamento = comLanc.num_lancamento
        merged.status_efactor = merged.status_efactor || 'Antecipado'
      }
      // CONTA = Sim quando o título também consta no Relatório de Gestão (capt_registrado)
      if (rows.some((r) => r._ORIGEM === 'REGISTRADO')) merged.situacao = 'Registrado'
      mesclados.push(merged)
    }
    const unificado = [...mesclados, ...semChave]
    console.log(`[Importados] União: ${boletos.length} boletos + ${registrados.length} registrados + ${opeite.length} OPEITE = ${unificadoBruto.length} brutos -> ${unificado.length} após regra dos 3`)
    return { data: unificado, error: null }
  } catch (err) {
    console.error('[Importados] Erro na união:', err)
    return { data: [], error: err }
  }
}

// ============================================================
// RETORNO -> OPEITE -> RET_CONTACAPT
// As rotinas de Retorno leem OPEITE/SACADO SEMPRE da réplica no Supabase (supabase.from,
// não smartFrom): não dependem do Firebird estar no ar. RET_CONTACAPT é gravada no Supabase.
// Rotina para tratar arquivos de retorno (.ret): resolve o CIC do sacado a
// partir do nosso número (capt_boletos e, como fallback, capt_registrado) e
// casa no OPEITE por valor + vencimento + CIC (a mesma regra usada na
// E-Factor: OPEITE.COD_SACADO -> SACADO.CIC; ignora STATUS 'DC'; usa
// DT_VENCI_NOVO quando STATUS 'PR'), retornando OPEITE.NUM_LANCAMENTO.
// ============================================================
const _cnabChunk = (arr, n) => {
  const out = []
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n))
  return out
}
const _normNum = (v) => String(v || '').replace(/\D/g, '').replace(/^0+/, '') || ''

// nosso número (sem zeros/DV) -> CIC (só dígitos). Procura em capt_boletos e,
// para os que não achar, em capt_registrado.
export const resolverCicPorNosso = async (nossoNums) => {
  const uniq = [...new Set((nossoNums || []).map(_normNum).filter(Boolean))]
  const map = {}
  if (!uniq.length) return map
  for (const c of _cnabChunk(uniq, 300)) {
    const { data, error } = await supabase.from('capt_boletos').select('nosso_numero, sacado_cic').in('nosso_numero', c)
    if (error) { console.warn('[resolverCicPorNosso] capt_boletos:', error.message); continue }
    ;(data || []).forEach(b => { const k = _normNum(b.nosso_numero), v = _normNum(b.sacado_cic); if (k && v && !map[k]) map[k] = v })
  }
  const faltam = uniq.filter(n => !map[n])
  for (const c of _cnabChunk(faltam, 300)) {
    const { data, error } = await supabase.from('capt_registrado').select('identd_nosso_num, cnpj_cpf_pagdr').in('identd_nosso_num', c)
    if (error) { console.warn('[resolverCicPorNosso] capt_registrado:', error.message); continue }
    ;(data || []).forEach(b => { const k = _normNum(b.identd_nosso_num), v = _normNum(b.cnpj_cpf_pagdr); if (k && v && !map[k]) map[k] = v })
  }
  return map
}

// Resolve NOME_CORRENTISTA + CIC_CORRENTISTA (do sacado/pagador) para os registros
// de um retorno .ret, cruzando as tabelas na ordem de prioridade informada pelo
// cliente: OPEITE+SACADO (via Nº Lançamento) -> capt_boletos -> capt_registrado
// -> REGISTRADOS -> REMESSAS (as tres ultimas pelo nosso numero normalizado).
// items: [{ key, nosso, numLanca }]  ->  retorna { [key]: { nome, cic } }
export const resolverCorrentistaRet = async (items) => {
  const list = items || []
  const out = {}
  if (!list.length) return out
  const nossos = [...new Set(list.map(i => _normNum(i.nosso)).filter(Boolean))]
  const lancas = [...new Set(list.map(i => (i.numLanca == null ? '' : String(i.numLanca).trim())).filter(Boolean))]

  // 1) OPEITE por NUM_LANCAMENTO -> COD_SACADO -> SACADO (nome + cic)
  const codPorLanca = {}
  const codSet = new Set()
  for (const c of _cnabChunk(lancas, 300)) {
    const { data, error } = await supabase.from('OPEITE').select('NUM_LANCAMENTO, COD_SACADO').in('NUM_LANCAMENTO', c)
    if (error) { console.warn('[resolverCorrentistaRet] OPEITE:', error.message); continue }
    ;(data || []).forEach(o => { const l = String(o.NUM_LANCAMENTO).trim(); if (l && codPorLanca[l] == null) { codPorLanca[l] = o.COD_SACADO; if (o.COD_SACADO != null) codSet.add(o.COD_SACADO) } })
  }
  const sacadoPorCod = {}
  for (const c of _cnabChunk([...codSet], 300)) {
    const { data, error } = await supabase.from('SACADO').select('COD_SACADO, NOME_CORRENTISTA, CIC').in('COD_SACADO', c)
    if (error) { console.warn('[resolverCorrentistaRet] SACADO:', error.message); continue }
    ;(data || []).forEach(sa => { sacadoPorCod[sa.COD_SACADO] = { nome: (sa.NOME_CORRENTISTA || '').trim(), cic: _normNum(sa.CIC) } })
  }

  // Helper generico p/ montar mapa nosso->{nome,cic} de uma tabela
  const mapaPorNosso = async (tabela, colNosso, colNome, colCic, colBarcode) => {
    const m = {}
    const cols = [colNosso, colNome, colCic, colBarcode].filter(Boolean).join(', ')
    for (const c of _cnabChunk(nossos, 300)) {
      const { data, error } = await supabase.from(tabela).select(cols).in(colNosso, c)
      if (error) { console.warn(`[resolverCorrentistaRet] ${tabela}:`, error.message); continue }
      ;(data || []).forEach(r => {
        const k = _normNum(r[colNosso])
        if (!k || m[k]) return
        m[k] = {
          nome: (r[colNome] || '').trim(),
          cic: colCic ? _normNum(r[colCic]) : '',
          barcode: colBarcode ? String(r[colBarcode] || '').trim() : '',
        }
      })
    }
    return m
  }

  // 2..5) nosso numero (normalizado) nas demais tabelas
  const cb = await mapaPorNosso('capt_boletos', 'nosso_numero', 'sacado_nome', 'sacado_cic', 'codigo_barras')
  const cr = await mapaPorNosso('capt_registrado', 'identd_nosso_num', 'nom_rz_soc_pagdr', 'cnpj_cpf_pagdr', 'num_linha_digtvl')
  const rg = await mapaPorNosso('REGISTRADOS', 'NossoNumero', 'SACADO_NOME', null, 'CodigoBarras')
  const rm = await mapaPorNosso('REMESSAS', 'NOSSO_NUMERO', 'SACADO_NOME', 'SACADO_CIC', null)

  for (const it of list) {
    const nk = _normNum(it.nosso)
    const lk = it.numLanca == null ? '' : String(it.numLanca).trim()
    const viaLanca = lk && codPorLanca[lk] != null ? sacadoPorCod[codPorLanca[lk]] : null
    // capt_registrado (BTG, mais atualizado) tem PRIORIDADE; depois OPEITE→SACADO, capt_boletos, REGISTRADOS, REMESSAS
    const fontes = [cr[nk], viaLanca, cb[nk], rg[nk], rm[nk]].filter(Boolean)
    let nome = '', cic = ''
    for (const f of fontes) { if (!nome && f.nome) nome = f.nome; if (!cic && f.cic) cic = f.cic; if (nome && cic) break }
    // Codigo de barras (LINHA_DIGITAVEL): prioridade REGISTRADOS -> capt_boletos -> capt_registrado
    let barcode = ''
    for (const f of [cr[nk], rg[nk], cb[nk]]) { if (f && f.barcode) { barcode = f.barcode; break } }
    out[it.key] = { nome: nome || null, cic: cic || null, barcode: barcode || null }
  }
  return out
}

// Backfill: preenche NOME_CORRENTISTA/CIC_CORRENTISTA dos registros ja gravados
// em RET_CONTACAPT que ainda estao sem esses dados (ex.: ganharam NUM_LANCA depois,
// via as rotinas de sincronizacao). Atualiza por hash_dedup.
export const backfillCorrentistaRet = async () => {
  const ps = 1000; let from = 0; let pend = []
  while (true) {
    const { data, error } = await supabase.from('RET_CONTACAPT')
      .select('hash_dedup, NOSSO_NUMERO, NUM_LANCA, NOME_CORRENTISTA, CIC_CORRENTISTA, LINHA_DIGITAVEL')
      .or('NOME_CORRENTISTA.is.null,CIC_CORRENTISTA.is.null,LINHA_DIGITAVEL.is.null')
      .range(from, from + ps - 1)
    if (error) { console.warn('[backfillCorrentistaRet]', error.message); break }
    if (!data || !data.length) break
    pend = pend.concat(data)
    if (data.length < ps) break
    from += ps
  }
  if (!pend.length) return { total: 0, atualizados: 0, falhas: 0 }
  const items = pend.filter(r => r.hash_dedup).map(r => ({ key: r.hash_dedup, nosso: r.NOSSO_NUMERO, numLanca: r.NUM_LANCA }))
  const corr = await resolverCorrentistaRet(items)
  let atualizados = 0, falhas = 0
  const gravar = []
  for (const r of pend) {
    if (!r.hash_dedup) continue
    const c = corr[r.hash_dedup]
    if (!c) continue
    const upd = {}
    if (!(r.NOME_CORRENTISTA && String(r.NOME_CORRENTISTA).trim()) && c.nome) upd.NOME_CORRENTISTA = c.nome
    if (!(r.CIC_CORRENTISTA && String(r.CIC_CORRENTISTA).trim()) && c.cic) upd.CIC_CORRENTISTA = c.cic
    if (!(r.LINHA_DIGITAVEL && String(r.LINHA_DIGITAVEL).trim()) && c.barcode) upd.LINHA_DIGITAVEL = c.barcode
    if (!Object.keys(upd).length) continue
    gravar.push({ hash: r.hash_dedup, upd })
  }
  for (const c of _cnabChunk(gravar, 20)) {
    const res = await Promise.all(c.map(g => supabase.from('RET_CONTACAPT').update(g.upd).eq('hash_dedup', g.hash)))
    res.forEach(({ error }) => { if (error) { falhas++; console.warn('[backfillCorrentistaRet] update:', error.message) } else atualizados++ })
  }
  return { total: pend.length, atualizados, falhas }
}

// Mapa NUM_LANCAMENTO -> OPEITE.STATUS (exibicao na tela dos Gravados em RET_CONTACAPT).
export const getOpeiteStatusMap = async (lancas) => {
  const uniq = [...new Set((lancas || []).map(l => (l == null ? '' : String(l).trim())).filter(Boolean))]
  const map = {}
  for (const c of _cnabChunk(uniq, 300)) {
    const { data, error } = await supabase.from('OPEITE').select('NUM_LANCAMENTO, STATUS').in('NUM_LANCAMENTO', c)
    if (error) { console.warn('[getOpeiteStatusMap]', error.message); continue }
    ;(data || []).forEach(o => { const l = String(o.NUM_LANCAMENTO).trim(); if (l && map[l] == null) map[l] = (o.STATUS == null ? '' : String(o.STATUS)).trim() })
  }
  return map
}

// STATUS do registro (fluxo dos .ret): 02=Registrado; 06/17=Pago; 09/10/22/32/40=Cancelado; demais=informativa (não define).
// A ocorrência 03 (entrada rejeitada) NUNCA cancela — ela diz só se o registro DAQUELA
// remessa foi aceito. Porém, quando o MOTIVO da 03 é de duplicidade (09 nosso número
// duplicado, 63 título já cadastrado, 97 código de barras já utilizado), ela PROVA que o
// título já está registrado → conta como Registrado (mesmo sem um 02 na base). Os demais
// motivos de 03 (ex.: 95 saldo insuficiente) são rejeição real e ficam informativos.
const _catStatusOcorrencia = (oc, motivo) => {
  const c = String(oc == null ? '' : oc).trim()
  if (c === '02') return 'Registrado'
  if (c === '06' || c === '17') return 'Pago'
  if (['09','10','22','32','40'].includes(c)) return 'Cancelado'
  if (c === '03' && _motivoJaRegistrado(motivo)) return 'Registrado'
  return null
}

// Recalcula RET_CONTACAPT.STATUS de TODOS os registros com base no fluxo dos .ret.
// Agrupa por NOSSO_NUMERO + CONTA_CEDENTE; STATUS = categoria da ocorrência mais
// recente (DT_OCORRENCIA, desempate created_at) que define estado. Registros sem
// nosso número usam a própria ocorrência. A 03 (rejeitada) nunca cancela; só define
// estado quando o motivo é de duplicidade (09/63/97 → Registrado, ver
// _catStatusOcorrencia). Grupo só com 03 de motivo comum fica sem STATUS.
// Atualiza só o que mudou.
export const recomputarStatusRet = async () => {
  const ps = 1000; let from = 0; let rows = []
  while (true) {
    const { data, error } = await supabase.from('RET_CONTACAPT')
      .select('hash_dedup, NOSSO_NUMERO, CONTA_CEDENTE, OCORRENCIA, MOTIVO, DT_OCORRENCIA, created_at, STATUS')
      .range(from, from + ps - 1)
    if (error) { console.warn('[recomputarStatusRet]', error.message); break }
    if (!data || !data.length) break
    rows = rows.concat(data)
    if (data.length < ps) break
    from += ps
  }
  if (!rows.length) return { atualizados: 0 }
  const gkey = (r) => {
    const nn = String(r.NOSSO_NUMERO == null ? '' : r.NOSSO_NUMERO).trim()
    const cc = String(r.CONTA_CEDENTE == null ? '' : r.CONTA_CEDENTE).trim()
    return nn ? (nn + '|' + cc) : ('__row__' + (r.hash_dedup || Math.random()))
  }
  const grupos = {}
  for (const r of rows) { (grupos[gkey(r)] = grupos[gkey(r)] || []).push(r) }
  const statusPorGrupo = {}
  for (const k of Object.keys(grupos)) {
    let best = null
    for (const r of grupos[k]) {
      const cat = _catStatusOcorrencia(r.OCORRENCIA, r.MOTIVO); if (!cat) continue
      const dto = String(r.DT_OCORRENCIA || ''); const cr = String(r.created_at || '')
      if (!best || dto > best.dto || (dto === best.dto && cr > best.cr)) best = { cat, dto, cr }
    }
    statusPorGrupo[k] = best ? best.cat : null
  }
  // Também considera a situação do capt_registrado (relatório BTG) por nosso número.
  // Combina com o fluxo dos .ret por prioridade: Cancelado(3) > Pago(2) > Registrado(1).
  const regPri = {}
  { let from = 0; const ps = 1000
    while (true) {
      const { data, error } = await supabase.from('capt_registrado').select('identd_nosso_num, situacao_boleto').range(from, from + ps - 1)
      if (error) { console.warn('[recomputarStatusRet] capt_registrado:', error.message); break }
      if (!data || !data.length) break
      for (const c of data) {
        const nk = _normNum(c.identd_nosso_num); if (!nk) continue
        const sit = String(c.situacao_boleto || '').trim().toLowerCase()
        const pri = sit === 'cancelado' ? 3 : sit === 'pago' ? 2 : sit === 'pendente' ? 1 : 0
        if (pri > (regPri[nk] || 0)) regPri[nk] = pri
      }
      if (data.length < ps) break
      from += ps
    }
  }
  const _PRI = { Registrado: 1, Pago: 2, Cancelado: 3 }
  const porNovo = {}
  for (const r of rows) {
    const retcat = statusPorGrupo[gkey(r)]
    const retpri = retcat ? (_PRI[retcat] || 0) : 0
    const nk = _normNum(r.NOSSO_NUMERO)
    const regp = nk ? (regPri[nk] || 0) : 0
    const fp = Math.max(retpri, regp)
    const novo = fp === 3 ? 'Cancelado' : fp === 2 ? 'Pago' : fp === 1 ? 'Registrado' : null
    const atual = r.STATUS == null ? null : String(r.STATUS)
    if (novo !== atual && r.hash_dedup) { const key = novo == null ? '__NULL__' : novo; (porNovo[key] = porNovo[key] || []).push(r.hash_dedup) }
  }
  let atualizados = 0
  for (const key of Object.keys(porNovo)) {
    const val = key === '__NULL__' ? null : key
    // chunk pequeno: hash_dedup é a linha inteira (~400 chars) e vai no filtro
    // in.(...) da URL — muitos de uma vez estouram o limite de tamanho (400 Bad Request).
    for (const c of _cnabChunk(porNovo[key], 15)) {
      const { error } = await supabase.from('RET_CONTACAPT').update({ STATUS: val }).in('hash_dedup', c)
      if (error) console.warn('[recomputarStatusRet] update', error.message)
      else atualizados += c.length
    }
  }
  return { atualizados }
}

// registros: [{ chave, nossoNumeroBD, nossoNumeroRaw, valorCents, vencISO }]
// retorna: [{ chave, nossoNumeroRaw, cic, numLanca }]
export const vincularRetornoOpeite = async (registros) => {
  const regs = registros || []
  const nossoCic = await resolverCicPorNosso(regs.map(r => r.nossoNumeroBD))
  const normTit = (t) => String(t || '').replace(/\D/g, '').replace(/^0+/, '')

  // Busca OPEITE pelos VENCIMENTOS presentes no lote (DT_VENCI e DT_VENCI_NOVO),
  // independente do sacado — assim conseguimos casar por CIC (preciso) e, quando
  // nao houver CIC, por valor+vencimento (fallback), preferindo o titulo igual.
  const vencs = [...new Set(regs.map(r => r.vencISO).filter(Boolean))]
  const opeiteRows = []
  const seenLanc = new Set()
  const fetchBy = async (col) => {
    for (const c of _cnabChunk(vencs, 100)) {
      let from = 0; const ps = 1000
      while (true) {
        const { data, error } = await supabase.from('OPEITE')
          .select('NUM_LANCAMENTO, NUM_TITULO, VR_FACE, DT_VENCI, DT_VENCI_NOVO, STATUS, COD_SACADO')
          .in(col, c).range(from, from + ps - 1)
        if (error) { console.warn('[vincularRetornoOpeite] OPEITE', col, error.message); break }
        if (!data || !data.length) break
        data.forEach(o => { const id = o.NUM_LANCAMENTO; if (!seenLanc.has(id)) { seenLanc.add(id); opeiteRows.push(o) } })
        if (data.length < ps) break
        from += ps
      }
    }
  }
  if (vencs.length) { await fetchBy('DT_VENCI'); await fetchBy('DT_VENCI_NOVO') }

  // CIC por COD_SACADO (para o caminho preciso)
  const cods = [...new Set(opeiteRows.map(o => o.COD_SACADO))]
  const cicPorCod = {}
  for (const c of _cnabChunk(cods, 300)) {
    const { data, error } = await supabase.from('SACADO').select('COD_SACADO, CIC').in('COD_SACADO', c)
    if (error) { console.warn('[vincularRetornoOpeite] SACADO:', error.message); continue }
    ;(data || []).forEach(sa => { const cic = _normNum(sa.CIC); if (cic) cicPorCod[sa.COD_SACADO] = cic })
  }

  // Indices — DC entra com MENOR prioridade (só usado quando não há outro STATUS)
  const byCic = {}    // cic|cents|venc -> { num, isDC }
  const byVenc = {}   // cents|venc -> [{ num, tit, isDC }]
  opeiteRows.forEach(o => {
    const st = String(o.STATUS || '').toUpperCase()
    const isDC = st === 'DC'
    const cents = Math.round((parseFloat(o.VR_FACE) || 0) * 100)
    const venc = String((st === 'PR' && o.DT_VENCI_NOVO) ? o.DT_VENCI_NOVO : (o.DT_VENCI || '')).slice(0, 10)
    if (!venc) return
    const kv = `${cents}|${venc}`
    ;(byVenc[kv] = byVenc[kv] || []).push({ num: o.NUM_LANCAMENTO, tit: normTit(o.NUM_TITULO), isDC })
    const cic = cicPorCod[o.COD_SACADO]
    if (cic) {
      const kc = `${cic}|${cents}|${venc}`
      // guarda o primeiro; se o guardado for DC e vier um não-DC, troca (prioriza não-DC)
      if (byCic[kc] == null || (byCic[kc].isDC && !isDC)) byCic[kc] = { num: o.NUM_LANCAMENTO, isDC }
    }
  })

  // Duplicidade no ARQUIVO DE RETORNO (lote importado): conta ocorrencias de
  // valor+venc e de valor+venc+titulo entre os registros que estao sem CIC.
  const semCicSet = new Set(regs.filter(r => !(nossoCic[_normNum(r.nossoNumeroBD)])).map(r => r.chave))
  const retVV = {}, retVVT = {}
  regs.forEach(r => {
    if (!semCicSet.has(r.chave)) return
    const kv = `${r.valorCents}|${r.vencISO}`
    retVV[kv] = (retVV[kv] || 0) + 1
    retVVT[`${kv}|${normTit(r.titulo)}`] = (retVVT[`${kv}|${normTit(r.titulo)}`] || 0) + 1
  })

  return regs.map(r => {
    const cic = nossoCic[_normNum(r.nossoNumeroBD)] || ''
    const kv = `${r.valorCents}|${r.vencISO}`
    let numLanca = null, metodo = null
    const porCicObj = cic ? byCic[`${cic}|${r.valorCents}|${r.vencISO}`] : null
    if (porCicObj != null) {
      // Caminho preciso: CIC + valor + venc
      numLanca = porCicObj.num; metodo = 'valor+venc+cic'
    } else {
      // Sem CIC: compara valor + vencimento — DC só quando não há outro STATUS
      const allC = byVenc[kv] || []
      const nonDC = allC.filter(c => !c.isDC)
      const cands = nonDC.length ? nonDC : allC
      const nOpVV = cands.length
      if (nOpVV === 1) {
        // um unico lancamento OPEITE p/ esse valor+venc -> grava.
        // Se o retorno repetir o valor+venc em varias ocorrencias, TODAS recebem o mesmo NUM_LANCA.
        numLanca = cands[0].num; metodo = 'valor+venc'
      } else if (nOpVV > 1) {
        // multiplos lancamentos OPEITE p/ esse valor+venc -> desempata por Nº Titulo
        const tit = normTit(r.titulo)
        const candsT = tit ? cands.filter(c => c.tit === tit) : []
        if (tit && candsT.length === 1) {
          numLanca = candsT[0].num; metodo = 'valor+venc+titulo'
        } else {
          // ambiguo no OPEITE -> NAO salva NUM_LANCA
          numLanca = null; metodo = null
        }
      }
    }
    return { chave: r.chave, nossoNumeroRaw: r.nossoNumeroRaw, cic, numLanca, metodo }
  })
}

// Grava em RET_CONTACAPT apenas NOSSO_NUMERO (071-082) + NUM_LANCA.
// Deduplica por hash NOSSO_NUMERO|NUM_LANCA (contra a tabela e dentro do lote).
export const gravarRetContacapt = async (linhas) => {
  const rows = (linhas || []).filter(Boolean)
  if (!rows.length) return { inseridos: 0, pulados: 0, error: null }
  // Dedup DENTRO do próprio lote (linhas idênticas no mesmo arquivo). A dedup
  // contra o que já está no banco é feita pelo próprio UPSERT abaixo — NÃO por um
  // GET .in() prévio: hash_dedup é a linha inteira do .ret (~400 chars) e um
  // in.(centenas dessas) estoura o tamanho da URL (400 Bad Request), o erro era
  // engolido e o app acabava reinserindo tudo (→ 409 duplicate key em cada linha).
  const seen = new Set(); const inserir = []
  for (const l of rows) {
    const h = l.hash_dedup
    if (h && seen.has(h)) continue
    if (h) seen.add(h)
    inserir.push(l)
  }
  let ins = 0, falhas = 0, primeiroErro = null
  for (const c of _cnabChunk(inserir, 500)) {
    // UPSERT ignoreDuplicates: o banco pula o que já existe (unique
    // ux_ret_contacapt_hash_dedup) via ON CONFLICT DO NOTHING; o .select() traz
    // só as linhas REALMENTE inseridas (as puladas não voltam).
    const { data, error } = await supabase
      .from('RET_CONTACAPT')
      .upsert(c, { onConflict: 'hash_dedup', ignoreDuplicates: true })
      .select('hash_dedup')
    if (!error) { ins += (data ? data.length : 0); continue }
    // erro que NÃO é duplicidade (ex.: dado inválido): tenta linha a linha p/ não
    // perder o lote inteiro por causa de um registro ruim.
    for (const row of c) {
      const { data: d1, error: e1 } = await supabase
        .from('RET_CONTACAPT')
        .upsert(row, { onConflict: 'hash_dedup', ignoreDuplicates: true })
        .select('hash_dedup')
      if (e1) { falhas++; if (!primeiroErro) primeiroErro = e1; console.warn('[gravarRetContacapt] falha NOSSO', row.NOSSO_NUMERO, ':', e1.message) }
      else ins += (d1 ? d1.length : 0)
    }
  }
  const pulados = rows.length - ins - falhas
  return { inseridos: ins, pulados: (pulados < 0 ? 0 : pulados), falhas, error: (ins === 0 && falhas > 0 ? primeiroErro : null) }
}

// Lê os registros já gravados em RET_CONTACAPT (mais recentes primeiro).
export const getRetContacapt = async () => {
  try {
    const ps = 1000; let from = 0; let all = []
    while (true) {
      const { data, error } = await supabase.from('RET_CONTACAPT')
        .select('RETORNO, ARQUIVO_KEY, CONTA_CEDENTE, NOSSO_NUMERO, NUM_TITULO, OCORRENCIA, DT_OCORRENCIA, MOTIVO, VENCIMENTO, VR_TITULO, NUM_LANCA, NOME_CORRENTISTA, CIC_CORRENTISTA, STATUS, created_at, hash_dedup')
        .order('created_at', { ascending: false, nullsFirst: false })
        .range(from, from + ps - 1)
      if (error) { console.warn('[getRetContacapt]', error.message); break }
      if (!data || !data.length) break
      all = all.concat(data)
      if (data.length < ps) break
      from += ps
    }
    return { data: all, error: null }
  } catch (err) {
    console.error('[getRetContacapt] Erro:', err)
    return { data: [], error: err }
  }
}

// Dados de RET_CONTACAPT usados nos filtros da pagina Boletos (Cedente / Ocorrencia / Dt. Ocorrencia).
// Retorna linhas enxutas ligadas ao boleto por NUM_LANCA (e NOSSO_NUMERO como apoio).
export const getRetContacaptFiltro = async () => {
  try {
    const ps = 1000; let from = 0; let all = []
    while (true) {
      const { data, error } = await supabase.from('RET_CONTACAPT')
        .select('NUM_LANCA, NOSSO_NUMERO, CONTA_CEDENTE, OCORRENCIA, DT_OCORRENCIA')
        .range(from, from + ps - 1)
      if (error) { console.warn('[getRetContacaptFiltro]', error.message); break }
      if (!data || !data.length) break
      all = all.concat(data)
      if (data.length < ps) break
      from += ps
    }
    return { data: all, error: null }
  } catch (err) {
    console.error('[getRetContacaptFiltro] Erro:', err)
    return { data: [], error: err }
  }
}

// Vincula NUM_LANCA aos registros de RET_CONTACAPT ainda SEM lançamento, casando
// primeiro por VALOR (VR_TITULO = OPEITE.VR_FACE) e, quando o valor tem mais de um
// lançamento, desempatando pelo Nº do Título normalizado (remove /, -, e demais
// caracteres, e zeros à esquerda). Encontrando correspondência única, grava o NUM_LANCA.
// Gera as variantes normalizadas de um Nº de Título para casar bases diferentes:
//  - "6078-01"  -> {"607801", "60781"}   (dígitos puros; e cada segmento sem zeros à esquerda)
//  - "607801"   -> {"607801"}   |   "60781" -> {"60781"}
// Descarta / - e demais caracteres; casa quando qualquer variante de um lado coincide com a do outro.
const _titKeys = (raw) => {
  const str = String(raw || '')
  const keys = new Set()
  const digits = str.replace(/\D/g, '')
  if (!digits) return keys
  keys.add(digits.replace(/^0+/, '') || digits)
  const segs = str.split(/\D+/).filter(Boolean)
  if (segs.length > 1) {
    const perSeg = segs.map(x => x.replace(/^0+/, '') || x).join('')
    keys.add(perSeg.replace(/^0+/, '') || perSeg)
  }
  return keys
}
const _keysIntersect = (a, b) => { for (const k of a) { if (b.has(k)) return true } return false }

export const vincularRetPorTituloValor = async () => {
  // 1) registros pendentes (sem NUM_LANCA)
  const pend = []
  { let from = 0; const ps = 1000
    while (true) {
      const { data, error } = await supabase.from('RET_CONTACAPT')
        .select('hash_dedup, VR_TITULO, NUM_TITULO')
        .is('NUM_LANCA', null)
        .range(from, from + ps - 1)
      if (error) { console.warn('[vincTitVal] pend:', error.message); break }
      if (!data || !data.length) break
      pend.push(...data)
      if (data.length < ps) break
      from += ps
    }
  }
  if (!pend.length) return { total: 0, atualizados: 0, semMatch: 0, falhas: 0, error: null }

  // 2) OPEITE filtrado pelos valores presentes -> indices por valor e por valor+titulo
  const valores = [...new Set(pend.map(r => Number(r.VR_TITULO) || 0).filter(v => v > 0))]
  const opList = {}    // cents -> [{ num, keys:Set }]  (para desempate por título)
  for (const c of _cnabChunk(valores, 200)) {
    let from = 0; const ps = 1000
    while (true) {
      const { data, error } = await supabase.from('OPEITE')
        .select('NUM_LANCAMENTO, NUM_TITULO, VR_FACE, STATUS')
        .in('VR_FACE', c).range(from, from + ps - 1)
      if (error) { console.warn('[vincTitVal] OPEITE:', error.message); break }
      if (!data || !data.length) break
      data.forEach(o => {
        const isDC = String(o.STATUS || '').toUpperCase() === 'DC'
        const cents = Math.round((parseFloat(o.VR_FACE) || 0) * 100)
        ;(opList[cents] = opList[cents] || []).push({ num: o.NUM_LANCAMENTO, keys: _titKeys(o.NUM_TITULO), isDC })
      })
      if (data.length < ps) break
      from += ps
    }
  }

  // 3) resolve cada pendente e grava
  let atualizados = 0, semMatch = 0, falhas = 0
  const gravar = []
  for (const r of pend) {
    const cents = Math.round((Number(r.VR_TITULO) || 0) * 100)
    let num = null
    // Exige DUAS coisas em comum: VALOR + Nº TÍTULO. Nunca casa só pelo valor.
    const pk = _titKeys(r.NUM_TITULO)
    const candsAll = (opList[cents] || []).filter(o => _keysIntersect(pk, o.keys))
    const candsND = candsAll.filter(o => !o.isDC)
    const cands = candsND.length ? candsND : candsAll   // DC só quando não há outro STATUS
    const distintos = [...new Set(cands.map(o => o.num))]
    if (distintos.length === 1) num = distintos[0]      // valor + título -> lançamento único
    if (num == null) { semMatch++; continue }
    gravar.push({ hash: r.hash_dedup, num })
  }
  // grava em paralelo (lotes de 20) — um UPDATE por vez deixava a rotina muito lenta
  for (const c of _cnabChunk(gravar, 20)) {
    const res = await Promise.all(c.map(g => supabase.from('RET_CONTACAPT')
      .update({ NUM_LANCA: String(g.num), link_metodo: 'titulo+valor', link_score: 60 })
      .eq('hash_dedup', g.hash)))
    res.forEach(({ error }) => { if (error) { falhas++; console.warn('[vincTitVal] update:', error.message) } else atualizados++ })
  }
  return { total: pend.length, atualizados, semMatch, falhas, error: null }
}

// Vincula NUM_LANCA aos registros SEM lançamento casando por VENCIMENTO + Nº TÍTULO.
// Exige as DUAS coisas em comum (vencimento e título); descarta / - e demais caracteres
// no título (variantes via _titKeys). OPEITE: usa DT_VENCI_NOVO quando STATUS='PR'; ignora 'DC'.
export const vincularRetPorVencTitulo = async () => {
  // 1) pendentes
  const pend = []
  { let from = 0; const ps = 1000
    while (true) {
      const { data, error } = await supabase.from('RET_CONTACAPT')
        .select('hash_dedup, VENCIMENTO, NUM_TITULO')
        .is('NUM_LANCA', null)
        .range(from, from + ps - 1)
      if (error) { console.warn('[vincVencTit] pend:', error.message); break }
      if (!data || !data.length) break
      pend.push(...data)
      if (data.length < ps) break
      from += ps
    }
  }
  const pendV = pend.filter(r => r.VENCIMENTO)
  if (!pendV.length) return { total: pend.length, atualizados: 0, semMatch: pend.length, falhas: 0, error: null }

  // 2) OPEITE pelos vencimentos presentes (DT_VENCI e DT_VENCI_NOVO) -> indice por vencISO
  const vencs = [...new Set(pendV.map(r => String(r.VENCIMENTO).slice(0, 10)))]
  const opList = {}    // vencISO -> [{ num, keys:Set }]
  const seen = new Set()
  const fetchBy = async (col) => {
    for (const c of _cnabChunk(vencs, 100)) {
      let from = 0; const ps = 1000
      while (true) {
        const { data, error } = await supabase.from('OPEITE')
          .select('NUM_LANCAMENTO, NUM_TITULO, DT_VENCI, DT_VENCI_NOVO, STATUS')
          .in(col, c).range(from, from + ps - 1)
        if (error) { console.warn('[vincVencTit] OPEITE', col, error.message); break }
        if (!data || !data.length) break
        data.forEach(o => {
          const key = `${o.NUM_LANCAMENTO}`
          if (seen.has(key)) return
          seen.add(key)
          const st = String(o.STATUS || '').toUpperCase()
          const venc = String((st === 'PR' && o.DT_VENCI_NOVO) ? o.DT_VENCI_NOVO : (o.DT_VENCI || '')).slice(0, 10)
          if (!venc) return
          ;(opList[venc] = opList[venc] || []).push({ num: o.NUM_LANCAMENTO, keys: _titKeys(o.NUM_TITULO), isDC: st === 'DC' })
        })
        if (data.length < ps) break
        from += ps
      }
    }
  }
  await fetchBy('DT_VENCI'); await fetchBy('DT_VENCI_NOVO')

  // 3) resolve e grava
  let atualizados = 0, semMatch = 0, falhas = 0
  const gravar = []
  for (const r of pendV) {
    const venc = String(r.VENCIMENTO).slice(0, 10)
    const pk = _titKeys(r.NUM_TITULO)
    const candsAll = (opList[venc] || []).filter(o => _keysIntersect(pk, o.keys))
    const candsND = candsAll.filter(o => !o.isDC)
    const cands = candsND.length ? candsND : candsAll   // DC só quando não há outro STATUS
    const distintos = [...new Set(cands.map(o => o.num))]
    if (distintos.length !== 1) { semMatch++; continue }   // exige venc + título -> único
    gravar.push({ hash: r.hash_dedup, num: distintos[0] })
  }
  for (const c of _cnabChunk(gravar, 20)) {
    const res = await Promise.all(c.map(g => supabase.from('RET_CONTACAPT')
      .update({ NUM_LANCA: String(g.num), link_metodo: 'venc+titulo', link_score: 70 })
      .eq('hash_dedup', g.hash)))
    res.forEach(({ error }) => { if (error) { falhas++; console.warn('[vincVencTit] update:', error.message) } else atualizados++ })
  }
  return { total: pend.length, atualizados, semMatch, falhas, error: null }
}

// Vincula NUM_LANCA aos registros de RET_CONTACAPT SEM lançamento aproveitando o
// Nº Lançamento já resolvido em capt_registrado (num_lanca), casando pelo nosso
// número normalizado (só dígitos, sem zeros à esquerda). Quando o mesmo nosso número
// aparece em capt_registrado com lançamentos diferentes, NÃO grava (ambíguo).
export const vincularRetPorCaptRegistrado = async () => {
  // 1) pendentes (sem NUM_LANCA)
  const pend = []
  { let from = 0; const ps = 1000
    while (true) {
      const { data, error } = await supabase.from('RET_CONTACAPT')
        .select('hash_dedup, NOSSO_NUMERO')
        .is('NUM_LANCA', null)
        .range(from, from + ps - 1)
      if (error) { console.warn('[vincCaptReg] pend:', error.message); return { total: 0, atualizados: 0, semMatch: 0, ambiguos: 0, falhas: 0, error } }
      if (!data || !data.length) break
      pend.push(...data)
      if (data.length < ps) break
      from += ps
    }
  }
  if (!pend.length) return { total: 0, atualizados: 0, semMatch: 0, ambiguos: 0, falhas: 0, error: null }

  // 2) capt_registrado com num_lanca -> nosso número normalizado -> lançamentos distintos
  const lancPorNosso = {}   // nosso -> Set(num_lanca)
  { let from = 0; const ps = 1000
    while (true) {
      const { data, error } = await supabase.from('capt_registrado')
        .select('identd_nosso_num, num_lanca')
        .not('num_lanca', 'is', null)
        .order('id')
        .range(from, from + ps - 1)
      if (error) { console.warn('[vincCaptReg] capt_registrado:', error.message); return { total: pend.length, atualizados: 0, semMatch: 0, ambiguos: 0, falhas: 0, error } }
      if (!data || !data.length) break
      data.forEach(c => { const k = _normNum(c.identd_nosso_num); if (k) (lancPorNosso[k] = lancPorNosso[k] || new Set()).add(c.num_lanca) })
      if (data.length < ps) break
      from += ps
    }
  }

  // 3) resolve cada pendente e grava (em paralelo, por hash_dedup)
  let atualizados = 0, semMatch = 0, ambiguos = 0, falhas = 0
  const gravar = []
  for (const r of pend) {
    const lancs = lancPorNosso[_normNum(r.NOSSO_NUMERO)]
    if (!lancs || !r.hash_dedup) { semMatch++; continue }
    if (lancs.size !== 1) { ambiguos++; continue }
    gravar.push({ hash: r.hash_dedup, num: [...lancs][0] })
  }
  for (const c of _cnabChunk(gravar, 20)) {
    const res = await Promise.all(c.map(g => supabase.from('RET_CONTACAPT')
      .update({ NUM_LANCA: String(g.num), link_metodo: 'capt_registrado', link_score: 90 })
      .eq('hash_dedup', g.hash)
      .is('NUM_LANCA', null)))
    res.forEach(({ error }) => { if (error) { falhas++; console.warn('[vincCaptReg] update:', error.message) } else atualizados++ })
  }
  return { total: pend.length, atualizados, semMatch, ambiguos, falhas, error: null }
}

// Realinha o NUM_LANCA dos registros de um mesmo boleto (NOSSO_NUMERO + CONTA_CEDENTE).
// Caso típico: a 1ª remessa do título foi rejeitada (ex.: 03/95 saldo insuficiente) e ficou
// vinculada ao lançamento A; o título foi refeito no E-Factor como lançamento B e A virou DC.
// As novas tentativas (03/97, 02 Entrada confirmada) e a liquidação (06) vêm com o MESMO nosso
// número, mas os registros antigos continuavam apontando para A (DC).
// Regra:
//  - registro cujo lançamento está DO, IN ou PR na OPEITE → PERMANECE como está;
//  - demais (DC, CO...) → passam para o lançamento ATIVO (DO/IN/PR) do mesmo boleto:
//      1º o num_lanca da Conta Capt (capt_registrado) para esse nosso número;
//      2º senão, o lançamento ativo do registro mais recente do próprio grupo.
//      3º senão, para lançamento DC, o título refeito na OPEITE (outra operação): mesmo
//         cedente, sacado, título, valor e vencimento, ativo, único e sem outro nosso número
//         vinculado. Nesse caso a Conta Capt também passa para o lançamento ativo.
//    Exige um único lançamento ativo candidato e o mesmo valor (VR_TITULO = VR_FACE).
const _LANC_ATIVO = new Set(['DO', 'IN', 'PR'])

// Título refeito: para cada lançamento DC, os lançamentos ATIVOS (DO/IN/PR) da OPEITE com
// mesmo cedente, sacado, título, valor e vencimento. Retorna { lancDC: [{ lanc, cents, st }] }.
const _refeitosAtivos = async (lancsDC) => {
  const chave = (o) => [o.COD_CEDENTE, o.COD_SACADO, String(o.NUM_TITULO || '').trim(),
    Math.round((parseFloat(o.VR_FACE) || 0) * 100), String(o.DT_VENCI || '').slice(0, 10)].join('|')
  const cols = 'NUM_LANCAMENTO, COD_CEDENTE, COD_SACADO, NUM_TITULO, VR_FACE, DT_VENCI, STATUS'
  const origem = []
  for (const c of _cnabChunk(lancsDC, 300)) {
    const { data, error } = await supabase.from('OPEITE').select(cols).in('NUM_LANCAMENTO', c)
    if (error) throw error
    origem.push(...(data || []))
  }
  const porChave = {}
  const titulos = [...new Set(origem.map(o => o.NUM_TITULO).filter(Boolean))]
  for (const c of _cnabChunk(titulos, 100)) {
    let from = 0; const ps = 1000
    while (true) {
      const { data, error } = await supabase.from('OPEITE').select(cols)
        .in('NUM_TITULO', c).in('STATUS', [..._LANC_ATIVO]).order('NUM_LANCAMENTO').range(from, from + ps - 1)
      if (error) throw error
      ;(data || []).forEach(o => {
        const k = chave(o)
        ;(porChave[k] = porChave[k] || []).push({
          lanc: String(o.NUM_LANCAMENTO), st: String(o.STATUS).trim().toUpperCase(),
          cents: Math.round((parseFloat(o.VR_FACE) || 0) * 100)
        })
      })
      if (!data || data.length < ps) break
      from += ps
    }
  }
  const out = {}
  origem.forEach(o => {
    if (!o.NUM_TITULO || !o.COD_SACADO || !o.DT_VENCI) return
    out[String(o.NUM_LANCAMENTO)] = porChave[chave(o)] || []
  })
  return out
}

export const realinharLancaPorNossoNumero = async () => {
  const vazio = { grupos: 0, atualizados: 0, ambiguos: 0, falhas: 0, error: null }
  // 1) registros com nosso número e lançamento
  const rows = []
  { let from = 0; const ps = 1000
    while (true) {
      const { data, error } = await supabase.from('RET_CONTACAPT')
        .select('hash_dedup, NOSSO_NUMERO, CONTA_CEDENTE, NUM_LANCA, VR_TITULO, DT_OCORRENCIA, created_at')
        .not('NUM_LANCA', 'is', null)
        .range(from, from + ps - 1)
      if (error) { console.warn('[realinharLanca] RET:', error.message); return { ...vazio, error } }
      if (!data || !data.length) break
      rows.push(...data)
      if (data.length < ps) break
      from += ps
    }
  }
  const lk = (v) => String(v == null ? '' : v).trim()
  const grupos = {}
  for (const r of rows) {
    const nn = _normNum(r.NOSSO_NUMERO); const ln = lk(r.NUM_LANCA)
    if (!nn || !ln || !r.hash_dedup) continue
    const k = nn + '|' + lk(r.CONTA_CEDENTE)
    ;(grupos[k] = grupos[k] || []).push(r)
  }

  // 2) capt_registrado: nosso número -> lançamentos (para o candidato preferencial)
  const captPorNosso = {}
  { let from = 0; const ps = 1000
    while (true) {
      const { data, error } = await supabase.from('capt_registrado')
        .select('identd_nosso_num, num_lanca')
        .not('num_lanca', 'is', null)
        .order('id')
        .range(from, from + ps - 1)
      if (error) { console.warn('[realinharLanca] capt_registrado:', error.message); return { ...vazio, error } }
      if (!data || !data.length) break
      data.forEach(c => { const k = _normNum(c.identd_nosso_num); if (k) (captPorNosso[k] = captPorNosso[k] || new Set()).add(lk(c.num_lanca)) })
      if (data.length < ps) break
      from += ps
    }
  }

  // 3) STATUS/valor na OPEITE de todos os lançamentos envolvidos
  const lancs = new Set()
  Object.values(grupos).forEach(g => g.forEach(r => lancs.add(lk(r.NUM_LANCA))))
  Object.values(captPorNosso).forEach(s => s.forEach(l => lancs.add(l)))
  const op = {}   // lanca -> { st, cents }
  for (const c of _cnabChunk([...lancs].filter(Boolean), 300)) {
    const { data, error } = await supabase.from('OPEITE').select('NUM_LANCAMENTO, STATUS, VR_FACE').in('NUM_LANCAMENTO', c)
    if (error) { console.warn('[realinharLanca] OPEITE:', error.message); return { ...vazio, error } }
    ;(data || []).forEach(o => { op[lk(o.NUM_LANCAMENTO)] = { st: String(o.STATUS || '').trim().toUpperCase(), cents: Math.round((parseFloat(o.VR_FACE) || 0) * 100) } })
  }
  const ativo = (l) => !!(op[l] && _LANC_ATIVO.has(op[l].st))

  // 3b) lançamentos DC: título refeito em outra operação (só os que ainda estão nos retornos)
  let refeitos = {}
  try {
    const dcs = [...new Set(rows.map(r => lk(r.NUM_LANCA)))].filter(l => op[l] && op[l].st === 'DC')
    if (dcs.length) refeitos = await _refeitosAtivos(dcs)
  } catch (e) {
    console.warn('[realinharLanca] refeitos:', e.message)
    return { ...vazio, error: e }
  }
  // nosso(s) número(s) que já usam cada lançamento (RET + Conta Capt)
  const nossosPorLanc = {}
  const usa = (l, nn) => { if (l && nn) (nossosPorLanc[l] = nossosPorLanc[l] || new Set()).add(nn) }
  rows.forEach(r => usa(lk(r.NUM_LANCA), _normNum(r.NOSSO_NUMERO)))
  Object.keys(captPorNosso).forEach(nn => captPorNosso[nn].forEach(l => usa(l, nn)))

  // 4) resolve cada grupo
  let ambiguos = 0, nGrupos = 0
  const gravar = []
  const captTrocas = new Map()
  for (const k of Object.keys(grupos)) {
    const g = grupos[k]
    // só mexe em registros com lançamento CONHECIDO na OPEITE e fora de DO/IN/PR
    const alvos = g.filter(r => { const l = lk(r.NUM_LANCA); return op[l] && !ativo(l) })
    if (!alvos.length) continue
    const nn = k.split('|')[0]
    let destino = null
    const captAtivos = [...(captPorNosso[nn] || [])].filter(ativo)
    if (captAtivos.length === 1) destino = captAtivos[0]
    else if (captAtivos.length > 1) { ambiguos++; continue }
    else {
      const ativosGrupo = [...new Set(g.map(r => lk(r.NUM_LANCA)).filter(ativo))]
      if (ativosGrupo.length > 1) { ambiguos++; continue }
      if (ativosGrupo.length === 1) destino = ativosGrupo[0]
    }
    let alvosGrupo = alvos
    let viaRefeito = false
    if (!destino) {
      alvosGrupo = alvos.filter(r => op[lk(r.NUM_LANCA)].st === 'DC')
      const cands = new Map()
      alvosGrupo.forEach(r => (refeitos[lk(r.NUM_LANCA)] || []).forEach(c => cands.set(c.lanc, c)))
      // já ligado a outro nosso número: o refeito tem boleto próprio
      const livres = [...cands.values()].filter(c => [...(nossosPorLanc[c.lanc] || [])].every(x => x === nn))
      if (livres.length > 1) { ambiguos++; continue }
      if (livres.length === 1) {
        destino = livres[0].lanc
        op[destino] = op[destino] || { st: livres[0].st, cents: livres[0].cents }
        viaRefeito = true
      }
    }
    if (!destino) continue
    let mudou = false
    for (const r of alvosGrupo) {
      const atual = lk(r.NUM_LANCA)
      if (atual === destino) continue
      const cents = Math.round((Number(r.VR_TITULO) || 0) * 100)
      if (cents && op[destino].cents && cents !== op[destino].cents) continue   // valor diferente: não é o mesmo boleto
      gravar.push({ hash: r.hash_dedup, de: atual, para: destino })
      mudou = true
      if (viaRefeito) {
        usa(destino, nn)   // reserva: outro nosso número não pega o mesmo lançamento
        if ((captPorNosso[nn] || new Set()).has(atual)) captTrocas.set(atual + '|' + destino, { nn, de: atual, para: destino })
      }
    }
    if (mudou) nGrupos++
  }

  let atualizados = 0, falhas = 0
  for (const c of _cnabChunk(gravar, 20)) {
    const res = await Promise.all(c.map(x => supabase.from('RET_CONTACAPT')
      .update({ NUM_LANCA: x.para, link_metodo: 'realinhado_nosso_numero', link_score: 95 })
      .eq('hash_dedup', x.hash)
      .eq('NUM_LANCA', x.de)))
    res.forEach(({ error }) => { if (error) { falhas++; console.warn('[realinharLanca] update:', error.message) } else atualizados++ })
  }
  // Conta Capt: o mesmo boleto passa para o lançamento refeito (os próximos .ret já herdam o certo)
  for (const t of captTrocas.values()) {
    const { data, error } = await supabase.from('capt_registrado').select('id, identd_nosso_num').eq('num_lanca', Number(t.de))
    const ids = (data || []).filter(c => _normNum(c.identd_nosso_num) === t.nn).map(c => c.id)
    const upd = error || !ids.length ? { error } : await supabase.from('capt_registrado').update({ num_lanca: Number(t.para) }).in('id', ids)
    if (upd.error) { falhas++; console.warn('[realinharLanca] capt_registrado:', upd.error.message) }
  }
  if (gravar.length) console.log('[realinharLanca]', gravar.map(x => `${x.de}->${x.para}`).join(', '))
  return { grupos: nGrupos, atualizados, ambiguos, falhas, error: null }
}

// Ajusta RET_CONTACAPT.TROCA_CEDENTE conforme capt_registrado.status, casando pelo nosso
// número normalizado: 'ativo' -> 'true'; 'devolvido' -> 'false'. Só mexe nos registros cujo
// nosso número existe em capt_registrado; se o mesmo nosso número tiver os dois status, NÃO altera.
export const syncTrocaCedentePorCaptRegistrado = async () => {
  const vazio = { total: 0, marcados: 0, desmarcados: 0, conflitos: 0, falhas: 0 }
  // 1) capt_registrado: nosso número normalizado -> status distintos
  const statusPorNosso = {}   // nosso -> Set('ativo' | 'devolvido')
  { let from = 0; const ps = 1000
    while (true) {
      const { data, error } = await supabase.from('capt_registrado')
        .select('identd_nosso_num, status')
        .order('id')
        .range(from, from + ps - 1)
      if (error) { console.warn('[syncTrocaCedente] capt_registrado:', error.message); return { ...vazio, error } }
      if (!data || !data.length) break
      data.forEach(c => {
        const k = _normNum(c.identd_nosso_num)
        const st = String(c.status || '').trim().toLowerCase()
        if (k && (st === 'ativo' || st === 'devolvido')) (statusPorNosso[k] = statusPorNosso[k] || new Set()).add(st)
      })
      if (data.length < ps) break
      from += ps
    }
  }

  // 2) RET_CONTACAPT: todos os registros (para marcar e também desmarcar)
  const rets = []
  { let from = 0; const ps = 1000
    while (true) {
      const { data, error } = await supabase.from('RET_CONTACAPT')
        .select('hash_dedup, NOSSO_NUMERO, TROCA_CEDENTE')
        .order('hash_dedup')
        .range(from, from + ps - 1)
      if (error) { console.warn('[syncTrocaCedente] RET_CONTACAPT:', error.message); return { ...vazio, error } }
      if (!data || !data.length) break
      rets.push(...data)
      if (data.length < ps) break
      from += ps
    }
  }

  // 3) resolve e grava só o que muda (em paralelo, por hash_dedup)
  let marcados = 0, desmarcados = 0, conflitos = 0, falhas = 0
  const gravar = []
  for (const r of rets) {
    const sts = statusPorNosso[_normNum(r.NOSSO_NUMERO)]
    if (!sts || !r.hash_dedup) continue
    if (sts.size !== 1) { conflitos++; continue }
    const alvo = sts.has('ativo') ? 'true' : 'false'
    if (String(r.TROCA_CEDENTE ?? '').trim().toLowerCase() === alvo) continue
    gravar.push({ hash: r.hash_dedup, alvo })
  }
  for (const c of _cnabChunk(gravar, 20)) {
    const res = await Promise.all(c.map(g => supabase.from('RET_CONTACAPT')
      .update({ TROCA_CEDENTE: g.alvo })
      .eq('hash_dedup', g.hash)))
    res.forEach(({ error }, i) => {
      if (error) { falhas++; console.warn('[syncTrocaCedente] update:', error.message) }
      else if (c[i].alvo === 'true') marcados++
      else desmarcados++
    })
  }
  return { total: rets.length, marcados, desmarcados, conflitos, falhas, error: null }
}
