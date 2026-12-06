// Banco do Brasil — API Cobranças v2, via Edge Function bb-registrar-boleto
// (as credenciais do BB ficam só no servidor).
import { supabase } from '../lib/supabase'

const LOTE = 20 // boletos por chamada da Edge Function (máximo aceito: 50)

// Registra no BB os boletos de capt_boletos informados.
// Retorna { ambiente, resultados: [{ boletoId, ok, jaRegistrado?, nossoNumero?, linhaDigitavel?, erro? }] }
export const registrarBoletosBB = async (boletoIds, onProgress) => {
  const ids = [...new Set((boletoIds || []).map(String).filter(Boolean))]
  const resultados = []
  let ambiente = null
  for (let i = 0; i < ids.length; i += LOTE) {
    const lote = ids.slice(i, i + LOTE)
    const { data, error } = await supabase.functions.invoke('bb-registrar-boleto', { body: { boletoIds: lote } })
    if (error || !data?.ok) {
      // Erro geral (credenciais, token, função não publicada): marca o lote inteiro.
      let msg = data?.error || error?.message || 'Falha ao chamar o Banco do Brasil'
      try {
        const ctx = error?.context
        if (ctx && typeof ctx.json === 'function') msg = (await ctx.json())?.error || msg
      } catch (_e) { /* mantém msg */ }
      lote.forEach((id) => resultados.push({ boletoId: id, ok: false, erro: msg }))
    } else {
      ambiente = data.ambiente
      resultados.push(...(data.resultados || []))
    }
    onProgress?.(Math.min(i + LOTE, ids.length), ids.length)
  }
  return { ambiente, resultados }
}

// Lista os boletos do convênio direto no Banco do Brasil (GET /boletos), com o estado atual.
// filtros: { situacao: 'todos' | 'A' | 'B', vencimentoInicio, vencimentoFim, registroInicio, registroFim }
// Retorna { ambiente, agencia, conta, total, truncado, boletos: [...] }
export const listarBoletosBB = async (filtros = {}) => {
  const { data, error } = await supabase.functions.invoke('bb-registrar-boleto', { body: { acao: 'listar', ...filtros } })
  if (error || !data?.ok) {
    let msg = data?.error || error?.message || 'Falha ao consultar o Banco do Brasil'
    try {
      const ctx = error?.context
      if (ctx && typeof ctx.json === 'function') msg = (await ctx.json())?.error || msg
    } catch (_e) { /* mantém msg */ }
    throw new Error(msg)
  }
  return data
}

// ------------------------------------------------------------ solicitações de registro
// Chama uma ação da Edge Function e devolve data (lança Error com a mensagem do servidor).
const chamar = async (body) => {
  const { data, error } = await supabase.functions.invoke('bb-registrar-boleto', { body })
  if (error || !data?.ok) {
    let msg = data?.error || error?.message || 'Falha ao chamar o Banco do Brasil'
    try {
      const ctx = error?.context
      if (ctx && typeof ctx.json === 'function') msg = (await ctx.json())?.error || msg
    } catch (_e) { /* mantém msg */ }
    throw new Error(msg)
  }
  return data
}

// Usuário pede o registro: o título fica amarelo (solicitado) até um Master confirmar.
// Retorna { ambiente, resultados: [{ boletoId, ok, solicitado?, jaSolicitado?, jaRegistrado?, erro? }] }
export const solicitarRegistroBB = async (boletoIds) => {
  const ids = [...new Set((boletoIds || []).map(String).filter(Boolean))]
  const resultados = []
  let ambiente = null
  for (let i = 0; i < ids.length; i += LOTE) {
    const lote = ids.slice(i, i + LOTE)
    try {
      const data = await chamar({ acao: 'solicitar', boletoIds: lote })
      ambiente = data.ambiente
      resultados.push(...(data.resultados || []))
    } catch (e) {
      lote.forEach((id) => resultados.push({ boletoId: id, ok: false, erro: e.message }))
    }
  }
  return { ambiente, resultados }
}

// Master: solicitações pendentes (com o que falta para registrar, faltando[]) e
// prorrogações na OPEITE de títulos já registrados (vencimento a alterar no BB).
export const listarPendentesBB = async () => {
  const data = await chamar({ acao: 'pendentes' })
  return { pendentes: data.pendentes || [], prorrogacoes: data.prorrogacoes || [] }
}

// Master: altera no BB o vencimento dos títulos prorrogados na OPEITE.
// Retorna { ambiente, resultados: [{ id, ok, de?, para?, erro? }] }
export const prorrogarBB = async (ids) => {
  const resultados = []
  let ambiente = null
  for (let i = 0; i < ids.length; i += LOTE) {
    const lote = ids.slice(i, i + LOTE)
    try {
      const data = await chamar({ acao: 'prorrogar', ids: lote })
      ambiente = data.ambiente
      resultados.push(...(data.resultados || []))
    } catch (e) {
      lote.forEach((id) => resultados.push({ id, ok: false, erro: e.message }))
    }
  }
  return { ambiente, resultados }
}

// Master: altera um campo da requisição ("pagador.nome", "valorOriginal"...).
// Retorna { linha, avisos }.
export const editarPendenteBB = async (id, campo, valor) => {
  const data = await chamar({ acao: 'editar', id, campo, valor })
  return { linha: data.linha, avisos: data.avisos || [] }
}

export const excluirPendentesBB = async (ids) => chamar({ acao: 'excluir', ids })

// Master: registra no BB as solicitações. Retorna { ambiente, resultados: [{ id, ok, erro? }] }
export const confirmarPendentesBB = async (ids) => {
  const resultados = []
  let ambiente = null
  for (let i = 0; i < ids.length; i += LOTE) {
    const lote = ids.slice(i, i + LOTE)
    try {
      const data = await chamar({ acao: 'confirmar', ids: lote })
      ambiente = data.ambiente
      resultados.push(...(data.resultados || []))
    } catch (e) {
      lote.forEach((id) => resultados.push({ id, ok: false, erro: e.message }))
    }
  }
  return { ambiente, resultados }
}

// Pendências do alerta do cabeçalho (Master): { solicitados, prorrogacoes, total }.
export const contarPendentesBB = async () => {
  const data = await chamar({ acao: 'contar' })
  const solicitados = data.solicitados || 0, prorrogacoes = data.prorrogacoes || 0
  return { solicitados, prorrogacoes, total: solicitados + prorrogacoes }
}

// Avisa (callback) quando capt_boletos_bb muda — solicitação criada, editada,
// confirmada ou excluída. Devolve a função que cancela a assinatura.
export const assinarMudancasBB = (callback) => {
  const canal = supabase
    .channel(`capt_boletos_bb_${Math.random().toString(36).slice(2)}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'capt_boletos_bb' }, (p) => callback(p))
    .subscribe()
  return () => { supabase.removeChannel(canal) }
}
