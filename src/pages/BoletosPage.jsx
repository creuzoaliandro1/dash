import { useState, useEffect, useCallback, useRef } from 'react'
import * as XLSX from 'xlsx'
import BoletoFormModal from '../components/Boletos/BoletoFormModal'
import BoletoTable, { getAntecipaStatus, getContaStatus, getAssinaStatus } from '../components/Boletos/BoletoTable'
import FileUpload from '../components/Boletos/FileUpload'
import ImportPreview from '../components/Boletos/ImportPreview'
import { processFilesForPreview } from '../services/importService'
import { createBoleto, updateBoleto, updateBoletosByLancamentos, getBoletos, deleteBoleto, deletarBoletosJaRegistrados, createRemessa, uploadRemessaCNAB400, getContaInfo, incrementContaCnab400, getContaRemessaCount, getAllContas, getOPEITEByCedente, criarAntecipacao, importOpeiteToBoletos, retornarAntecipacao, getBoletosDoBordero, getBorderoData, getBoletosImportadosUnificados, markBoletosRemessa, checkBoletosJaRegistrados, checkBoletosJaGerados, regenerarNumeracaoBoletos, autoImportarParaCapt, insertCaptAssina, uploadAnexoBoleto, getRetContacaptFiltro, getContaCaptCapital, vincularRetPorCaptRegistrado, vincularRetPorTituloValor, vincularRetPorVencTitulo, realinharLancaPorNossoNumero, backfillCorrentistaRet, recomputarStatusRet, syncTrocaCedentePorCaptRegistrado } from '../services/boletoService'
import { supabase } from '../lib/supabase'
import { registrarBoletosBB, solicitarRegistroBB, assinarMudancasBB } from '../services/bbCobrancaService'
import { nossoNumeroExibido } from '../utils/boletoBB'
import { generateMultipleBoletoPDFs, generateCNAB400RemittanceFile, generateCNAB400TrocaCedenteFile, linhaDigitavelParaCodigoBarras } from '../utils/boleto'
import { buscarRegistradosDasLinhas, codSacadoPorLancamento, carregarSacadosEndereco, carregarSacadosPorCic, captParaBoletoRemessa, faltasEnderecoBoleto, gerarRemessaCaptCapital } from '../services/remessaCaptCapital'
import { validarDadosSacado, completarSacadoPeloPerfil, perfilParaSacado } from '../utils/validarSacado'
import { createAndDownloadZip } from '../utils/zipUtils'
import { generateDuplicataPDF, generateCessaoDireitosBlob } from '../utils/duplicata'
import { criarDocumentoAssinatura, CAPT_SIGNER, syncZapSignPendentes } from '../services/zapsignService'
import { buildDuplicatasBoletosBlob, buildBorderoBlobs, buildPdfCompletoSemBoletos } from '../utils/assinaturaDocs'
import { enviarLinkBorderoWhatsApp } from '../utils/whatsappUtils'
import ZapsignModal from '../components/Boletos/ZapsignModal'
import ContaRegistradoTable from '../components/Boletos/ContaRegistradoTable'
import BancoBrasilTable from '../components/Boletos/BancoBrasilTable'
import EnviarDocumentoModal from '../components/Boletos/EnviarDocumentoModal'

// Codigos de ocorrencia do retorno CNAB400 (BMP) — usados no filtro de Ocorrencia.
const OCORRENCIAS = {
  '02': 'Entrada confirmada', '03': 'Entrada rejeitada', '06': 'Liquidacao normal',
  '09': 'Baixado automaticamente', '10': 'Baixado pelo banco', '11': 'Em ser (pendente)',
  '12': 'Abatimento concedido', '13': 'Abatimento cancelado', '14': 'Protesto do titulo',
  '16': 'Protesto rejeitado', '17': 'Liquidacao apos baixa', '18': 'Acerto depositaria',
  '21': 'Acerto controle participante', '22': 'Pagamento cancelado', '24': 'Rejeitado - CEP irregular',
  '27': 'Baixa rejeitada', '28': 'Debito tarifas/custas', '29': 'Ocorrencias do pagador',
  '32': 'Instrucao rejeitada', '40': 'Estorno de pagamento',
}

// Barra de progresso do CNAB400 isolada: timer proprio que calcula a % pelo
// TEMPO DECORRIDO (1% + 3% por segundo, ate 95%). Por ser um componente pequeno,
// o tick nao depende do re-render pesado do BoletosPage; e por ser baseado em
// tempo, se auto-corrige mesmo que algum tick seja perdido num bloqueio breve.
const CnabProgressBar = ({ label, status }) => {
  const [pct, setPct] = useState(1)
  const startRef = useRef(Date.now())
  useEffect(() => {
    if (status !== 'running') return
    const calc = () => {
      const seg = Math.floor((Date.now() - startRef.current) / 1000)
      setPct(Math.min(95, 1 + seg * 3))
    }
    calc()
    const id = setInterval(calc, 250)
    return () => clearInterval(id)
  }, [status])
  const shown = status === 'done' ? 100 : pct
  return (
    <div className="space-y-2">
      <div className="w-full h-2.5 bg-[#353535] border border-[#696969] rounded-full overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-300 ease-out ${
            status === 'error' ? 'bg-red-500' : 'bg-white'
          }`}
          style={{ width: `${shown}%` }}
        />
      </div>
      <div className="flex justify-between items-center gap-3">
        <span className="text-[#d1d1d1] text-xs">{label}</span>
        <span className="text-[#b3b3b3] text-xs font-mono">{Math.round(shown)}%</span>
      </div>
    </div>
  )
}

export default function BoletosPage() {
  const [showModal, setShowModal] = useState(false)
  const [boletos, setBoletos] = useState([])
  const [editingBoleto, setEditingBoleto] = useState(null)
  const [loading, setLoading] = useState(false)
  const [importStatus, setImportStatus] = useState(null)
  const [showImportResult, setShowImportResult] = useState(false)
  const [showPreview, setShowPreview] = useState(false)
  const [previewData, setPreviewData] = useState([])
  const [searchTerm, setSearchTerm] = useState('')
  const [statusFilter, setStatusFilter] = useState('todos')
  const [selectedRows, setSelectedRows] = useState(new Set())
  const [openActionsMenu, setOpenActionsMenu] = useState(false)
  // Boleto selecionado para envio (E-mail/WhatsApp) via menu Ações
  const [enviarBoleto, setEnviarBoleto] = useState(null)
  const [generatingZip, setGeneratingZip] = useState(false)
  const [generatingCNAB400, setGeneratingCNAB400] = useState(false)
  const [cnab400Confirm, setCnab400Confirm] = useState(null) // { titulos, tipoOperacao, boletosParaRemessa }
  const [cnab400Regenerar, setCnab400Regenerar] = useState(null) // { titulos, tipoOperacao, boletosParaRemessa }
  const [cnab400Progress, setCnab400Progress] = useState(null) // { label, status: 'running'|'done'|'error' }
  const cnab400RunningRef = useRef(false)
  const pintarFrameCnab = () =>
    new Promise((r) =>
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))
        : setTimeout(r, 0)
    )
  // Abre o popup. O avanco da barra (1% + 3%/s) fica no CnabProgressBar (timer
  // proprio baseado em tempo decorrido) — assim o re-render pesado do
  // BoletosPage nao trava a contagem.
  const iniciarBarraCnab = async (label) => {
    if (cnab400RunningRef.current) {
      setCnab400Progress((p) => (p ? { ...p, label } : p))
      return
    }
    cnab400RunningRef.current = true
    setCnab400Progress({ label, status: 'running' })
    await pintarFrameCnab()
  }
  const rotularBarraCnab = (label) =>
    setCnab400Progress((p) => (p ? { ...p, label } : p))
  const concluirBarraCnab = (label) => {
    cnab400RunningRef.current = false
    setCnab400Progress({ label, status: 'done' })
    setTimeout(() => setCnab400Progress(null), 900)
  }
  const erroBarraCnab = (label) => {
    cnab400RunningRef.current = false
    setCnab400Progress({ label, status: 'error' })
  }
  const fecharBarraCnab = () => {
    cnab400RunningRef.current = false
    setCnab400Progress(null)
  }
  const [processandoAntecipacao, setProcessandoAntecipacao] = useState(false)
  const [importingOpeite, setImportingOpeite] = useState(false)
  // Modal de importação Efactor (com opção de importar para outro cedente)
  const [showEfactorImportModal, setShowEfactorImportModal] = useState(false)
  const [efactorImportRecords, setEfactorImportRecords] = useState([])
  const [efactorImportStep, setEfactorImportStep] = useState('choice') // 'choice' | 'selectProfile'
  const [efactorImportTargetId, setEfactorImportTargetId] = useState('')
  const [assinandoZapsign, setAssinandoZapsign] = useState(false)
  const [showZapsignModal, setShowZapsignModal] = useState(false)
  const [showAssinarSub, setShowAssinarSub] = useState(false)
  const [showCnab400Sub, setShowCnab400Sub] = useState(false)
  const [registrandoBB, setRegistrandoBB] = useState(false)
  const [showRelatorioSub, setShowRelatorioSub] = useState(false)
  const [assinarMode, setAssinarMode] = useState(null) // 'com' | 'sem'
  const [retornandoAntecipacao, setRetornandoAntecipacao] = useState(false)
  const [contaData, setContaData] = useState(null)
  const [dataEmissaoInicio, setDataEmissaoInicio] = useState('')
  const [dataEmissaoFim, setDataEmissaoFim] = useState('')
  const [dataVencimentoInicio, setDataVencimentoInicio] = useState('')
  const [dataVencimentoFim, setDataVencimentoFim] = useState('')
  const [dataGeradoInicio, setDataGeradoInicio] = useState('')
  const [dataGeradoFim, setDataGeradoFim] = useState('')
  const [filterType, setFilterType] = useState('emissao')
  const [showFiltroMenu, setShowFiltroMenu] = useState(false)
  const [syncingZap, setSyncingZap] = useState(false)
  const [dataRegistroInicio, setDataRegistroInicio] = useState('')
  const [dataRegistroFim, setDataRegistroFim] = useState('')
  const [dataAntecipadoInicio, setDataAntecipadoInicio] = useState('')
  const [dataAntecipadoFim, setDataAntecipadoFim] = useState('')
  // Filtro de STATUS por checkbox (inicia somente "Pendentes" marcado)
  const [statusChecks, setStatusChecks] = useState({ pago: false, cancelado: false, pendente: true })
  // Filtro de flags por checkbox (Antecipa / Registro / Assina — todos iniciam marcados).
  // Regra: checkbox marcado = não filtra por essa flag (mostra os "sim" e os "não");
  // checkbox desmarcado = mostra somente os que NÃO têm aquela flag confirmada (estado "verde").
  const [statusFlags, setStatusFlags] = useState({ antecipa: true, registro: true, assina: true })
  const [efactorActive, setEfactorActive] = useState(false)
  const [contaCaptActive, setContaCaptActive] = useState(false)
  // Modo Banco do Brasil: boletos registrados no BB, consultados ao vivo na API
  const [bbActive, setBbActive] = useState(false)
  const [captReloadKey, setCaptReloadKey] = useState(0)
  // Filtro "Devolvidos": inicia desmarcado; marcado, exibe também os títulos
  // devolvidos ao cedente (capt_registrado.status = 'devolvido').
  const [showDevolvidos, setShowDevolvidos] = useState(false)

  // Obter tipo de usuário e conta selecionada
  const user = JSON.parse(localStorage.getItem('user') || '{}')
  const userType = user.tipo || 'U'
  const selectedContaId = localStorage.getItem('activeContaId') || user.id
  const [allContas, setAllContas] = useState([])

  // Dados de RET_CONTACAPT para os filtros de Cedente / Ocorrencia / Dt. Ocorrencia
  const [retByLanc, setRetByLanc] = useState({})
  const [cedenteOptions, setCedenteOptions] = useState([])
  const [ocorrenciaOptions, setOcorrenciaOptions] = useState([])
  const [dataOcorrenciaInicio, setDataOcorrenciaInicio] = useState('')
  const [dataOcorrenciaFim, setDataOcorrenciaFim] = useState('')
  const [numLancInicio, setNumLancInicio] = useState('')
  const [numLancFim, setNumLancFim] = useState('')
  const [vrTituloInicio, setVrTituloInicio] = useState('')
  const [vrTituloFim, setVrTituloFim] = useState('')
  const [cedenteFiltro, setCedenteFiltro] = useState('')
  const [ocorrenciaFiltro, setOcorrenciaFiltro] = useState('')

  useEffect(() => {
    getRetContacaptFiltro().then(({ data }) => {
      const rows = data || []
      const byLanc = {}
      const ceds = new Set()
      const ocos = new Set()
      for (const r of rows) {
        const ced = (r.CONTA_CEDENTE == null ? '' : String(r.CONTA_CEDENTE)).trim()
        const oco = (r.OCORRENCIA == null ? '' : String(r.OCORRENCIA)).trim()
        const dt = r.DT_OCORRENCIA || ''
        if (ced) ceds.add(ced)
        if (oco) ocos.add(oco)
        const lanc = r.NUM_LANCA == null ? '' : String(r.NUM_LANCA).trim()
        if (lanc) {
          if (!byLanc[lanc]) byLanc[lanc] = []
          byLanc[lanc].push({ cedente: ced, ocorrencia: oco, dt })
        }
      }
      setRetByLanc(byLanc)
      setCedenteOptions([...ceds].sort())
      setOcorrenciaOptions([...new Set([...Object.keys(OCORRENCIAS), ...ocos])].sort())
    }).catch(err => console.warn('[BoletosPage] getRetContacaptFiltro:', err?.message))
  }, [])

  const normConta = (v) => {
    const t = String(v == null ? '' : v).trim()
    return t.replace(/^0+/, '') || t
  }
  const contaNomePorCedente = (ced) => {
    const key = normConta(ced)
    const hit = allContas.find(c => normConta(c.conta) === key || normConta(c.cedente) === key)
    return hit ? hit.nome_correntista : ''
  }

  // Debug: log do tipo de usuário
  useEffect(() => {
    console.log('[BoletosPage] Debug - userType:', userType, 'user:', user)
  }, [userType])

  // Carregar contas se for Master
  useEffect(() => {
    console.log('[BoletosPage] useEffect getAllContas - userType:', userType)
    if (userType === 'M') {
      console.log('[BoletosPage] Usuário é Master, chamando getAllContas()...')
      getAllContas().then(({ data, error }) => {
        console.log('[BoletosPage] getAllContas retornou:', { dataLength: data?.length, data, error })
        if (error) {
          console.error('[BoletosPage] ERRO na resposta:', error)
          return
        }
        if (data && data.length > 0) {
          console.log('[BoletosPage] ✅ Contas carregadas com sucesso! Total:', data.length)
          console.log('[BoletosPage] PRIMEIRA CONTA - TODOS OS CAMPOS:')
          console.log(JSON.stringify(data[0], null, 2))
          console.log('[BoletosPage] Resumo das 3 primeiras contas:')
          data.slice(0, 3).forEach((c, idx) => {
            console.log(`  Conta ${idx}:`, {
              id: c.id,
              cedente: c.cedente,
              conta: c.conta,
              nome_correntista: c.nome_correntista,
              cic: c.cic,
              all_keys: Object.keys(c)
            })
          })
          console.log('[BoletosPage] Chamando setAllContas com', data.length, 'contas')
          setAllContas(data)
        } else {
          console.warn('[BoletosPage] ⚠️ getAllContas retornou vazio ou undefined:', data)
        }
      }).catch(err => {
        console.error('[BoletosPage] ❌ Erro ao carregar contas:', err)
      })
    } else {
      console.log('[BoletosPage] Usuário NÃO é Master, pulando getAllContas(). userType:', userType)
    }
  }, [userType])

  // Lê o ID ativo sempre do localStorage (sem stale closure)
  // Priorita activeContaId (usado quando tipo M troca de perfil), fallback para user.id
  const getActiveContaId = useRef(() => {
    const stored = localStorage.getItem('activeContaId')
    if (stored) return stored
    const u = JSON.parse(localStorage.getItem('user') || '{}')
    return u.id
  }).current

  const loadContaData = useCallback(async () => {
    const activeId = getActiveContaId()
    if (!activeId) return
    const { data } = await getContaInfo(activeId)
    setContaData(data || null)
  }, [])

  // { silencioso: true }: recarrega sem o "carregando" (atualização em tempo real).
  const loadBoletos = useCallback(async (opts) => {
    const silencioso = opts?.silencioso === true
    if (!silencioso) setLoading(true)
    try {
      const activeId = getActiveContaId()
      console.log('[BoletosPage] loadBoletos para conta:', activeId, 'Efactor:', efactorActive)

      if (efactorActive) {
        // Carregar dados do Efactor (OPEITE)
        const resultado = await carregarOPEITE(activeId, contaData)
        setBoletos(resultado.data || [])
      } else {
        // Modo "Importados": visão unificada de capt_boletos + capt_registrado + OPEITE
        // (match por valor+vencimento+cic; prioridade registrado > OPEITE > boletos).
        // Garante ter o cedente/cod_cedente da conta para filtrar registrado/OPEITE.
        let conta = contaData
        if (!conta && activeId) {
          const { data } = await getContaInfo(activeId)
          conta = data || { id: activeId }
        }
        const resultado = await getBoletosImportadosUnificados(conta || { id: activeId })
        setBoletos(resultado.data || [])
      }
    } catch (err) {
      console.error('Erro ao carregar boletos:', err)
      if (!silencioso) setBoletos([])
    }
    if (!silencioso) setLoading(false)
  }, [efactorActive, contaData])

  // Registro no BB em tempo real: solicitação criada (amarelo), confirmada (verde) ou
  // excluída — recarrega a lista em silêncio (pequeno atraso para juntar os eventos).
  useEffect(() => {
    let t = null
    const cancelar = assinarMudancasBB(() => {
      clearTimeout(t)
      t = setTimeout(() => loadBoletos({ silencioso: true }), 800)
    })
    return () => { clearTimeout(t); cancelar() }
  }, [loadBoletos])

  // Sincroniza tudo: ZapSign (Assina), limpa boletos já registrados (Registro) e recarrega (Antecipa)
  const handleSyncZapSign = async (silent = false) => {
    if (syncingZap) return
    setSyncingZap(true)
    try {
      const activeId = getActiveContaId()
      const msgs = []

      // 1. Assinaturas ZapSign
      const { atualizados, error: zapErr } = await syncZapSignPendentes(activeId)
      if (zapErr) {
        console.warn('[Sync] ZapSign erro:', zapErr)
      } else if (atualizados > 0) {
        msgs.push(`${atualizados} assinatura(s) confirmada(s)`)
      }

      // 2. Remove de capt_boletos os registros que já aparecem em capt_registrado
      const { excluidos, error: regErr } = await deletarBoletosJaRegistrados(activeId)
      if (regErr) {
        console.warn('[Sync] Registro erro:', regErr)
      } else if (excluidos > 0) {
        msgs.push(`${excluidos} boleto(s) migrado(s) para Registrado`)
      }

      // 3. Clique manual: roda em sequência as rotinas de capt_registrado e RET_CONTACAPT
      //    (no carregamento silencioso da página fica só o passo rápido acima).
      if (!silent) {
        const passo = async (nome, fn) => {
          try {
            const r = await fn()
            if (r?.error) { msgs.push(`${nome}: erro (${r.error.message || r.error})`); return null }
            return r
          } catch (e) {
            msgs.push(`${nome}: erro (${e?.message || e})`)
            return null
          }
        }
        // 3a. capt_registrado.num_lanca a partir da OPEITE
        const nl = await passo('Nº Lançamento Conta Capt', () => supabase.rpc('sync_num_lanca_capt_registrado'))
        if (nl) msgs.push(`Conta Capt — Nº Lançamento preenchido: ${nl.data ?? 0}`)
        // 3b. RET_CONTACAPT — vínculo de NUM_LANCA
        const r0 = await passo('Vínculo via Conta Capt', vincularRetPorCaptRegistrado)
        const r1 = await passo('Vínculo Nº Título+Valor', vincularRetPorTituloValor)
        const r2 = await passo('Vínculo Vencimento+Nº Título', vincularRetPorVencTitulo)
        const ra = await passo('Realinhar lançamento', realinharLancaPorNossoNumero)
        msgs.push(`RET — lançamentos vinculados: Conta Capt ${r0?.atualizados ?? 0} · Título+Valor ${r1?.atualizados ?? 0} · Venc+Título ${r2?.atualizados ?? 0} · realinhados ${ra?.atualizados ?? 0}`)
        // 3c. RET_CONTACAPT — correntista, STATUS e Troca de Cedente
        const bf = await passo('Correntista', backfillCorrentistaRet)
        const st = await passo('STATUS', recomputarStatusRet)
        const tc = await passo('Troca de Cedente', syncTrocaCedentePorCaptRegistrado)
        msgs.push(`RET — correntista ${bf?.atualizados ?? 0} · STATUS ${st?.atualizados ?? 0} · Troca de Cedente +${tc?.marcados ?? 0}/-${tc?.desmarcados ?? 0}`)
      }

      // 4. Recarrega tudo (atualiza Antecipa, Registro, Assina)
      await loadBoletos()

      if (!silent) {
        alert(msgs.length > 0 ? `✅ Sincronização concluída\n${msgs.join('\n')}` : 'Nenhuma atualização encontrada.')
      }
    } finally {
      setSyncingZap(false)
    }
  }

  // Carregar na montagem
  useEffect(() => {
    const activeId = getActiveContaId()
    if (activeId) {
      loadBoletos()
      loadContaData()
      // Sincroniza assinaturas ZapSign em silêncio ao abrir a página
      handleSyncZapSign(true)
    }
  }, [])

  // Recarregar quando usuario tipo M troca de perfil
  useEffect(() => {
    const handleContaSwitched = () => {
      loadBoletos()
      loadContaData()
    }
    window.addEventListener('contaSwitched', handleContaSwitched)
    return () => window.removeEventListener('contaSwitched', handleContaSwitched)
  }, [loadBoletos, loadContaData])

  // Recarregar boletos quando Efactor é acionado
  useEffect(() => {
    loadBoletos()
  }, [efactorActive, loadBoletos])

  const carregarOPEITE = async (contaId, conta) => {
    try {
      if (!conta || !conta.cod_cedente) {
        console.warn('[BoletosPage] Conta não tem cod_cedente definido')
        return { data: [], error: 'Código cedente não configurado' }
      }

      console.log('[BoletosPage] Buscando OPEITE para cod_cedente:', conta.cod_cedente)
      const resultado = await getOPEITEByCedente(conta.cod_cedente)
      return resultado
    } catch (err) {
      console.error('[BoletosPage] Erro ao carregar OPEITE:', err)
      return { data: [], error: err }
    }
  }

  const handleToggleEfactor = () => {
    console.log('[BoletosPage] Toggle Efactor:', !efactorActive)
    setContaCaptActive(false) // modos mutuamente exclusivos
    setBbActive(false)
    setEfactorActive(!efactorActive)
    // loadBoletos será chamado automaticamente pelo useEffect quando efactorActive mudar
  }

  const handleToggleContaCapt = () => {
    console.log('[BoletosPage] Toggle Conta Capt:', !contaCaptActive)
    setEfactorActive(false) // modos mutuamente exclusivos
    setBbActive(false)
    setContaCaptActive((prev) => !prev)
  }

  const handleToggleBB = () => {
    setEfactorActive(false) // modos mutuamente exclusivos
    setContaCaptActive(false)
    setBbActive((prev) => !prev)
  }

  // "Importados" = visão padrão (capt_boletos): desliga os demais modos.
  const importadosActive = !efactorActive && !contaCaptActive && !bbActive
  const handleShowImportados = () => {
    console.log('[BoletosPage] Mostrar Importados (capt_boletos)')
    setEfactorActive(false)
    setContaCaptActive(false)
    setBbActive(false)
  }

  // Após importar o Relatório para capt_registrado: recarrega a tabela e mostra resultado.
  const handleContaCaptImported = (result) => {
    setCaptReloadKey((k) => k + 1)
    setImportStatus({
      type: 'success',
      title: 'Importação Conta Capt concluída!',
      totalImported: result.inserted,
      importedCount: result.inserted,
    })
    setShowImportResult(true)
  }

  const handleCreateNew = () => {
    setEditingBoleto(null)
    setShowModal(true)
  }

  const handleEdit = (boleto) => {
    // Proteger registros OPEITE
    if (boleto._ORIGEM === 'OPEITE') {
      alert('Não é possível editar registros do Efactor (OPEITE). Eles são gerenciados externamente.')
      return
    }
    // Na visão unificada, só é editável quando há um boleto real em capt_boletos.
    // Linhas vindas apenas de capt_registrado/OPEITE não possuem registro editável.
    if (boleto._fontes && boleto._hasCapt === false) {
      alert('Este registro não está em capt_boletos (origem: ' + boleto._fontes.join(' + ') + '). Não há boleto local para editar.')
      return
    }

    setEditingBoleto(boleto)
    setShowModal(true)
  }

  const handleSave = async (formData, pendingFiles = []) => {
    setLoading(true)
    const activeId = getActiveContaId()
    console.log('[BoletosPage] handleSave para conta:', activeId)

    if (editingBoleto) {
      // Mapear chaves UPPERCASE do formulário para snake_case do banco
      const updates = {
        numero_documento:  formData.NUM_TITULO     || '',
        data_emissao:      formData.EMISSAO        || null,
        data_vencimento:   formData.VENCIMENTO     || null,
        data_limite_pagamento: formData.DATA_LIMITE_PGTO || null,
        valor:             parseFloat(formData.VALOR) || 0,
        nosso_numero:      formData.NOSSO_NUMERO   || '',
        especie_titulo:    formData.ESPECIE_TITULO !== undefined && formData.ESPECIE_TITULO !== '' ? parseInt(formData.ESPECIE_TITULO, 10) : 2,
        numero_carteira:   formData.NUMERO_CARTEIRA !== undefined && formData.NUMERO_CARTEIRA !== '' ? parseInt(formData.NUMERO_CARTEIRA, 10) : 1,
        valor_abatimento:  parseFloat(formData.ABATIMENTO) || 0,
        sacado_tipo_pessoa: formData.SACADO_TIPO_PESSOA !== undefined && formData.SACADO_TIPO_PESSOA !== '' ? parseInt(formData.SACADO_TIPO_PESSOA, 10) : null,
        sacado_nome:       formData.SACADO_NOME    || '',
        sacado_cic:        formData.SACADO_CIC     || '',
        sacado_cep:        formData.SACADO_CEP     || '',
        sacado_endereco:   formData.SACADO_ENDERECO|| '',
        sacado_numero:     formData.SACADO_NUMERO  || '',
        sacado_complemento: formData.SACADO_COMPLEMENTO || '',
        sacado_bairro:     formData.SACADO_BAIRRO  || '',
        sacado_cidade:     formData.SACADO_CIDADE  || '',
        sacado_uf:         formData.SACADO_UF      || '',
        sacado_email:      formData.SACADO_EMAIL   || '',
        sacado_telefone:   formData.SACADO_TELEFONE|| '',
        avalista_tipo:     formData.AVALISTA_TIPO !== undefined && formData.AVALISTA_TIPO !== '' ? parseInt(formData.AVALISTA_TIPO, 10) : null,
        avalista_nome:     formData.AVALISTA        || '',
        avalista_cic:      formData.AVALISTA_CIC   || '',
        juros_codigo:      formData.JUROS_TIPO     || null,
        juros_data:        formData.JUROS_DATA     || null,
        juros_valor:       parseFloat(formData.JUROS_VALOR) || 0,
        multa_codigo:      formData.MULTA_TIPO     || null,
        multa_data:        formData.MULTA_DATA     || null,
        multa:             parseFloat(formData.MULTA_VALOR) || 0,
        desconto_codigo:   formData.DESCONTO_TIPO  || null,
        desconto_data:     formData.DESCONTO_DATA  || null,
        desconto:          parseFloat(formData.DESCONTO_VALOR) || 0,
        desconto2_codigo:  formData.DESCONTO2_TIPO || null,
        desconto2_data:    formData.DESCONTO2_DATA || null,
        desconto2_valor:   parseFloat(formData.DESCONTO2_VALOR) || 0,
        desconto3_codigo:  formData.DESCONTO3_TIPO || null,
        desconto3_data:    formData.DESCONTO3_DATA || null,
        desconto3_valor:   parseFloat(formData.DESCONTO3_VALOR) || 0,
        mensagem1:         formData.MENSAGEM1      || '',
        mensagem2:         formData.MENSAGEM2      || '',
        mensagem3:         formData.MENSAGEM3      || '',
        descricao:         formData.DESCRICAO      || '',
        status:            formData.STATUS         || 'pendente',
        situacao:          formData.SITUACAO       || '',
      }
      const { error } = await updateBoleto(editingBoleto.id, updates)
      if (error) {
        alert('Erro ao atualizar boleto: ' + error.message)
        setLoading(false)
        return
      }
    } else {
      // Criar novo boleto
      const { data: novoBoleto, error } = await createBoleto(activeId, formData)
      if (error) {
        alert('Erro ao salvar boleto: ' + error.message)
        setLoading(false)
        return
      }

      // Enviar arquivos anexados junto ao boleto recém-criado
      if (novoBoleto?.id && pendingFiles && pendingFiles.length > 0) {
        const falhas = []
        for (const file of pendingFiles) {
          const { error: anexoErr } = await uploadAnexoBoleto(novoBoleto.id, file, activeId)
          if (anexoErr) {
            console.error('[BoletosPage] Erro ao anexar arquivo:', file.name, anexoErr)
            falhas.push(file.name)
          }
        }
        if (falhas.length > 0) {
          alert('Boleto criado, mas falha ao anexar: ' + falhas.join(', '))
        }
      }
    }
    setShowModal(false)
    await loadBoletos()
    setLoading(false)
  }

  const handleImportComplete = (result) => {
    setImportStatus({
      type: 'success',
      title: 'Importação concluída!',
      totalImported: result.totalImported,
      results: result.results,
    })
    setShowImportResult(true)
    loadBoletos()
  }

  const handleImportError = (error) => {
    setImportStatus({
      type: 'error',
      title: 'Erro na importação',
      message: error,
    })
    setShowImportResult(true)
  }

  const handleShowPreview = (data) => {
    setPreviewData(data)
    setShowPreview(true)
  }

  // Chave NF consultada no Serpro (form de novo boleto): o XML segue o mesmo
  // caminho de "Importar" um .xml — fecha o form e abre a tela de importação.
  // Se a leitura falhar, o erro volta para o form, que mantém o XML como anexo.
  const handleNfXmlConsultada = async (file) => {
    const result = await processFilesForPreview([file])
    if (result.errors?.length > 0) throw new Error(result.errors.map(e => e.message).join(' '))
    if (!result.total) throw new Error('Nenhum dado de boleto encontrado no XML da NF-e.')
    setShowModal(false)
    handleShowPreview(result.data)
  }

  const handleImportPreviewComplete = (result) => {
    setShowPreview(false)
    setPreviewData([])
    setImportStatus({
      type: 'success',
      title: 'Importação concluída!',
      totalImported: result.imported,
      importedCount: result.imported,
      errorCount: result.errors,
      totalCount: result.total,
      sacadoIncompleto: (result.erros || []).filter(e => e.motivo === 'sacado_incompleto'),
    })
    setShowImportResult(true)
    loadBoletos()
  }

  const handleCancelPreview = () => {
    setShowPreview(false)
    setPreviewData([])
  }

  const getFilteredBoletos = () => {
    let filtered = boletos

    // Filter by search term — busca livre em TODAS as colunas exibidas na tela
    if (searchTerm.trim()) {
      const term = searchTerm.toLowerCase()
      const hay = (b) => [
        b.num_lancamento, b.nosso_numero, nossoNumeroExibido(b), b.data_emissao, b.numero_documento,
        b.valor, b.data_vencimento, b.sacado_nome, b.sacado_cic, b.status,
      ].map(v => (v == null ? '' : String(v))).join(' | ').toLowerCase()
      filtered = filtered.filter(b => hay(b).includes(term))
    }

    // Filter by status
    if (statusFilter !== 'todos') {
      filtered = filtered.filter(boleto => boleto.status === statusFilter)
    }

    // Filtro por STATUS via checkboxes (Pago / Cancelado / Pendentes)
    // 'pago' e 'cancelado' são exatos; qualquer outro status (pendente, atrasado, vazio) entra em "Pendentes"
    filtered = filtered.filter(boleto => {
      const s = (boleto.status || '').toLowerCase()
      if (s === 'pago') return statusChecks.pago
      // Qualquer variação de cancelamento (pelo cedente, por data limite...) conta como Cancelado
      if (s.startsWith('cancelado')) return statusChecks.cancelado
      return statusChecks.pendente
    })

    // Filtro Devolvidos: por padrão oculta títulos devolvidos ao cedente de origem.
    // Marcado, os devolvidos aparecem junto dos demais.
    // Título aberto na OPEITE (Efactor) aparece sempre, mesmo marcado como devolvido.
    filtered = filtered.filter(boleto => showDevolvidos || !boleto._devolvido || boleto._fontes?.includes('OPEITE'))

    // Filtro por flags via checkboxes (Antecipa / Registro / Assina)
    // Cada flag é "confirmada" (verde) ou não (amarelo/vermelho) — mesma regra usada
    // para colorir os pontos na tabela (getAntecipaStatus/getContaStatus/getAssinaStatus).
    // Checkbox marcado: não filtra por essa flag (mostra confirmados e não confirmados).
    // Checkbox desmarcado: mostra somente os NÃO confirmados.
    filtered = filtered.filter(boleto => {
      const antecipado = getAntecipaStatus(boleto).color === 'green'
      const registrado = getContaStatus(boleto).color === 'green'
      const assinado = getAssinaStatus(boleto).color === 'green'
      if (!statusFlags.antecipa && antecipado) return false
      if (!statusFlags.registro && registrado) return false
      if (!statusFlags.assina && assinado) return false
      return true
    })

    // Filter by data de vencimento
    if (dataVencimentoInicio) {
      filtered = filtered.filter(boleto => boleto.data_vencimento && boleto.data_vencimento >= dataVencimentoInicio)
    }
    if (dataVencimentoFim) {
      filtered = filtered.filter(boleto => boleto.data_vencimento && boleto.data_vencimento <= dataVencimentoFim)
    }

    // Filter by data de registro (emissão)
    if (dataRegistroInicio) {
      filtered = filtered.filter(boleto => boleto.data_emissao && boleto.data_emissao >= dataRegistroInicio)
    }
    if (dataRegistroFim) {
      filtered = filtered.filter(boleto => boleto.data_emissao && boleto.data_emissao <= dataRegistroFim)
    }

    // Filter by data de antecipação
    if (dataAntecipadoInicio) {
      filtered = filtered.filter(boleto => boleto.data_antecipacao && boleto.data_antecipacao >= dataAntecipadoInicio)
    }
    if (dataAntecipadoFim) {
      filtered = filtered.filter(boleto => boleto.data_antecipacao && boleto.data_antecipacao <= dataAntecipadoFim)
    }

    // Nº de Lançamento (intervalo) — coluna LANC exibida na tela
    if (numLancInicio !== '') {
      const ini = Number(numLancInicio)
      filtered = filtered.filter(b => b.num_lancamento != null && Number(b.num_lancamento) >= ini)
    }
    if (numLancFim !== '') {
      const fim = Number(numLancFim)
      filtered = filtered.filter(b => b.num_lancamento != null && Number(b.num_lancamento) <= fim)
    }

    // VR Título (intervalo) — coluna Valor exibida na tela
    if (vrTituloInicio !== '') {
      const ini = Number(vrTituloInicio)
      filtered = filtered.filter(b => b.valor != null && Number(b.valor) >= ini)
    }
    if (vrTituloFim !== '') {
      const fim = Number(vrTituloFim)
      filtered = filtered.filter(b => b.valor != null && Number(b.valor) <= fim)
    }

    // Filtros vindos da RET_CONTACAPT (ligados por Nº de Lançamento)
    if (cedenteFiltro !== '' || ocorrenciaFiltro !== '' || dataOcorrenciaInicio !== '' || dataOcorrenciaFim !== '') {
      filtered = filtered.filter(b => {
        const recs = b.num_lancamento != null ? (retByLanc[String(b.num_lancamento).trim()] || []) : []
        if (!recs.length) return false
        return recs.some(r => {
          if (cedenteFiltro !== '' && String(r.cedente || '').trim() !== cedenteFiltro) return false
          if (ocorrenciaFiltro !== '' && String(r.ocorrencia || '').trim() !== ocorrenciaFiltro) return false
          if (dataOcorrenciaInicio !== '' && !(r.dt && r.dt >= dataOcorrenciaInicio)) return false
          if (dataOcorrenciaFim !== '' && !(r.dt && r.dt <= dataOcorrenciaFim)) return false
          return true
        })
      })
    }

    return filtered
  }

  const handleClearDateFilters = () => {
    setDataEmissaoInicio('')
    setDataEmissaoFim('')
    setDataVencimentoInicio('')
    setDataVencimentoFim('')
    setDataGeradoInicio('')
    setDataGeradoFim('')
  }

  const handleChangePerfil = (contaId) => {
    console.log('[BoletosPage] Mudando para conta:', contaId)
    localStorage.setItem('activeContaId', contaId)
    // Disparar evento para recarregar dados
    window.dispatchEvent(new Event('contaSwitched'))
    // Recarregar dados
    loadBoletos()
    loadContaData()
  }

  // Enviar (E-mail/WhatsApp) — abre o modal para UM boleto selecionado.
  const handleEnviarSelecionado = () => {
    if (selectedRows.size !== 1) {
      alert('Selecione exatamente um boleto para enviar.')
      return
    }
    const filteredBoletos = getFilteredBoletos()
    const idx = Array.from(selectedRows)[0]
    const boleto = filteredBoletos[idx]
    if (!boleto) { alert('Boleto não encontrado.'); return }
    setOpenActionsMenu(false)
    setEnviarBoleto(boleto)
  }

  const handleGenerateSecondViaZip = async () => {
    if (selectedRows.size === 0) {
      alert('Selecione pelo menos um boleto')
      return
    }

    setGeneratingZip(true)
    setOpenActionsMenu(false)

    try {
      const filteredBoletos = getFilteredBoletos()
      const boletosParaZip = Array.from(selectedRows)
        .map(index => filteredBoletos[index])
        .filter(boleto => boleto)

      console.log('[Ações] Gerando ZIP para', boletosParaZip.length, 'boletos selecionados')

      const pdfList = await generateMultipleBoletoPDFs(boletosParaZip, contaData)

      // Boleto no padrão BB só sai depois de registrado no Banco do Brasil.
      const avisos = []
      if (pdfList.semRegistroBB?.length) {
        avisos.push(`${pdfList.semRegistroBB.length} boleto(s) ainda não registrado(s) no Banco do Brasil (use Ações → Registrar):\n` +
          pdfList.semRegistroBB.slice(0, 10).map(b => `• ${b.numero_documento || '—'} — ${b.sacado_nome || '—'}`).join('\n'))
      }
      if (pdfList.comErro?.length) {
        avisos.push(`${pdfList.comErro.length} boleto(s) com erro ao gerar o PDF:\n` +
          pdfList.comErro.slice(0, 10).map(e => `• ${e.boleto.numero_documento || '—'}: ${e.erro}`).join('\n'))
      }
      if (pdfList.length === 0) {
        alert('Nenhum PDF gerado.\n\n' + avisos.join('\n\n'))
        return
      }

      // Gerar nome do arquivo: boletos+ddmmyy+hhmm
      const now = new Date()
      const dd = String(now.getDate()).padStart(2, '0')
      const mm = String(now.getMonth() + 1).padStart(2, '0')
      const yy = String(now.getFullYear()).slice(-2)
      const hh = String(now.getHours()).padStart(2, '0')
      const min = String(now.getMinutes()).padStart(2, '0')
      const zipFilename = `boletos${dd}${mm}${yy}_${hh}${min}.zip`

      await createAndDownloadZip(pdfList, zipFilename)

      alert(`ZIP com ${pdfList.length} boleto(s) gerado com sucesso!` + (avisos.length ? '\n\n' + avisos.join('\n\n') : ''))
      setSelectedRows(new Set())
    } catch (error) {
      console.error('[Ações] Erro ao gerar ZIP:', error)
      alert('Erro ao gerar ZIP: ' + error.message)
    } finally {
      setGeneratingZip(false)
    }
  }

  // CNAB400 > Baixa: UMA remessa de pedido de baixa (ocorrência 02) dos títulos
  // selecionados, no mesmo modelo da Remessa Prorrogação do Sincronizar — enviada
  // pela CAPT CAPITAL (header e conta do tipo 1), carteira 01 só no header, tipo 1 +
  // tipo 2 + tipo 3 com o código de barras original do título. Os dados de cada
  // título vêm de capt_registrado (título não registrado não tem o que baixar).
  const handleGerarRemessaBaixa = async () => {
    if (efactorActive || contaCaptActive) {
      alert('A geração de CNAB400 não está disponível nos modos Conta Capt ou Efactor.')
      return
    }
    if (selectedRows.size === 0) {
      alert('Selecione pelo menos um boleto')
      return
    }
    setShowCnab400Sub(false)
    setOpenActionsMenu(false)
    const filteredBoletos = getFilteredBoletos()
    const selecionados = Array.from(selectedRows).map((index) => filteredBoletos[index]).filter((b) => b)
    if (!window.confirm(`Gerar remessa de BAIXA (ocorrência 02) pela CAPT CAPITAL para ${selecionados.length} título(s)?`)) return

    setGeneratingCNAB400(true)
    try {
      const rotulo = (b) => b.num_lancamento || b.numero_documento || b.nosso_numero || b.sacado_nome || '?'
      const pares = await buscarRegistradosDasLinhas(selecionados)
      const naoRegistrados = pares.filter((p) => !p.reg).map((p) => rotulo(p.row))
      const codPorLanc = await codSacadoPorLancamento(pares.filter((p) => p.reg).map((p) => p.row))
      const sacadoMap = await carregarSacadosEndereco(Object.values(codPorLanc))
      // Título sem lançamento vinculado (sem COD_SACADO): SACADO pelo CPF/CNPJ do pagador
      const sacadoPorCic = await carregarSacadosPorCic(
        pares.filter((p) => p.reg && !sacadoMap[codPorLanc[String(p.row.num_lancamento)]]).map((p) => p.reg.cnpj_cpf_pagdr)
      )

      const boletos = []
      const semBarras = []
      const semEndereco = []
      for (const { row, reg } of pares) {
        if (!reg) continue
        if (!linhaDigitavelParaCodigoBarras(reg.num_linha_digtvl)) { semBarras.push(rotulo(row)); continue }
        const sac = sacadoMap[codPorLanc[String(row.num_lancamento)]]
          || sacadoPorCic[String(reg.cnpj_cpf_pagdr || '').replace(/\D/g, '')]
        const b = captParaBoletoRemessa(reg, String(reg.dt_venc_tit || '').slice(0, 10), sac)
        // Sem SACADO: completa com o endereço do próprio boleto (capt_boletos)
        if (!String(b.sacado_bairro || '').trim()) b.sacado_bairro = row.sacado_bairro || ''
        if (!String(b.sacado_cidade || '').trim()) b.sacado_cidade = row.sacado_cidade || ''
        if (!String(b.sacado_uf || '').trim()) b.sacado_uf = row.sacado_uf || ''
        const falta = faltasEnderecoBoleto(b)
        if (falta.length > 0) { semEndereco.push(`${rotulo(row)} (${falta.join(', ')})`); continue }
        boletos.push(b)
      }
      if (naoRegistrados.length > 0) {
        alert('Título(s) não encontrados em capt_registrado (não registrados): ' + naoRegistrados.join(', ') + '. Esses títulos não serão incluídos.')
      }
      if (semBarras.length > 0) {
        alert('Título(s) sem linha digitável/código de barras válido em capt_registrado: ' + semBarras.join(', ') + '. Esses títulos não serão incluídos.')
      }
      if (semEndereco.length > 0) {
        alert('Título(s) sem endereço completo do pagador (SACADO / capt_registrado): ' + semEndereco.join('; ') + '. Esses títulos não serão incluídos.')
      }
      if (boletos.length === 0) { alert('Nenhuma remessa de baixa gerada.'); return }

      const { remName } = await gerarRemessaCaptCapital(boletos, '02')
      alert(`Remessa de baixa gerada: ${remName} (${boletos.length} título(s)).`)
      setSelectedRows(new Set())
    } catch (e) {
      console.error('[CNAB400 Baixa] Erro ao gerar remessa:', e)
      alert('Erro ao gerar remessa de baixa: ' + (e?.message || String(e)))
    } finally {
      setGeneratingCNAB400(false)
    }
  }

  // Registrar no Banco do Brasil (API Cobranças v2) as linhas selecionadas.
  // Só boletos que existem em capt_boletos (as linhas do modo Importados).
  // Usuário comum não registra direto: SOLICITA o registro (bola amarela, boleto já
  // disponível); um Master confirma na tela de pendências do cabeçalho.
  const handleRegistrarBB = async () => {
    const solicitar = userType !== 'M'
    if (efactorActive || contaCaptActive) {
      alert('O registro no Banco do Brasil está disponível apenas no modo Importados.')
      return
    }
    if (selectedRows.size === 0) {
      alert('Selecione pelo menos um boleto')
      return
    }
    setOpenActionsMenu(false)
    setShowCnab400Sub(false)

    const filteredBoletos = getFilteredBoletos()
    const selecionados = Array.from(selectedRows).map(i => filteredBoletos[i]).filter(Boolean)
    // Registra o que está em capt_boletos (id uuid) ou na OPEITE (id "ope_<NUM_LANCAMENTO>").
    // Linha sem capt_boletos usa o lançamento da OPEITE, mesmo que o id exibido seja o do
    // capt_registrado (reg_...). Linhas só de capt_registrado ficam de fora.
    const idRegistroBB = (b) => {
      const id = String(b.id || '')
      if (id && b._hasCapt !== false && !id.startsWith('reg_') && !id.startsWith('ope_')) return id
      const lanc = b._opeLancamento ?? (b._ORIGEM === 'OPEITE' ? b.num_lancamento : null)
      if (lanc != null && /^\d+$/.test(String(lanc))) return `ope_${lanc}`
      return /^ope_\d+$/.test(id) ? id : null
    }
    const comCapt = selecionados
      .map(b => ({ ...b, _idRegistroBB: idRegistroBB(b) }))
      .filter(b => b._idRegistroBB)
    const ignorados = selecionados.length - comCapt.length
    if (comCapt.length === 0) {
      alert('Nenhum dos boletos selecionados está em capt_boletos ou na OPEITE para ser registrado.')
      return
    }
    const aviso = ignorados > 0 ? `\n\n${ignorados} linha(s) fora de capt_boletos/OPEITE serão ignoradas.` : ''
    if (solicitar) {
      if (!window.confirm(`Solicitar o registro de ${comCapt.length} boleto(s) no Banco do Brasil?` +
        `\n\nO boleto já fica disponível; o registro é confirmado pelo administrador.` + aviso)) return
      setRegistrandoBB(true)
      try {
        const { resultados } = await solicitarRegistroBB(comCapt.map(b => b._idRegistroBB))
        const porId = new Map(comCapt.map(b => [String(b._idRegistroBB), b]))
        const rotulo = (r) => {
          const b = porId.get(String(r.boletoId))
          return b ? `${b.numero_documento || '—'} — ${b.sacado_nome || '—'}` : r.boletoId
        }
        const novos = resultados.filter(r => r.ok && r.solicitado)
        const jaSol = resultados.filter(r => r.ok && r.jaSolicitado)
        const jaReg = resultados.filter(r => r.ok && r.jaRegistrado)
        const erros = resultados.filter(r => !r.ok)
        let msg = `✓ Registro solicitado: ${novos.length}\n`
        if (jaSol.length) msg += `• Já estavam solicitados: ${jaSol.length}\n`
        if (jaReg.length) msg += `• Já estavam registrados: ${jaReg.length}\n`
        if (erros.length) {
          msg += `✗ Com erro: ${erros.length}\n\n`
          msg += erros.slice(0, 15).map(r => `• ${rotulo(r)}: ${r.erro}`).join('\n')
          if (erros.length > 15) msg += `\n… e mais ${erros.length - 15}`
        }
        alert(msg)
        await loadBoletos({ silencioso: true })
      } catch (e) {
        console.error('[SolicitarBB] Erro:', e)
        alert('Erro ao solicitar o registro: ' + e.message)
      } finally {
        setRegistrandoBB(false)
      }
      return
    }
    if (!window.confirm(`Registrar ${comCapt.length} boleto(s) no Banco do Brasil?` + aviso)) return

    setRegistrandoBB(true)
    try {
      const { ambiente, resultados } = await registrarBoletosBB(comCapt.map(b => b._idRegistroBB))
      const porId = new Map(comCapt.map(b => [String(b._idRegistroBB), b]))
      const rotulo = (r) => {
        const b = porId.get(String(r.boletoId))
        return b ? `${b.numero_documento || '—'} — ${b.sacado_nome || '—'}` : r.boletoId
      }
      const novos = resultados.filter(r => r.ok && !r.jaRegistrado)
      const ja = resultados.filter(r => r.ok && r.jaRegistrado)
      const erros = resultados.filter(r => !r.ok)

      let msg = `Banco do Brasil${ambiente ? ` (${ambiente})` : ''}\n\n`
      msg += `✓ Registrados: ${novos.length}\n`
      if (ja.length) msg += `• Já estavam registrados: ${ja.length}\n`
      if (erros.length) {
        msg += `✗ Com erro: ${erros.length}\n\n`
        msg += erros.slice(0, 15).map(r => `• ${rotulo(r)}: ${r.erro}`).join('\n')
        if (erros.length > 15) msg += `\n… e mais ${erros.length - 15}`
      }
      alert(msg)
    } catch (e) {
      console.error('[RegistrarBB] Erro:', e)
      alert('Erro ao registrar no Banco do Brasil: ' + e.message)
    } finally {
      setRegistrandoBB(false)
    }
  }

  const handleGenerateRemessaCNAB400 = async (tipoOperacao = '01') => {
    // CNAB400 não é permitido nos modos Conta Capt nem Efactor
    if (efactorActive || contaCaptActive) {
      alert('A geração de CNAB400 não está disponível nos modos Conta Capt ou Efactor.')
      return
    }
    if (selectedRows.size === 0) {
      alert('Selecione pelo menos um boleto')
      return
    }
    setShowCnab400Sub(false)
    setOpenActionsMenu(false)

    // Abre o popup de progresso JA no clique (antes das verificacoes no banco),
    // para dar feedback imediato. As etapas seguintes atualizam a barra.
    await iniciarBarraCnab('Verificando boletos selecionados...')

    const activeId = getActiveContaId()
    const filteredBoletos = getFilteredBoletos()
    const selecionados = Array.from(selectedRows)
      .map(index => filteredBoletos[index])
      .filter(b => b)

    // Separar registros que já estão em capt_boletos dos que precisam ser importados
    const comCapt  = selecionados.filter(b => b._hasCapt !== false)
    const semCapt  = selecionados.filter(b => b._hasCapt === false)

    let boletosParaRemessa = comCapt

    if (semCapt.length > 0) {
      console.log(`[CNAB400] ${semCapt.length} registro(s) sem capt_boletos — importando automaticamente...`)
      const { data: importResult, error: importErr } = await autoImportarParaCapt(activeId, semCapt, { perfilFallback: true })

      if (importErr || !importResult) {
        fecharBarraCnab()
        alert('Erro ao importar registros para capt_boletos: ' + (importErr?.message || 'erro desconhecido'))
        return
      }

      if (importResult.errors > 0) {
        fecharBarraCnab()
        const detalhes = (importResult.errorDetails || []).slice(0, 15)
          .map(d => `• ${d.numero_documento || '—'} — ${d.sacado_nome || '—'}: ${d.message}`).join('\n')
        const continuar = window.confirm(
          `${importResult.errors} registro(s) não puderam ser importados para capt_boletos.\n` +
          `${importResult.imported} importados, ${importResult.skipped} já existiam.\n` +
          (detalhes ? `\n${detalhes}\n` : '') + `\n` +
          `Deseja continuar a geração do CNAB400 com os registros disponíveis?`
        )
        if (!continuar) return
      } else if (importResult.imported > 0 || importResult.skipped > 0) {
        console.log(`[CNAB400] Auto-importação: ${importResult.imported} criados, ${importResult.skipped} já existiam.`)
      }

      // Recarregar lista para manter estado do UI atualizado (não bloqueia o fluxo)
      loadBoletos()

      // Combinar os boletos já em capt com os recém-criados
      boletosParaRemessa = [...comCapt, ...importResult.boletos]
    }

    if (boletosParaRemessa.length === 0) {
      fecharBarraCnab()
      alert('Nenhum boleto disponível para gerar remessa.')
      return
    }

    // Endereço/contato do sacado ausentes vêm do perfil da conta que está gerando
    boletosParaRemessa = await completarSacadoComPerfil(boletosParaRemessa)

    // Verificar (lendo capt_boletos direto do banco — não confiar no campo
    // 'situacao' já mesclado da view "Importados") se algum boleto selecionado
    // já possui nosso_numero, código de barras e remessa gerados anteriormente
    // (situacao='Remessa'). Se sim, perguntar se deseja gerar nova numeração
    // ou manter os dados anteriores.
    try {
      const jaGerados = await checkBoletosJaGerados(boletosParaRemessa)
      if (jaGerados.length > 0) {
        fecharBarraCnab()
        setCnab400Regenerar({ titulos: jaGerados, tipoOperacao, boletosParaRemessa })
        return
      }
    } catch (e) {
      console.warn('[CNAB400] Erro ao verificar se boletos já foram gerados:', e)
    }

    await checkRegistradosEGerar(boletosParaRemessa, tipoOperacao)
  }

  // Verifica se algum boleto já está registrado em capt_registrado antes de
  // efetivamente gerar o arquivo CNAB400 (etapa comum a todos os fluxos).
  const checkRegistradosEGerar = async (boletosParaRemessa, tipoOperacao) => {
    try {
      const jaRegistrados = await checkBoletosJaRegistrados(boletosParaRemessa)
      if (jaRegistrados.length > 0) {
        fecharBarraCnab()
        setCnab400Confirm({ titulos: jaRegistrados, tipoOperacao, boletosParaRemessa })
        return
      }
    } catch (e) {
      console.warn('[CNAB400] Erro ao verificar títulos registrados:', e)
    }

    await doGerarRemessaCNAB400(boletosParaRemessa, tipoOperacao)
  }

  // Resolução do modal "já possui remessa gerada": gera nova numeração
  // (mesma rotina de gravação de boleto novo: novo nosso_numero + codigo_barras)
  // ou mantém os dados anteriores, e então segue o fluxo normal de geração.
  const handleResolverCnab400Regenerar = async (gerarNovo) => {
    if (!cnab400Regenerar) return
    const { titulos, tipoOperacao, boletosParaRemessa } = cnab400Regenerar
    setCnab400Regenerar(null)

    if (!gerarNovo) {
      await checkRegistradosEGerar(boletosParaRemessa, tipoOperacao)
      return
    }

    setGeneratingCNAB400(true)
    try {
      const activeId = getActiveContaId()
      const { atualizados, erros } = await regenerarNumeracaoBoletos(titulos, activeId)

      if (erros.length > 0) {
        console.warn('[CNAB400] Erros ao regenerar numeração:', erros)
        const continuar = window.confirm(
          `${erros.length} boleto(s) não puderam ser renumerados e serão enviados com os dados anteriores.\n\n` +
          `Deseja continuar a geração do CNAB400?`
        )
        if (!continuar) return
      }

      const atualizadosPorId = new Map(atualizados.map(b => [String(b.id), b]))
      const boletosAtualizados = boletosParaRemessa.map(
        b => atualizadosPorId.get(String(b.id)) || b
      )

      await loadBoletos()
      await checkRegistradosEGerar(boletosAtualizados, tipoOperacao)
    } catch (e) {
      console.error('[CNAB400] Erro ao regenerar numeração:', e)
      alert('Erro ao gerar nova numeração: ' + e.message)
    } finally {
      setGeneratingCNAB400(false)
    }
  }

  // CNAB400: sacado com endereço/e-mail/telefone vazio ou inválido usa os dados do
  // perfil (CONTAS) da conta ativa que está gerando. Não bloqueia a geração: o que
  // nem o perfil tiver segue em branco. Só em memória — não grava no boleto.
  const completarSacadoComPerfil = async (boletos) => {
    if (!boletos.some(b => !validarDadosSacado(b).ok)) return boletos
    let conta = contaData
    if (!conta) conta = (await getContaInfo(getActiveContaId())).data
    const perfil = perfilParaSacado(conta)
    return boletos.map(b => completarSacadoPeloPerfil(b, perfil))
  }

  const doGerarRemessaCNAB400 = async (boletosParaRemessa, tipoOperacao) => {
    boletosParaRemessa = await completarSacadoComPerfil(boletosParaRemessa)
    setGeneratingCNAB400(true)
    // Barra de progresso continua (transform/compositor): segue avancando ate
    // ~90% mesmo enquanto a thread fica travada gerando o .REM. Se ja estiver
    // aberta (fluxo comum vindo do clique), apenas troca o rotulo.
    let arquivoDisponivel = false
    await iniciarBarraCnab('Preparando dados da conta...')
    try {
      console.log('[CNAB400] Gerando remessa para', boletosParaRemessa.length, 'boletos selecionados')

      // Usar contaData ja carregado (ou recarregar se necessario)
            const activeId = getActiveContaId()
            const contaParaRemessa = contaData || (await getContaInfo(activeId)).data

            rotularBarraCnab('Calculando numeracao da remessa...')

            // nextSeq: usa o contador cnab400 se for numero valido (>= 1);
            // se estiver corrompido (null, string de filename, NaN), conta as remessas ja geradas
            const cnab400Raw = contaParaRemessa?.cnab400
            const cnab400Num = Number(cnab400Raw)
            let nextSeq
            if (!isNaN(cnab400Num) && cnab400Num >= 1) {
                nextSeq = cnab400Num + 1
            } else {
                const { count } = await getContaRemessaCount(contaParaRemessa?.cedente || '')
                nextSeq = count + 1
                console.log(`[CNAB400] cnab400 invalido ('${cnab400Raw}'), usando contagem de REMESSAS: ${count} -> nextSeq=${nextSeq}`)
            }

            rotularBarraCnab(`Formatando ${boletosParaRemessa.length} registro(s) no layout CNAB400...`)
            const cnab400Blob = await generateCNAB400RemittanceFile(boletosParaRemessa, contaParaRemessa, nextSeq, tipoOperacao)

            // Incrementar contador da remessa na conta
            if (contaParaRemessa) {
                      await incrementContaCnab400(activeId, nextSeq)
            }

      // Nome do arquivo: CB[DD][MM][SSSSSSS].REM  (padrao BMP274 - ex: CB11050000001.REM)
      const now = new Date()
      const day = String(now.getDate()).padStart(2, '0')
      const month = String(now.getMonth() + 1).padStart(2, '0')
      const sequence = String(nextSeq).padStart(7, '0')
      const filename = `CB${day}${month}${sequence}.REM`

      rotularBarraCnab('Gerando arquivo .REM para download...')
      // Download the file
      const url = URL.createObjectURL(cnab400Blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      URL.revokeObjectURL(url)

      // Arquivo ja disponivel para salvar -> conclui e fecha SO o popup.
      // As etapas seguintes (Storage/registro no banco) seguem em background.
      arquivoDisponivel = true
      concluirBarraCnab(`Arquivo "${filename}" pronto para salvar ✓`)

      // Salvar o arquivo .REM gerado no Supabase Storage, para consulta/reenvio
      // posterior caso o download local se perca (opcional - não bloqueia o fluxo)
      let caminhoStorage = null
      try {
        const { data: uploadResult, error: uploadError } = await uploadRemessaCNAB400(activeId, filename, cnab400Blob)
        if (uploadError) {
          console.warn('[CNAB400] Aviso ao salvar remessa no Supabase Storage (continua mesmo assim):', uploadError)
        } else {
          caminhoStorage = uploadResult?.caminho || null
          console.log('[CNAB400] Remessa salva no Supabase Storage:', caminhoStorage)
        }
      } catch (err) {
        console.warn('[CNAB400] Aviso ao salvar remessa no Supabase Storage:', err)
      }

      // Track remittance in database (opcional - continua mesmo se falhar)
      const valorTotal = boletosParaRemessa.reduce((sum, b) => sum + (parseFloat(b.valor) || 0), 0)

      try {
        const { error: remessaError } = await createRemessa(activeId, {
          filename,
          quantidadeBoletos: boletosParaRemessa.length,
          valorTotal,
          caminhoStorage,
        })

        if (remessaError) {
          console.warn('[CNAB400] Aviso ao registrar remessa (continua mesmo assim):', remessaError)
          // Continue anyway - arquivo foi gerado com sucesso
        } else {
          console.log('[CNAB400] Remessa registrada no banco com sucesso')
        }
      } catch (err) {
        console.warn('[CNAB400] Aviso ao registrar remessa:', err)
        // Continua mesmo com erro - o arquivo já foi gerado
      }

      // Se for Registro (01): marcar boletos como "Remessa" para indicar que aguardam registro
      if (tipoOperacao === '01') {
        const idsParaMarcar = boletosParaRemessa
          .filter(b => b._hasCapt !== false && b.id && !String(b.id).startsWith('reg_') && !String(b.id).startsWith('ope_'))
          .map(b => b.id)
        if (idsParaMarcar.length > 0) {
          await markBoletosRemessa(idsParaMarcar)
        }
      }

      setSelectedRows(new Set())
      await loadContaData()
      await loadBoletos()
    } catch (error) {
      console.error('[CNAB400] Erro ao gerar remessa:', error)
      if (arquivoDisponivel) {
        // O arquivo .REM ja foi gerado/baixado; a falha foi so em etapa de
        // background (storage/registro). Nao reabre o popup como erro.
        fecharBarraCnab()
      } else {
        erroBarraCnab('Erro ao gerar remessa: ' + error.message)
      }
    } finally {
      setGeneratingCNAB400(false)
    }
  }

  // ============================================================
  // CNAB400 - TROCA DE CEDENTE
  // Gera o arquivo no layout de Troca de Cedente (BMP), usando SEMPRE
  // os dados de conta da CAPT CAPITAL no header (beneficiario recebedor),
  // independentemente do perfil logado. O cedente original (perfil logado)
  // vai na identificacao do beneficiario original e no Sacador.
  // ============================================================
  const handleGenerateTrocaCedente = async () => {
    if (efactorActive || contaCaptActive) {
      alert('A geração de CNAB400 não está disponível nos modos Conta Capt ou Efactor.')
      return
    }
    if (selectedRows.size === 0) {
      alert('Selecione pelo menos um boleto')
      return
    }
    setShowCnab400Sub(false)
    setOpenActionsMenu(false)

    await iniciarBarraCnab('Verificando boletos selecionados...')

    const activeId = getActiveContaId()
    const filteredBoletos = getFilteredBoletos()
    const selecionados = Array.from(selectedRows)
      .map(index => filteredBoletos[index])
      .filter(b => b)

    // Garante que os boletos existam em capt_boletos (importa os que faltam)
    const comCapt = selecionados.filter(b => b._hasCapt !== false)
    const semCapt = selecionados.filter(b => b._hasCapt === false)
    let boletosParaRemessa = comCapt

    if (semCapt.length > 0) {
      const { data: importResult, error: importErr } = await autoImportarParaCapt(activeId, semCapt, { perfilFallback: true })
      if (importErr || !importResult) {
        fecharBarraCnab()
        alert('Erro ao importar registros para capt_boletos: ' + (importErr?.message || 'erro desconhecido'))
        return
      }
      loadBoletos()
      boletosParaRemessa = [...comCapt, ...importResult.boletos]
    }

    if (boletosParaRemessa.length === 0) {
      fecharBarraCnab()
      alert('Nenhum boleto disponível para gerar a troca de cedente.')
      return
    }

    await doGerarTrocaCedente(boletosParaRemessa)
  }

  const doGerarTrocaCedente = async (boletosParaRemessa) => {
    setGeneratingCNAB400(true)
    let arquivoDisponivel = false
    await iniciarBarraCnab('Preparando dados da CAPT CAPITAL...')
    try {
      // Cedente ORIGINAL = perfil logado
      const activeId = getActiveContaId()
      const contaOriginal = contaData || (await getContaInfo(activeId)).data

      // Beneficiario RECEBEDOR = SEMPRE CAPT CAPITAL (independe do perfil logado)
      const { data: contaRecebedor, error: captErr } = await getContaCaptCapital()
      if (captErr || !contaRecebedor) {
        throw new Error('Não foi possível carregar os dados da CAPT CAPITAL: ' + (captErr?.message || 'conta não encontrada'))
      }

      rotularBarraCnab(`Formatando ${boletosParaRemessa.length} título(s) no layout de Troca de Cedente...`)
      const blob = await generateCNAB400TrocaCedenteFile(boletosParaRemessa, contaRecebedor, contaOriginal)

      // Nome do arquivo: <NOMECEDENTE>_DDMMAAAAHHMM.rem (padrao do manual BMP troca de cedente)
      const now = new Date()
      const p = (n) => String(n).padStart(2, '0')
      const nomeArq = String(contaRecebedor.nome_correntista || 'CEDENTE')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toUpperCase().replace(/[^A-Z0-9]/g, '').substring(0, 15)
      const stamp = `${p(now.getDate())}${p(now.getMonth() + 1)}${now.getFullYear()}${p(now.getHours())}${p(now.getMinutes())}`
      const filename = `${nomeArq}_${stamp}.rem`

      // Nome do .zip: TC + DDMMAAAA + HHMMSS (prefixo "Troca de Cedente")
      const zipStamp = `${p(now.getDate())}${p(now.getMonth() + 1)}${now.getFullYear()}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
      const zipFilename = `TC${zipStamp}.zip`

      rotularBarraCnab('Compactando arquivo .rem em .zip para download...')
      await createAndDownloadZip([{ filename, blob }], zipFilename)

      arquivoDisponivel = true
      concluirBarraCnab(`Arquivo "${zipFilename}" pronto para salvar ✓`)

      // Best-effort: salva a remessa no Storage e registra (sob a conta CAPT CAPITAL)
      try {
        const { data: uploadResult } = await uploadRemessaCNAB400(contaRecebedor.id, filename, blob)
        const caminhoStorage = uploadResult?.caminho || null
        const valorTotal = boletosParaRemessa.reduce((s, b) => s + (parseFloat(b.valor) || 0), 0)
        await createRemessa(contaRecebedor.id, {
          filename,
          quantidadeBoletos: boletosParaRemessa.length,
          valorTotal,
          caminhoStorage,
        })
      } catch (err) {
        console.warn('[CNAB400-Troca] Aviso ao salvar/registrar remessa (continua mesmo assim):', err)
      }

      setSelectedRows(new Set())
    } catch (error) {
      console.error('[CNAB400-Troca] Erro ao gerar troca de cedente:', error)
      if (arquivoDisponivel) {
        fecharBarraCnab()
      } else {
        erroBarraCnab('Erro ao gerar troca de cedente: ' + error.message)
      }
    } finally {
      setGeneratingCNAB400(false)
    }
  }

  const handleGerarRelatorioPDF = () => {
    if (selectedRows.size === 0) {
      alert('Selecione pelo menos um boleto')
      return
    }
    setShowRelatorioSub(false)
    setOpenActionsMenu(false)

    const filteredBoletos = getFilteredBoletos()
    const selecionados = Array.from(selectedRows)
      .map(index => filteredBoletos[index])
      .filter(b => b)

    const formatDate = (dateStr) => {
      if (!dateStr) return '—'
      const d = new Date(dateStr + 'T00:00:00')
      return d.toLocaleDateString('pt-BR')
    }

    const formatValor = (val) => {
      if (val == null || val === '') return '—'
      return Number(val).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    }

    const now = new Date()
    const dataEmissao = now.toLocaleDateString('pt-BR')
    const horaEmissao = now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
    const nomeEmpresa = contaData?.nome_correntista || contaData?.cedente || ''

    const rows = selecionados.map(b => `
      <tr>
        <td style="text-align:right">${formatValor(b.valor)}</td>
        <td>${formatDate(b.data_vencimento)}</td>
        <td>${b.sacado_nome || '—'}</td>
        <td>${b.sacado_cic || '—'}</td>
        <td>${b.num_titulo || b.numero_documento || '—'}</td>
      </tr>
    `).join('')

    const totalValor = selecionados.reduce((sum, b) => sum + (parseFloat(b.valor) || 0), 0)

    const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Relatório de Boletos</title>
  <style>
    @page { size: A4 portrait; margin: 15mm 12mm; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: Arial, sans-serif; font-size: 9pt; color: #000; background: #fff; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 10px; border-bottom: 1.5px solid #000; padding-bottom: 8px; }
    .header-left h1 { font-size: 14pt; font-weight: bold; }
    .header-left .empresa { font-size: 10pt; color: #000; margin-top: 2px; }
    .header-right { text-align: right; font-size: 8pt; color: #000; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    thead tr { background: #fff; color: #000; }
    thead th { padding: 3px 6px; text-align: left; font-size: 8pt; font-weight: bold; border: none; border-bottom: 1.5px solid #000; }
    thead th.right { text-align: right; }
    tbody tr { background: #fff; }
    tbody td { padding: 2px 6px; border: none; color: #000; font-size: 8pt; vertical-align: middle; line-height: 1.2; }
    tbody td.right { text-align: right; }
    .footer { margin-top: 12px; border-top: 1px solid #000; padding-top: 6px; display: flex; justify-content: space-between; font-size: 8pt; }
    .total { font-weight: bold; font-size: 9pt; }
  </style>
</head>
<body>
  <div class="header">
    <div class="header-left">
      <h1>Relatório de Boletos</h1>
      ${nomeEmpresa ? `<div class="empresa">${nomeEmpresa}</div>` : ''}
    </div>
    <div class="header-right">
      <div>Emitido em: ${dataEmissao} às ${horaEmissao}</div>
      <div>${selecionados.length} registro(s)</div>
    </div>
  </div>
  <table>
    <thead>
      <tr>
        <th class="right">VALOR</th>
        <th>VENCIMENTO</th>
        <th>SACADO</th>
        <th>CIC</th>
        <th>NÚMERO DO TÍTULO</th>
      </tr>
    </thead>
    <tbody>
      ${rows}
    </tbody>
  </table>
  <div class="footer">
    <div></div>
    <div class="total">Total: R$ ${formatValor(totalValor)}</div>
  </div>
</body>
</html>`

    const win = window.open('', '_blank')
    win.document.write(html)
    win.document.close()
    win.onload = () => {
      win.print()
    }
  }

  // Gera uma planilha .xlsx com os boletos selecionados — inclui TODOS os
  // registros selecionados (mesmo os que não têm linha em capt_boletos, como
  // os vindos só de capt_registrado ou do Efactor/OPEITE), apresentando apenas
  // os campos Valor, Vencimento, Sacado, CIC e Número do Título.
  const handleGerarRelatorioExcel = () => {
    if (selectedRows.size === 0) {
      alert('Selecione pelo menos um boleto')
      return
    }
    setShowRelatorioSub(false)
    setOpenActionsMenu(false)

    const filteredBoletos = getFilteredBoletos()
    const selecionados = Array.from(selectedRows)
      .map(index => filteredBoletos[index])
      .filter(b => b)

    if (selecionados.length === 0) {
      alert('Nenhum registro selecionado.')
      return
    }

    const formatDate = (dateStr) => {
      if (!dateStr) return ''
      const d = new Date(dateStr + 'T00:00:00')
      if (isNaN(d.getTime())) return dateStr
      return d.toLocaleDateString('pt-BR')
    }

    const linhas = selecionados.map(b => ({
      'Valor': parseFloat(b.valor) || 0,
      'Vencimento': formatDate(b.data_vencimento),
      'Sacado': b.sacado_nome || '',
      'CIC': b.sacado_cic || '',
      'Número do Título': b.num_titulo || b.numero_documento || '',
    }))

    const ws = XLSX.utils.json_to_sheet(linhas)
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Boletos')

    const now = new Date()
    const dd = String(now.getDate()).padStart(2, '0')
    const mm = String(now.getMonth() + 1).padStart(2, '0')
    const yyyy = now.getFullYear()
    const hh = String(now.getHours()).padStart(2, '0')
    const min = String(now.getMinutes()).padStart(2, '0')
    XLSX.writeFile(wb, `relatorio_boletos_${dd}${mm}${yyyy}_${hh}${min}.xlsx`)
  }

  // Boleto registrado (ou com remessa enviada) e/ou antecipado (ou com antecipação
  // solicitada) não pode ser excluído: mesma regra dos pontos Registro/Antecipa da tabela.
  const motivoBloqueioExclusao = (b) => {
    const motivos = []
    if (getContaStatus(b).color !== 'red') motivos.push('registrado')
    if (getAntecipaStatus(b).color !== 'red') motivos.push('antecipado')
    return motivos.join(' e ')
  }

  const handleDeleteSingleBoleto = async (boleto) => {
    // Proteger registros OPEITE
    if (boleto._ORIGEM === 'OPEITE') {
      alert('Não é possível deletar registros do Efactor (OPEITE). Eles são gerenciados externamente.')
      return
    }
    // Na visão unificada, só deleta quando há boleto real em capt_boletos.
    if (boleto._fontes && boleto._hasCapt === false) {
      alert('Este registro não está em capt_boletos (origem: ' + boleto._fontes.join(' + ') + '). Não há boleto local para deletar.')
      return
    }
    const bloqueio = motivoBloqueioExclusao(boleto)
    if (bloqueio) {
      alert(`Não é possível excluir: o boleto está ${bloqueio}.`)
      return
    }

    // Confirmar antes de deletar
    if (!window.confirm(`Tem certeza que deseja deletar o boleto "${boleto.titulo || boleto.numero_nosso || 'sem título'}"? Esta ação não pode ser desfeita.`)) {
      return
    }

    try {
      console.log('[Ações] Deletando boleto individual:', boleto.id)
      const { error } = await deleteBoleto(boleto.id)

      if (error) {
        alert('Erro ao deletar boleto: ' + error.message)
        console.error('[Ações] Erro ao deletar boleto:', boleto.id, error)
      } else {
        alert('Boleto deletado com sucesso!')
        await loadBoletos()
      }
    } catch (error) {
      console.error('[Ações] Erro ao deletar boleto:', error)
      alert('Erro ao deletar boleto: ' + error.message)
    }
  }

  const handleAntecipacao = async () => {
    if (selectedRows.size === 0) {
      alert('Selecione pelo menos um boleto para antecipar')
      return
    }

    // Confirmar antes de antecipar
    if (!window.confirm(`Tem certeza que deseja antecipar ${selectedRows.size} boleto(s)?`)) {
      return
    }

    setOpenActionsMenu(false)
    setProcessandoAntecipacao(true)

    try {
      const filteredBoletos = getFilteredBoletos()
      const boletosParaAntecipar = Array.from(selectedRows)
        .map(index => filteredBoletos[index])
        .filter(boleto => boleto)

      console.log('[Ações] Antecipando', boletosParaAntecipar.length, 'boletos')

      // Chamar função de antecipação
      const { data: resultado, error } = await criarAntecipacao(boletosParaAntecipar, contaData)

      if (error) {
        alert('Erro ao antecipar boletos: ' + error.message)
        console.error('[Ações] Erro ao antecipar:', error)
      } else {
        const mensagem = `✓ Antecipação realizada com sucesso!\n\nCódigo do Borderô: ${resultado.codBordero}\nCódigo da Operação: ${resultado.codOperacao}\nQuantidade: ${resultado.quantidadeBoletos} boleto(s)\nCódigos de Título: ${resultado.codTituloInicio} a ${resultado.codTituloFim}`
        alert(mensagem)
        console.log('[Ações] Resultado da antecipação:', resultado)
        setSelectedRows(new Set())
        // Não precisa recarregar boletos pois são registros diferentes
      }
    } catch (error) {
      console.error('[Ações] Erro ao antecipar boletos:', error)
      alert('Erro ao antecipar boletos: ' + error.message)
    } finally {
      setProcessandoAntecipacao(false)
    }
  }

  // Passo 1: validar seleção e abrir o modal de confirmação
  const handleImportOpeite = () => {
    if (selectedRows.size === 0) {
      alert('Selecione pelo menos um registro do Efactor para importar')
      return
    }

    const filteredBoletos = getFilteredBoletos()
    const registrosSelecionados = Array.from(selectedRows)
      .map(index => filteredBoletos[index])
      .filter(b => b && b._ORIGEM === 'OPEITE')

    if (registrosSelecionados.length === 0) {
      alert('Nenhum registro do Efactor (OPEITE) selecionado para importar.')
      return
    }

    setEfactorImportRecords(registrosSelecionados)
    setEfactorImportStep('choice')
    setEfactorImportTargetId('')
    setOpenActionsMenu(false)
    setShowEfactorImportModal(true)
  }

  // Passo 2: executar a importação para a conta de destino (logado ou outro cedente)
  const executeImportOpeite = async (targetContaId) => {
    const registrosSelecionados = efactorImportRecords
    if (!registrosSelecionados || registrosSelecionados.length === 0) {
      setShowEfactorImportModal(false)
      return
    }
    if (!targetContaId) {
      alert('Conta de destino não identificada.')
      return
    }

    const activeId = getActiveContaId()
    const isMesmoPerfil = String(targetContaId) === String(activeId)

    setShowEfactorImportModal(false)
    setImportingOpeite(true)

    try {
      console.log('[Ações] Importando', registrosSelecionados.length, 'registros OPEITE para conta', targetContaId, isMesmoPerfil ? '(perfil atual)' : '(outro cedente)')

      const { data: resultado, error } = await importOpeiteToBoletos(targetContaId, registrosSelecionados)

      if (error) {
        alert('Erro ao importar registros: ' + error.message)
        console.error('[Ações] Erro ao importar OPEITE:', error)
      } else {
        const contaDestino = allContas.find(c => String(c.id) === String(targetContaId))
        const nomeDestino = isMesmoPerfil
          ? 'perfil atual'
          : (contaDestino?.nome_correntista || contaDestino?.cedente || 'outro cedente')
        let mensagem = `Importação concluída (${nomeDestino}):\n\n`
        mensagem += `✓ Importados: ${resultado.imported}\n`
        mensagem += `⏭ Pulados (já existiam): ${resultado.skipped}\n`
        if (resultado.errors > 0) {
          mensagem += `✗ Erros: ${resultado.errors}`
        }
        alert(mensagem)
        setSelectedRows(new Set())
        // Recarregar a lista apenas se importou para o perfil atualmente exibido
        if (isMesmoPerfil) {
          await loadBoletos()
        }
      }
    } catch (error) {
      console.error('[Ações] Erro ao importar OPEITE:', error)
      alert('Erro ao importar registros: ' + error.message)
    } finally {
      setImportingOpeite(false)
      setEfactorImportRecords([])
      setEfactorImportTargetId('')
      setEfactorImportStep('choice')
    }
  }

  const handleRetornarAntecipacao = async () => {
    if (userType !== 'M') return // só usuário Master retorna antecipação
    if (selectedRows.size === 0) {
      alert('Selecione pelo menos um boleto')
      return
    }
    if (!window.confirm(`Retornar (desfazer) a antecipação de ${selectedRows.size} boleto(s)?`)) {
      return
    }

    setOpenActionsMenu(false)
    setRetornandoAntecipacao(true)

    try {
      const filteredBoletos = getFilteredBoletos()
      const selecionados = Array.from(selectedRows)
        .map(index => filteredBoletos[index])
        .filter(b => b)

      const { data, error } = await retornarAntecipacao(selecionados, contaData)

      if (error) {
        alert('Erro ao retornar antecipação: ' + error.message)
        console.error('[Ações] Erro ao retornar antecipação:', error)
      } else {
        let msg = `Retorno de antecipação:\n\n↩️ Retornados: ${data.retornados}`
        if (data.bloqueados > 0) {
          msg += `\n🔒 Não é possível retornar (borderô não está com STATUS=R): ${data.bloqueados}`
          if (data.bloqueadosTitulos && data.bloqueadosTitulos.length > 0) {
            msg += `\nTítulos: ${data.bloqueadosTitulos.join(', ')}`
          }
        }
        if (data.naoEncontrados > 0) {
          msg += `\nℹ️ Sem antecipação encontrada: ${data.naoEncontrados}`
        }
        alert(msg)
        setSelectedRows(new Set())
        await loadBoletos()
      }
    } catch (error) {
      console.error('[Ações] Erro ao retornar antecipação:', error)
      alert('Erro ao retornar antecipação: ' + error.message)
    } finally {
      setRetornandoAntecipacao(false)
    }
  }

  const handleAssinarZapsign = (mode) => {
    if (selectedRows.size === 0) {
      alert('Selecione pelo menos um boleto para enviar à assinatura')
      return
    }
    setAssinarMode(mode)
    setShowAssinarSub(false)
    setOpenActionsMenu(false)
    setShowZapsignModal(true)
  }

  const handleDownloadCessao = async () => {
    if (selectedRows.size === 0) { alert('Selecione pelo menos um boleto'); return }
    setOpenActionsMenu(false)
    const filteredBoletos = getFilteredBoletos()
    const selecionados = Array.from(selectedRows).map(i => filteredBoletos[i]).filter(Boolean)
    try {
      const blob = generateCessaoDireitosBlob(selecionados, contaData)
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      const now = new Date()
      const dd = String(now.getDate()).padStart(2, '0')
      const mm = String(now.getMonth() + 1).padStart(2, '0')
      const yyyy = now.getFullYear()
      link.href = url
      link.download = `cessao_${dd}${mm}${yyyy}.pdf`
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      URL.revokeObjectURL(url)
    } catch (e) {
      alert('Erro ao gerar cessão: ' + e.message)
    }
  }

  // Executa o envio à ZapSign conforme o modo escolhido no ZapsignModal.
  // Retorna { ok, fail, links:[{label,url}], error? } para o modal exibir.
  const runZapsign = async ({ mode, sacado, incluirBoletos }) => {
    const filteredBoletos = getFilteredBoletos()
    const selecionados = Array.from(selectedRows)
      .map(index => filteredBoletos[index])
      .filter(b => b)

    if (selecionados.length === 0) return { ok: 0, fail: 0, links: [], error: 'Nenhum título selecionado.' }

    const activeContaId = getActiveContaId()

    // Auto-importar registros OPEITE sem entrada em capt_boletos (necessário para salvar status ZapSign)
    const semCapt = selecionados.filter(b => !b._hasCapt && b.num_lancamento)
    if (semCapt.length > 0) {
      await autoImportarParaCapt(activeContaId, semCapt)
    }

    // Helper: persiste token ZapSign em capt_boletos via num_lancamento (cobre auto-importados e existentes)
    const persistirZapsign = async (boletos, docToken, signUrl) => {
      const lancamentos = boletos.map(b => b.num_lancamento).filter(Boolean)
      if (lancamentos.length > 0) {
        await updateBoletosByLancamentos(activeContaId, lancamentos, {
          zapsign_doc_token: docToken,
          zapsign_sign_url: signUrl || '',
          zapsign_status: 'pendente',
        })
      }
      // Boletos com id real (sem prefixo) mas sem num_lancamento — fallback por id
      for (const b of boletos) {
        if (b.num_lancamento) continue
        const idReal = b.id && !String(b.id).startsWith('ope_') && !String(b.id).startsWith('reg_')
        if (idReal) {
          await updateBoleto(b.id, { zapsign_doc_token: docToken, zapsign_sign_url: signUrl || '', zapsign_status: 'pendente' })
        }
      }
    }

    // Modo sem boletos: cessão + borderô + duplicatas (2 por página)
    if (incluirBoletos === false) {
      const { blobs, notas: notasPdf } = await buildPdfCompletoSemBoletos(selecionados, contaData)
      let ok = 0, fail = 0
      const links = []
      const captName = (CAPT_SIGNER.name || '').trim().toUpperCase()
      const cedenteSigner0 = {
        name: contaData?.nome_correntista || 'Cedente',
        email: contaData?.email || '',
        phone: contaData?.telefone || '',
      }
      const captSigner0 = { ...CAPT_SIGNER }
      let primeiroDocToken = null
      for (let i = 0; i < blobs.length; i++) {
        const docName = i === 0
          ? `Cessão + Duplicatas (${selecionados.length} títulos)`
          : `Duplicatas parte ${i + 1}`
        const r = await criarDocumentoAssinatura({
          name: docName,
          pdfBlob: blobs[i],
          signers: [cedenteSigner0, captSigner0],
          placements: [],
        })
        if (r.error) {
          fail++
        } else {
          ok++
          ;(r.data?.signers || []).forEach(s => {
            const isCapt = String(s.name || '').trim().toUpperCase() === captName
            if (s.sign_url && !isCapt) links.push({ label: docName + ' — ' + (s.name || ''), url: s.sign_url })
          })
          if (i === 0 && r.data?.doc_token) {
            primeiroDocToken = r.data.doc_token
            await persistirZapsign(selecionados, r.data.doc_token, r.data.sign_url)
            await insertCaptAssina(activeContaId, r.data, selecionados)
          }
        }
      }
      setSelectedRows(new Set())
      await loadBoletos()
      return { ok, fail, links, notes: notasPdf }
    }

    // Posições das assinaturas (coordenadas ZapSign 0–100, origem inferior-esquerda).
    // Convertidas dos valores em mm informados (A4 210×297): left% = mm/210*100; bottom% = (297−mm_topo)/297*100.
    const SZ = { x: 10.37, y: 5 }
    const POS = {
      cedenteCard8: { bottom: 66, left: 4 },
      cedenteCessao: { bottom: 6, left: 9 },
      sacado: { bottom: 53.7, left: 54 },
      captCessao: { bottom: 6, left: 50 },
    }

    // Assinante CEDENTE = conta ativa
    const cedenteSigner = {
      name: contaData?.nome_correntista || 'Cedente',
      email: contaData?.email || '',
      phone: contaData?.telefone || '',
    }
    const sacadoSigner = sacado ? {
      name: sacado.nome || 'Sacado',
      email: '',
      phone: sacado.whatsapp || '',
    } : null
    // CAPT é assinante (para a assinatura ser posicionada), mas o link dela NÃO é exibido.
    const captSigner = { ...CAPT_SIGNER }

    // Posições das assinaturas no Borderô (página 0). bottomPct é dinâmico (a linha varia
    // de altura conforme o nº de títulos). idxCed/idxCapt = índice do assinante.
    const borderoPlacements = (idxCed, idxCapt, bottomPct) => [
      { page: 0, type: 'signature', relative_position_bottom: bottomPct, relative_position_left: 10, relative_size_x: SZ.x, relative_size_y: SZ.y, signer_index: idxCed },
      { page: 0, type: 'signature', relative_position_bottom: bottomPct, relative_position_left: 52, relative_size_x: SZ.x, relative_size_y: SZ.y, signer_index: idxCapt },
    ]
    // Converte a altura (mm do topo) da linha de assinatura do Borderô em bottom% (origem inferior).
    const borderoBottomPct = (bRes) => ((bRes.pageHeight - bRes.signatureLineY) / bRes.pageHeight) * 100

    let ok = 0
    let fail = 0
    const links = []
    let primeiroDocToken = null
    let primeiroSignUrl = ''

    try {
      // Documento principal: Duplicatas + Boletos.
      // Com Sacado -> assinantes: cedente + sacado + CAPT (mostra 2 links: cedente e sacado).
      // Sem Sacado -> assinantes: cedente + CAPT (mostra 1 link: cedente); Borderô vai como ANEXO no MESMO link.
      // Define os boletos que comporão o PDF de Duplicatas+Boletos.
      // Sem Sacado: TODOS os títulos do borderô (operação) do título selecionado.
      // Com Sacado: apenas os selecionados.
      let boletosDoc = selecionados
      if (mode === 'sem') {
        const base = selecionados.find(b => b?.num_lancamento)
        if (base) {
          const { data: todos } = await getBoletosDoBordero(base.num_lancamento)
          if (todos && todos.length > 0) boletosDoc = todos
        }
      }
      const pdfDupBol = await buildDuplicatasBoletosBlob(boletosDoc, contaData)

      // Ordem dos assinantes define o signer_index usado nos placements.
      const signersDupBol = mode === 'com'
        ? [cedenteSigner, sacadoSigner, captSigner]   // 0=cedente, 1=sacado, 2=capt
        : [cedenteSigner, captSigner]                 // 0=cedente, 1=capt
      const idxCedente = 0
      const idxSacado = mode === 'com' ? 1 : -1
      const idxCapt = mode === 'com' ? 2 : 1

      // No PDF mesclado, cada boleto ocupa 2 páginas: Duplicata (par) + Boleto (ímpar).
      const dupPages = boletosDoc.map((_, i) => i * 2)
      const placements = []
      // type 'visto' = só a marca/imagem (sem o texto de validação); 'signature' = assinatura completa.
      const addPos = (signerIndex, pos, type = 'signature') => {
        if (signerIndex < 0) return
        dupPages.forEach(pg => placements.push({
          page: pg,
          type,
          relative_position_bottom: pos.bottom,
          relative_position_left: pos.left,
          relative_size_x: SZ.x,
          relative_size_y: SZ.y,
          signer_index: signerIndex,
        }))
      }
      // Cedente no Card 8 = apenas o VISTO (rubrica), sem o carimbo de validação
      addPos(idxCedente, POS.cedenteCard8, 'visto')
      addPos(idxCedente, POS.cedenteCessao)
      if (mode === 'com') addPos(idxSacado, POS.sacado)
      addPos(idxCapt, POS.captCessao)

      const notes = []
      let extraPdfBlobs
      if (mode === 'sem') {
        // Gera UM borderô por COD_OPERACAO único (vários títulos do mesmo borderô → apenas 1 PDF)
        const bResults = await buildBorderoBlobs(selecionados)
        if (bResults.length > 0) {
          extraPdfBlobs = bResults.map((bRes, i) => ({
            name: bResults.length > 1 ? `Borderô ${i + 1}` : 'Borderô',
            blob: bRes.blob,
            placements: borderoPlacements(idxCedente, idxCapt, borderoBottomPct(bRes)),
          }))
        } else {
          notes.push('Borderô NÃO anexado: nenhum título selecionado tem operação vinculada (num_lancamento / OPECAB BI-LC).')
        }
      }

      const r1 = await criarDocumentoAssinatura({
        name: `Duplicatas e Boletos (${selecionados.length})`,
        pdfBlob: pdfDupBol,
        signers: signersDupBol,
        extraPdfBlobs,
        placements,
      })
      if (r1.error) {
        fail++
        return { ok, fail, links, error: 'Erro ao criar documento: ' + r1.error.message }
      }
      ok++
      primeiroDocToken = r1.data?.doc_token || null
      primeiroSignUrl = r1.data?.sign_url || ''
      // Exibe os links de todos os assinantes, EXCETO a CAPT (assina automaticamente).
      const captName = (CAPT_SIGNER.name || '').trim().toUpperCase()
      const pushLinks = (signersArr, prefix) => (signersArr || []).forEach(s => {
        const isCapt = String(s.name || '').trim().toUpperCase() === captName
        if (s.sign_url && !isCapt) links.push({ label: prefix ? `${prefix} — ${s.name || ''}` : (s.name || 'Assinante'), url: s.sign_url })
      })
      pushLinks(r1.data?.signers)

      // Confirma se o Borderô foi anexado (Sem Sacado)
      if (mode === 'sem' && extraPdfBlobs) {
        const anexados = (r1.data?.extra_docs || []).length
        notes.push(anexados > 0
          ? 'Borderô anexado ao mesmo link (2 PDFs para assinar).'
          : 'Aviso: o Borderô pode não ter sido anexado (verifique os logs do ZapSign).')
      }

      // Persistir token/link nos boletos do documento e gravar em capt_assina
      if (primeiroDocToken) {
        await persistirZapsign(boletosDoc, primeiroDocToken, primeiroSignUrl)
        await insertCaptAssina(activeContaId, r1.data, selecionados)
      }

      setSelectedRows(new Set())
      await loadBoletos()

      // Enviar WhatsApp com link do borderô para o cedente (não-bloqueante)
      if (primeiroSignUrl && contaData?.telefone) {
        try {
          // Obter COD_OPERACAO do primeiro boleto selecionado que tenha num_lancamento
          const boletoComLancamento = boletosDoc.find(b => b.num_lancamento)
          if (boletoComLancamento) {
            // Buscar COD_OPERACAO via getBorderoData (que faz a query ao banco)
            const borderoData = await getBorderoData(boletoComLancamento.num_lancamento)
            const codOperacao = borderoData?.data?.cabecalho?.COD_OPERACAO || 'Operação'

            // Enviar WhatsApp de forma assíncrona (não bloqueia a UI)
            enviarLinkBorderoWhatsApp(contaData.telefone, codOperacao, primeiroSignUrl)
              .then(() => {
                console.log('[Assinatura] WhatsApp com link do borderô enviado com sucesso')
                notes.push('✓ Link do borderô enviado por WhatsApp')
              })
              .catch((error) => {
                console.error('[Assinatura] Erro ao enviar WhatsApp:', error)
                notes.push(`⚠️ Falha ao enviar WhatsApp: ${error.message}`)
              })
          }
        } catch (error) {
          console.error('[Assinatura] Erro ao processar envio de WhatsApp:', error)
        }
      }

      return { ok, fail, links, notes }
    } catch (error) {
      console.error('[ZapSign] Erro geral:', error)
      return { ok, fail, links, error: error.message || String(error) }
    }
  }

  const handleDeleteSelectedBoletos = async () => {
    if (selectedRows.size === 0) {
      alert('Selecione pelo menos um boleto')
      return
    }

    const filteredBoletos = getFilteredBoletos()
    const boletosParaDeletar = Array.from(selectedRows)
      .map(index => filteredBoletos[index])
      .filter(boleto => boleto)

    // Separar registros sem boleto local (OPEITE/capt_registrado) dos boletos locais.
    // Só é possível excluir o que existe de fato em capt_boletos.
    const semBoletoLocal = (b) => b._ORIGEM === 'OPEITE' || (b._fontes && b._hasCapt === false)
    const locais = boletosParaDeletar.filter(b => !semBoletoLocal(b))
    const boletosOpeite = boletosParaDeletar.filter(b => semBoletoLocal(b))
    // Registrados e/ou antecipados não podem ser excluídos.
    const bloqueados = locais.filter(b => motivoBloqueioExclusao(b))
    const boletosPorExcluir = locais.filter(b => !motivoBloqueioExclusao(b))
    if (bloqueados.length > 0) {
      alert(`${bloqueados.length} boleto(s) registrado(s) e/ou antecipado(s) não pode(m) ser excluído(s)` +
        (boletosPorExcluir.length ? `. Só os outros ${boletosPorExcluir.length} serão excluídos.` : '.'))
      if (boletosPorExcluir.length === 0) return
    }

    // Se houver registros OPEITE, avisar o usuário
    if (boletosOpeite.length > 0) {
      const mensagem = `${boletosOpeite.length} boleto(s) selecionado(s) é do Efactor (OPEITE) e não pode ser deletado. Apenas os ${boletosPorExcluir.length} boleto(s) local(is) serão deletados.`
      if (boletosPorExcluir.length === 0) {
        alert(mensagem)
        return
      }
      alert(mensagem)
    }

    if (boletosPorExcluir.length === 0) {
      return
    }

    // Confirmar antes de deletar
    if (!window.confirm(`Tem certeza que deseja deletar ${boletosPorExcluir.length} boleto(s)? Esta ação não pode ser desfeita.`)) {
      return
    }

    setOpenActionsMenu(false)

    try {
      console.log('[Ações] Deletando', boletosPorExcluir.length, 'boletos selecionados')

      // Deletar cada boleto
      let deletedCount = 0
      for (const boleto of boletosPorExcluir) {
        const { error } = await deleteBoleto(boleto.id)
        if (!error) {
          deletedCount++
        } else {
          console.error('[Ações] Erro ao deletar boleto:', boleto.id, error)
        }
      }

      alert(`${deletedCount} boleto(s) deletado(s) com sucesso!`)
      setSelectedRows(new Set())
      await loadBoletos()
    } catch (error) {
      console.error('[Ações] Erro ao deletar boletos:', error)
      alert('Erro ao deletar boletos: ' + error.message)
    }
  }

  return (
    <div className="flex flex-col gap-2 flex-1 min-h-0">
      {/* Header */}
      <div className="flex items-center justify-between mb-2">
        <div>
          <h1 className="text-2xl font-bold text-white">Boletos</h1>
          <p className="text-sm text-[#b3b3b3] mt-1">Emissão, consulta e gestão de títulos</p>
        </div>

        {/* Seletor de Perfil Ativo (apenas para Master) */}
        {(() => {
          const shouldShow = userType === 'M' && allContas.length > 0
          console.log('[BoletosPage] render - Perfil Ativo visibility check:', {
            userType,
            allContasLength: allContas.length,
            shouldShow,
            allContasSample: allContas.slice(0, 2)
          })
          return shouldShow && (
            <div className="flex flex-col gap-1 ml-6">
              <label className="text-xs text-[#b3b3b3] uppercase font-semibold">Perfil Ativo</label>
              <select
                value={getActiveContaId()}
                onChange={(e) => handleChangePerfil(e.target.value)}
                className="px-3 py-2 bg-[#353535] border border-[#696969] rounded text-white text-sm focus:border-white focus:bg-[#3c3c3c] outline-none transition w-72"
              >
                {allContas.map((conta) => (
                  <option key={conta.id} value={conta.id}>
                    {conta.nome_correntista} ({conta.cedente || conta.conta})
                  </option>
                ))}
              </select>
            </div>
          )
        })()}
      </div>

      {/* Upload Area + Action Buttons na mesma linha */}
      <div className="flex items-center gap-3">
        {/* Campo de pesquisa — flex-1, lado esquerdo */}
        {!contaCaptActive && !bbActive && (
          <div className="flex-1 relative">
            <input
              type="text"
              placeholder="Buscar por documento, cliente, nosso número..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full px-4 py-2 bg-[#353535] border border-[#696969] rounded-md text-white placeholder-[#b3b3b3] focus:border-white focus:bg-[#3c3c3c] outline-none transition text-sm"
            />
            <svg className="absolute right-3 top-2.5 w-4 h-4 text-[#b3b3b3]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
          </div>
        )}

        {/* Card Importar + botões de modo (largura definida internamente em cada elemento) */}
        <FileUpload
          userId={getActiveContaId()}
          onShowPreview={handleShowPreview}
          onImportError={handleImportError}
          userType={userType}
          selectedContaId={selectedContaId}
          allContas={allContas}
          contaData={contaData}
          onEfactorToggle={handleToggleEfactor}
          efactorActive={efactorActive}
          onContaCaptClick={handleToggleContaCapt}
          contaCaptActive={contaCaptActive}
          onContaCaptImported={handleContaCaptImported}
          importadosActive={importadosActive}
          onImportadosClick={handleShowImportados}
          bbActive={bbActive}
          onBBClick={handleToggleBB}
        />

        {!contaCaptActive && !bbActive && (
          <>
            {/* Botão Ações com Dropdown */}
            <div className="relative">
              <button
                onClick={() => setOpenActionsMenu(!openActionsMenu)}
                disabled={selectedRows.size === 0 || generatingZip}
                style={{ height: '36px', width: '110px' }}
                className={`flex items-center justify-center text-sm font-medium rounded transition ${
                  selectedRows.size === 0 || generatingZip
                    ? 'bg-[#3c3c3c] text-[#b3b3b3] border border-[#696969] cursor-not-allowed'
                    : 'bg-[#3c3c3c] text-white border border-[#696969] hover:bg-[#434343]'
                }`}
              >
                Ações {selectedRows.size > 0 && `(${selectedRows.size})`}
              </button>

              {openActionsMenu && (
                <div className="absolute right-0 top-full mt-1 bg-[#3c3c3c] border border-[#696969] rounded shadow-lg z-50 min-w-56">
                  {efactorActive && (
                    <button
                      onClick={handleImportOpeite}
                      disabled={importingOpeite}
                      className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition border-b border-[#696969] disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {importingOpeite ? '⏳ Importando...' : '📨 Importar'}
                    </button>
                  )}
                  <button
                    onClick={handleGenerateSecondViaZip}
                    disabled={generatingZip}
                    className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition border-b border-[#696969] disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {generatingZip ? '⏳ Gerando ZIP...' : '📥 Gerar segunda via (ZIP)'}
                  </button>
                  <button
                    onClick={handleEnviarSelecionado}
                    className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition border-b border-[#696969]"
                  >
                    📤 Enviar (E-mail / WhatsApp)
                  </button>
                  <button
                    onClick={handleAntecipacao}
                    disabled={processandoAntecipacao}
                    className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition border-b border-[#696969] disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {processandoAntecipacao ? '⏳ Processando...' : '💰 Antecipar'}
                  </button>
                  {/* Retornar Antecipação: somente usuário Master */}
                  {userType === 'M' && (
                    <button
                      onClick={handleRetornarAntecipacao}
                      disabled={retornandoAntecipacao}
                      className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition border-b border-[#696969] disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {retornandoAntecipacao ? '⏳ Retornando...' : '↩️ Retornar Antecipação'}
                    </button>
                  )}
                  <button
                    onClick={() => setShowAssinarSub(!showAssinarSub)}
                    disabled={assinandoZapsign}
                    className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition border-b border-[#696969] disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-between"
                  >
                    <span>{assinandoZapsign ? '⏳ Enviando...' : '✍️ Assinar (ZapSign)'}</span>
                    <span className="text-[#b3b3b3]">{showAssinarSub ? '▾' : '▸'}</span>
                  </button>
                  {showAssinarSub && (
                    <div className="bg-[#373737] border-b border-[#696969]">
                      <button
                        onClick={() => handleAssinarZapsign('com')}
                        className="w-full text-left pl-8 pr-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition"
                      >
                        👤 Com Sacado
                      </button>
                      <button
                        onClick={() => handleAssinarZapsign('sem')}
                        className="w-full text-left pl-8 pr-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition"
                      >
                        🚫 Sem Sacado
                      </button>
                    </div>
                  )}
                  {/* CNAB400 disponível apenas no modo Importados (não em Conta Capt nem Efactor) */}
                  {!efactorActive && !contaCaptActive && (
                    <>
                      {/* Banco do Brasil: Master registra direto; usuário comum solicita */}
                      <button
                        onClick={handleRegistrarBB}
                        disabled={registrandoBB}
                        className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition border-b border-[#696969] disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {userType === 'M'
                          ? (registrandoBB ? '⏳ Registrando...' : '🏦 Registrar')
                          : (registrandoBB ? '⏳ Solicitando...' : '🏦 Solicitar registro')}
                      </button>
                      {/* CNAB400: somente usuário Master */}
                      {userType === 'M' && (<>
                      <button
                        onClick={() => setShowCnab400Sub(!showCnab400Sub)}
                        disabled={generatingCNAB400}
                        className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition border-b border-[#696969] disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-between"
                      >
                        <span>{generatingCNAB400 ? '⏳ Gerando...' : '📄 CNAB400'}</span>
                        <span className="text-[#b3b3b3]">{showCnab400Sub ? '▾' : '▸'}</span>
                      </button>
                      {showCnab400Sub && (
                        <div className="bg-[#373737] border-b border-[#696969]">
                          <button
                            onClick={() => handleGenerateRemessaCNAB400('01')}
                            className="w-full text-left pl-8 pr-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition"
                          >
                            Registro
                          </button>
                          <button
                            onClick={() => handleGenerateRemessaCNAB400('06')}
                            className="w-full text-left pl-8 pr-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition"
                          >
                            Alterar
                          </button>
                          <button
                            onClick={handleGerarRemessaBaixa}
                            className="w-full text-left pl-8 pr-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition"
                          >
                            Baixa
                          </button>
                          <button
                            onClick={handleGenerateTrocaCedente}
                            disabled={generatingCNAB400}
                            className="w-full text-left pl-8 pr-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition border-t border-[#696969] disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            Troca de cedente
                          </button>
                        </div>
                      )}
                      </>)}
                    </>
                  )}
                  <button
                    onClick={handleDownloadCessao}
                    className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition border-b border-[#696969]"
                  >
                    📋 Cessão de Direitos
                  </button>
                  <button
                    onClick={() => setShowRelatorioSub(!showRelatorioSub)}
                    className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition border-b border-[#696969] flex items-center justify-between"
                  >
                    <span>📊 Gerar Relatório</span>
                    <span className="text-[#b3b3b3]">{showRelatorioSub ? '▾' : '▸'}</span>
                  </button>
                  {showRelatorioSub && (
                    <div className="bg-[#373737] border-b border-[#696969]">
                      <button
                        onClick={handleGerarRelatorioPDF}
                        className="w-full text-left pl-8 pr-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition"
                      >
                        📄 PDF
                      </button>
                      <button
                        onClick={handleGerarRelatorioExcel}
                        className="w-full text-left pl-8 pr-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition"
                      >
                        📊 Excel
                      </button>
                    </div>
                  )}
                  <button
                    onClick={handleDeleteSelectedBoletos}
                    className="w-full text-left px-4 py-2 text-sm text-white hover:bg-[#4a4a4a] transition disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    🗑️ Excluir
                  </button>
                </div>
              )}
            </div>

            {/* Botão Filtro com Dropdown */}
            <div className="relative">
              <button
                onClick={() => setShowFiltroMenu(!showFiltroMenu)}
                style={{ height: '36px', width: '110px' }}
                className="flex items-center justify-center text-sm font-medium rounded transition bg-[#3c3c3c] text-white border border-[#696969] hover:bg-[#434343]"
              >
                Filtro
              </button>

              {showFiltroMenu && (
                <div className="absolute right-0 top-full mt-1 bg-[#3c3c3c] border border-[#696969] rounded shadow-lg z-50 p-4 min-w-72 max-h-[80vh] overflow-y-auto">
                  {/* Vencimento */}
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">Vencimento</label>
                    <div className="flex gap-2">
                      <input
                        type="date"
                        value={dataVencimentoInicio}
                        onChange={(e) => setDataVencimentoInicio(e.target.value)}
                        className="flex-1 px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition"
                        title="Início"
                      />
                      <input
                        type="date"
                        value={dataVencimentoFim}
                        onChange={(e) => setDataVencimentoFim(e.target.value)}
                        className="flex-1 px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition"
                        title="Final"
                      />
                    </div>
                  </div>

                  {/* Registro */}
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">Registro</label>
                    <div className="flex gap-2">
                      <input
                        type="date"
                        value={dataRegistroInicio}
                        onChange={(e) => setDataRegistroInicio(e.target.value)}
                        className="flex-1 px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition"
                        title="Início"
                      />
                      <input
                        type="date"
                        value={dataRegistroFim}
                        onChange={(e) => setDataRegistroFim(e.target.value)}
                        className="flex-1 px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition"
                        title="Final"
                      />
                    </div>
                  </div>

                  {/* Antecipado */}
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">Antecipado</label>
                    <div className="flex gap-2">
                      <input
                        type="date"
                        value={dataAntecipadoInicio}
                        onChange={(e) => setDataAntecipadoInicio(e.target.value)}
                        className="flex-1 px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition"
                        title="Início"
                      />
                      <input
                        type="date"
                        value={dataAntecipadoFim}
                        onChange={(e) => setDataAntecipadoFim(e.target.value)}
                        className="flex-1 px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition"
                        title="Final"
                      />
                    </div>
                  </div>

                  {/* Dt. Ocorrência */}
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">Dt. Ocorrência</label>
                    <div className="flex gap-2">
                      <input type="date" value={dataOcorrenciaInicio} onChange={(e) => setDataOcorrenciaInicio(e.target.value)} className="flex-1 px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition" title="Início" />
                      <input type="date" value={dataOcorrenciaFim} onChange={(e) => setDataOcorrenciaFim(e.target.value)} className="flex-1 px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition" title="Final" />
                    </div>
                  </div>

                  {/* Nº de Lançamento */}
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">Nº de Lançamento</label>
                    <div className="flex gap-2">
                      <input type="number" value={numLancInicio} onChange={(e) => setNumLancInicio(e.target.value)} placeholder="De" className="flex-1 px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition" />
                      <input type="number" value={numLancFim} onChange={(e) => setNumLancFim(e.target.value)} placeholder="Até" className="flex-1 px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition" />
                    </div>
                  </div>

                  {/* VR Título */}
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">VR Título (R$)</label>
                    <div className="flex gap-2">
                      <input type="number" step="0.01" value={vrTituloInicio} onChange={(e) => setVrTituloInicio(e.target.value)} placeholder="Mín" className="flex-1 px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition" />
                      <input type="number" step="0.01" value={vrTituloFim} onChange={(e) => setVrTituloFim(e.target.value)} placeholder="Máx" className="flex-1 px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition" />
                    </div>
                  </div>

                  {/* Cedente — só para o perfil master */}
                  {userType === 'M' && (
                    <div className="mb-3">
                      <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">Cedente</label>
                      <select value={cedenteFiltro} onChange={(e) => setCedenteFiltro(e.target.value)} className="w-full px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition">
                        <option value="">Todos</option>
                        {cedenteOptions.map(ced => {
                          const nome = contaNomePorCedente(ced)
                          return <option key={ced} value={ced}>{nome ? `${ced} — ${nome}` : ced}</option>
                        })}
                      </select>
                    </div>
                  )}

                  {/* Ocorrência */}
                  <div className="mb-3">
                    <label className="text-xs text-[#b3b3b3] uppercase font-semibold mb-1 block">Ocorrência</label>
                    <select value={ocorrenciaFiltro} onChange={(e) => setOcorrenciaFiltro(e.target.value)} className="w-full px-2 py-1.5 bg-[#353535] border border-[#696969] rounded text-white text-xs focus:border-white outline-none transition">
                      <option value="">Todas</option>
                      {ocorrenciaOptions.map(cod => (
                        <option key={cod} value={cod}>{OCORRENCIAS[cod] ? `${cod} — ${OCORRENCIAS[cod]}` : cod}</option>
                      ))}
                    </select>
                  </div>

                  {/* Status */}
                  <div className="pt-3 border-t border-[#696969] flex gap-4">
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={statusChecks.pendente}
                        onChange={(e) => setStatusChecks({ ...statusChecks, pendente: e.target.checked })}
                        className="w-4 h-4 cursor-pointer accent-white"
                      />
                      <span className="text-xs text-white">Pendentes</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={statusChecks.pago}
                        onChange={(e) => setStatusChecks({ ...statusChecks, pago: e.target.checked })}
                        className="w-4 h-4 cursor-pointer accent-white"
                      />
                      <span className="text-xs text-white">Pagos</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={statusChecks.cancelado}
                        onChange={(e) => setStatusChecks({ ...statusChecks, cancelado: e.target.checked })}
                        className="w-4 h-4 cursor-pointer accent-white"
                      />
                      <span className="text-xs text-white">Cancelado</span>
                    </label>
                  </div>

                  {/* Flags: Antecipa / Registro / Assina */}
                  <div className="pt-3 mt-3 border-t border-[#696969] flex gap-4">
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={statusFlags.antecipa}
                        onChange={(e) => setStatusFlags({ ...statusFlags, antecipa: e.target.checked })}
                        className="w-4 h-4 cursor-pointer accent-white"
                      />
                      <span className="text-xs text-white">Antecipa</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={statusFlags.registro}
                        onChange={(e) => setStatusFlags({ ...statusFlags, registro: e.target.checked })}
                        className="w-4 h-4 cursor-pointer accent-white"
                      />
                      <span className="text-xs text-white">Registro</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={statusFlags.assina}
                        onChange={(e) => setStatusFlags({ ...statusFlags, assina: e.target.checked })}
                        className="w-4 h-4 cursor-pointer accent-white"
                      />
                      <span className="text-xs text-white">Assina</span>
                    </label>
                  </div>

                  {/* Devolvidos */}
                  <div className="pt-3 mt-3 border-t border-[#696969]">
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={showDevolvidos}
                        onChange={(e) => setShowDevolvidos(e.target.checked)}
                        className="w-4 h-4 cursor-pointer accent-white"
                      />
                      <span className="text-xs text-white">Devolvidos</span>
                    </label>
                    <p className="text-[10px] text-[#b3b3b3] mt-1">Títulos devolvidos ao cedente de origem (Status da negociação = "Devolvida para o cedente anterior").</p>
                  </div>

                  {/* Limpar filtros */}
                  <button
                    onClick={() => {
                      setDataVencimentoInicio(''); setDataVencimentoFim('')
                      setDataRegistroInicio(''); setDataRegistroFim('')
                      setDataAntecipadoInicio(''); setDataAntecipadoFim('')
                      setDataOcorrenciaInicio(''); setDataOcorrenciaFim('')
                      setNumLancInicio(''); setNumLancFim('')
                      setVrTituloInicio(''); setVrTituloFim('')
                      setCedenteFiltro(''); setOcorrenciaFiltro('')
                      setStatusChecks({ pago: false, cancelado: false, pendente: true })
                      setStatusFlags({ antecipa: true, registro: true, assina: true, cedente: true })
                      setShowDevolvidos(false)
                    }}
                    className="mt-3 w-full px-3 py-1.5 text-xs text-[#b3b3b3] border border-[#696969] rounded hover:text-white hover:border-[#7b7b7b] transition"
                  >
                    Limpar filtros
                  </button>
                </div>
              )}
            </div>

            {/* Botão Novo */}
            <button
              onClick={handleCreateNew}
              style={{ height: '36px', width: '110px' }}
              className="flex items-center justify-center bg-white text-black text-sm font-medium rounded hover:opacity-90 transition"
            >
              + Novo
            </button>

            {/* Botão Sync ZapSign */}
            <button
              onClick={() => handleSyncZapSign(false)}
              disabled={syncingZap}
              style={{ height: '36px', width: '36px' }}
              className="flex items-center justify-center bg-[#3c3c3c] text-white border border-[#696969] rounded hover:bg-[#434343] transition disabled:opacity-50"
              title={syncingZap ? 'Sincronizando...' : 'Sincronizar (Assina · Registro · Nº Lançamento · RET_CONTACAPT: status e troca de cedente)'}
            >
              <svg
                className={`w-4 h-4 ${syncingZap ? 'animate-spin' : ''}`}
                fill="none" viewBox="0 0 24 24" stroke="currentColor"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
            </button>
          </>
        )}
      </div>


      {/* Tabela: capt_registrado (modo Conta Capt) ou capt_boletos */}
      {bbActive ? (
        <BancoBrasilTable />
      ) : contaCaptActive ? (
        <ContaRegistradoTable reloadKey={captReloadKey} contaData={contaData} />
      ) : (
        <div className="flex-1 min-h-0 overflow-auto bg-[#2f2f2f] border border-[#616161] rounded-lg">
          <BoletoTable
            boletos={getFilteredBoletos()}
            onEdit={handleEdit}
            onDelete={handleDeleteSingleBoleto}
            selectedRows={selectedRows}
            onSelectedRowsChange={setSelectedRows}
            contaData={contaData}
            showGerado={!importadosActive}
          />
        </div>
      )}

      {/* Modal de Formulário */}
      {showModal && (
        <BoletoFormModal
          boleto={editingBoleto}
          onSave={handleSave}
          onClose={() => setShowModal(false)}
          contaId={getActiveContaId()}
          onNfXml={handleNfXmlConsultada}
        />
      )}

      {/* Import Preview Modal */}
      {showPreview && previewData.length > 0 && (
        <ImportPreview
          previewData={previewData}
          userId={getActiveContaId()}
          onImportComplete={handleImportPreviewComplete}
          onCancel={handleCancelPreview}
          userType={userType}
          allContas={allContas}
        />
      )}

      {/* Modal de Importação Efactor — confirmação + escolha de cedente de destino */}
      {showEfactorImportModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-50">
          <div className="bg-[#2f2f2f] border border-[#616161] rounded-lg p-6 max-w-md w-full mx-4">
            <h2 className="text-lg font-semibold text-white mb-4">Importar registros do Efactor</h2>

            {efactorImportStep === 'choice' ? (
              <>
                <p className="text-sm text-[#d1d1d1] mb-6">
                  Deseja importar os {efactorImportRecords.length} registro(s) selecionado(s) em <span className="text-white font-medium">outro cedente</span>?
                </p>
                <div className="flex justify-end gap-3">
                  <button
                    onClick={() => setShowEfactorImportModal(false)}
                    className="px-4 py-2 bg-[#3c3c3c] text-white text-sm border border-[#696969] rounded hover:bg-[#434343] transition"
                  >
                    Cancelar
                  </button>
                  <button
                    onClick={() => executeImportOpeite(getActiveContaId())}
                    className="px-4 py-2 bg-[#3c3c3c] text-white text-sm border border-[#696969] rounded hover:bg-[#434343] transition"
                  >
                    Não (perfil atual)
                  </button>
                  <button
                    onClick={() => setEfactorImportStep('selectProfile')}
                    className="px-4 py-2 bg-white text-black text-sm font-medium rounded hover:opacity-90 transition"
                  >
                    Sim
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="text-sm text-[#d1d1d1] mb-3">
                  Selecione o perfil (cedente) que receberá os {efactorImportRecords.length} registro(s):
                </p>
                <select
                  value={efactorImportTargetId}
                  onChange={(e) => {
                    const val = e.target.value
                    setEfactorImportTargetId(val)
                    if (val) {
                      executeImportOpeite(val)
                    }
                  }}
                  className="w-full bg-[#353535] border border-[#696969] rounded px-3 py-2 text-sm text-white mb-2 focus:outline-none focus:border-[#747474]"
                >
                  <option value="">Selecione um perfil...</option>
                  {allContas.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.nome_correntista || c.cedente || c.conta || c.id}
                    </option>
                  ))}
                </select>
                {allContas.length === 0 && (
                  <p className="text-xs text-[#b3b3b3] mb-2">Nenhum perfil disponível para seleção.</p>
                )}
                <div className="flex justify-between gap-3 mt-4">
                  <button
                    onClick={() => setEfactorImportStep('choice')}
                    className="px-4 py-2 bg-[#3c3c3c] text-white text-sm border border-[#696969] rounded hover:bg-[#434343] transition"
                  >
                    ← Voltar
                  </button>
                  <button
                    onClick={() => setShowEfactorImportModal(false)}
                    className="px-4 py-2 bg-[#3c3c3c] text-white text-sm border border-[#696969] rounded hover:bg-[#434343] transition"
                  >
                    Cancelar
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Import Result Modal */}
      {showImportResult && importStatus && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-50">
          <div className="bg-[#2f2f2f] border border-[#616161] rounded-lg p-6 max-w-md w-full mx-4">
            <h2 className="text-lg font-semibold text-white mb-4">{importStatus.title}</h2>

            {importStatus.type === 'success' ? (
              <div className="space-y-4">
                <div className="p-4 bg-[#353535] border border-[#616161] rounded">
                  <p className="text-2xl font-bold text-white">{importStatus.importedCount || importStatus.totalImported}</p>
                  <p className="text-sm text-[#b3b3b3] mt-1">Boleto(s) importado(s) com sucesso</p>
                  {importStatus.errorCount > 0 && (
                    <p className="text-sm text-[#d1d1d1] mt-2">
                      {importStatus.errorCount} erro(s) ao processar
                    </p>
                  )}
                </div>
                {importStatus.sacadoIncompleto?.length > 0 && (
                  <div className="p-4 bg-red-950/30 border border-red-900 rounded max-h-60 overflow-y-auto">
                    <p className="text-sm text-red-400 font-medium mb-2">
                      {importStatus.sacadoIncompleto.length} boleto(s) NÃO gravado(s) — endereço/contato do sacado incompleto:
                    </p>
                    {importStatus.sacadoIncompleto.map((e, i) => (
                      <p key={i} className="text-xs text-red-300">
                        • Nº {e.numero_documento || '—'} — {e.sacado_nome || '—'}: falta {e.detalhe}
                      </p>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="p-4 bg-[#3c3c3c] border border-[#787878] rounded">
                <p className="text-[#d1d1d1] text-sm whitespace-pre-wrap">{importStatus.message}</p>
              </div>
            )}

            <button
              onClick={() => setShowImportResult(false)}
              className="w-full mt-6 px-4 py-2 bg-white text-black text-sm font-medium rounded hover:opacity-90 transition"
            >
              Fechar
            </button>
          </div>
        </div>
      )}

      {/* Modal de Assinatura ZapSign (Com/Sem Sacado) */}
      {showZapsignModal && (
        <ZapsignModal
          qtd={selectedRows.size}
          initialMode={assinarMode}
          onClose={() => setShowZapsignModal(false)}
          onSubmit={runZapsign}
        />
      )}

      {/* Modal de confirmação: boleto(s) já possuem nosso_numero/codigo_barras/remessa gerados */}
      {cnab400Regenerar && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-[70] p-4">
          <div className="bg-[#2f2f2f] border border-[#616161] rounded-lg max-w-md w-full p-6 space-y-4">
            <h3 className="text-white font-semibold text-base">⚠️ Remessa já Gerada</h3>
            <p className="text-[#d1d1d1] text-sm">
              O(s) título(s) abaixo já possuem <span className="text-white font-medium">Nosso Número</span>, <span className="text-white font-medium">código de barras</span> e uma <span className="text-white font-medium">remessa</span> gerados anteriormente:
            </p>
            <ul className="space-y-1 max-h-48 overflow-y-auto">
              {cnab400Regenerar.titulos.map((boleto, i) => (
                <li key={i} className="text-sm text-white bg-[#353535] border border-[#696969] rounded px-3 py-1.5 font-mono">
                  {boleto.numero_documento || boleto.id}
                  <span className="text-[#b3b3b3] ml-2 font-sans">Nosso Nº {boleto.nosso_numero}</span>
                  {boleto.sacado_nome ? <span className="text-[#b3b3b3] ml-2 font-sans">{boleto.sacado_nome}</span> : null}
                </li>
              ))}
            </ul>
            <p className="text-[#d1d1d1] text-sm">
              Deseja gerar um novo Nosso Número e código de barras (mesma rotina de um boleto novo) ou manter os dados anteriores?
            </p>
            <div className="flex gap-3 justify-end pt-2">
              <button
                onClick={() => setCnab400Regenerar(null)}
                className="px-5 py-2 text-sm text-white border border-[#696969] rounded hover:bg-[#353535] transition"
              >
                Cancelar
              </button>
              <button
                onClick={() => handleResolverCnab400Regenerar(false)}
                className="px-5 py-2 text-sm text-white border border-[#696969] rounded hover:bg-[#353535] transition"
              >
                Manter anterior
              </button>
              <button
                onClick={() => handleResolverCnab400Regenerar(true)}
                className="px-5 py-2 text-sm bg-white text-black font-medium rounded hover:opacity-90 transition"
              >
                Gerar novo
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Popup de progresso da geracao do arquivo CNAB400 (.REM) */}
      {cnab400Progress && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-[80] p-4">
          <div className="bg-[#2f2f2f] border border-[#616161] rounded-lg max-w-md w-full p-6 space-y-5">
            <div className="flex items-center gap-3">
              {cnab400Progress.status === 'error' ? (
                <span className="text-red-400 text-xl leading-none">⚠️</span>
              ) : cnab400Progress.status === 'done' ? (
                <span className="text-green-400 text-xl leading-none">✓</span>
              ) : (
                <span className="inline-block w-5 h-5 border-2 border-[#696969] border-t-white rounded-full animate-spin" />
              )}
              <h3 className="text-white font-semibold text-base">
                {cnab400Progress.status === 'error'
                  ? 'Falha na geracao do CNAB400'
                  : cnab400Progress.status === 'done'
                  ? 'Remessa concluida'
                  : 'Gerando arquivo de registro (.REM)'}
              </h3>
            </div>

            <CnabProgressBar label={cnab400Progress.label} status={cnab400Progress.status} />

            {cnab400Progress.status === 'error' && (
              <div className="flex justify-end pt-1">
                <button
                  onClick={() => fecharBarraCnab()}
                  className="px-5 py-2 text-sm text-white border border-[#696969] rounded hover:bg-[#353535] transition"
                >
                  Fechar
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Modal de confirmação: títulos já registrados no CNAB400 */}
      {cnab400Confirm && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-[70] p-4">
          <div className="bg-[#2f2f2f] border border-[#616161] rounded-lg max-w-md w-full p-6 space-y-4">
            <h3 className="text-white font-semibold text-base">⚠️ Títulos já Registrados</h3>
            <p className="text-[#d1d1d1] text-sm">
              Os seguintes títulos já constam em <span className="text-white font-medium">capt_registrado</span> e podem ter sido processados pelo banco:
            </p>
            <ul className="space-y-1 max-h-48 overflow-y-auto">
              {cnab400Confirm.titulos.map(({ boleto }, i) => (
                <li key={i} className="text-sm text-white bg-[#353535] border border-[#696969] rounded px-3 py-1.5 font-mono">
                  {boleto.num_titulo || boleto.numero_documento || boleto.id}
                  {boleto.sacado_nome ? <span className="text-[#b3b3b3] ml-2 font-sans">{boleto.sacado_nome}</span> : null}
                </li>
              ))}
            </ul>
            <p className="text-[#d1d1d1] text-sm">Deseja gerar a remessa mesmo assim?</p>
            <div className="flex gap-3 justify-end pt-2">
              <button
                onClick={() => setCnab400Confirm(null)}
                className="px-5 py-2 text-sm text-white border border-[#696969] rounded hover:bg-[#353535] transition"
              >
                Cancelar
              </button>
              <button
                onClick={() => {
                  const { tipoOperacao, boletosParaRemessa } = cnab400Confirm
                  setCnab400Confirm(null)
                  doGerarRemessaCNAB400(boletosParaRemessa, tipoOperacao)
                }}
                className="px-5 py-2 text-sm bg-white text-black font-medium rounded hover:opacity-90 transition"
              >
                Gerar mesmo assim
              </button>
            </div>
          </div>
        </div>
      )}

      {enviarBoleto && (
        <EnviarDocumentoModal
          boleto={enviarBoleto}
          contaData={contaData}
          onClose={() => setEnviarBoleto(null)}
        />
      )}
    </div>
  )
}
