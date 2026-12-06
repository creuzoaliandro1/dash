import { useState, useEffect } from 'react'
import { getContaInfo } from '../services/boletoService'
import RelatorioContaCorrentePage from './RelatorioContaCorrentePage'

// Conta Corrente (menu principal, usuário e administrador): a mesma tela de
// Relatórios > Conta Corrente, fixa no cedente do perfil ativo e já carregada.
const activeContaId = () => {
  const stored = localStorage.getItem('activeContaId')
  if (stored) return stored
  return JSON.parse(localStorage.getItem('user') || '{}').id
}

export default function ContaCorrentePage() {
  const [conta, setConta] = useState(null)
  const [carregando, setCarregando] = useState(true)

  useEffect(() => {
    let ativo = true
    const carregar = async () => {
      setCarregando(true)
      const id = activeContaId()
      const { data } = id ? await getContaInfo(id) : { data: null }
      if (ativo) {
        setConta(data || null)
        setCarregando(false)
      }
    }
    carregar()
    // Troca de perfil ativo (Master): recarrega com o novo cedente
    window.addEventListener('contaSwitched', carregar)
    return () => {
      ativo = false
      window.removeEventListener('contaSwitched', carregar)
    }
  }, [])

  if (carregando && !conta) return <p className="text-sm text-[#a3a3a3]">Carregando perfil...</p>

  return (
    <RelatorioContaCorrentePage
      key={conta?.cod_cedente ?? 'sem-cedente'}
      cedenteFixo={{ codCedente: conta?.cod_cedente ?? null, nome: conta?.nome_correntista || '' }}
    />
  )
}
