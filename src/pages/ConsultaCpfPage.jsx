import { useState, useEffect, useMemo, useRef } from 'react'
import { testarAcessoSerpro, consultarLote } from '../services/consultaCpfService'
import {
  normalizarCpf, normalizarNascimento, fmtCpf,
  lerPlanilha, sugerirCabecalho, analisarColunas, montarLinhas,
  linhaResultado, colunasResultado, filtrarLinhas,
  exportarConsultaExcel, exportarConsultaPdf,
} from '../utils/consultaCpf'

const inputCls = 'px-3 py-2 bg-[#111111] border border-[#2a2a2a] rounded text-white text-xs focus:border-white outline-none transition w-full'
const labelCls = 'text-xs font-semibold text-[#a3a3a3] uppercase tracking-wider'
const cardCls = 'bg-[#0a0a0a] border border-[#1f1f1f] rounded-lg'
const btnCls = 'px-4 py-2 bg-white text-black text-sm font-medium rounded hover:opacity-90 transition disabled:opacity-50'
const btnSecCls = 'px-4 py-2 bg-[#1a1a1a] border border-[#2a2a2a] text-white text-sm font-medium rounded hover:bg-[#222] transition disabled:opacity-50'

const COR_TIPO = { ok: 'text-green-400', erro: 'text-red-400', invalido: 'text-yellow-400', pendente: 'text-[#888]' }
const PAGINA = 300

// Resposta que não muda repetindo a consulta (encontrado, ou recusa definitiva; 404 é cobrada)
const definitiva = (r) => !!r && (r.ok || [400, 404, 422, 451].includes(r.status))

const plural = (n, um, varios) => `${n} ${n === 1 ? um : varios}`

export default function ConsultaCpfPage() {
  const [arquivo, setArquivo] = useState('')
  const [abas, setAbas] = useState([])
  const [abaIdx, setAbaIdx] = useState(0)
  const [cabecalho, setCabecalho] = useState(-1)
  const [colCpf, setColCpf] = useState('')
  const [colNasc, setColNasc] = useState('')
  const [erro, setErro] = useState('')
  const [aviso, setAviso] = useState('')
  const [testando, setTestando] = useState(false)

  // "cpf|nasc" -> resposta. Vale para planilhas e consultas individuais e não é
  // apagado ao trocar de planilha: o que já foi pago não é consultado de novo.
  const [resultados, setResultados] = useState(new Map())
  const [individuais, setIndividuais] = useState([]) // linhas das consultas individuais
  const [cpfInd, setCpfInd] = useState('')
  const [nascInd, setNascInd] = useState('')
  const [repetir, setRepetir] = useState(null) // chave já consultada, se o usuário quiser pagar de novo
  const [iniciado, setIniciado] = useState(false)
  const [confirmar, setConfirmar] = useState(null) // chaves aguardando confirmação
  const [ignorarCache, setIgnorarCache] = useState(false)
  const [progresso, setProgresso] = useState(null) // { feitas, total }
  const [cancelando, setCancelando] = useState(false)

  const [busca, setBusca] = useState('')
  const [sel, setSel] = useState(new Set())
  const [limite, setLimite] = useState(PAGINA)

  const inputRef = useRef(null)
  const sinalRef = useRef({ cancelado: false })
  const consultando = progresso !== null

  // Sair da página interrompe as consultas que ainda não saíram
  useEffect(() => () => { sinalRef.current.cancelado = true }, [])
  useEffect(() => { setLimite(PAGINA) }, [busca])

  const aba = abas[abaIdx]
  const analise = useMemo(() => (aba ? analisarColunas(aba, cabecalho) : null), [aba, cabecalho])
  const dados = useMemo(
    () => (aba && colCpf !== '' ? montarLinhas(aba, cabecalho, colCpf, colNasc) : null),
    [aba, cabecalho, colCpf, colNasc]
  )

  const rows = useMemo(
    () => [...individuais, ...(dados && iniciado ? dados.linhas : [])].map((r) => linhaResultado(r, r.chave ? resultados.get(r.chave) : null)),
    [individuais, dados, iniciado, resultados]
  )
  const cols = useMemo(() => colunasResultado(rows), [rows])
  const filtradas = useMemo(() => filtrarLinhas(rows, cols, busca), [rows, cols, busca])
  const selecionadas = useMemo(() => rows.filter((r) => sel.has(r.id)), [rows, sel])
  const selFiltradas = useMemo(() => filtradas.filter((r) => sel.has(r.id)).length, [filtradas, sel])
  const foraDoFiltro = selecionadas.length - selFiltradas

  const pendentes = useMemo(() => (dados ? dados.chaves.filter((k) => !resultados.has(k)) : []), [dados, resultados])
  const comFalha = useMemo(
    () => (dados ? dados.chaves.filter((k) => resultados.has(k) && !definitiva(resultados.get(k))) : []),
    [dados, resultados]
  )
  const contagem = useMemo(() => {
    const c = { ok: 0, erro: 0, invalido: 0, pendente: 0 }
    for (const r of rows) c[r.tipo]++
    return c
  }, [rows])

  const limparResultado = () => {
    setIniciado(false); setBusca(''); setAviso(''); setErro(''); setRepetir(null)
    setSel((prev) => new Set([...prev].filter((id) => typeof id === 'string'))) // mantém as individuais
  }

  const prepararAba = (a, cab) => {
    const { colCpf: c, colNasc: n } = analisarColunas(a, cab)
    setCabecalho(cab); setColCpf(c); setColNasc(n)
    limparResultado()
  }

  const selecionarArquivo = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      const lidas = await lerPlanilha(file)
      setAbas(lidas); setAbaIdx(0); setArquivo(file.name)
      prepararAba(lidas[0], sugerirCabecalho(lidas[0]))
    } catch (err) {
      setAbas([]); setArquivo('')
      limparResultado()
      setErro(err?.message || 'Não foi possível ler a planilha.')
    }
  }

  const trocarColuna = (setter, outra) => (e) => {
    const v = e.target.value === '' ? '' : Number(e.target.value)
    if (v !== '' && v === outra) { setErro('A coluna do CPF e a da data de nascimento não podem ser a mesma.'); return }
    limparResultado()
    setter(v)
  }

  const testar = async () => {
    setTestando(true); setErro(''); setAviso('')
    try {
      const r = await testarAcessoSerpro()
      if (r.ok) setAviso(`Acesso à API Consulta CPF confirmado${r.demo ? ' (ambiente de demonstração)' : ''}.`)
      else setErro(r.error)
    } catch (err) {
      setErro(err?.message || String(err))
    } finally {
      setTestando(false)
    }
  }

  const executar = async (chaves, pagarDeNovo) => {
    setConfirmar(null); setErro(''); setAviso(''); setRepetir(null); setCancelando(false)
    const sinal = { cancelado: false }
    sinalRef.current = sinal
    setProgresso({ feitas: 0, total: chaves.length })
    let feitas = 0
    let ultima = null
    const fatal = await consultarLote(chaves, {
      ignorarCache: pagarDeNovo,
      sinal,
      onResultado: (chave, res) => {
        feitas++
        ultima = res
        // Novo Map a cada resposta: a tabela acompanha o andamento. Falha temporária
        // não apaga uma resposta já obtida (e paga).
        setResultados((prev) => (definitiva(prev.get(chave)) && !definitiva(res) ? prev : new Map(prev).set(chave, res)))
        setProgresso({ feitas, total: chaves.length })
      },
    })
    setProgresso(null); setCancelando(false)
    if (fatal) setErro(`Consulta interrompida: ${fatal}`)
    else if (sinal.cancelado) setAviso(`Consulta cancelada: ${feitas} de ${chaves.length} consultas feitas.`)
    else setAviso(`Consulta concluída: ${plural(feitas, 'consulta', 'consultas')}.`)
    return { fatal, ultima }
  }

  // ---- consulta individual
  const cpfNorm = normalizarCpf(cpfInd)
  const nascNorm = normalizarNascimento(nascInd)

  const executarIndividual = async (chave, pagarDeNovo) => {
    const { fatal, ultima } = await executar([chave], pagarDeNovo)
    if (fatal) return
    if (ultima?.ok || definitiva(ultima)) {
      setAviso(ultima.cache ? 'CPF já consultado antes: resultado salvo, sem nova cobrança.' : 'Consulta concluída.')
      if (ultima.cache) setRepetir(chave)
      setCpfInd(''); setNascInd('')
    } else {
      setAviso('')
      setErro(ultima?.error || 'Falha na consulta.')
    }
  }

  const consultarIndividual = (e) => {
    e.preventDefault()
    setErro(''); setAviso(''); setRepetir(null)
    if (cpfNorm.erro) { setErro(cpfNorm.vazio ? 'Informe o CPF.' : cpfNorm.erro); return }
    if (nascNorm.erro) { setErro(nascNorm.vazio ? 'Informe a data de nascimento (exigida pelo Serpro).' : `${nascNorm.erro}: use dd/mm/aaaa.`); return }
    const chave = `${cpfNorm.cpf}|${nascNorm.nasc}`
    const id = `ind:${chave}`
    setBusca('')
    // A mais recente fica no topo; a mesma consulta não vira outra linha
    setIndividuais((prev) => [
      { id, linha: 'Individual', original: cpfInd.trim(), cpf: cpfNorm.cpf, nasc: nascNorm.nasc, erro: null, chave, duplicado: false },
      ...prev.filter((r) => r.id !== id),
    ])
    if (definitiva(resultados.get(chave))) {
      setAviso('CPF já consultado nesta tela: resultado na tabela, sem nova cobrança.')
      setRepetir(chave)
      setCpfInd(''); setNascInd('')
      return
    }
    executarIndividual(chave, false)
  }

  // Pagar de novo é escolha de cada execução, nunca herdada da anterior
  const pedirConfirmacao = (chaves) => { setIgnorarCache(false); setConfirmar(chaves) }
  const cancelar = () => { sinalRef.current.cancelado = true; setCancelando(true) }

  const toggleUm = (id) => setSel((prev) => {
    const s = new Set(prev)
    if (!s.delete(id)) s.add(id)
    return s
  })
  const todosSel = filtradas.length > 0 && selFiltradas === filtradas.length
  const toggleTodos = () => setSel((prev) => {
    const s = new Set(prev)
    filtradas.forEach((r) => (todosSel ? s.delete(r.id) : s.add(r.id)))
    return s
  })

  const exportar = (fn, ext) => {
    try {
      fn(selecionadas, cols, `consulta_cpf_${new Date().toLocaleDateString('sv-SE')}.${ext}`)
    } catch (err) {
      setErro(`Não foi possível gerar o arquivo: ${err?.message || err}`)
    }
  }

  const opcoes = analise?.colunas.map((c) => (
    <option key={c.idx} value={c.idx}>
      {c.letra}{c.titulo ? ` — ${c.titulo}` : ''}{c.amostra.length ? ` (ex.: ${c.amostra[0].slice(0, 30)})` : ' (vazia)'}
    </option>
  ))
  const infoCpf = analise?.colunas.find((c) => c.idx === colCpf)
  const infoNasc = analise?.colunas.find((c) => c.idx === colNasc)

  return (
    <div className="flex flex-col gap-4 flex-1 min-h-0">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Consulta CPF</h1>
          <p className="text-sm text-[#666666] mt-1">Situação cadastral na Receita Federal via Serpro — a API exige CPF e data de nascimento</p>
        </div>
        <button onClick={testar} disabled={testando || consultando} className={btnSecCls} title="Confere a credencial e o contrato da API no Serpro, sem cobrança">
          {testando ? 'Testando...' : 'Testar acesso'}
        </button>
      </div>

      {/* Consulta individual */}
      <form onSubmit={consultarIndividual} className={`${cardCls} p-5 flex flex-wrap items-end gap-4 flex-shrink-0`}>
        <label className="flex flex-col gap-1.5 w-52">
          <span className={labelCls}>CPF</span>
          <input value={cpfInd} onChange={(e) => setCpfInd(e.target.value)} disabled={consultando} autoComplete="off" placeholder="Com ou sem pontuação" className={inputCls} />
        </label>
        <label className="flex flex-col gap-1.5 w-44">
          <span className={labelCls}>Nascimento</span>
          <input value={nascInd} onChange={(e) => setNascInd(e.target.value)} disabled={consultando} autoComplete="off" placeholder="dd/mm/aaaa" className={inputCls} />
        </label>
        <button type="submit" disabled={consultando || cpfInd.trim() === '' || nascInd.trim() === ''} className={btnCls}>{consultando ? 'Consultando...' : 'Consultar'}</button>
        <span className="text-[11px] text-[#888] pb-2.5">
          {cpfInd.trim() && cpfNorm.erro && cpfInd.replace(/D/g, '').length >= 11
            ? <span className="text-yellow-400">{cpfNorm.erro}</span>
            : !cpfNorm.erro ? `${fmtCpf(cpfNorm.cpf)} — CPF válido. Consulta paga.` : 'Consulta individual. Cada consulta nova é paga; CPF já consultado não é cobrado de novo.'}
        </span>
      </form>

      {/* Importação */}
      <div className={`${cardCls} p-5 flex flex-col gap-4 flex-shrink-0`}>
        <div className="flex flex-wrap items-center gap-3">
          <input ref={inputRef} type="file" accept=".xlsx,.xls,.xlsm" onChange={selecionarArquivo} className="hidden" />
          <button onClick={() => inputRef.current?.click()} disabled={consultando} className={abas.length ? btnSecCls : btnCls}>
            {abas.length ? 'Trocar planilha' : 'Importar Excel'}
          </button>
          <span className="text-xs text-[#a3a3a3]">{arquivo || 'Planilha .xlsx ou .xls com uma coluna de CPF e uma de data de nascimento'}</span>
        </div>

        {aba && (
          <>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <label className="flex flex-col gap-1.5">
                <span className={labelCls}>Aba</span>
                <select
                  value={abaIdx}
                  disabled={consultando}
                  onChange={(e) => { const i = Number(e.target.value); setAbaIdx(i); prepararAba(abas[i], sugerirCabecalho(abas[i])) }}
                  className={inputCls}
                >
                  {abas.map((a, i) => <option key={a.nome} value={i}>{a.nome}</option>)}
                </select>
              </label>
              <label className="flex flex-col gap-1.5">
                <span className={labelCls}>Linha do título</span>
                <select value={cabecalho} disabled={consultando} onChange={(e) => prepararAba(aba, Number(e.target.value))} className={inputCls}>
                  <option value={-1}>Sem linha de título</option>
                  {aba.linhas.slice(0, Math.max(20, cabecalho + 1)).map((l, i) => (
                    <option key={i} value={i}>
                      {aba.linhaInicial + i + 1}{l.some((v) => v != null) ? ` — ${l.filter((v) => v != null).join(' | ').slice(0, 40)}` : ' (vazia)'}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1.5">
                <span className={labelCls}>Em qual coluna estão os CPFs?</span>
                <select value={colCpf} disabled={consultando} onChange={trocarColuna(setColCpf, colNasc)} className={inputCls}>
                  <option value="">Selecione...</option>
                  {opcoes}
                </select>
                {infoCpf && (
                  <span className="text-[11px] text-[#888]">
                    Amostra: {infoCpf.amostra.join(' · ') || '—'} — {Math.round(infoCpf.pctCpf * 100)}% CPFs válidos
                  </span>
                )}
              </label>
              <label className="flex flex-col gap-1.5">
                <span className={labelCls}>E as datas de nascimento?</span>
                <select value={colNasc} disabled={consultando} onChange={trocarColuna(setColNasc, colCpf)} className={inputCls}>
                  <option value="">Selecione...</option>
                  {opcoes}
                </select>
                {infoNasc
                  ? <span className="text-[11px] text-[#888]">Amostra: {infoNasc.amostra.join(' · ') || '—'}</span>
                  : <span className="text-[11px] text-yellow-400">Obrigatória: desde a v3 o Serpro não consulta só pelo CPF.</span>}
              </label>
            </div>

            {dados && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#1f1f1f] pt-4">
                <p className="text-xs text-[#a3a3a3]">
                  {plural(dados.linhas.length, 'linha com CPF', 'linhas com CPF')} · <span className="text-white font-semibold">{plural(dados.chaves.length, 'CPF único a consultar', 'CPFs únicos a consultar')}</span>
                  {dados.duplicados > 0 && ` · ${plural(dados.duplicados, 'repetido', 'repetidos')}`}
                  {dados.invalidos > 0 && <span className="text-yellow-400"> · {plural(dados.invalidos, 'CPF inválido', 'CPFs inválidos')}</span>}
                  {dados.semData > 0 && <span className="text-yellow-400"> · {dados.semData} sem data de nascimento válida</span>}
                  {dados.vazias > 0 && ` · ${plural(dados.vazias, 'linha sem CPF ignorada', 'linhas sem CPF ignoradas')}`}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {!iniciado && dados.linhas.length > 0 && (
                    <button onClick={() => setIniciado(true)} className={btnSecCls}>Ver linhas</button>
                  )}
                  {comFalha.length > 0 && !consultando && (
                    <button onClick={() => pedirConfirmacao(comFalha)} className={btnSecCls}>Tentar {plural(comFalha.length, 'falha', 'falhas')} de novo</button>
                  )}
                  {consultando
                    ? <button onClick={cancelar} disabled={cancelando} className={btnSecCls}>{cancelando ? 'Cancelando...' : 'Cancelar consulta'}</button>
                    : pendentes.length > 0 && <button onClick={() => pedirConfirmacao(pendentes)} className={btnCls}>Consultar {plural(pendentes.length, 'CPF', 'CPFs')}</button>}
                </div>
              </div>
            )}

            {consultando && (
              <div className="flex items-center gap-3">
                <div className="flex-1 h-2 bg-[#1a1a1a] rounded overflow-hidden">
                  <div className="h-full bg-white transition-all" style={{ width: `${(progresso.feitas / progresso.total) * 100}%` }} />
                </div>
                <span className="text-xs text-[#a3a3a3] whitespace-nowrap">{progresso.feitas} de {progresso.total}</span>
              </div>
            )}
          </>
        )}
      </div>

      {/* Mensagens (consulta individual e planilha) */}
      {erro && <p className="text-sm text-red-400">{erro}</p>}
      {aviso && (
        <p className="text-sm text-green-400">
          {aviso}
          {repetir && !consultando && (
            <button type="button" onClick={() => executarIndividual(repetir, true)} className="ml-3 underline text-[#a3a3a3] hover:text-white">
              Consultar de novo (paga)
            </button>
          )}
        </p>
      )}

      {/* Resultado */}
      {(iniciado || individuais.length > 0) && (
        <div className={`${cardCls} p-5 flex flex-col gap-3 flex-1 min-h-[300px]`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <input
              value={busca}
              onChange={(e) => setBusca(e.target.value)}
              placeholder="Pesquisar em qualquer informação da tabela..."
              className={`${inputCls} md:max-w-sm`}
            />
            <div className="flex flex-wrap items-center gap-2">
              <button onClick={() => exportar(exportarConsultaExcel, 'xlsx')} disabled={!selecionadas.length || consultando} className={btnSecCls}>Baixar Excel</button>
              <button onClick={() => exportar(exportarConsultaPdf, 'pdf')} disabled={!selecionadas.length || consultando} className={btnSecCls}>Baixar PDF</button>
            </div>
          </div>
          <p className="text-xs text-[#a3a3a3]">
            {busca.trim() ? `${filtradas.length} de ${rows.length} linhas` : plural(rows.length, 'linha', 'linhas')}
            {' · '}<span className={COR_TIPO.ok}>{plural(contagem.ok, 'encontrada', 'encontradas')}</span>
            {' · '}<span className={COR_TIPO.erro}>{contagem.erro} com erro</span>
            {' · '}<span className={COR_TIPO.invalido}>{plural(contagem.invalido, 'inválida', 'inválidas')}</span>
            {contagem.pendente > 0 && ` · ${plural(contagem.pendente, 'não consultada', 'não consultadas')}`}
            {' — '}<span className="text-white">{plural(selecionadas.length, 'selecionada', 'selecionadas')} para exportar{foraDoFiltro > 0 ? ` (${foraDoFiltro} fora da pesquisa)` : ''}</span>
          </p>

          <div className="overflow-auto flex-1 min-h-0 border border-[#1f1f1f] rounded">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-[#0f0f0f] z-10">
                <tr className="text-[#888] uppercase tracking-wider border-b border-[#1f1f1f]">
                  <th className="py-2 px-2 w-8">
                    <input
                      type="checkbox"
                      checked={todosSel}
                      ref={(el) => { if (el) el.indeterminate = selFiltradas > 0 && !todosSel }}
                      onChange={toggleTodos}
                      className="w-4 h-4 accent-white cursor-pointer"
                      title={busca.trim() ? 'Selecionar todos os encontrados na pesquisa' : 'Selecionar todos'}
                    />
                  </th>
                  {cols.map((c) => <th key={c.key} className="py-2 px-2 text-left font-semibold whitespace-nowrap">{c.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {filtradas.slice(0, limite).map((r) => (
                  <tr key={r.id} onClick={() => toggleUm(r.id)} className={`border-b border-[#161616] cursor-pointer hover:bg-[#111111] ${sel.has(r.id) ? 'text-white bg-[#121212]' : 'text-[#a3a3a3]'}`}>
                    <td className="py-1.5 px-2 text-center" onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" checked={sel.has(r.id)} onChange={() => toggleUm(r.id)} className="w-4 h-4 accent-white cursor-pointer" />
                    </td>
                    {cols.map((c) => (
                      <td key={c.key} className={`py-1.5 px-2 ${c.key === 'resultado' ? COR_TIPO[r.tipo] : 'whitespace-nowrap'}`}>{r[c.key] || '—'}</td>
                    ))}
                  </tr>
                ))}
                {filtradas.length === 0 && (
                  <tr><td colSpan={cols.length + 1} className="py-8 text-center text-[#666666]">Nenhuma linha encontrada.</td></tr>
                )}
              </tbody>
            </table>
            {filtradas.length > limite && (
              <button onClick={() => setLimite((n) => n + PAGINA)} className="w-full py-3 text-xs text-[#a3a3a3] hover:text-white">
                Mostrar mais ({filtradas.length - limite} restantes)
              </button>
            )}
          </div>
        </div>
      )}

      {/* Confirmação: consulta paga */}
      {confirmar && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4" onClick={() => setConfirmar(null)}>
          <div className={`${cardCls} p-6 w-full max-w-md flex flex-col gap-4`} onClick={(e) => e.stopPropagation()}>
            <h2 className="text-lg font-semibold text-white">Consultar {plural(confirmar.length, 'CPF', 'CPFs')} no Serpro?</h2>
            <p className="text-sm text-[#a3a3a3]">
              Cada consulta é paga conforme o contrato com o Serpro, inclusive quando o CPF não existe ou a data de nascimento não confere.
              CPFs inválidos, sem data e repetidos não são enviados.
            </p>
            <label className="flex items-start gap-2 text-sm text-white cursor-pointer">
              <input type="checkbox" checked={ignorarCache} onChange={(e) => setIgnorarCache(e.target.checked)} className="w-4 h-4 mt-0.5 accent-white cursor-pointer" />
              <span>Consultar de novo (e pagar) os que já foram consultados nos últimos 30 dias</span>
            </label>
            <div className="flex justify-end gap-2">
              <button onClick={() => setConfirmar(null)} className="px-3 py-2 text-sm text-[#a3a3a3] hover:text-white transition">Voltar</button>
              <button onClick={() => { setIniciado(true); executar(confirmar, ignorarCache) }} className={btnCls}>Confirmar e consultar</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
