import { useState, useEffect } from 'react'
import logoCapt from '../../assets/logo-capt-digital.svg'

export default function Sidebar({ currentPage, setCurrentPage, allContas = [], onContaSwitch }) {
  const [expandedMenu, setExpandedMenu] = useState(null)

  const user = JSON.parse(localStorage.getItem('user') || '{}')
  const isMaster = user.tipo === 'M'

  const [activeContaId, setActiveContaId] = useState(
    () => localStorage.getItem('activeContaId') || String(user.id) || ''
  )

  // Sincronizar quando outro componente dispara contaSwitched
  useEffect(() => {
    const sync = () => {
      setActiveContaId(localStorage.getItem('activeContaId') || String(user.id) || '')
    }
    window.addEventListener('contaSwitched', sync)
    return () => window.removeEventListener('contaSwitched', sync)
  }, [user.id])

  const handleContaChange = (e) => {
    const contaId = e.target.value
    setActiveContaId(contaId)
    localStorage.setItem('activeContaId', contaId)
    // NÃO dispara contaSwitched aqui — MainLayout faz isso após atualizar localStorage.user
    if (onContaSwitch) onContaSwitch(contaId)
  }

  const activeConta = allContas.find(c => String(c.id) === String(activeContaId))
  const activeNome = activeConta?.nome_correntista || user.nome || user.name || ''
  const initials = activeNome
    ? activeNome.split(' ').slice(0, 2).map(w => w[0]).join('').toUpperCase()
    : 'CA'

  const navItems = [
    {
      id: 'dashboard',
      label: 'Visão geral',
      icon: (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="3" y="3" width="7" height="7"></rect>
          <rect x="14" y="3" width="7" height="7"></rect>
          <rect x="14" y="14" width="7" height="7"></rect>
          <rect x="3" y="14" width="7" height="7"></rect>
        </svg>
      )
    },
    {
      id: 'boletos',
      label: 'Boletos',
      icon: (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
          <polyline points="14 2 14 8 20 8"></polyline>
          <line x1="12" y1="11" x2="12" y2="17"></line>
          <line x1="9" y1="14" x2="15" y2="14"></line>
        </svg>
      )
    },
    {
      // Conta Corrente — usuário e administrador: extrato do cedente do perfil ativo
      id: 'conta-corrente',
      label: 'Conta Corrente',
      icon: (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <line x1="12" y1="1" x2="12" y2="23"></line>
          <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path>
        </svg>
      )
    },
    // Extrato — visível apenas para usuários Master
    ...(isMaster ? [{
      id: 'extrato',
      label: 'Extrato',
      icon: (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="3" y="4" width="18" height="16" rx="2"></rect>
          <line x1="3" y1="10" x2="21" y2="10"></line>
          <line x1="7" y1="14" x2="14" y2="14"></line>
          <line x1="7" y1="17" x2="11" y2="17"></line>
        </svg>
      )
    }, {
      // Contábil — visível apenas para usuários Master
      id: 'contabil',
      label: 'Contábil',
      icon: (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="4" y="2" width="16" height="20" rx="2"></rect>
          <line x1="8" y1="6" x2="16" y2="6"></line>
          <line x1="8" y1="10" x2="10" y2="10"></line>
          <line x1="14" y1="10" x2="16" y2="10"></line>
          <line x1="8" y1="14" x2="10" y2="14"></line>
          <line x1="14" y1="14" x2="16" y2="14"></line>
          <line x1="8" y1="18" x2="10" y2="18"></line>
          <line x1="14" y1="18" x2="16" y2="18"></line>
        </svg>
      )
    }, {
      // Cadastro — visível apenas para usuários Master: CRUD da tabela CONTAS
      id: 'cadastro',
      label: 'Cadastro',
      icon: (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path>
          <circle cx="9" cy="7" r="4"></circle>
          <line x1="19" y1="8" x2="19" y2="14"></line>
          <line x1="16" y1="11" x2="22" y2="11"></line>
        </svg>
      )
    }, {
      // Conta — visível apenas para usuários Master: ambiente da Conta BMP (Banking as a Service)
      id: 'conta-bmp',
      label: 'Conta',
      icon: (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M3 10l9-6 9 6"></path>
          <path d="M4 10v9h16v-9"></path>
          <line x1="9" y1="14" x2="9" y2="19"></line>
          <line x1="15" y1="14" x2="15" y2="19"></line>
          <line x1="3" y1="21" x2="21" y2="21"></line>
        </svg>
      )
    }, {
      // Boletos BMP — visível apenas para usuários Master: ambiente de Boletos via API BMP
      id: 'boletos-bmp',
      label: 'Boletos BMP',
      icon: (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M4 4h16v16H4z"></path>
          <path d="M4 9h16"></path>
          <path d="M8 4v5"></path>
          <line x1="7" y1="14" x2="17" y2="14"></line>
          <line x1="7" y1="17" x2="13" y2="17"></line>
        </svg>
      )
    }, {
      // WhatsApp — visível apenas para usuários Master: conecta (via QR) o número
      // que o sistema usa para enviar boletos. O envio em si é liberado a todos.
      id: 'whatsapp',
      label: 'WhatsApp',
      icon: (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path>
        </svg>
      )
    }] : []),
  ]

  return (
    <aside className="w-[230px] bg-[#2f2f2f] border-r border-[#4c4c4c] flex flex-col h-screen sticky top-0">
      {/* Brand */}
      <div className="flex items-center gap-3 px-4 pt-4 pb-2 border-b border-[#4c4c4c] flex-shrink-0">
        <div className="flex flex-col flex-1 items-center leading-tight">
          <img src={logoCapt} alt="Capt Digital" className="h-20 w-auto select-none" draggable={false} />
          <p className="self-end text-[10px] text-[#aaaaaa] text-right mt-0.5" title="Data e hora do build (DDMM.HHMM.AA)">Versão {__APP_VERSION__}</p>
        </div>
      </div>

      {/* Perfil Ativo */}
      <div className="px-4 py-3 mt-4">
        <p className="text-xs font-semibold text-[#b3b3b3] uppercase tracking-wider mb-2">Perfil Ativo</p>
        {allContas.length > 0 ? (
          <select
            value={activeContaId}
            onChange={handleContaChange}
            className="w-full px-2 py-1.5 bg-[#353535] border border-[#555555] rounded text-white text-xs focus:border-[#696969] outline-none transition cursor-pointer"
          >
            {allContas.map(conta => (
              <option key={conta.id} value={String(conta.id)}>
                {conta.nome_correntista}
              </option>
            ))}
          </select>
        ) : (
          <p className="text-xs text-[#d1d1d1] truncate">{activeNome || 'Carregando...'}</p>
        )}
      </div>

      {/* Navigation */}
      <nav className="px-3 py-2 flex flex-col gap-1">
        <p className="text-xs font-semibold text-[#b3b3b3] uppercase tracking-wider px-2 py-2">Principal</p>
        {navItems.map((item) => (
          <button
            key={item.id}
            onClick={() => setCurrentPage(item.id)}
            className={`flex items-center gap-3 px-3 py-2 rounded text-sm font-medium transition ${
              currentPage === item.id
                ? 'bg-[#3c3c3c] text-white'
                : 'text-[#d1d1d1] hover:bg-[#353535] hover:text-white'
            }`}
          >
            {item.label}
          </button>
        ))}
      </nav>

      {/* Operations Section - visible to all users (Retorno) and Master (Conta Capt, E-Factor) */}
      <div className="px-3 py-2 mt-4 flex flex-col gap-1 border-t border-[#4c4c4c] pt-4">
        <p className="text-xs font-semibold text-[#b3b3b3] uppercase tracking-wider px-2 py-2">Operações</p>

        {/* Importar with submenu */}
        <div className="flex flex-col gap-1">
          <button
            onClick={() => setExpandedMenu(expandedMenu === 'importar' ? null : 'importar')}
            className="flex items-center justify-between px-3 py-2 text-sm font-medium text-[#d1d1d1] hover:bg-[#353535] hover:text-white rounded transition w-full"
          >
            <span>Importar</span>
            <svg
              className={`w-4 h-4 transition ${expandedMenu === 'importar' ? 'rotate-180' : ''}`}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 14l-7 7m0 0l-7-7m7 7V3" />
            </svg>
          </button>

          {expandedMenu === 'importar' && (
            <div className="pl-4 flex flex-col gap-1">
              {isMaster && (
                <>
                  <button
                    onClick={() => setCurrentPage('conta-capt')}
                    className={`flex items-center gap-3 px-3 py-2 text-sm font-medium rounded transition ${
                      currentPage === 'conta-capt'
                        ? 'bg-[#3c3c3c] text-white'
                        : 'text-[#d1d1d1] hover:bg-[#353535] hover:text-white'
                    }`}
                  >
                    Conta Capt
                  </button>
                  <button
                    onClick={() => setCurrentPage('efactor')}
                    className={`flex items-center gap-3 px-3 py-2 text-sm font-medium rounded transition ${
                      currentPage === 'efactor'
                        ? 'bg-[#3c3c3c] text-white'
                        : 'text-[#d1d1d1] hover:bg-[#353535] hover:text-white'
                    }`}
                  >
                    E-Factor
                  </button>
                </>
              )}
              <button
                onClick={() => setCurrentPage('retorno')}
                className={`flex items-center gap-3 px-3 py-2 text-sm font-medium rounded transition ${
                  currentPage === 'retorno'
                    ? 'bg-[#3c3c3c] text-white'
                    : 'text-[#d1d1d1] hover:bg-[#353535] hover:text-white'
                }`}
              >
                Retorno
              </button>
              {isMaster && (
                <button
                  onClick={() => setCurrentPage('remessas')}
                  className={`flex items-center gap-3 px-3 py-2 text-sm font-medium rounded transition ${
                    currentPage === 'remessas'
                      ? 'bg-[#3c3c3c] text-white'
                      : 'text-[#d1d1d1] hover:bg-[#353535] hover:text-white'
                  }`}
                >
                  Remessas
                </button>
              )}
              {isMaster && (
                <button
                  onClick={() => setCurrentPage('troca-cedente')}
                  className={`flex items-center gap-3 px-3 py-2 text-sm font-medium rounded transition ${
                    currentPage === 'troca-cedente'
                      ? 'bg-[#3c3c3c] text-white'
                      : 'text-[#d1d1d1] hover:bg-[#353535] hover:text-white'
                  }`}
                >
                  Troca Cedente
                </button>
              )}
            </div>
          )}
        </div>

        {isMaster && (
          <button
            onClick={() => setCurrentPage('sincronizar')}
            className={`flex items-center gap-3 px-3 py-2 text-sm font-medium rounded transition ${
              currentPage === 'sincronizar'
                ? 'bg-[#3c3c3c] text-white'
                : 'text-[#d1d1d1] hover:bg-[#353535] hover:text-white'
            }`}
          >
            Sincronizar
          </button>
        )}

        {/* Relatórios with submenu — visível apenas para usuários Master */}
        {isMaster && (
          <div className="flex flex-col gap-1">
            <button
              onClick={() => setExpandedMenu(expandedMenu === 'relatorios' ? null : 'relatorios')}
              className="flex items-center justify-between px-3 py-2 text-sm font-medium text-[#d1d1d1] hover:bg-[#353535] hover:text-white rounded transition w-full"
            >
              <span>Relatórios</span>
              <svg
                className={`w-4 h-4 transition ${expandedMenu === 'relatorios' ? 'rotate-180' : ''}`}
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 14l-7 7m0 0l-7-7m7 7V3" />
              </svg>
            </button>

            {expandedMenu === 'relatorios' && (
              <div className="pl-4 flex flex-col gap-1">
                <button
                  onClick={() => setCurrentPage('relatorio-borderos')}
                  className={`flex items-center gap-3 px-3 py-2 text-sm font-medium rounded transition ${
                    currentPage === 'relatorio-borderos'
                      ? 'bg-[#3c3c3c] text-white'
                      : 'text-[#d1d1d1] hover:bg-[#353535] hover:text-white'
                  }`}
                >
                  Borderôs
                </button>
                <button
                  onClick={() => setCurrentPage('relatorio-inadimplencia')}
                  className={`flex items-center gap-3 px-3 py-2 text-sm font-medium rounded transition ${
                    currentPage === 'relatorio-inadimplencia'
                      ? 'bg-[#3c3c3c] text-white'
                      : 'text-[#d1d1d1] hover:bg-[#353535] hover:text-white'
                  }`}
                >
                  Responsabilidade
                </button>
                <button
                  onClick={() => setCurrentPage('relatorio-conta-corrente')}
                  className={`flex items-center gap-3 px-3 py-2 text-sm font-medium rounded transition ${
                    currentPage === 'relatorio-conta-corrente'
                      ? 'bg-[#3c3c3c] text-white'
                      : 'text-[#d1d1d1] hover:bg-[#353535] hover:text-white'
                  }`}
                >
                  Conta Corrente
                </button>
                <button
                  onClick={() => setCurrentPage('consulta-cpf')}
                  className={`flex items-center gap-3 px-3 py-2 text-sm font-medium rounded transition ${
                    currentPage === 'consulta-cpf'
                      ? 'bg-[#3c3c3c] text-white'
                      : 'text-[#d1d1d1] hover:bg-[#353535] hover:text-white'
                  }`}
                >
                  Consulta CPF
                </button>
              </div>
            )}
          </div>
        )}

        {isMaster && (
          <button
            onClick={() => setCurrentPage('acessos')}
            className={`flex items-center gap-3 px-3 py-2 text-sm font-medium rounded transition ${
              currentPage === 'acessos'
                ? 'bg-[#3c3c3c] text-white'
                : 'text-[#d1d1d1] hover:bg-[#353535] hover:text-white'
            }`}
          >
            Acessos
          </button>
        )}
      </div>

      {/* Footer */}
      <div className="mt-auto px-3 py-3 border-t border-[#4c4c4c]">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 bg-[#3c3c3c] border border-[#555555] rounded-full flex items-center justify-center text-white text-xs font-semibold flex-shrink-0">
            {initials}
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-xs text-white font-medium truncate">{activeNome || 'Usuário'}</p>
            <p className="text-xs text-[#b3b3b3] truncate">{isMaster ? 'Master' : 'Usuário'}</p>
          </div>
        </div>
      </div>
    </aside>
  )
}
