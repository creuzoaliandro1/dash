import { useState, useEffect } from 'react'
import { getCurrentUser, supabase } from './lib/supabase'
import LoginPage from './pages/LoginPage'
import ChangePasswordPage from './pages/ChangePasswordPage'
import DashboardPage from './pages/DashboardPage'
import BoletosPage from './pages/BoletosPage'
import EfactorPage from './pages/EfactorPage'
import ContaCaptPage from './pages/ContaCaptPage'
import ExtratoPage from './pages/ExtratoPage'
import ContabilPage from './pages/ContabilPage'
import RetornoPage from './pages/RetornoPage'
import RemessasPage from './pages/RemessasPage'
import TrocaCedentePage from './pages/TrocaCedentePage'
import AcessosPage from './pages/AcessosPage'
import CadastroPage from './pages/CadastroPage'
import ContaBmpPage from './pages/ContaBmpPage'
import BoletosBmpPage from './pages/BoletosBmpPage'
import SincronizarPage from './pages/SincronizarPage'
import WhatsAppPage from './pages/WhatsAppPage'
import RelatorioBorderosPage from './pages/RelatorioBorderosPage'
import RelatorioInadimplenciaPage from './pages/RelatorioInadimplenciaPage'
import RelatorioContaCorrentePage from './pages/RelatorioContaCorrentePage'
import ContaCorrentePage from './pages/ContaCorrentePage'
import ConsultaCpfPage from './pages/ConsultaCpfPage'
import MainLayout from './components/Layout/MainLayout'

export default function App() {
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true)
  const [currentPage, setCurrentPage] = useState('dashboard')

  useEffect(() => {
    checkUser()

    // Reage a expiração/renovação de sessão do Supabase Auth (ex.: token
    // expirado sem refresh possível) mantendo a tela de login em sincronia.
    const { data: subscription } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') {
        setUser(null)
      }
    })

    return () => subscription?.subscription?.unsubscribe()
  }, [])

  const checkUser = async () => {
    const { user } = await getCurrentUser()
    setUser(user)
    setLoading(false)
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-screen bg-black">
        <div className="text-center">
          <div className="animate-spin mb-4">
            <svg className="w-8 h-8 text-white" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
            </svg>
          </div>
          <p className="text-[#d1d1d1]">Carregando...</p>
        </div>
      </div>
    )
  }

  if (!user) {
    return <LoginPage onLoginSuccess={() => checkUser()} />
  }

  // Contas provisionadas com a senha padrão (123456) ficam presas aqui até
  // definirem uma senha própria — nenhuma outra tela é acessível antes disso.
  if (user.mustChangePassword) {
    return <ChangePasswordPage user={user} onPasswordChanged={() => checkUser()} />
  }

  // Operações (Conta Capt / E-Factor) são exclusivas de usuários Master
  const isMaster = user?.tipo === 'M'

  return (
    <MainLayout currentPage={currentPage} setCurrentPage={setCurrentPage}>
      {currentPage === 'dashboard' && <DashboardPage />}
      {currentPage === 'boletos' && <BoletosPage />}
      {currentPage === 'conta-corrente' && <ContaCorrentePage />}
      {currentPage === 'extrato' && isMaster && <ExtratoPage />}
      {currentPage === 'contabil' && isMaster && <ContabilPage />}
      {currentPage === 'conta-capt' && isMaster && <ContaCaptPage />}
      {currentPage === 'efactor' && isMaster && <EfactorPage />}
      {currentPage === 'retorno' && isMaster && <RetornoPage />}
      {currentPage === 'remessas' && isMaster && <RemessasPage />}
      {currentPage === 'troca-cedente' && isMaster && <TrocaCedentePage />}
      {currentPage === 'acessos' && isMaster && <AcessosPage />}
      {currentPage === 'sincronizar' && isMaster && <SincronizarPage />}
      {currentPage === 'cadastro' && isMaster && <CadastroPage />}
      {currentPage === 'conta-bmp' && isMaster && <ContaBmpPage />}
      {currentPage === 'boletos-bmp' && isMaster && <BoletosBmpPage />}
      {currentPage === 'whatsapp' && isMaster && <WhatsAppPage />}
      {currentPage === 'relatorio-borderos' && isMaster && <RelatorioBorderosPage />}
      {currentPage === 'relatorio-inadimplencia' && isMaster && <RelatorioInadimplenciaPage />}
      {currentPage === 'relatorio-conta-corrente' && isMaster && <RelatorioContaCorrentePage />}
      {currentPage === 'consulta-cpf' && isMaster && <ConsultaCpfPage />}
      {currentPage === 'relatorios' && <div className="text-white">Relatórios</div>}
      {currentPage === 'settings' && <div className="text-white">Configurações</div>}
    </MainLayout>
  )
}
