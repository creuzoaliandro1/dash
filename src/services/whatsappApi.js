import { supabase } from '../lib/supabase'

// Cliente do backend Baileys (WhatsApp). A URL do backend é configurável por
// variável de ambiente VITE_WHATSAPP_API (ex.: https://meu-backend.exemplo.com).
// Em desenvolvimento cai no localhost:3001 (o `backend/` do projeto).
export const WHATSAPP_API_BASE = String(
  import.meta.env.VITE_WHATSAPP_API || 'http://localhost:3001'
).replace(/\/$/, '')

const req = async (path, opts = {}) => {
  let res
  try {
    res = await fetch(WHATSAPP_API_BASE + path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    })
  } catch (e) {
    // Falha de rede = backend fora do ar / URL errada
    const err = new Error('Backend do WhatsApp indisponível (' + WHATSAPP_API_BASE + ').')
    err.offline = true
    throw err
  }
  let data = null
  try { data = await res.json() } catch {}
  if (!res.ok) throw new Error((data && (data.erro || data.error)) || `Falha (${res.status})`)
  return data
}

export const waStatus = () => req('/api/whatsapp/status')
export const waIniciar = () => req('/api/whatsapp/iniciar', { method: 'POST' })
export const waDesconectar = () => req('/api/whatsapp/desconectar', { method: 'POST' })
export const waEnviarDocumento = (telefone, base64, filename, caption) =>
  req('/api/whatsapp/enviar-documento', {
    method: 'POST',
    body: JSON.stringify({ telefone, base64, filename, caption }),
  })

// ---- WhatsApp PRÓPRIO do usuário logado, via Elus (Edge Function elus-whatsapp) ----
// A chave do Elus fica só na Edge Function; aqui vai apenas o login do usuário.
const elus = async (acao, extra = {}) => {
  const { data, error } = await supabase.functions.invoke('elus-whatsapp', { body: { acao, ...extra } })
  if (error) {
    let msg = error.message
    try { const j = await error.context?.json?.(); if (j?.error) msg = j.error } catch {}
    throw new Error(msg)
  }
  if (data?.error) throw new Error(data.error)
  return data
}

export const waMeuStatus = () => elus('status')
export const waMeuConectar = () => elus('conectar')     // { status, numero, paginaQr, urlBase }
export const waMeuManter = () => elus('manter')
export const waMeuDesconectar = () => elus('encerrar')
export const waMeuEnviarDocumento = (telefone, base64, nome, legenda) =>
  elus('enviar', { telefone, pdfBase64: base64, nome, legenda })

// ---- WhatsApp da CAPT ("nosso"), via Elus: uma sessão compartilhada ----
// Conectar/desconectar: só Master (página WhatsApp). Enviar: todos os usuários.
const sis = { sistema: true }
export const waCaptStatus = () => elus('status', sis)
export const waCaptConectar = () => elus('conectar', sis)
export const waCaptManter = () => elus('manter', sis)
export const waCaptDesconectar = () => elus('encerrar', sis)
export const waCaptEnviarDocumento = (telefone, base64, nome, legenda) =>
  elus('enviar', { ...sis, telefone, pdfBase64: base64, nome, legenda })

// Carrega (uma vez) o script do componente de QR do Elus
let scriptElus = null
export const carregarScriptElus = (urlBase) => {
  if (window.ElusWA) return Promise.resolve(window.ElusWA)
  if (!scriptElus) {
    scriptElus = new Promise((resolve, reject) => {
      const s = document.createElement('script')
      s.src = `${urlBase}/api/wa-temp/elus-wa.js`
      s.onload = () => (window.ElusWA ? resolve(window.ElusWA) : reject(new Error('Componente do WhatsApp não carregou')))
      s.onerror = () => { scriptElus = null; reject(new Error('Servidor do WhatsApp (Elus) fora do ar')) }
      document.head.appendChild(s)
    })
  }
  return scriptElus
}
