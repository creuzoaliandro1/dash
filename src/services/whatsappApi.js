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

// ---- WhatsApp PRÓPRIO do usuário logado (sessão por usuário no backend) ----
const reqEu = async (path, opts = {}) => {
  const { data } = await supabase.auth.getSession()
  const token = data?.session?.access_token
  if (!token) throw new Error('Sessão expirada. Faça login novamente.')
  return req('/api/whatsapp/eu' + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + token, ...(opts.headers || {}) },
  })
}

export const waMeuStatus = () => reqEu('/status')
export const waMeuIniciar = () => reqEu('/iniciar', { method: 'POST' })
export const waMeuDesconectar = () => reqEu('/desconectar', { method: 'POST' })
export const waMeuEnviarDocumento = (telefone, base64, filename, caption) =>
  reqEu('/enviar-documento', {
    method: 'POST',
    body: JSON.stringify({ telefone, base64, filename, caption }),
  })
