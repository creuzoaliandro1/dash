import { useState, useEffect, useRef } from 'react'
import { contarPendentesBB, assinarMudancasBB } from '../../services/bbCobrancaService'
import PendenciasRegistroBBModal from '../Boletos/PendenciasRegistroBBModal'
import logoCapt from '../../assets/logo-capt-digital.svg'

export default function Header({ showUserMenu, setShowUserMenu, onLogout, allContas, onContaSwitch }) {
  const user = JSON.parse(localStorage.getItem('user') || '{}')
  const isTipoM = user.tipo === 'M'

  // Administrador (Master): alerta de registros no BB solicitados pelos usuários.
  const [pendentesBB, setPendentesBB] = useState(0)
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

  const handleSwitch = (contaId) => {
    localStorage.setItem('activeContaId', contaId)
    setActiveContaId(contaId)
    setDropdownOpen(false)
    if (onContaSwitch) onContaSwitch(contaId)
    window.dispatchEvent(new Event('contaSwitched'))
  }

  const activeNome = allContas?.find(c => c.id === activeContaId)?.nome_correntista
    || user.name
    || user.cic
    || '—'

  const initials = activeNome
    ? activeNome.split(' ').slice(0, 2).map(w => w[0]).join('').toUpperCase()
    : 'CA'

  return (
    <>
    <header className="h-16 bg-[#0a0a0a] border-b border-[#1f1f1f] flex items-center justify-between px-8 sticky top-0 z-40 backdrop-blur-lg">
      <img src={logoCapt} alt="Capt Digital" className="h-11 w-auto select-none" draggable={false} />

      <div className="flex items-center gap-3">
        {isTipoM && pendentesBB > 0 && (
          <button
            onClick={() => setShowPendencias(true)}
            className="bg-white text-black text-xs font-medium px-3 py-1.5 rounded shadow hover:bg-[#e5e5e5] transition"
            title="Registros no Banco do Brasil solicitados pelos usuários"
          >
            ⚠ Existem transações pendentes ({pendentesBB})
          </button>
        )}
        <button
          onClick={() => setShowUserMenu(!showUserMenu)}
          className="w-7 h-7 bg-[#1a1a1a] border border-[#2a2a2a] rounded-full flex items-center justify-center text-white text-xs font-semibold hover:bg-[#2a2a2a] transition cursor-pointer"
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
