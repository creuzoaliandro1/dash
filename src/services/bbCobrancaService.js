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
