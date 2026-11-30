import { supabase } from '../lib/supabase'

async function chamar(body) {
  const { data, error } = await supabase.functions.invoke('dabra-consulta-cpf', { body })
  if (!error) return data || { ok: false, error: 'Resposta vazia do servidor.' }
  const status = error.context?.status
  // Função não publicada / sem permissão: não adianta tentar as demais linhas
  if (status === 404) return { ok: false, fatal: true, error: 'A função dabra-consulta-cpf não está publicada no Supabase.' }
  if (status === 401 || status === 403) return { ok: false, fatal: true, error: error.body?.error || 'Sem permissão para consultar CPF. Entre novamente no sistema.' }
  return { ok: false, error: error.message || 'Falha de comunicação com o servidor.' }
}

/**
 * Consulta os CPFs com concorrência limitada.
 * sinal.cancelado interrompe as próximas (as que já saíram terminam, pois podem
 * já ter sido cobradas). Erro fatal (chave/saldo/conta) interrompe todas.
 * @returns {Promise<string|null>} mensagem do erro fatal, se houve
 */
export async function consultarLote(cpfs, { concorrencia = 3, ignorarCache = false, sinal, onResultado }) {
  let proxima = 0
  let fatal = null
  const operario = async () => {
    while (proxima < cpfs.length && !sinal.cancelado && !fatal) {
      const cpf = cpfs[proxima++]
      let res
      try {
        res = await chamar({ cpf, ignorarCache })
      } catch (e) {
        res = { ok: false, error: e?.message || String(e) }
      }
      if (res.fatal) fatal = res.error
      onResultado(cpf, res)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concorrencia, cpfs.length) }, operario))
  return fatal
}
