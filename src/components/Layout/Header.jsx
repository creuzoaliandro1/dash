import { useState, useEffect, useRef } from 'react'
import { contarPendentesBB, assinarMudancasBB } from '../../services/bbCobrancaService'
import PendenciasRegistroBBModal from '../Boletos/PendenciasRegistroBBModal'

export default function Header({ showUserMenu, setShowUserMenu, onLogout, allContas, onContaSwitch }) {
  const user = JSON.parse(localStorage.getItem('user') || '{}')
  const isTipoM = user.tipo === 'M'

  // Administrador (Master): alerta de registros no BB solicitados pelos usuários.
  const [pendentesBB, setPendentesBB] = useState({ solicitados: 0, prorrogacoes: 0, total: 0 })
  const [showPendencias, setShowPendencias] = useState(false)
  useEffect(() => {
    if (!isTipoM) return
    let vivo = true, t = null
    const contar = () => contarPendentesBB().then((n) => { if (vivo) setPendentesBB(n) }).catch(() => {})
    contar()
    const cancelar = assinarMudancasBB(() => { clearTimeout(t); t = setTimeout(contar, 500) })
    const intervalo = setInterval(contar, 60000) // garantia se o tempo real cair
    return () => { vivo = false; clearTimeout(t); clearInterval(intervalo); cancelar() }
  }, [isTipoM])

  const [activeContaId, setActiveContaId] = useState(
    () => localStorage.getItem('activeContaId') || user.id || ''
  )
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const dropdownRef = useRef(null)

  // Fechar dropdown ao clicar fora
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target)) {
        setDropdownOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  // Sincronizar com mudancas externas no localStorage
  useEffect(() => {
    const handleStorageChange = () => {
      const id = localStorage.getItem('activeContaId') || user.id || ''
      setActiveContaId(id)
    }
    window.addEventListener('contaSwitched', handleStorageChange)
    return () => window.removeEventListener('contaSwitched', handleStorageChange)
  }, [user.id])

  // Troca do Perfil Ativo (Master). O evento contaSwitched é disparado pelo
  // MainLayout depois de atualizar localStorage.user.
  const handleSwitch = (contaId) => {
    localStorage.setItem('activeContaId', contaId)
    setActiveContaId(contaId)
    setDropdownOpen(false)
    if (onContaSwitch) onContaSwitch(contaId)
  }

  const activeNome = allContas?.find(c => String(c.id) === String(activeContaId))?.nome_correntista
    || user.nome
    || user.name
    || user.cic
    || '—'

  const initials = activeNome
    ? activeNome.split(' ').slice(0, 2).map(w => w[0]).join('').toUpperCase()
    : 'CA'

  return (
    <>
    <header className="h-16 bg-[#2f2f2f] border-b border-[#616161] flex items-center justify-end px-8 sticky top-0 z-40 backdrop-blur-lg">

      <div className="flex items-center gap-3">
        {isTipoM && pendentesBB.total > 0 && (
          <button
            onClick={() => setShowPendencias(true)}
            className="bg-white text-black text-xs font-medium px-3 py-1.5 rounded shadow hover:bg-[#e5e5e5] transition"
            title={`Banco do Brasil — registros solicitados: ${pendentesBB.solicitados} · prorrogações na OPEITE a alterar: ${pendentesBB.prorrogacoes}`}
          >
            ⚠ Existem transações pendentes ({pendentesBB.total})
            {pendentesBB.prorrogacoes > 0 && (
              <span className="ml-1 font-normal">
                · {pendentesBB.prorrogacoes} prorrogação{pendentesBB.prorrogacoes > 1 ? 'ões' : ''}
              </span>
            )}
          </button>
        )}
        {/* Perfil Ativo: Master escolhe a conta; usuário vê a própria */}
        {isTipoM && allContas?.length > 0 ? (
          <select
            value={String(activeContaId)}
            onChange={(e) => handleSwitch(e.target.value)}
            title="Perfil Ativo"
            className="max-w-[280px] px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-[#7b7b7b] outline-none transition cursor-pointer"
          >
            {allContas.map(conta => (
              <option key={conta.id} value={String(conta.id)}>
                {conta.nome_correntista}{conta.cedente || conta.conta ? ` (${conta.cedente || conta.conta})` : ''}
              </option>
            ))}
          </select>
        ) : (
          <span className="max-w-[280px] truncate text-xs text-[#d1d1d1]" title="Perfil Ativo">{activeNome}</span>
        )}
        <button
          onClick={() => setShowUserMenu(!showUserMenu)}
          className="w-7 h-7 bg-[#3c3c3c] border border-[#696969] rounded-full flex items-center justify-center text-white text-xs font-semibold hover:bg-[#4a4a4a] transition cursor-pointer"
        >
          {initials}
        </button>
      </div>
    </header>
    {/* Fora do <header>: o backdrop-blur dele prenderia o modal (position: fixed). */}
    {showPendencias && <PendenciasRegistroBBModal onClose={() => setShowPendencias(false)} />}
    </>
  )
}
