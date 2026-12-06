import { useState, useEffect, useMemo, useCallback } from 'react'
import * as XLSX from 'xlsx'
import { listarBoletosBB } from '../../services/bbCobrancaService'

// Boletos registrados no Banco do Brasil, consultados ao vivo na API Cobranças v2
// (GET /boletos via Edge Function bb-registrar-boleto) — o estado é o do BB no momento.
// Mostra só os títulos em situação NORMAL (em ser, sem baixa, liquidação ou cartório).

const brl = (v) => (v == null ? '—' : Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }))
const dataBr = (iso) => (iso ? String(iso).slice(0, 10).split('-').reverse().join('/') : '—')

// Cores por estado do título no BB (codigoEstadoTituloCobranca)
// Situação NORMAL do BB (codigoEstadoTituloCobranca 1)
const ehNormal = (b) => b.codigoEstado === 1 || String(b.estado || "").trim().toUpperCase() === "NORMAL"

const corEstado = (b) => {
  const e = String(b.estado || '').toUpperCase()
  if (b.codigoEstado === 6 || e.includes('LIQUIDADO')) return 'bg-[#123d12] text-[#7ee07e] border-[#1f6b1f]'
  if (b.codigoEstado === 7 || e.includes('BAIXA')) return 'bg-[#4a4a4a] text-[#dddddd] border-[#616161]'
  if (e.includes('PROTEST') || e.includes('CARTORIO')) return 'bg-[#3d1212] text-[#f08080] border-[#6b1f1f]'
  if (b.dataVencimento && b.dataVencimento < new Date().toISOString().slice(0, 10) && b.indicadorSituacao === 'A') {
    return 'bg-[#3d2e12] text-[#f0c060] border-[#6b501f]'
  }
  return 'bg-[#12263d] text-[#7eb6f0] border-[#1f456b]'
}

export default function BancoBrasilTable() {
  const [vencInicio, setVencInicio] = useState('')
  const [vencFim, setVencFim] = useState('')
  const [busca, setBusca] = useState('')
  const [loading, setLoading] = useState(false)
  const [erro, setErro] = useState(null)
  const [resultado, setResultado] = useState(null)
  const [atualizadoEm, setAtualizadoEm] = useState(null)

  const consultar = useCallback(async () => {
    setLoading(true)
    setErro(null)
    try {
      const data = await listarBoletosBB({
        situacao: 'A', // em ser: é onde ficam os títulos em situação normal
        vencimentoInicio: vencInicio || undefined,
        vencimentoFim: vencFim || undefined,
      })
      setResultado(data)
      setAtualizadoEm(new Date())
    } catch (e) {
      setErro(e.message)
    } finally {
      setLoading(false)
    }
  }, [vencInicio, vencFim])

  // Consulta ao abrir (datas: botão Consultar)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { consultar() }, [])

  const boletos = useMemo(() => {
    const lista = (resultado?.boletos || []).filter(ehNormal)
    const t = busca.trim().toLowerCase()
    if (!t) return lista
    return lista.filter((b) =>
      [b.nossoNumero, b.seuNumero, b.pagadorNome, b.pagadorDoc, b.cedenteNome, b.estado, b.numLancamento]
        .some((v) => v != null && String(v).toLowerCase().includes(t)))
  }, [resultado, busca])

  const totais = useMemo(() => boletos.reduce((acc, b) => {
    acc.original += Number(b.valorOriginal || 0)
    acc.pago += Number(b.valorPago || 0)
    return acc
  }, { original: 0, pago: 0 }), [boletos])

  const resumoEstados = useMemo(() => {
    const m = new Map()
    for (const b of boletos) m.set(b.estado || '—', (m.get(b.estado || '—') || 0) + 1)
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [boletos])

  const exportar = () => {
    const linhas = boletos.map((b) => ({
      'Nosso Número': b.nossoNumero,
      'Estado (BB)': b.estado,
      'Situação': b.indicadorSituacao === 'A' ? 'Em ser' : 'Baixado/Liquidado',
      'Seu Número': b.seuNumero,
      'Pagador': b.pagadorNome,
      'CPF/CNPJ Pagador': b.pagadorDoc,
      'Cedente': b.cedenteNome || b.codCedente,
      'Nº Lançamento': b.numLancamento,
      'Registro': dataBr(b.dataRegistro),
      'Vencimento': dataBr(b.dataVencimento),
      'Movimento': dataBr(b.dataMovimento),
      'Crédito': dataBr(b.dataCredito),
      'Valor Original': b.valorOriginal,
      'Valor Atual': b.valorAtual,
      'Valor Pago': b.valorPago,
      'Linha Digitável': b.linhaDigitavel,
    }))
    const ws = XLSX.utils.json_to_sheet(linhas)
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Banco do Brasil')
    XLSX.writeFile(wb, `boletos_bb_${new Date().toISOString().slice(0, 10)}.xlsx`)
  }

  const inputCls = 'px-2 py-1.5 bg-[#353535] border border-[#555555] rounded text-white text-xs outline-none focus:border-white'

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      {/* Filtros */}
      <div className="flex flex-wrap items-center gap-2 text-xs text-[#d5d5d5]">
        <span className="px-2 py-1.5 rounded border border-[#1f456b] bg-[#12263d] text-[#7eb6f0]">Situação: Normal</span>
        <span>Vencimento</span>
        <input type="date" value={vencInicio} onChange={(e) => setVencInicio(e.target.value)} className={inputCls} />
        <span>até</span>
        <input type="date" value={vencFim} onChange={(e) => setVencFim(e.target.value)} className={inputCls} />
        <button
          onClick={consultar}
          disabled={loading}
          className="px-3 py-1.5 bg-[#3c3c3c] text-white border border-[#555555] rounded hover:bg-[#434343] disabled:opacity-50"
        >
          {loading ? 'Consultando BB…' : 'Consultar'}
        </button>
        <input
          type="text"
          placeholder="Filtrar por nosso número, pagador, cedente, estado…"
          value={busca}
          onChange={(e) => setBusca(e.target.value)}
          className={`${inputCls} flex-1 min-w-48`}
        />
        <button
          onClick={exportar}
          disabled={!boletos.length}
          className="px-3 py-1.5 bg-[#3c3c3c] text-white border border-[#555555] rounded hover:bg-[#434343] disabled:opacity-50"
        >
          Exportar Excel
        </button>
      </div>

      {/* Resumo */}
      {resultado && !erro && (
        <div className="flex flex-wrap items-center gap-3 text-xs text-[#d5d5d5]">
          <span>
            <strong className="text-white">{boletos.length}</strong> boleto(s) · Original <strong className="text-white">{brl(totais.original)}</strong> · Pago <strong className="text-white">{brl(totais.pago)}</strong>
          </span>
          {resumoEstados.map(([estado, n]) => (
            <span key={estado} className="px-2 py-0.5 rounded border border-[#555555] bg-[#353535]">{estado}: {n}</span>
          ))}
          <span className="ml-auto">
            BB {resultado.ambiente} · ag {resultado.agencia} cc {resultado.conta}
            {atualizadoEm && ` · consultado às ${atualizadoEm.toLocaleTimeString('pt-BR')}`}
          </span>
        </div>
      )}
      {resultado?.truncado && (
        <div className="text-xs text-[#f0c060]">A consulta trouxe só as primeiras páginas do BB. Use o filtro de vencimento para ver o restante.</div>
      )}
      {erro && (
        <div className="px-3 py-2 text-sm text-[#f08080] bg-[#2a1111] border border-[#6b1f1f] rounded">{erro}</div>
      )}

      {/* Tabela */}
      <div className="flex-1 min-h-0 overflow-auto bg-[#2f2f2f] border border-[#4c4c4c] rounded-lg">
        <table className="w-full text-xs text-white border-collapse">
          <thead className="sticky top-0 bg-[#373737] z-10">
            <tr className="text-left text-[#d5d5d5]">
              <th className="px-2 py-2 font-semibold">Nosso Número</th>
              <th className="px-2 py-2 font-semibold">Estado (BB)</th>
              <th className="px-2 py-2 font-semibold">Seu Número</th>
              <th className="px-2 py-2 font-semibold">Pagador</th>
              <th className="px-2 py-2 font-semibold">Cedente</th>
              <th className="px-2 py-2 font-semibold">Registro</th>
              <th className="px-2 py-2 font-semibold">Vencimento</th>
              <th className="px-2 py-2 font-semibold">Movimento</th>
              <th className="px-2 py-2 font-semibold text-right">Valor</th>
              <th className="px-2 py-2 font-semibold text-right">Valor Atual</th>
              <th className="px-2 py-2 font-semibold text-right">Pago</th>
            </tr>
          </thead>
          <tbody>
            {loading && !resultado && (
              <tr><td colSpan={11} className="px-2 py-6 text-center text-[#c4c4c4]">Consultando o Banco do Brasil…</td></tr>
            )}
            {!loading && resultado && boletos.length === 0 && (
              <tr><td colSpan={11} className="px-2 py-6 text-center text-[#c4c4c4]">Nenhum boleto encontrado no BB para o filtro.</td></tr>
            )}
            {boletos.map((b) => (
              <tr key={`${b.indicadorSituacao}-${b.nossoNumero}`} className={`border-t border-[#484848] hover:bg-[#373737] ${loading ? 'opacity-50' : ''}`}>
                <td className="px-2 py-1.5 whitespace-nowrap font-mono">{b.nossoNumero}</td>
                <td className="px-2 py-1.5 whitespace-nowrap">
                  <span className={`px-2 py-0.5 rounded border ${corEstado(b)}`}>{b.estado || '—'}</span>
                </td>
                <td className="px-2 py-1.5 whitespace-nowrap">{b.seuNumero || '—'}</td>
                <td className="px-2 py-1.5 whitespace-nowrap" title={b.pagadorDoc || ''}>{b.pagadorNome || '—'}</td>
                <td className="px-2 py-1.5 whitespace-nowrap">{b.cedenteNome || (b.codCedente != null ? `Cedente ${b.codCedente}` : '—')}</td>
                <td className="px-2 py-1.5 whitespace-nowrap">{dataBr(b.dataRegistro)}</td>
                <td className="px-2 py-1.5 whitespace-nowrap">{dataBr(b.dataVencimento)}</td>
                <td className="px-2 py-1.5 whitespace-nowrap">{dataBr(b.dataMovimento)}</td>
                <td className="px-2 py-1.5 whitespace-nowrap text-right">{brl(b.valorOriginal)}</td>
                <td className="px-2 py-1.5 whitespace-nowrap text-right">{brl(b.valorAtual)}</td>
                <td className="px-2 py-1.5 whitespace-nowrap text-right">{b.valorPago ? brl(b.valorPago) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
