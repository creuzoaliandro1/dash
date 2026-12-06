import makeWASocket, { DisconnectReason, useMultiFileAuthState } from '@whiskeysockets/baileys'
import P from 'pino'
import path from 'path'
import { fileURLToPath } from 'url'
import fs from 'fs'
import QRCode from 'qrcode'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// Sessões do WhatsApp (Baileys), uma por id:
//  - 'master'        → WhatsApp do sistema ("nosso"), credenciais em backend/.auth
//  - 'u_<userId>'    → WhatsApp próprio de cada usuário, em backend/.auth-usuarios/<userId>
// As credenciais ficam no disco: ao reiniciar o backend, restaurarSessoes()
// reconecta todas sem pedir QR de novo. Quedas reconectam sozinhas.
export const SESSAO_MASTER = 'master'
const PASTA_USUARIOS = path.join(__dirname, '..', '.auth-usuarios')

const sessoes = new Map() // id -> { sock, qrDataUrl, conectado, iniciando, numero, tentativas }

const pastaDaSessao = (id) =>
  id === SESSAO_MASTER
    ? path.join(__dirname, '..', '.auth')
    : path.join(PASTA_USUARIOS, id.replace(/^u_/, '').replace(/[^\w-]/g, ''))

const estado = (id) => {
  if (!sessoes.has(id)) {
    sessoes.set(id, { sock: null, qrDataUrl: null, conectado: false, iniciando: false, numero: null, tentativas: 0 })
  }
  return sessoes.get(id)
}

export const sessaoDoUsuario = (userId) => 'u_' + String(userId).replace(/[^\w-]/g, '')

// Número no padrão do WhatsApp (55 + DDD + número @s.whatsapp.net)
const formatPhoneNumber = (phone) => {
  let cleaned = String(phone).replace(/\D/g, '')
  if (cleaned.length <= 11) cleaned = '55' + cleaned // DDD + número, sem o país
  return cleaned + '@s.whatsapp.net'
}

// Inicia (ou retoma) a conexão de uma sessão
export const iniciarWhatsApp = async (id = SESSAO_MASTER) => {
  const s = estado(id)
  if (s.sock && s.conectado) return s.sock
  if (s.iniciando) return s.sock
  s.iniciando = true

  try {
    const authFolder = pastaDaSessao(id)
    fs.mkdirSync(authFolder, { recursive: true })
    const { state, saveCreds } = await useMultiFileAuthState(authFolder)

    // Configuração padrão do Baileys 7 (navegador/versão customizados fazem o
    // WhatsApp recusar a conexão com 405/428 antes de emitir o QR).
    const sock = makeWASocket({
      auth: state,
      logger: P({ level: 'warn' }),
    })
    s.sock = sock

    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', async (update) => {
      if (s.sock !== sock) return // socket antigo, já substituído
      const { connection, lastDisconnect, qr } = update
      console.log(`[WhatsApp:${id}] connection.update →`, connection || '(sem status)', '| qr?', !!qr)

      if (qr) {
        try { s.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 }) }
        catch (e) { s.qrDataUrl = null; console.error(`[WhatsApp:${id}] Falha ao gerar QR:`, e?.message) }
        s.conectado = false
      }

      if (connection === 'open') {
        s.conectado = true
        s.iniciando = false
        s.qrDataUrl = null
        s.tentativas = 0
        s.numero = String(sock.user?.id || '').split(':')[0].split('@')[0] || null
        console.log(`[WhatsApp:${id}] Conectado (${s.numero || '?'})`)
      } else if (connection === 'close') {
        s.conectado = false
        s.iniciando = false
        const statusCode = lastDisconnect?.error?.output?.statusCode
        const deslogado = statusCode === DisconnectReason.loggedOut
        console.log(`[WhatsApp:${id}] Conexão fechada. statusCode:`, statusCode, '| motivo:', lastDisconnect?.error?.message)
        if (deslogado) {
          // Desconectado pelo celular: limpa credenciais (próximo login pede QR novo)
          s.sock = null; s.qrDataUrl = null; s.numero = null
          try { fs.rmSync(authFolder, { recursive: true, force: true }) } catch {}
        } else {
          // Mantém a conexão: reconecta com espera crescente (máx. 60s)
          s.tentativas += 1
          const espera = Math.min(60000, 2000 * s.tentativas)
          setTimeout(() => { if (s.sock === sock) { s.sock = null; iniciarWhatsApp(id).catch(() => {}) } }, espera)
        }
      }
    })

    return sock
  } catch (error) {
    s.iniciando = false
    console.error(`[WhatsApp:${id}] Erro ao iniciar conexão:`, error)
    throw error
  }
}

const temCredenciais = (id) => fs.existsSync(path.join(pastaDaSessao(id), 'creds.json'))

// Na subida do backend: reconecta todas as sessões já autenticadas
export const restaurarSessoes = async () => {
  const ids = []
  if (temCredenciais(SESSAO_MASTER)) ids.push(SESSAO_MASTER)
  if (fs.existsSync(PASTA_USUARIOS)) {
    for (const d of fs.readdirSync(PASTA_USUARIOS)) {
      const id = 'u_' + d
      if (temCredenciais(id)) ids.push(id)
    }
  }
  for (const id of ids) {
    console.log(`[WhatsApp] Restaurando sessão ${id}`)
    iniciarWhatsApp(id).catch(e => console.error(`[WhatsApp:${id}] Falha ao restaurar:`, e?.message))
  }
  return ids
}

// Garante socket aberto antes de enviar
const garantirSock = async (id) => {
  const s = estado(id)
  if (s.sock && s.conectado) return s.sock
  if (!temCredenciais(id)) {
    throw new Error(id === SESSAO_MASTER
      ? 'WhatsApp do sistema não está conectado. Conecte-o (QR) na página WhatsApp.'
      : 'Seu WhatsApp não está conectado. Clique no seu avatar → Conectar WhatsApp.')
  }
  await iniciarWhatsApp(id)
  for (let i = 0; i < 50 && !s.conectado; i++) await new Promise(r => setTimeout(r, 200))
  if (!s.conectado) throw new Error('WhatsApp ainda reconectando. Tente novamente em alguns segundos.')
  return s.sock
}

export const enviarMensagemWhatsApp = async (telefone, mensagem, id = SESSAO_MASTER) => {
  const sock = await garantirSock(id)
  const jid = formatPhoneNumber(telefone)
  console.log(`[WhatsApp:${id}] Enviando mensagem para ${jid}`)
  const result = await sock.sendMessage(jid, { text: mensagem })
  return { success: true, messageId: result.key.id, timestamp: new Date().toISOString() }
}

// Documento (PDF) — base64 puro ou data URL
export const enviarDocumentoWhatsApp = async (telefone, base64, filename, caption, id = SESSAO_MASTER) => {
  const sock = await garantirSock(id)
  const jid = formatPhoneNumber(telefone)
  const b64 = String(base64 || '').replace(/^data:.*;base64,/, '')
  if (!b64) throw new Error('Documento (base64) não informado')
  const buffer = Buffer.from(b64, 'base64')
  console.log(`[WhatsApp:${id}] Enviando documento (${buffer.length} bytes) para ${jid}`)
  const msg = { document: buffer, mimetype: 'application/pdf', fileName: filename || 'documento.pdf' }
  if (caption) msg.caption = caption
  const result = await sock.sendMessage(jid, msg)
  return { success: true, messageId: result.key.id, timestamp: new Date().toISOString() }
}

export const obterStatusWhatsApp = (id = SESSAO_MASTER) => {
  const s = estado(id)
  return {
    conectado: s.conectado,
    iniciando: s.iniciando,
    qrDataUrl: s.qrDataUrl || null,
    numero: s.numero || null,
    temSessao: temCredenciais(id),
  }
}

export const desconectarWhatsApp = async (id = SESSAO_MASTER) => {
  const s = estado(id)
  const sock = s.sock
  s.sock = null
  s.conectado = false; s.qrDataUrl = null; s.iniciando = false; s.numero = null; s.tentativas = 0
  if (sock) { try { await sock.logout() } catch {} try { sock.end?.() } catch {} }
  try { fs.rmSync(pastaDaSessao(id), { recursive: true, force: true }) } catch {}
  console.log(`[WhatsApp:${id}] Desconectado`)
}
