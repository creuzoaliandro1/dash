// Tela de pendências de registro no Banco do Brasil (só Master), aberta pelo alerta do
// cabeçalho. Lista as solicitações feitas pelos usuários com TODOS os campos que vão ao
// BB (a requisição da API Cobranças v2), editáveis na própria célula (salva ao sair do
// campo; o Nosso Número não muda). Confirmar registra no BB os marcados; Cancelar fecha.
// Aba Prorrogações: títulos já registrados cujo vencimento foi prorrogado na OPEITE
// (DT_VENCI_NOVO); Confirmar altera o vencimento no BB pela API.
import { useEffect, useMemo, useState } from 'react'
import {
  listarPendentesBB, editarPendenteBB, excluirPendentesBB, confirmarPendentesBB, assinarMudancasBB, prorrogarBB,
} from '../../services/bbCobrancaService'

// Campos conhecidos da requisição, na ordem de exibição. Qualquer outro campo que
// apareça na requisição entra no fim (todos os campos enviados ao banco aparecem).
const CAMPOS = [
  ['numeroTituloCliente', 'Nosso Número'],
  ['numeroTituloBeneficiario', 'Nº documento'],
  ['dataEmissao', 'Emissão'],
  ['dataVencimento', 'Vencimento'],
  ['valorOriginal', 'Valor'],
  ['valorAbatimento', 'Abatimento'],
  ['pagador.tipoInscricao', 'Pagador: tipo (1 CPF, 2 CNPJ)'],
  ['pagador.numeroInscricao', 'Pagador: CPF/CNPJ'],
  ['pagador.nome', 'Pagador: nome'],
  ['pagador.endereco', 'Pagador: endereço'],
  ['pagador.bairro', 'Pagador: bairro'],
  ['pagador.cidade', 'Pagador: cidade'],
  ['pagador.uf', 'Pagador: UF'],
  ['pagador.cep', 'Pagador: CEP'],
  ['pagador.telefone', 'Pagador: telefone'],
  ['beneficiarioFinal.tipoInscricao', 'Avalista: tipo (1 CPF, 2 CNPJ)'],
  ['beneficiarioFinal.numeroInscricao', 'Avalista: CPF/CNPJ'],
  ['beneficiarioFinal.nome', 'Avalista: nome'],
  ['jurosMora.tipo', 'Juros: tipo'],
  ['jurosMora.valor', 'Juros: valor'],
  ['jurosMora.porcentagem', 'Juros: %'],
  ['multa.tipo', 'Multa: tipo'],
  ['multa.data', 'Multa: data'],
  ['multa.valor', 'Multa: valor'],
  ['multa.porcentagem', 'Multa: %'],
  ['desconto.tipo', 'Desconto: tipo'],
  ['desconto.dataExpiracao', 'Desconto: data limite'],
  ['desconto.valor', 'Desconto: valor'],
  ['desconto.porcentagem', 'Desconto: %'],
  ['mensagemBloquetoOcorrencia', 'Mensagem no boleto'],
  ['codigoTipoTitulo', 'Tipo do título'],
  ['codigoAceite', 'Aceite'],
  ['codigoModalidade', 'Modalidade'],
  ['indicadorPermissaoRecebimentoParcial', 'Receb. parcial'],
  ['indicadorPix', 'Pix'],
  ['numeroConvenio', 'Convênio'],
  ['numeroCarteira', 'Carteira'],
  ['numeroVariacaoCarteira', 'Variação'],
]
const ROTULO = Object.fromEntries(CAMPOS)
const SO_LEITURA = new Set(['numeroTituloCliente'])
const DATAS = new Set(['dataEmissao', 'dataVencimento', 'multa.data', 'desconto.dataExpiracao'])

// { a: { b: 1 } } -> ['a.b']
const folhas = (o, pre = '') => Object.entries(o || {}).flatMap(([k, v]) =>
  v && typeof v === 'object' && !Array.isArray(v) ? folhas(v, `${pre}${k}.`) : [`${pre}${k}`])
const pegar = (o, path) => path.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o)

// "08.03.2027" -> "08/03/2027"; ISO para comparar/filtrar
const dataTela = (v) => String(v ?? '').replace(/^(\d{2})\.(\d{2})\.(\d{4})$/, '$1/$2/$3')
const isoDe = (v) => {
  const m = String(v ?? '').match(/^(\d{2})[./](\d{2})[./](\d{4})$/)
  return m ? `${m[3]}-${m[2]}-${m[1]}` : ''
}
const exibir = (path, v) => {
  if (v == null || v === '') return ''
  if (DATAS.has(path)) return dataTela(v)
  if (path.endsWith('.cep')) return String(v).padStart(8, '0')
  if (typeof v === 'number' && /valor|Abatimento|Original/i.test(path)) {
    return v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  }
  return String(v)
}
const dataBR = (iso) => String(iso ?? '').slice(0, 10).replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1')
const moeda = (v) => (v == null ? '' : Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
const dataHora = (v) => (v ? new Date(v).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '')

// Célula editável: clique abre o campo; ao sair (blur) salva se mudou; Esc desiste.
function Celula({ valor, somenteLeitura, onSalvar, largura }) {
  const [editando, setEditando] = useState(false)
  const [rascunho, setRascunho] = useState(valor)
  const [salvando, setSalvando] = useState(false)
  useEffect(() => { if (!editando) setRascunho(valor) }, [valor, editando])

  if (somenteLeitura) {
    return <div className="px-2 py-1 text-[#b3b3b3] font-mono whitespace-nowrap" title="Não pode ser alterado">{valor}</div>
  }
  if (!editando) {
    return (
      <div
        onClick={() => setEditando(true)}
        className={`px-2 py-1 cursor-text whitespace-nowrap overflow-hidden text-ellipsis hover:bg-[#414141] rounded ${salvando ? 'opacity-50' : ''}`}
        style={{ maxWidth: largura }}
        title={valor ? `${valor} — clique para editar` : 'Clique para editar'}
      >
        {valor || <span className="text-[#555]">—</span>}
      </div>
    )
  }
  const sair = async (salvar) => {
    setEditando(false)
    if (!salvar || rascunho === valor) return
    setSalvando(true)
    try { await onSalvar(rascunho) } finally { setSalvando(false) }
  }
  return (
    <input
      autoFocus
      value={rascunho}
      onChange={(e) => setRascunho(e.target.value)}
      onBlur={() => sair(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
        if (e.key === 'Escape') { setRascunho(valor); sair(false) }
      }}
      className="w-full bg-[#353535] border border-[#7b7b7b] text-white px-2 py-1 rounded outline-none"
      style={{ minWidth: Math.min(largura, 220) }}
    />
  )
}

export default function PendenciasRegistroBBModal({ onClose }) {
  const [linhas, setLinhas] = useState([])
  const [prorrog, setProrrog] = useState([])
  const [aba, setAba] = useState(null) // 'registro' | 'prorrogacao' (definida na 1ª carga)
  const [marcadosP, setMarcadosP] = useState(new Set())
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState('')
  const [marcados, setMarcados] = useState(new Set()) // inicialmente todos desmarcados
  const [ordem, setOrdem] = useState({ campo: 'dataVencimento', asc: true })
  const [filtros, setFiltros] = useState({ vencDe: '', vencAte: '', emisDe: '', emisAte: '', cedente: '', texto: '' })
  const [confirmando, setConfirmando] = useState(false)
  const [aviso, setAviso] = useState('')

  const carregar = async () => {
    try {
      setErroCarga('')
      const { pendentes: l, prorrogacoes: p } = await listarPendentesBB()
      setLinhas(l)
      setProrrog(p)
      setAba((a) => a || (l.length || !p.length ? 'registro' : 'prorrogacao'))
      setMarcados((m) => new Set([...m].filter((id) => l.some((x) => x.id === id))))
      setMarcadosP((m) => new Set([...m].filter((id) => p.some((x) => x.bb_id === id))))
    } catch (e) {
      setErroCarga(e.message)
    } finally {
      setCarregando(false)
    }
  }
  useEffect(() => { carregar() }, [])
  // Outra pessoa solicitou/confirmou enquanto a tela está aberta: atualiza.
  useEffect(() => {
    let t = null
    const cancelar = assinarMudancasBB(() => { clearTimeout(t); t = setTimeout(carregar, 1500) })
    return () => { clearTimeout(t); cancelar() }
  }, [])

  // Todas as colunas: as conhecidas + qualquer outra que alguma requisição tenha.
  const colunas = useMemo(() => {
    const extras = new Set()
    linhas.forEach((l) => folhas(l.requisicao).forEach((p) => { if (!ROTULO[p]) extras.add(p) }))
    return [...CAMPOS.map(([p]) => p), ...[...extras].sort()]
  }, [linhas])

  const cedentes = useMemo(() => {
    const m = new Map()
    ;[...linhas, ...prorrog].forEach((l) => { if (l.cod_cedente != null) m.set(String(l.cod_cedente), l.cedente_nome || `Cedente ${l.cod_cedente}`) })
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [linhas, prorrog])

  const valorOrdem = (l, campo) => {
    if (campo === '_cedente') return (l.cedente_nome || '').toUpperCase()
    if (campo === '_solicitado') return l.solicitado_em || ''
    if (campo === '_status') return (l.faltando?.length ? 2 : 0) + (l.erro ? 1 : 0)
    const v = pegar(l.requisicao, campo)
    if (DATAS.has(campo)) return isoDe(v)
    return typeof v === 'number' ? v : String(v ?? '').toUpperCase()
  }

  const visiveis = useMemo(() => {
    const f = filtros
    const txt = f.texto.trim().toUpperCase()
    const lista = linhas.filter((l) => {
      const r = l.requisicao || {}
      const venc = isoDe(r.dataVencimento), emis = isoDe(r.dataEmissao)
      if (f.vencDe && (!venc || venc < f.vencDe)) return false
      if (f.vencAte && (!venc || venc > f.vencAte)) return false
      if (f.emisDe && (!emis || emis < f.emisDe)) return false
      if (f.emisAte && (!emis || emis > f.emisAte)) return false
      if (f.cedente && String(l.cod_cedente) !== f.cedente) return false
      if (txt) {
        const tudo = [l.cedente_nome, l.solicitado_por_email, ...folhas(r).map((p) => pegar(r, p))].join(' ').toUpperCase()
        if (!tudo.includes(txt)) return false
      }
      return true
    })
    const { campo, asc } = ordem
    return lista.sort((a, b) => {
      const va = valorOrdem(a, campo), vb = valorOrdem(b, campo)
      const c = typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb), 'pt-BR', { numeric: true })
      return asc ? c : -c
    })
  }, [linhas, filtros, ordem])

  const ordenar = (campo) => setOrdem((o) => ({ campo, asc: o.campo === campo ? !o.asc : true }))
  const seta = (campo) => (ordem.campo === campo ? (ordem.asc ? ' ▲' : ' ▼') : '')

  const salvarCampo = async (linha, campo, valor) => {
    try {
      const { linha: nova, avisos } = await editarPendenteBB(linha.id, campo, valor)
      setLinhas((ls) => ls.map((l) => (l.id === linha.id ? { ...l, ...nova } : l)))
      setAviso(avisos.length ? avisos.join(' · ') : '')
    } catch (e) {
      alert(`Não foi possível salvar "${ROTULO[campo] || campo}": ${e.message}`)
    }
  }

  const excluir = async (linha) => {
    const r = linha.requisicao || {}
    if (!window.confirm(`Excluir a solicitação de registro do título ${r.numeroTituloBeneficiario || ''} (${r.pagador?.nome || ''})?\n\nO boleto volta a ficar sem registro (bola vermelha).`)) return
    try {
      await excluirPendentesBB([linha.id])
      setLinhas((ls) => ls.filter((l) => l.id !== linha.id))
      setMarcados((m) => { const n = new Set(m); n.delete(linha.id); return n })
    } catch (e) {
      alert('Erro ao excluir: ' + e.message)
    }
  }

  const todosVisiveisMarcados = visiveis.length > 0 && visiveis.every((l) => marcados.has(l.id))
  const alternarTodos = () => setMarcados((m) => {
    const n = new Set(m)
    if (todosVisiveisMarcados) visiveis.forEach((l) => n.delete(l.id))
    else visiveis.forEach((l) => n.add(l.id))
    return n
  })
  const alternar = (id) => setMarcados((m) => { const n = new Set(m); n.has(id) ? n.delete(id) : n.add(id); return n })

  const confirmar = async () => {
    const sel = linhas.filter((l) => marcados.has(l.id))
    if (!sel.length) { alert('Marque os títulos que devem ser registrados no Banco do Brasil.'); return }
    // Confere antes o que falta, para não mandar ao BB algo que ele vai recusar.
    const incompletos = sel.filter((l) => l.faltando?.length)
    const completos = sel.filter((l) => !l.faltando?.length)
    if (incompletos.length) {
      const lista = incompletos.slice(0, 12).map((l) =>
        `• ${l.requisicao?.numeroTituloBeneficiario || l.id} — ${l.requisicao?.pagador?.nome || ''}: ${l.faltando.join(', ')}`).join('\n')
      const mais = incompletos.length > 12 ? `\n… e mais ${incompletos.length - 12}` : ''
      if (!completos.length) {
        alert(`Corrija antes de registrar — falta(m) ou está(ão) inválido(s):\n\n${lista}${mais}`)
        return
      }
      if (!window.confirm(`${incompletos.length} título(s) com informação faltando NÃO serão enviados:\n\n${lista}${mais}\n\nRegistrar os outros ${completos.length}?`)) return
    } else if (!window.confirm(`Registrar ${completos.length} título(s) no Banco do Brasil?`)) {
      return
    }
    setConfirmando(true)
    try {
      const { ambiente, resultados } = await confirmarPendentesBB(completos.map((l) => l.id))
      const porId = new Map(completos.map((l) => [l.id, l]))
      const ok = resultados.filter((r) => r.ok)
      const erros = resultados.filter((r) => !r.ok)
      let msg = `Banco do Brasil${ambiente ? ` (${ambiente})` : ''}\n\n✓ Registrados: ${ok.length}\n`
      if (erros.length) {
        msg += `✗ Com erro (continuam pendentes): ${erros.length}\n\n`
        msg += erros.slice(0, 15).map((r) => {
          const l = porId.get(r.id)
          return `• ${l?.requisicao?.numeroTituloBeneficiario || r.id} — ${l?.requisicao?.pagador?.nome || ''}: ${r.erro}`
        }).join('\n')
      }
      alert(msg)
      setMarcados(new Set())
      await carregar()
    } catch (e) {
      alert('Erro ao registrar: ' + e.message)
    } finally {
      setConfirmando(false)
    }
  }

  // ---- prorrogações
  const valorOrdemP = (p, campo) => {
    if (campo === '_cedente') return (p.cedente_nome || '').toUpperCase()
    if (campo === 'valor' || campo === 'num_lancamento') return Number(p[campo] || 0)
    if (campo === '_status') return p.prorrog_erro ? 1 : 0
    return String(p[campo] ?? '').toUpperCase()
  }
  const prorrogVisiveis = useMemo(() => {
    const f = filtros
    const txt = f.texto.trim().toUpperCase()
    const lista = prorrog.filter((p) => {
      const venc = String(p.venc_opeite || '').slice(0, 10)
      if (f.vencDe && (!venc || venc < f.vencDe)) return false
      if (f.vencAte && (!venc || venc > f.vencAte)) return false
      if (f.cedente && String(p.cod_cedente) !== f.cedente) return false
      if (txt && ![p.cedente_nome, p.numero_documento, p.pagador_nome, p.pagador_doc, p.numero_titulo_cliente, p.num_lancamento]
        .join(' ').toUpperCase().includes(txt)) return false
      return true
    })
    const campo = ordem.campo in (prorrog[0] || {}) || ordem.campo.startsWith('_') ? ordem.campo : 'venc_opeite'
    return lista.sort((a, b) => {
      const va = valorOrdemP(a, campo), vb = valorOrdemP(b, campo)
      const c = typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb), 'pt-BR', { numeric: true })
      return ordem.asc ? c : -c
    })
  }, [prorrog, filtros, ordem])
  const todosPMarcados = prorrogVisiveis.length > 0 && prorrogVisiveis.every((p) => marcadosP.has(p.bb_id))
  const alternarTodosP = () => setMarcadosP((m) => {
    const n = new Set(m)
    if (todosPMarcados) prorrogVisiveis.forEach((p) => n.delete(p.bb_id))
    else prorrogVisiveis.forEach((p) => n.add(p.bb_id))
    return n
  })
  const alternarP = (id) => setMarcadosP((m) => { const n = new Set(m); n.has(id) ? n.delete(id) : n.add(id); return n })

  const confirmarProrrogacao = async () => {
    const sel = prorrog.filter((p) => marcadosP.has(p.bb_id))
    if (!sel.length) { alert('Marque os títulos cujo vencimento deve ser alterado no Banco do Brasil.'); return }
    const passados = sel.filter((p) => String(p.venc_opeite).slice(0, 10) < new Date().toISOString().slice(0, 10))
    if (!window.confirm(`Alterar no Banco do Brasil o vencimento de ${sel.length} título(s) para o da OPEITE?` +
      (passados.length ? `\n\nAtenção: ${passados.length} com o novo vencimento já passado — o BB pode recusar.` : ''))) return
    setConfirmando(true)
    try {
      const { ambiente, resultados } = await prorrogarBB(sel.map((p) => p.bb_id))
      const porId = new Map(sel.map((p) => [p.bb_id, p]))
      const ok = resultados.filter((r) => r.ok)
      const erros = resultados.filter((r) => !r.ok)
      let msg = `Banco do Brasil${ambiente ? ` (${ambiente})` : ''}\n\n✓ Vencimentos alterados: ${ok.length}\n`
      if (erros.length) {
        msg += `✗ Com erro (continuam pendentes): ${erros.length}\n\n`
        msg += erros.slice(0, 15).map((r) => {
          const p = porId.get(r.id)
          return `• ${p?.numero_documento || r.id} — ${p?.pagador_nome || ''}: ${r.erro}`
        }).join('\n')
      }
      alert(msg)
      setMarcadosP(new Set())
      await carregar()
    } catch (e) {
      alert('Erro ao alterar vencimentos: ' + e.message)
    } finally {
      setConfirmando(false)
    }
  }

  const inputData = 'bg-[#353535] border border-[#696969] text-white text-xs px-2 py-1 rounded'
  const th = 'px-2 py-2 text-left text-[#d1d1d1] font-medium whitespace-nowrap cursor-pointer select-none hover:text-white bg-[#373737]'

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-[90] p-4">
      <div className="bg-[#2f2f2f] border border-[#696969] rounded-lg w-full max-w-[96vw] h-[90vh] flex flex-col">
        <div className="flex items-center justify-between p-3 border-b border-[#696969]">
          <div className="flex items-center gap-4">
            <h2 className="text-white text-sm font-medium">Pendências no Banco do Brasil</h2>
            <div className="flex gap-1 text-xs">
              {[['registro', `Registros solicitados (${linhas.length})`], ['prorrogacao', `Prorrogações na OPEITE (${prorrog.length})`]].map(([k, t]) => (
                <button
                  key={k}
                  onClick={() => setAba(k)}
                  className={`px-3 py-1 rounded border transition ${aba === k ? 'bg-white text-black border-white' : 'text-[#d1d1d1] border-[#696969] hover:border-[#7b7b7b]'}`}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>
          <button onClick={onClose} className="text-[#b3b3b3] hover:text-white transition text-2xl leading-none" title="Fechar">✕</button>
        </div>

        {/* Filtros */}
        <div className="flex flex-wrap items-end gap-3 p-3 border-b border-[#696969] text-xs text-[#d1d1d1]">
          <label className="flex flex-col gap-1">Vencimento de
            <input type="date" value={filtros.vencDe} onChange={(e) => setFiltros({ ...filtros, vencDe: e.target.value })} className={inputData} />
          </label>
          <label className="flex flex-col gap-1">até
            <input type="date" value={filtros.vencAte} onChange={(e) => setFiltros({ ...filtros, vencAte: e.target.value })} className={inputData} />
          </label>
          {aba !== 'prorrogacao' && <>
          <label className="flex flex-col gap-1">Emissão de
            <input type="date" value={filtros.emisDe} onChange={(e) => setFiltros({ ...filtros, emisDe: e.target.value })} className={inputData} />
          </label>
          <label className="flex flex-col gap-1">até
            <input type="date" value={filtros.emisAte} onChange={(e) => setFiltros({ ...filtros, emisAte: e.target.value })} className={inputData} />
          </label>
          </>}
          <label className="flex flex-col gap-1">Cedente
            <select value={filtros.cedente} onChange={(e) => setFiltros({ ...filtros, cedente: e.target.value })} className={inputData}>
              <option value="">Todos</option>
              {cedentes.map(([cod, nome]) => <option key={cod} value={cod}>{nome}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 flex-1 min-w-48">Buscar em todos os campos
            <input value={filtros.texto} onChange={(e) => setFiltros({ ...filtros, texto: e.target.value })} placeholder="nome, CPF/CNPJ, documento..." className={inputData} />
          </label>
          <button
            onClick={() => setFiltros({ vencDe: '', vencAte: '', emisDe: '', emisAte: '', cedente: '', texto: '' })}
            className="text-[#d1d1d1] hover:text-white border border-[#696969] hover:border-[#7b7b7b] px-3 py-1 rounded transition"
          >
            Limpar filtros
          </button>
        </div>

        {aviso && <div className="px-3 py-2 text-xs text-yellow-300 border-b border-[#696969]">{aviso}</div>}

        {/* Tabela */}
        <div className="flex-1 overflow-auto">
          {aba === 'prorrogacao' && !carregando && !erroCarga ? (
            prorrogVisiveis.length === 0 ? (
              <div className="p-6 text-[#b3b3b3] text-sm">{prorrog.length ? 'Nenhuma prorrogação com esses filtros.' : 'Não há prorrogações pendentes.'}</div>
            ) : (
              <table className="text-xs text-white border-collapse w-full">
                <thead className="sticky top-0 z-10">
                  <tr className="border-b border-[#696969]">
                    <th className="px-2 py-2 bg-[#373737]">
                      <input type="checkbox" checked={todosPMarcados} onChange={alternarTodosP} title="Marcar/desmarcar os visíveis" />
                    </th>
                    {[['_status', 'Situação'], ['_cedente', 'Cedente'], ['numero_documento', 'Nº documento'], ['pagador_nome', 'Pagador'],
                      ['pagador_doc', 'CPF/CNPJ'], ['valor', 'Valor'], ['numero_titulo_cliente', 'Nosso Número'], ['num_lancamento', 'Lançamento'],
                      ['venc_bb', 'Vencimento no BB'], ['venc_opeite', 'Novo vencimento (OPEITE)']].map(([c, t]) => (
                      <th key={c} className={th} onClick={() => ordenar(c)}>{t + seta(c)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {prorrogVisiveis.map((p) => (
                    <tr key={p.bb_id} className={`border-b border-[#616161] ${marcadosP.has(p.bb_id) ? 'bg-[#16202a]' : 'hover:bg-[#353535]'}`}>
                      <td className="px-2 py-1"><input type="checkbox" checked={marcadosP.has(p.bb_id)} onChange={() => alternarP(p.bb_id)} /></td>
                      <td className="px-2 py-1 whitespace-nowrap">
                        {p.prorrog_erro
                          ? <span className="text-red-400" title={p.prorrog_erro.mensagem || ''}>✗ BB recusou</span>
                          : <span className="text-yellow-300">⚠ prorrogado</span>}
                      </td>
                      <td className="px-2 py-1 whitespace-nowrap text-[#d1d1d1]">{p.cedente_nome || p.cod_cedente || '—'}</td>
                      <td className="px-2 py-1 whitespace-nowrap">{p.numero_documento || '—'}</td>
                      <td className="px-2 py-1 whitespace-nowrap">{p.pagador_nome || '—'}</td>
                      <td className="px-2 py-1 whitespace-nowrap font-mono">{p.pagador_doc || '—'}</td>
                      <td className="px-2 py-1 whitespace-nowrap text-right">{moeda(p.valor)}</td>
                      <td className="px-2 py-1 whitespace-nowrap font-mono text-[#b3b3b3]">{String(p.numero_titulo_cliente || '').replace(/^000/, '')}</td>
                      <td className="px-2 py-1 whitespace-nowrap">{p.num_lancamento}</td>
                      <td className="px-2 py-1 whitespace-nowrap">{dataBR(p.venc_bb)}</td>
                      <td className="px-2 py-1 whitespace-nowrap font-semibold text-yellow-300"
                        title={p.dt_venci_novo ? `Original na OPEITE: ${dataBR(p.dt_venci)}` : undefined}>{dataBR(p.venc_opeite)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          ) : carregando ? (
            <div className="p-6 text-[#b3b3b3] text-sm">Carregando...</div>
          ) : erroCarga ? (
            <div className="p-6 text-red-400 text-sm">Erro ao carregar: {erroCarga}</div>
          ) : visiveis.length === 0 ? (
            <div className="p-6 text-[#b3b3b3] text-sm">{linhas.length ? 'Nenhum título com esses filtros.' : 'Não há registros pendentes.'}</div>
          ) : (
            <table className="text-xs text-white border-collapse">
              <thead className="sticky top-0 z-10">
                <tr className="border-b border-[#696969]">
                  <th className="px-2 py-2 bg-[#373737] sticky left-0 z-20">
                    <input type="checkbox" checked={todosVisiveisMarcados} onChange={alternarTodos} title="Marcar/desmarcar os visíveis" />
                  </th>
                  <th className="px-2 py-2 bg-[#373737]" />
                  <th className={th} onClick={() => ordenar('_status')}>Situação{seta('_status')}</th>
                  <th className={th} onClick={() => ordenar('_cedente')}>Cedente{seta('_cedente')}</th>
                  <th className={th} onClick={() => ordenar('_solicitado')}>Solicitado em{seta('_solicitado')}</th>
                  {colunas.map((c) => (
                    <th key={c} className={th} onClick={() => ordenar(c)}>{(ROTULO[c] || c) + seta(c)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visiveis.map((l) => (
                  <tr key={l.id} className={`border-b border-[#616161] ${marcados.has(l.id) ? 'bg-[#16202a]' : 'hover:bg-[#353535]'}`}>
                    <td className="px-2 py-1 sticky left-0 bg-[#2f2f2f]">
                      <input type="checkbox" checked={marcados.has(l.id)} onChange={() => alternar(l.id)} />
                    </td>
                    <td className="px-2 py-1">
                      <button onClick={() => excluir(l)} className="text-[#b3b3b3] hover:text-red-400 transition" title="Excluir solicitação">🗑️</button>
                    </td>
                    <td className="px-2 py-1 whitespace-nowrap">
                      {l.faltando?.length
                        ? <span className="text-yellow-300" title={'Falta: ' + l.faltando.join(', ')}>⚠ falta {l.faltando.length}</span>
                        : <span className="text-green-400">✓ completo</span>}
                      {l.erro && (
                        <span className="ml-2 text-red-400" title={l.erro.mensagem || JSON.stringify(l.erro)}>✗ BB recusou</span>
                      )}
                    </td>
                    <td className="px-2 py-1 whitespace-nowrap text-[#d1d1d1]">{l.cedente_nome || l.cod_cedente || '—'}</td>
                    <td className="px-2 py-1 whitespace-nowrap text-[#d1d1d1]" title={l.solicitado_por_email || ''}>{dataHora(l.solicitado_em)}</td>
                    {colunas.map((c) => (
                      <td key={c} className="py-0.5 align-middle">
                        <Celula
                          valor={exibir(c, pegar(l.requisicao, c))}
                          somenteLeitura={SO_LEITURA.has(c)}
                          largura={/nome|endereco|mensagem/i.test(c) ? 260 : 150}
                          onSalvar={(v) => salvarCampo(l, c, v)}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 p-3 border-t border-[#696969]">
          <span className="text-xs text-[#b3b3b3]">
            {aba === 'prorrogacao'
              ? `${marcadosP.size} marcado(s) · confirmar altera no BB o vencimento para o da OPEITE`
              : `${marcados.size} marcado(s) · clique numa célula para editar; ao sair do campo a alteração é salva`}
          </span>
          <div className="flex gap-2">
            <button
              onClick={onClose}
              className="px-4 py-2 text-sm text-white bg-[#3c3c3c] border border-[#696969] rounded hover:bg-[#434343] transition"
            >
              Cancelar
            </button>
            {aba === 'prorrogacao' ? (
              <button
                onClick={confirmarProrrogacao}
                disabled={confirmando || marcadosP.size === 0}
                className="px-4 py-2 text-sm text-black bg-white rounded hover:bg-[#e5e5e5] transition disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {confirmando ? '⏳ Alterando...' : `Confirmar${marcadosP.size ? ` (${marcadosP.size})` : ''}`}
              </button>
            ) : (
              <button
                onClick={confirmar}
                disabled={confirmando || marcados.size === 0}
                className="px-4 py-2 text-sm text-black bg-white rounded hover:bg-[#e5e5e5] transition disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {confirmando ? '⏳ Registrando...' : `Confirmar${marcados.size ? ` (${marcados.size})` : ''}`}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
