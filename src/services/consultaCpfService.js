import { supabase } from '../lib/supabase'

async function chamar(body) {
  const { data, error } = await supabase.functions.invoke('serpro-consulta-cpf', { body })
  if (!error) return data || { ok: false, error: 'Resposta vazia do servidor.' }
  const status = error.context?.status
  // Função não publicada / sem permissão: não adianta tentar as demais linhas
  if (status === 404) return { ok: false, fatal: true, error: 'A função serpro-consulta-cpf não está publicada no Supabase.' }
  if (status === 401 || status === 403) return { ok: false, fatal: true, error: error.body?.error || 'Sem permissão para consultar CPF. Entre novamente no sistema.' }
  return { ok: false, error: error.message || 'Falha de comunicação com o servidor.' }
}

/** Confere credenciais/contrato sem gerar cobrança (a função envia um CPF inválido de propósito). */
export const testarAcessoSerpro = () => chamar({ acao: 'testar' })

/**
 * Consulta as chaves "cpf|nascimento" com concorrência limitada.
 * sinal.cancelado interrompe as próximas (as que já saíram terminam, pois podem
 * já ter sido cobradas). Erro fatal (contrato/credencial) interrompe todas.
 * @returns {Promise<string|null>} mensagem do erro fatal, se houve
 */
export async function consultarLote(chaves, { concorrencia = 3, ignorarCache = false, sinal, onResultado }) {
  let proxima = 0
  let fatal = null
  const operario = async () => {
    while (proxima < chaves.length && !sinal.cancelado && !fatal) {
      const chave = chaves[proxima++]
      const [cpf, nascimento] = chave.split('|')
      let res
      try {
        res = await chamar({ cpf, nascimento, ignorarCache })
      } catch (e) {
        res = { ok: false, error: e?.message || String(e) }
      }
      if (res.fatal) fatal = res.error
      onResultado(chave, res)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concorrencia, chaves.length) }, operario))
  return fatal
}
