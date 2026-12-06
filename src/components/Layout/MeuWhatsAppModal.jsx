import { useState, useEffect, useRef, useCallback } from 'react'
import { waMeuStatus, waMeuIniciar, waMeuDesconectar, WHATSAPP_API_BASE } from '../../services/whatsappApi'

// Conecta o WhatsApp PRÓPRIO do usuário logado (QR Code do WhatsApp).
// A sessão fica salva no backend e reconecta sozinha: o usuário só lê o QR uma vez.
export default function MeuWhatsAppModal({ onClose }) {
  const [status, setStatus] = useState({ conectado: false, iniciando: false, qrDataUrl: null, numero: null })
  const [offline, setOffline] = useState(false)
  const [erro, setErro] = useState('')
  const [loading, setLoading] = useState(false)
  const iniciouRef = useRef(false)

  const carregar = useCallback(async () => {
    try {
      const s = await waMeuStatus()
      setStatus(s); setOffline(false)
      return s
    } catch (e) {
      if (e.offline) setOffline(true)
      else setErro(e.message)
      return null
    }
  }, [])

  const conectar = useCallback(async () => {
    setErro(''); setLoading(true)
    try { setStatus(await waMeuIniciar()) }
    catch (e) { if (e.offline) setOffline(true); else setErro(e.message) }
    finally { setLoading(false) }
  }, [])

  // Ao abrir: se não estiver conectado, já pede o QR
  useEffect(() => {
    let vivo = true
    ;(async () => {
      const s = await carregar()
      if (vivo && s && !s.conectado && !s.iniciando && !iniciouRef.current) {
        iniciouRef.current = true
        conectar()
      }
    })()
    const t = setInterval(carregar, 3000)
    return () => { vivo = false; clearInterval(t) }
  }, [carregar, conectar])

  const desconectar = async () => {
    if (!confirm('Desconectar o seu WhatsApp do sistema?')) return
    setErro(''); setLoading(true)
    try { await waMeuDesconectar(); await carregar() }
    catch (e) { setErro(e.message) }
    finally { setLoading(false) }
  }

  const conectado = !!status.conectado
  const numeroFmt = status.numero ? `+${status.numero}` : ''

  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[100] p-4" onMouseDown={onClose}>
      <div className="bg-[#0a0a0a] border border-[#2a2a2a] rounded-lg w-full max-w-md" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-[#1f1f1f]">
          <div className="flex items-center gap-3">
            <span className={`inline-block w-3 h-3 rounded-full ${
              offline ? 'bg-yellow-500' : conectado ? 'bg-green-500' : 'bg-red-500'
            }`} />
            <div>
              <h2 className="text-white text-sm font-semibold">Meu WhatsApp</h2>
              <p className="text-xs text-[#666666]">
                {offline ? 'Servidor do WhatsApp indisponível'
                  : conectado ? `Conectado ${numeroFmt}`
                  : status.iniciando || loading ? 'Conectando…' : 'Desconectado'}
              </p>
            </div>
          </div>
          <button onClick={onClose} className="text-[#888] hover:text-white text-xl leading-none px-2" title="Fechar">×</button>
        </div>

        <div className="p-5">
          {offline && (
            <div className="text-sm text-yellow-400 bg-yellow-900/20 border border-yellow-800 rounded p-3">
              Não foi possível falar com o servidor do WhatsApp em <b>{WHATSAPP_API_BASE}</b>.
            </div>
          )}

          {erro && !offline && (
            <div className="text-sm text-red-400 bg-red-900/20 border border-red-800 rounded p-3 mb-3">{erro}</div>
          )}

          {!conectado && !offline && (
            <div className="flex flex-col items-center">
              {status.qrDataUrl ? (
                <>
                  <div className="bg-white p-3 rounded-lg">
                    <img src={status.qrDataUrl} alt="QR Code do WhatsApp" width={260} height={260} />
                  </div>
                  <p className="text-sm text-[#a3a3a3] mt-4 text-center">
                    No celular, abra o WhatsApp → <b>Aparelhos conectados</b> → <b>Conectar um aparelho</b> e
                    aponte para este QR Code.
                  </p>
                </>
              ) : (
                <p className="text-sm text-[#666666] py-10">
                  {status.iniciando || loading ? 'Gerando QR Code…' : 'Clique em Conectar para gerar o QR Code.'}
                </p>
              )}
              <button
                onClick={conectar}
                disabled={loading}
                className="mt-4 px-4 py-2 bg-green-600 hover:bg-green-500 text-white text-sm rounded transition disabled:opacity-50"
              >
                {status.qrDataUrl ? 'Gerar novo QR' : 'Conectar'}
              </button>
            </div>
          )}

          {conectado && (
            <>
              <div className="text-sm text-green-400 bg-green-900/20 border border-green-800 rounded p-3">
                Seu WhatsApp está conectado e continua conectado. Ao enviar um boleto pelo botão
                <b> WhatsApp</b>, ele sai deste número.
              </div>
              <button
                onClick={desconectar}
                disabled={loading}
                className="mt-4 px-4 py-2 bg-red-700 hover:bg-red-600 text-white text-sm rounded transition disabled:opacity-50"
              >
                Desconectar
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
