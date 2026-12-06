import { useState, useEffect, useCallback } from 'react'
import { waCaptStatus } from '../services/whatsappApi'
import MeuWhatsAppModal from '../components/Layout/MeuWhatsAppModal'

// Página do WhatsApp (apenas Master): conecta o WhatsApp da CAPT pelo QR do Elus.
// Enquanto essa sessão estiver ativa no Elus, TODOS os usuários enviam boletos
// por esse número (botão "Enviar"). Não depende de servidor local.
export default function WhatsAppPage() {
  const [status, setStatus] = useState(null) // { status, numero, motivoFim }
  const [erro, setErro] = useState('')
  const [abrir, setAbrir] = useState(false)

  const carregar = useCallback(async () => {
    try { setStatus(await waCaptStatus()); setErro('') }
    catch (e) { setErro(e.message || String(e)) }
  }, [])

  useEffect(() => {
    carregar()
    const t = setInterval(carregar, 15000)
    return () => clearInterval(t)
  }, [carregar])

  const st = status?.status
  const conectado = st === 'conectado'
  const rotulo = !status ? 'Verificando…'
    : conectado ? `Conectado${status.numero ? ` +${status.numero}` : ''}`
    : st === 'aguardando_qr' ? 'Aguardando leitura do QR'
    : st === 'conectando' ? 'Conectando…'
    : 'Desconectado'

  return (
    <div className="max-w-3xl">
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-white">WhatsApp da CAPT</h1>
        <p className="text-sm text-[#b3b3b3] mt-1">
          Conecte o WhatsApp da CAPT (pelo Elus). Uma vez conectado aqui, o botão <b>Enviar</b> de
          todos os usuários envia os boletos por este número.
        </p>
      </div>

      <div className="bg-[#2f2f2f] border border-[#616161] rounded-lg p-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <span className={`inline-block w-3 h-3 rounded-full ${
              erro ? 'bg-yellow-500' : conectado ? 'bg-green-500' : 'bg-red-500'
            }`} />
            <div>
              <p className="text-white font-medium">{erro ? 'Indisponível' : rotulo}</p>
              {status?.motivoFim && !conectado && (
                <p className="text-xs text-[#b3b3b3]">Última sessão encerrada: {status.motivoFim}</p>
              )}
            </div>
          </div>
          <button
            onClick={() => setAbrir(true)}
            className={`px-4 py-2 text-white text-sm rounded transition ${
              conectado ? 'bg-[#414141] border border-[#707070] hover:border-[#696969]' : 'bg-green-600 hover:bg-green-500'
            }`}
          >
            {conectado ? 'Gerenciar' : 'Conectar'}
          </button>
        </div>

        {erro && (
          <div className="mt-4 text-sm text-red-400 bg-red-900/20 border border-red-800 rounded p-3">{erro}</div>
        )}

        <p className="mt-4 text-xs text-[#b3b3b3]">
          A conexão é mantida automaticamente. Se ela cair (por exemplo, quando o Elus reinicia),
          basta conectar de novo e ler o QR.
        </p>
      </div>

      {abrir && <MeuWhatsAppModal sistema onClose={() => { setAbrir(false); carregar() }} />}
    </div>
  )
}
