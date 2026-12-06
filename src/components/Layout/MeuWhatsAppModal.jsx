import { useState, useEffect, useRef } from 'react'
import {
  waMeuStatus, waMeuConectar, waMeuDesconectar,
  waCaptStatus, waCaptConectar, waCaptDesconectar,
  carregarScriptElus,
} from '../../services/whatsappApi'

// Conecta o WhatsApp PRÓPRIO do usuário logado pelo Elus: o QR do Elus aparece
// embutido aqui. A conexão vale enquanto o usuário estiver logado no site
// (o MainLayout manda o sinal de vida); no "Sair" a sessão é encerrada.
// sistema=true → WhatsApp da CAPT ("nosso"), compartilhado por todos (só Master conecta).
export default function MeuWhatsAppModal({ onClose, sistema = false }) {
  const api = sistema
    ? { status: waCaptStatus, conectar: waCaptConectar, desconectar: waCaptDesconectar }
    : { status: waMeuStatus, conectar: waMeuConectar, desconectar: waMeuDesconectar }
  const [status, setStatus] = useState('carregando') // carregando | aguardando_qr | conectando | conectado | encerrada | erro
  const [numero, setNumero] = useState(null)
  const [erro, setErro] = useState('')
  const [loading, setLoading] = useState(false)
  const containerRef = useRef(null)
  const widgetRef = useRef(null)

  const removerWidget = () => {
    try { widgetRef.current?.remover?.() } catch {}
    widgetRef.current = null
  }

  const montarQr = async () => {
    setErro(''); setLoading(true)
    try {
      const s = await api.conectar()
      setNumero(s.numero || null)
      if (s.status === 'conectado') { setStatus('conectado'); return }
      setStatus(s.status || 'aguardando_qr')
      const ElusWA = await carregarScriptElus(s.urlBase)
      removerWidget()
      if (!containerRef.current) return
      widgetRef.current = ElusWA.montar({
        container: containerRef.current,
        paginaQr: s.paginaQr,
        urlBase: s.urlBase,
        compacto: false,
        altura: 460,
        onStatus: (st) => {
          if (st?.numero) setNumero(st.numero)
          if (st?.status === 'conectado') { setStatus('conectado'); removerWidget() }
          else if (st?.status === 'encerrada') {
            setStatus('encerrada')
            setErro(st.motivoFim === 'qr_nao_escaneado' ? 'O QR expirou (5 minutos). Gere outro.' : `Sessão encerrada (${st.motivoFim || 'sem motivo'}).`)
            removerWidget()
          } else if (st?.status) setStatus(st.status)
        },
      })
    } catch (e) {
      setStatus('erro'); setErro(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    let vivo = true
    ;(async () => {
      try {
        const s = await api.status()
        if (!vivo) return
        if (s.status === 'conectado') { setStatus('conectado'); setNumero(s.numero || null) }
        else montarQr()
      } catch (e) {
        if (vivo) { setStatus('erro'); setErro(e.message || String(e)) }
      }
    })()
    return () => { vivo = false; removerWidget() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const desconectar = async () => {
    if (!confirm(sistema ? 'Desconectar o WhatsApp da CAPT? Ninguém conseguirá usar o botão Enviar até conectar de novo.' : 'Desconectar o seu WhatsApp do sistema?')) return
    setErro(''); setLoading(true)
    try { await api.desconectar(); setStatus('encerrada'); setNumero(null) }
    catch (e) { setErro(e.message) }
    finally { setLoading(false) }
  }

  const conectado = status === 'conectado'
  const rotulo = {
    carregando: 'Verificando…', aguardando_qr: 'Aguardando leitura do QR', conectando: 'Conectando…',
    conectado: `Conectado${numero ? ` +${numero}` : ''}`, encerrada: 'Desconectado', erro: 'Indisponível',
  }[status] || status

  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[100] p-4" onMouseDown={onClose}>
      <div className="bg-[#2f2f2f] border border-[#555555] rounded-lg w-full max-w-lg" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-[#4c4c4c]">
          <div className="flex items-center gap-3">
            <span className={`inline-block w-3 h-3 rounded-full ${
              conectado ? 'bg-green-500' : status === 'erro' ? 'bg-yellow-500' : status === 'encerrada' ? 'bg-red-500' : 'bg-blue-500'
            }`} />
            <div>
              <h2 className="text-white text-sm font-semibold">{sistema ? 'WhatsApp da CAPT' : 'Meu WhatsApp'}</h2>
              <p className="text-xs text-[#b3b3b3]">{rotulo}</p>
            </div>
          </div>
          <button onClick={onClose} className="text-[#c4c4c4] hover:text-white text-xl leading-none px-2" title="Fechar">×</button>
        </div>

        <div className="p-5">
          {erro && (
            <div className="text-sm text-red-400 bg-red-900/20 border border-red-800 rounded p-3 mb-3">{erro}</div>
          )}

          {!conectado && (status === 'aguardando_qr' || status === 'conectando') && (
            <p className="text-sm text-[#d1d1d1] mb-3">
              No celular, abra o WhatsApp → <b>Aparelhos conectados</b> → <b>Conectar um aparelho</b> e
              aponte para o QR Code abaixo.
            </p>
          )}

          {/* Componente do Elus (iframe com o QR) */}
          <div ref={containerRef} className={conectado ? 'hidden' : ''} />

          {(status === 'encerrada' || status === 'erro') && (
            <button
              onClick={montarQr}
              disabled={loading}
              className="mt-2 px-4 py-2 bg-green-600 hover:bg-green-500 text-white text-sm rounded transition disabled:opacity-50"
            >
              {loading ? 'Aguarde…' : 'Conectar WhatsApp'}
            </button>
          )}

          {conectado && (
            <>
              <div className="text-sm text-green-400 bg-green-900/20 border border-green-800 rounded p-3">
                {sistema ? (
                  <>O WhatsApp da CAPT está conectado. O botão <b>Enviar</b> de todos os usuários sai por este
                  número.</>
                ) : (
                  <>Seu WhatsApp está conectado e fica vinculado ao seu usuário, mesmo depois de Sair. Ao enviar
                  um boleto pelo botão <b>WhatsApp</b>, ele sai deste número.</>
                )}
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
