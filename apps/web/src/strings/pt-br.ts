import {
  AUTHOR_CREDIT,
  type AdapterType,
  type BedState,
  type ErrorCode,
  type JobState,
  type PrinterOperationalState,
  type PublicBrandProfile,
  type SlicerType,
  type UserRole,
} from "@lapin/shared";
import { ACTIVE_BRAND, ACTIVE_BRAND_COPY } from "../brand-runtime.js";
import type { BrandUiCopy } from "./brand-copy.js";

export function createStrings(
  brand: PublicBrandProfile,
  uiCopy: BrandUiCopy,
) {
  return {
  brand: {
    id: brand.id,
    lab: brand.brandName,
    appShort: brand.appShort,
    orgSuffix: brand.orgSuffix,
    fullTitle: brand.productName,
    homeAria: brand.homeAria,
    subtitle: brand.subtitle,
    institution: brand.institution,
    logoAlt: brand.logoAlt,
    wordmarkAlt: brand.wordmarkAlt,
    logoStyle: brand.logoStyle,
  },
  developerCredit: AUTHOR_CREDIT.label,
  developerUrl: AUTHOR_CREDIT.url,
  developerLinkHint: "GitHub (abre em nova aba)",
  titles: {
    login: `Entrar · ${brand.productName}`,
    dashboard: `Impressoras · ${brand.productName}`,
    upload: `Enviar arquivo · ${brand.productName}`,
    history: `Histórico · ${brand.productName}`,
    profile: `Meu perfil · ${brand.productName}`,
    admin: `Administração · ${brand.productName}`,
    printerDetail: (name: string) => `${name} · ${brand.productName}`,
  },
  common: {
    showPassword: "Mostrar senha",
    hidePassword: "Ocultar senha",
  },
  skipToContent: "Pular para o conteúdo",
  nav: {
    ariaLabel: "Navegação principal",
    mobileAriaLabel: "Navegação mobile",
    printers: "Impressoras",
    printersShort: "Painel",
    upload: "Enviar arquivo",
    uploadShort: "Enviar",
    history: "Histórico",
    profile: "Perfil",
    admin: "Admin",
  },
  hubPopover: {
    buttonAriaStatus: (label: string) => `Status do servidor: ${label}`,
    online: "Hub online",
    reconnecting: "Reconectando…",
    offline: "Sem conexão",
    title: uiCopy.hubPopoverTitle,
    badgeOnline: "Online",
    badgeReconnecting: "Reconectando",
    badgeOffline: "Desconectado",
    streamLabel: "Telemetria ao vivo",
    streamConnected: "WebSocket conectado",
    streamReconnecting: "Reconectando WebSocket…",
    streamDisconnected: "Desconectado",
    versionLabel: "Versão do Hub",
    printersLabel: "Impressoras cadastradas",
    note: "Atualizações da interface web não interrompem impressões USB em andamento.",
    refreshBtn: "Atualizar dados",
    logoutFailed:
      "O servidor não confirmou o encerramento da sessão. Tente sair novamente ou feche o navegador antes de deixar este computador.",
  },
  accountPopover: {
    buttonAria: (name: string, role: string) => `Conta conectada: ${name} (${role})`,
    roleLabel: "Perfil",
    profileLink: "Editar perfil",
    fontSizeTitle: "Tamanho do texto",
    fontSizeGroupAria: "Ajustar tamanho do texto da interface",
    fontScaleLabels: {
      94: "Compacto · 94%",
      100: "Padrão · 100%",
      110: "Ampliado · 110%",
    } as Record<94 | 100 | 110, string>,
    fontScaleButtons: {
      94: {
        short: "A-",
        aria: "Diminuir tamanho do texto para 94% (mantendo piso de 12px)",
        title: "Texto compacto (94%, mantendo piso de 12px)",
      },
      100: {
        short: "A",
        aria: "Restaurar tamanho padrão do texto (100%)",
        title: "Tamanho padrão (100%)",
      },
      110: {
        short: "A+",
        aria: "Aumentar tamanho do texto para 110%",
        title: "Texto ampliado para leitura à distância (110%)",
      },
    } as Record<94 | 100 | 110, { short: string; aria: string; title: string }>,
    logoutBtn: "Sair da conta",
    loggingOut: "Saindo…",
  },
  errorBoundary: {
    title: "Algo deu errado na interface",
    desc: "Ocorreu um erro inesperado ao renderizar o painel. Suas impressões em andamento no servidor não foram interrompidas.",
    reloadBtn: "Recarregar painel",
  },
  login: {
    heading: uiCopy.loginHeading,
    usernameLabel: "Usuário",
    usernamePlaceholder: "ex.: joao.silva",
    passwordLabel: "Senha",
    passwordPlaceholder: "Digite sua senha",
    submit: "Entrar",
    submitting: "Verificando…",
    footerNote: uiCopy.loginFooterNote,
    loadingSession: "Verificando sessão…",
    sessionExpired: "Sua sessão expirou. Faça login novamente.",
    bootstrapErrorTitle: "Servidor do Hub indisponível",
    bootstrapErrorDesc:
      "Não foi possível verificar sua sessão no servidor. Verifique se o Raspberry Pi está ligado e conectado à rede.",
    retryConnection: "Tentar novamente",
  },
  dashboard: {
    title: "Impressoras",
    subtitle: "Monitore impressões ao vivo e confirme a mesa livre antes de iniciar.",
    loadingPrinters: "Carregando impressoras…",
    loadErrorTitle: "Falha ao carregar dados do Hub",
    loadErrorDesc:
      "Não foi possível obter a lista atual de impressoras. Verifique a conexão e tente novamente.",
    retryBtn: "Tentar novamente",
    openQueueBtn: "Abrir fila",
    openQueueShort: "Fila",
    sendCta: "Enviar G-code",
    filterAria: "Resumo e filtro de impressoras por estado",
    filters: {
      all: "Todas",
      printing: "Imprimindo",
      attention: "Atenção",
      ready: "Prontas",
    },
    fleetToolsAria: "Busca e ordenação das impressoras",
    searchPlaceholder: "Buscar…",
    searchAria: "Buscar impressora por bancada, modelo ou arquivo",
    searchClearAria: "Limpar busca de impressoras",
    searchSuggestionsAria: "Sugestões de impressoras",
    searchNoSuggestions: "Nenhuma impressora encontrada",
    searchLiveMatches: (count: number) =>
      count === 1
        ? "1 impressora sugerida"
        : `${count} impressoras sugeridas`,
    sortAria: "Ordenar impressoras",
    sortOptions: {
      bay: "Bancada",
      attention: "Atenção",
      printing: "Imprimindo",
      ready: "Prontas",
    },
    resultCount: (shown: number, total: number) =>
      `${shown} de ${total} impressoras`,
    emptyAllTitle: "Nenhuma impressora cadastrada",
    emptyAllDesc: "Cadastre a primeira impressora no painel Admin para começar.",
    emptyFilterShowAll: "Mostrar todas as impressoras",
    emptySearchTitle: "Nenhuma impressora encontrada",
    emptySearchDesc:
      "Ajuste o filtro ou o termo de busca para visualizar as máquinas cadastradas.",
    emptySearchClear: "Limpar filtros",
    emptyByFilter: {
      printing: {
        title: "Nenhuma impressora imprimindo",
        desc: "Todas as máquinas estão paradas ou aguardando liberação da mesa.",
      },
      attention: {
        title: "Nenhuma ação pendente",
        desc: "Todas as mesas já foram liberadas ou estão em impressão.",
      },
      ready: {
        title: "Nenhuma impressora pronta agora",
        desc: "As máquinas cadastradas estão ocupadas, aguardando confirmação ou offline.",
      },
    },
    addStripTitle: "Adicionar nova impressora",
    addStripDesc: "Cadastre máquinas Klipper (Moonraker), Marlin (USB) ou simuladas no painel Admin.",
    addStripAction: "Abrir painel Admin",
  },
  printerCard: {
    bayTitle: (bay: string) => `Bancada ${bay}`,
    nozzle: "Bico",
    bed: "Mesa",
    heaterOff: "Desligado",
    bedCold: "Fria",
    cooling: "Resfriando",
    tempUnavailable: "Sem leitura",
    tempStaleTag: "Leitura antiga",
    tempStaleWithTime: (when: string) => `Leitura antiga (${when})`,
    tempStaleReading: (when: string) => `Última leitura válida: ${when}`,
    tempStaleSensorReading: (sensorLabel: string, when: string) =>
      `${sensorLabel} com leitura antiga · última leitura válida: ${when}`,
    tempStaleSensorNoTime: (sensorLabel: string) =>
      `${sensorLabel} com leitura antiga`,
    bedExpiredBadge: "Confirmação vencida",
    noActiveJob: "Sem trabalho em andamento",
    lastJobPrefix: "Último:",
    pause: "Pausar",
    resume: "Retomar",
    cancel: "Cancelar",
    confirmBed: "Confirmar mesa livre",
    sendGcode: "Enviar .gcode",
    details: "Detalhes",
    unknownJob: "Trabalho desconhecido",
    pickup: "Aguardando retirada",
    completedAt: (time: string) => `Concluída ${time}`,
    duration: (duration: string) => `Duração de ${duration}`,
    noCameraCheck: "Sem câmera. Confira a mesa presencialmente antes de liberar.",
    noCurrentPhoto: "Sem foto atual. Confira a mesa presencialmente antes de liberar.",
    photoCheck: "Use apenas uma foto atual para conferir a mesa. Em caso de dúvida, confira presencialmente.",
    nextJob: (user: string, duration: string) => `Próxima · ${user} · ${duration}`,
    emptyQueue: "Fila vazia",
    noEligible: "Sem arquivos elegíveis",
    tomorrow: (clock: string) => `Termina amanhã às ${clock}`,
    detailsAria: (name: string) => `Mais detalhes de ${name}`,
    progressAria: (name: string, pct: number) => `Progresso da impressão em ${name}: ${pct}%`,
    tempsAria: (name: string) => `Temperaturas de ${name}`,
    endpointLabels: {
      mock: "Simulador local",
      moonraker: "Endereço Moonraker",
      "marlin-serial": "Porta USB fixa",
    },
    thermalLimits: "Limites térmicos",
    copySuccess: "Endereço copiado para a área de transferência",
    copyFailed:
      "Não foi possível copiar automaticamente neste endereço (use HTTPS ou copie manualmente).",
    copyAria: "Copiar endereço técnico",
    callouts: {
      maintenanceTitle: "Impressora em manutenção",
      maintenanceDesc: "Novas impressões ficam bloqueadas até um administrador liberar a máquina.",
      offlineTitle: "Impressora desconectada",
      offlineDesc: "Verifique energia, rede local ou cabo USB na bancada.",
      errorTitle: "Falha reportada pela impressora",
      errorDesc: "Inspecione a máquina fisicamente e limpe a mesa antes de reiniciar.",
      occupiedTitle: "Retire a peça antes de imprimir",
      occupiedDesc: "Novas partidas remotas ficam bloqueadas até a confirmação de mesa livre.",
      pickupCheck: "Retire a peça e confira presencialmente se a mesa está livre antes de confirmar.",
      pickupPhoto: "Retire a peça e confira a mesa na foto atual ou na bancada.",
      unknownTitle: "Estado da mesa não verificado",
      unknownDesc: "Confira pela câmera ou na bancada se o vidro está livre antes de iniciar.",
      unknownDescNoCamera:
        "Confira presencialmente na bancada se o vidro está livre antes de iniciar.",
      bedExpiredTitle: "Confirmação da mesa vencida",
      bedExpiredDesc:
        "O prazo de validade da confirmação anterior venceu. Confira a mesa novamente antes de iniciar.",
      thermalAlertTitle: "Atenção: desligamento dos aquecedores não confirmado",
      thermalAlertDesc:
        "A impressora não confirmou o desligamento do bico e da mesa. Verifique e desligue a máquina fisicamente na bancada antes de tocar nos aquecedores ou reiniciar.",
      technicalDetailsLabel: "Detalhes técnicos",
      readyTitle: "Mesa livre confirmada",
      readyDescFallback: "Liberada para receber um novo arquivo .gcode validado.",
    },
    etaRemaining: (dur: string) => `${dur} restantes`,
    etaEndsAt: (clock: string) => `Termina ~${clock}`,
    etaPaused: "Impressão pausada",
    etaPausedBedTemp: (temp: number) => `Mantendo mesa a ${temp} °C`,
    etaHeating: "Aquecendo bico e mesa",
    etaHeatingNozzleTarget: (temp: number) => `Bico alvo ${temp} °C`,
    etaEstimating: "Calculando estimativa…",
    etaElapsed: (dur: string) => `Decorrido: ${dur}`,
    maintenanceBadge: "Manutenção",
    startedAtPrefix: (rel: string) => `início ${rel}`,
    bedReleasedBy: (who: string, when: string) => `Liberada por ${who} (${when}).`,
    thermalLimitsValue: (nozzle: number, bed: number) => `Bico ${nozzle} °C · Mesa ${bed} °C`,
  },
  camera: {
    live: "Ao vivo",
    paused: "Pausada",
    snapshot: "Snapshot",
    loading: "Carregando",
    verified: "Verificada",
    noSignal: "Sem sinal",
    stale: "Foto antiga",
    imageAlt: (name: string) => `Câmera de ${name}`,
    pausedSuffix: " (pausada)",
    noCameraTitle: "Sem câmera conectada",
    noCameraDesc: "Conferência de mesa apenas presencial.",
    expand: "Ampliar",
    refresh: "Atualizar",
    refreshFrame: "Atualizar quadro",
    unavailable: "Sinal da câmera indisponível no momento.",
    unavailableHint: "Verifique a conexão da câmera na bancada ou tente atualizar o quadro.",
    retryFrame: "Tentar novamente",
    expandAria: (name: string) => `Ampliar câmera de ${name}`,
    refreshAria: (name: string) => `Atualizar snapshot de ${name}`,
    modalSub: (bay: string, adapterLabel: string) => `Bancada ${bay} · ${adapterLabel}`,
    closeAria: "Fechar câmera",
    refreshedToast: "Quadro da câmera atualizado",
  },
  cancelModal: {
    title: "Cancelar impressão em andamento?",
    closeAria: "Fechar confirmação de cancelamento",
    fileLabel: "Arquivo",
    authorLabel: "Iniciada por",
    safetyNote:
      "A impressora desligará os aquecedores (bico e mesa), recolherá o cabeçote com segurança e marcará a mesa como ocupada.",
    keepBtn: "Manter impressão",
    confirmBtn: "Cancelar impressão",
    cancelingBtn: "Cancelando…",
  },
  bedModal: {
    title: "Confirmar mesa livre",
    closeAria: "Fechar confirmação de mesa",
    modeGroupAria: "Modo de verificação da mesa",
    modeCamera: "Pela câmera (remoto)",
    modeCameraUnavailable: "Sem câmera conectada",
    modeLocal: "Presencial (na bancada)",
    step1: "Inspeção",
    step2: "Confirmação final",
    camStale: "Foto antiga. Atualize a imagem antes de conferir a mesa.",
    camHint: "Confira se não restam peças, clipes soltos ou linha de purga sobre o vidro.",
    camLoadingHint: "Carregando imagem atual da câmera…",
    camFailedWarn:
      "A câmera não carregou. Atualize o quadro ou alterne para conferência presencial na bancada para liberar a mesa com segurança.",
    noCameraLocalNote:
      "Esta impressora não possui câmera conectada. A liberação da mesa deve ser confirmada presencialmente na bancada.",
    localTitle: "Conferência presencial na bancada",
    localDesc:
      "Verifique fisicamente se o vidro está limpo e sem resíduos antes de liberar partidas remotas.",
    check1Camera: "Conferi pela imagem ao vivo que a mesa está vazia",
    check1Local: "Conferi presencialmente que a mesa está vazia",
    check1Sub: "A área de impressão está completamente desobstruída.",
    check2Title: "Autorizo novas impressões remotas nesta máquina",
    check2Sub: "A liberação fica registrada no histórico de auditoria com seu usuário e horário.",
    summaryPrinter: "Impressora",
    summaryMode: "Verificação",
    summaryPrevJob: "Último trabalho",
    summaryActor: "Responsável",
    none: "Nenhum registro anterior",
    close: "Fechar",
    back: "Voltar",
    next: "Continuar",
    confirm: "Confirmar mesa livre",
    confirmAndStartNext: "Confirmar mesa livre e iniciar próximo",
    confirmOnly: "Apenas confirmar mesa livre",
    nextQueueTitle: "Próxima peça na fila compatível",
    nextQueueMeta: (author: string, dur: string) => `${author} · ${dur}`,
    staleQueueWarnTitle: "Fila desatualizada (último estado conhecido)",
    staleQueueWarnDesc:
      "O início direto do próximo item da fila está bloqueado até atualizar. Você ainda pode confirmar a mesa livre agora.",
    errorQueueWarnTitle: "Não foi possível consultar a fila",
    errorQueueWarnDesc:
      "O início direto pela fila está bloqueado até atualizar. Você ainda pode confirmar a mesa livre agora.",
    refreshQueueBtn: "Atualizar fila",
    submitting: "Confirmando…",
    submittingAndStarting: "Confirmando e iniciando…",
    successToast: (name: string) => `Mesa de ${name} confirmada como livre`,
    confirmedAndStartedToast: (filename: string, printer: string) =>
      `Mesa confirmada e ${filename} iniciado em ${printer}`,
    confirmedButStartFailed: (detail: string) =>
      `A mesa foi confirmada livre, mas não foi possível iniciar o próximo item da fila: ${detail}`,
  },
  printerDetail: {
    backToDashboard: "Voltar para Impressoras",
    notFoundTitle: "Impressora não encontrada",
    notFoundDesc: "A impressora solicitada não existe ou foi removida.",
    loadingPrinter: "Carregando detalhes da impressora…",
    controlsTitle: "Controle da impressão",
    specsTitle: "Especificações e conexão",
    recentJobsTitle: "Trabalhos recentes nesta impressora",
    recentJobsEmpty: "Nenhuma impressão registrada nesta máquina ainda.",
    auditTitle: "Auditoria de segurança",
    auditEmpty: "Nenhum evento de auditoria registrado ainda.",
    auditBy: (who: string) => `Por ${who}`,
    auditModeCamera: "Pela câmera",
    auditModeLocal: "Presencial",
    dimensionsLabel: "Volume útil",
    modelLabel: "Modelo",
    cameraUrlLabel: "Câmera",
    cameraDefault: "Sem câmera conectada",
    maintenanceLabel: "Manutenção",
    maintenanceOn: "Ativada",
    maintenanceOff: "Operação normal",
    reconfirmBed: "Reconfirmar mesa livre",
    nextQueueTitle: "Próximo da fila",
    nextQueueEmpty: "Nenhum item compatível aguardando na fila para esta impressora.",
    nextQueueStaleEmpty:
      "Último estado conhecido: nenhum item compatível aguardando na fila.",
    nextQueueUnavailable:
      "Não foi possível verificar o próximo item da fila no momento.",
    startNextFromQueueBtn: "Iniciar próximo da fila",
    confirmAndStartNextBtn: "Confirmar mesa e iniciar próximo",
    openQueueBtn: "Abrir fila",
    requeueFailedBtn: "Reenviar para a fila",
    requeueFailedHint:
      "A última impressão falhou no meio e não voltou automaticamente para a fila. Reenvie somente após revisar a peça ou o arquivo.",
    requeueSuccessToast: (filename: string) =>
      `${filename} adicionado novamente à fila`,
    resetErrorBtn: "Limpar erro e reconectar",
    resetErrorModalTitle: "Limpar estado de erro da impressora?",
    resetErrorModalDesc: (name: string) =>
      `Enviar comando de limpeza de erro/reinicialização de firmware para "${name}"?`,
    resetErrorModalNote:
      "Confirme antes que a impressora foi inspecionada fisicamente (aquecedores desligados e causa da falha resolvida). Limpar o erro não libera a mesa: será necessário confirmar a mesa livre novamente antes de imprimir.",
    resetErrorModalConfirm: "Limpar erro",
    resetErrorModalPending: "Limpando erro…",
  },
  upload: {
    title: "Enviar arquivo",
    subtitle: "Dimensões, temperaturas e compatibilidade são checadas no servidor antes de iniciar.",
    step1Heading: "1. Arquivo .gcode",
    dropTitle: "Selecionar ou arrastar .gcode",
    dropSub: "Leitura em streaming · até 200 MB",
    invalidExtension: "Formato não suportado: envie um arquivo .gcode, .gco ou .g.",
    step2Heading: "2. Impressora alvo",
    thumbnailAlt: (filename: string) => `Miniatura de ${filename}`,
    noThumbnailAria: "Sem miniatura embutida no G-code",
    bedPlanAria: (bedX: number, bedY: number) => `Planta da mesa ${bedX} por ${bedY} mm`,
    bedPlanAriaPart: (bedX: number, bedY: number, width: number, depth: number) =>
      `Planta da mesa ${bedX} por ${bedY} mm com peça de ${width} por ${depth} mm`,
    bedPlanAriaTravel: (bedX: number, bedY: number, width: number, depth: number) =>
      `Planta da mesa ${bedX} por ${bedY} mm com percurso da cabeça de ${width} por ${depth} mm`,
    removeFileAria: "Remover arquivo selecionado",
    slicerProfilePrefix: "perfil",
    targetAria: "Impressora de destino",
    emptyTitle: "Selecione um arquivo .gcode",
    emptyDesc:
      "O servidor extrai a miniatura, analisa coordenadas X/Y/Z e confere os limites térmicos sem carregar o arquivo inteiro na memória.",
    noPrintersTitle: "Nenhuma impressora cadastrada",
    noPrintersDesc:
      "Cadastre ao menos uma impressora no painel Admin antes de validar ou enviar um arquivo .gcode.",
    validatingTitle: "Validando arquivo no servidor…",
    validatingDesc: "Calculando SHA-256, lendo cabeçalho do fatiador e checando limites físicos.",
    retryValidationBtn: "Tentar novamente",
    specDims: "Dimensões",
    specTime: "Tempo est.",
    specMaterial: "Material",
    specTemps: "Temperaturas",
    bedOccupancy: "Ocupação na mesa",
    bedTravelOverflow: "Percurso da cabeça na mesa",
    bedBoundsUnavailable: "Coordenadas X/Y não encontradas no arquivo",
    bedNotChecked: "Posição da peça não conferida com os limites atuais",
    bedClearance: (mx: number, my: number) => `Folga: ${mx} mm em X · ${my} mm em Y`,
    bedOverflow: (ox: number, oy: number) => {
      const parts: string[] = [];
      if (ox > 0) parts.push(`+${ox} mm em X`);
      if (oy > 0) parts.push(`+${oy} mm em Y`);
      return `Ultrapassa ${parts.join(" e ")}`;
    },
    bedTravelOverflowDetail: (ox: number, oy: number) => {
      const parts: string[] = [];
      if (ox > 0) parts.push(`+${ox} mm em X`);
      if (oy > 0) parts.push(`+${oy} mm em Y`);
      return `Percurso excede a mesa em ${parts.join(" e ")}`;
    },
    badgeBlocked: "Bloqueado",
    badgeWarnings: "Requer confirmação",
    badgeBedLocked: "Mesa bloqueada",
    badgeBusy: "Ocupada",
    badgeApproved: "Aprovado",
    badgeOutdated: "Desatualizado",
    checkIntegrityOk: "Integridade do arquivo",
    checkIntegrityOkSub: "G-code válido em texto com comandos de movimento detectados.",
    checkIntegrityNoEnd: "G-code válido, mas sem comando explícito de desligamento final.",
    checkTempOk: "Limites de temperatura",
    checkTempErr: "Temperatura acima do limite da máquina",
    checkBoundsOk: "Cabe na área útil da mesa",
    checkBoundsErr: "Ultrapassa o volume útil da impressora",
    checkModelOk: "Compatível com a impressora",
    checkModelWarn: "Modelo da impressora não identificado no arquivo",
    checkModelErr: "Fatiado para outra impressora",
    checkOutdated: (name: string) => `Conferência desatualizada para ${name}`,
    checkOutdatedSub:
      "Os limites desta impressora mudaram depois da conferência. Temperatura, área da mesa e modelo não foram conferidos com os limites atuais.",
    checkBedOk: "Mesa livre confirmada",
    checkBedWarn: "Mesa aguardando confirmação",
    checkBedBusy: "Impressora em operação agora",
    checkBedMaintenance: "Impressora em modo manutenção",
    checkBedOffline: "Impressora offline ou em erro",
    checkNotEvaluated: "Não avaliado devido a erro de integridade do arquivo.",
    checkTempWithinLimits: (name: string) => `Dentro dos limites térmicos de ${name}`,
    checkBoundsWithinLimits: (dims: string, x: number, y: number, z: number) =>
      `${dims} dentro de ${x} × ${y} × ${z} mm`,
    checkModelCompatible: (model: string) => `Perfil do fatiador compatível com ${model}`,
    checkModelUnknownTip:
      "Dica: no OrcaSlicer, PrusaSlicer ou Creality Print, selecione o perfil exato da impressora antes de exportar o G-code.",
    checkBedPendingSub: "Confirme a retirada da peça anterior antes de iniciar.",
    checkBedReadyFallback: "Liberada para novas impressões.",
    targetUnavailable: (stateLabel: string) => `${stateLabel} · indisponível`,
    targetMaintenance: "Modo manutenção · bloqueada",
    targetBusy: (stateLabel: string, pct: number) => `${stateLabel} · ${pct}%`,
    targetQueuedAhead: (count: number) =>
      count === 1 ? "1 item na fila" : `${count} itens na fila`,
    targetBedConfirm: (bedLabel: string) => `${bedLabel} · requer confirmação`,
    targetBedReady: "Mesa livre · pronta para iniciar",
    targetNotChecked: "Arquivo não conferido com os limites atuais",
    targetBedLimits: (x: number, y: number, z: number, maxNozzle: number) =>
      `Mesa ${x} × ${y} × ${z} mm · máx. ${maxNozzle} °C`,
    bedPlanCaption: (name: string, x: number, y: number) => `Mesa ${name} · ${x} × ${y} mm`,
    verdictBedExpiredTitle: "Confirmação de mesa livre expirada",
    verdictBedExpiredDesc:
      "A confirmação anterior expirou. Realize uma nova conferência de mesa livre para iniciar.",
    confirmWarningsLabel: "Li os avisos acima e confirmo que o arquivo é seguro para esta impressora",
    allowDuplicateLabel: "Confirmar reenvio mesmo tendo sido impresso recentemente (deduplicação)",
    verdictBlockedTitle: (name: string) => `Envio bloqueado para ${name}`,
    verdictBedTitle: "Arquivo aprovado, mas a mesa não está confirmada livre",
    verdictBedDesc:
      "Os limites físicos e térmicos passaram. Confirme que a mesa está vazia para liberar a partida.",
    verdictBedNotCheckedTitle: "A mesa não está confirmada livre",
    verdictBedNotCheckedDesc: "Confirme que a mesa está vazia para tentar de novo.",
    verdictBusyTitle: (name: string) => `${name} está ocupada no momento`,
    verdictBusyDesc:
      "Aguarde o trabalho atual concluir ou selecione outra impressora disponível.",
    verdictMaintenanceTitle: (name: string) => `${name} está em modo manutenção`,
    verdictMaintenanceDesc: "Peça a um administrador para desativar o modo manutenção antes de imprimir.",
    verdictOfflineTitle: (name: string) => `${name} está offline ou com erro`,
    verdictOfflineDesc: "Verifique a conexão física/rede da impressora antes de enviar o arquivo.",
    verdictHubChecksDesc: "O Hub confere o arquivo com os limites atuais antes de aceitar.",
    verdictReadyTitle: (name: string) => `Pronto para ${name}`,
    verdictReadyDesc: "Mesa confirmada livre e arquivo validado. Pronto para iniciar a impressão.",
    verdictWarningsTitle: (name: string) => `Pronto com avisos para ${name}`,
    verdictWarningsDesc: "Marque a caixa de confirmação de avisos para liberar o início da impressão.",
    startPrintBtn: "Iniciar impressão",
    startingPrintBtn: "Enviando e iniciando…",
    enqueueBtn: "Adicionar à fila",
    enqueuingBtn: "Adicionando à fila…",
    modeGroupAria: "Modo de envio do arquivo",
    modePrintNow: "Imprimir agora",
    modeEnqueue: "Adicionar à fila",
    scopeGroupAria: "Destino na fila de impressão",
    scopeAnyModel: (modelLabel: string) => `Qualquer impressora compatível (${modelLabel})`,
    scopeSpecificPrinter: "Impressora específica",
    scopeModelUnknownNote:
      "Sem modelo identificado no G-code: este arquivo precisa ficar travado em uma impressora específica.",
    copiesLabel: "Cópias na fila",
    copiesHint: "1 a 10 cópias (mesmo arquivo no servidor, sem duplicar espaço permanente)",
    noteLabel: "Nota curta (opcional)",
    notePlaceholder: uiCopy.uploadNotePlaceholder,
    duplicateInQueueWarn: (pos: number, modelLabel?: string | null) =>
      modelLabel
        ? `Este arquivo já está na fila de ${modelLabel} (posição #${pos}).`
        : `Este arquivo já está na fila (posição #${pos}).`,
    duplicateSkippedInQueueWarn: (modelLabel?: string | null) =>
      modelLabel
        ? `Este arquivo já está na fila de ${modelLabel}, mas está pulado no momento.`
        : "Este arquivo já está na fila, mas está pulado no momento.",
    duplicateCanAddAnother: "Você ainda pode adicionar outra cópia.",
    overrideQueueLabel:
      "Ignorar a fila ativa e imprimir agora mesmo (apenas administrador)",
    verdictQueuedAheadTitle: (name: string, count: number) =>
      `${name} já tem ${count} ${count === 1 ? "item" : "itens"} na fila`,
    verdictQueuedAheadDesc: uiCopy.uploadQueuedAheadDesc,
    verdictQueuePausedTitle: (name: string) => `Fila pausada em ${name}`,
    verdictQueuePausedDesc:
      "Você pode adicionar à fila agora; a peça aguardará até um administrador retomar a fila.",
    enqueuedToast: (filename: string, copies: number) =>
      copies > 1
        ? `${filename} (${copies} cópias) adicionado à fila`
        : `${filename} adicionado à fila`,
    stagedActiveHint: "Arquivo pronto em prévia temporária (sem reenvio de rede ao confirmar).",
    sendAttemptedTitle: "Já houve uma tentativa de enviar este arquivo",
    sendAttemptedDesc:
      "Confira a impressora e a fila. Para enviar outra cópia, escolha o arquivo de novo.",
    sendUnconfirmedTitle: "Resultado do envio anterior não confirmado",
    sendUnconfirmedDesc:
      "Se nada começou nem entrou na fila, você pode tentar de novo com a mesma prévia.",
    previewExpiredTitle: "A prévia temporária não está mais disponível",
    previewExpiredDesc: "Escolha o arquivo de novo para continuar.",
    stagedUnavailableQuotaHint:
      "Este arquivo excede a cota de prévia temporária do servidor. Você pode continuar normalmente, mas o arquivo será enviado novamente ao confirmar.",
    stagedUnavailableCapacityHint:
      "A prévia temporária não pôde ser mantida por falta de capacidade temporária no servidor. Você pode continuar normalmente, mas o arquivo será enviado novamente ao confirmar.",
    queueSyncStaleTitle: "Sincronização da fila desatualizada",
    queueSyncStaleDesc: (loaded: boolean) =>
      loaded
        ? "Não foi possível atualizar a fila ao vivo agora. A análise do arquivo usa os dados mais recentes disponíveis; tente atualizar a fila."
        : "Não foi possível consultar a fila ao vivo agora. A análise do arquivo continua disponível; tente atualizar a fila.",
    refreshQueueBtn: "Atualizar fila",
    incompatibleToggle: (count: number) =>
      count === 1
        ? "Mostrar 1 impressora incompatível ou indisponível"
        : `Mostrar ${count} impressoras incompatíveis ou indisponíveis`,
    etaNow: "Livre agora",
    etaStartsIn: (dur: string, lowerBound: boolean) =>
      lowerBound ? `Inicia em pelo menos ~${dur}` : `Inicia em ~${dur}`,
    etaNeedsBed: "Livre · confirmar mesa",
    etaBedExpired: "Confirmação vencida",
    etaPaused: "Fila pausada",
    switchTargetBtn: (name: string) => `Trocar para ${name}`,
    startedToast: (filename: string, printer: string) => `${filename} iniciado em ${printer}`,
    startUnconfirmed:
      "Não foi possível confirmar se a impressão começou. Confira a impressora antes de enviar de novo.",
    enqueueUnconfirmed:
      "Não foi possível confirmar se o arquivo entrou na fila. Confira a fila antes de enviar de novo.",
    matchTags: {
      ready: "Pronta",
      compatible: "Compatível",
      unlock: "Liberar mesa",
      bedExpired: "Mesa vencida",
      queued: "Com fila",
      paused: "Fila pausada",
      busy: "Ocupada",
      unavailable: "Indisponível",
      incompatible: "Incompatível",
      warning: "Com avisos",
      notChecked: "Não conferida",
    },
  },
  queue: {
    title: "Fila de impressão",
    closeAria: "Fechar fila de impressão",
    loadingTitle: "Carregando fila de impressão...",
    loadingDesc: "Aguarde enquanto o Hub consulta os itens ativos da fila.",
    loadingSub: "Consultando fila...",
    errorTitle: "Não foi possível carregar a fila",
    errorSub: "Falha ao consultar a fila",
    errorRetryBtn: "Tentar novamente",
    staleSub: "Último estado conhecido · início bloqueado até atualizar",
    staleBannerTitle: "Exibindo o último estado conhecido da fila",
    staleBannerDesc: "Não foi possível atualizar agora. Tente novamente para conferir mudanças recentes.",
    staleBannerBlockedDesc: (detail?: string | null) =>
      detail
        ? `${detail} O início de impressões pela fila fica bloqueado até atualizar.`
        : "Não foi possível atualizar agora. O início de impressões pela fila fica bloqueado até atualizar.",
    errorBlockedDesc: (detail?: string | null) =>
      detail
        ? `${detail} O início de impressões pela fila fica bloqueado até atualizar.`
        : "O início de impressões pela fila fica bloqueado até atualizar.",
    lastKnownTag: "Último estado conhecido",
    emptyTitle: "Fila vazia por aqui",
    emptyMineTitle: "Você não tem itens nesta fila",
    emptyDesc: "Envie um arquivo .gcode para começar a organizar a próxima impressão.",
    emptyMineDesc: "Desative o filtro \"Meus itens\" para ver as peças dos outros membros.",
    emptyCta: "Enviar .gcode",
    subtitleEmpty: "Nenhuma impressão aguardando",
    subtitlePaused: "Fila pausada nesta impressora",
    subtitleNoPrinters: "Nenhuma impressora compatível ativa no momento",
    subtitleUnknownDuration: "Sem previsão de término",
    subtitleRemaining: (dur: string, clock: string, lowerBound: boolean) =>
      lowerBound
        ? `Zera em pelo menos ~${dur} (${clock})`
        : `Zera em ~${dur} (${clock})`,
    modelTabsAria: "Filtrar fila por modelo compatível",
    onlyMineLabel: "Meus itens",
    pauseBtn: "Pausar",
    resumeBtn: "Retomar",
    pauseBannerTitle: (names: string) => `Fila pausada em ${names}`,
    pauseBannerDesc:
      "A impressão atual termina normalmente; a próxima peça só libera após retomar a fila.",
    resumeConfirmTitle: "Retomar fila de impressão?",
    resumeConfirmDesc: (printerName: string) =>
      `A impressora ${printerName} já está com mesa livre confirmada. Retomar a fila libera o botão "Iniciar próximo", mas nenhuma impressão inicia automaticamente sem confirmação.`,
    resumeConfirmBtn: "Retomar fila",
    readyBannerTitle: (printerName: string) => `${printerName} com mesa livre`,
    readyBannerSub: (filename: string, dur: string) => `Próxima: ${filename} (${dur})`,
    startNextBtn: "Iniciar próximo",
    startingNextBtn: "Iniciando…",
    confirmBedBannerTitle: (printerName: string, expired: boolean) =>
      expired
        ? `Confirmação vencida em ${printerName}`
        : `${printerName} aguardando confirmação da mesa`,
    confirmBedBannerDesc: "Confirme a mesa livre para liberar o início do próximo item.",
    confirmBedBannerBtn: "Confirmar mesa",
    selectedCount: (count: number) =>
      count === 1 ? "1 selecionado" : `${count} selecionados`,
    selectedRegionAria: "Itens selecionados para remoção",
    clearSelectionBtn: "Limpar",
    deleteSelectedBtn: "Apagar",
    deleteModalTitle: "Remover da fila",
    deleteModalMessage: (count: number) =>
      count === 1
        ? "Deseja remover 1 item selecionado da fila de impressão?"
        : `Deseja remover ${count} itens selecionados da fila de impressão?`,
    deleteModalNote:
      "Itens removidos saem da fila imediatamente e não entram no histórico de impressões físicas.",
    deleteModalConfirm: "Remover da fila",
    deleteModalPending: "Removendo…",
    deletedToast: (count: number) =>
      count === 1 ? "1 item removido da fila" : `${count} itens removidos da fila`,
    groupHintAdmin: "A seguir · segure as três barrinhas para arrastar",
    groupHintMember: "A seguir · clique na bolinha nos seus itens para cancelar",
    selectItemAria: (name: string) => `Selecionar ${name} para remover`,
    dragHandleAria: (name: string) => `Arrastar ${name} para reordenar`,
    dragHandleTitle: "Segure e arraste para reordenar",
    tagCopy: (idx: number, total: number) => `Cópia ${idx}/${total}`,
    tagUrgent: "Urgente",
    tagSkipped: "Pulado",
    tagMine: "Seu",
    tagDispatching: "Iniciando…",
    scopeFixed: (printerName: string) => `Fixa: ${printerName}`,
    scopePrinterMissing: "Impressora removida",
    timeDurationLabel: "Duração da peça",
    timeStartLabel: "Começa em",
    timeFinishLabel: "Termina em",
    timeNow: "Agora",
    timeUnavailable: "Sem previsão",
    timeWaitingResume: "Aguardando retomada",
    timeAfterUnknownPrev: "Após peça sem previsão",
    timeStartsNowShort: "pronto para iniciar",
    timeAfterQueueShort: "após peça sem previsão",
    timePausedShort: "aguardando retomada",
    timeNoPrinter: "Sem impressora ativa",
    timeLowerBoundPrefix: "pelo menos ",
    metaMaterial: "Material",
    metaAuthor: "Autor",
    expiresInHours: (hours: number) => `Expira em ${hours}h`,
    expiresInDays: (days: number) => `Expira em ${days}d`,
    noteEmpty: "Sem nota do autor",
    noteEditBtn: "Editar nota",
    notePlaceholder: "Adicionar nota curta (ex.: PLA preto)…",
    noteSaveBtn: "Salvar",
    noteCancelBtn: "Cancelar",
    noteSavedToast: "Nota atualizada",
    actPromote: "Colocar como próximo",
    actUrgentOn: "Urgente",
    actUrgentOff: "Remover urgente",
    actSkip: "Pular",
    actUnskip: "Retomar na fila",
    skipReasonPlaceholder: "Motivo opcional (ex.: Falta PLA branco)",
    skipConfirmBtn: "Confirmar pulo",
    actReleaseMachine: "Soltar máquina",
    actMovePrinterLabel: "Mover para:",
    actMoveUp: "Subir",
    actMoveDown: "Descer",
    cardQueueView: (count: number) => `Ver fila (${count})`,
    cardQueueNextLabel: (filename: string) => `Próxima: ${filename}`,
    cardQueueReadyTitle: "Pronto para iniciar da fila",
    cardQueuePausedTitle: "Fila pausada",
    cardQueueStaleTitle: "Fila desatualizada (último estado conhecido)",
    cardQueueStaleSub: (filename: string) => `${filename} · início pela fila bloqueado`,
    cardQueueRefreshBtn: "Atualizar",
    requeueHistoryBtn: "Colocar na fila novamente",
    requeueHistoryConfirmTitle: "Colocar na fila novamente?",
    requeueHistoryConfirmMessage: (filename: string) =>
      `Adicionar "${filename}" ao final da fila compatível?`,
    requeueHistoryConfirmBtn: "Adicionar à fila",
    requeueHistoryPending: "Adicionando…",
    reorderedToast: "Ordem da fila atualizada",
    promotedToast: (name: string) => `${name} colocado como próximo`,
    pausedToast: (name: string, paused: boolean) =>
      paused ? `Fila pausada em ${name}` : `Fila retomada em ${name}`,
  },
  history: {
    title: "Histórico",
    subtitle: "Impressões recentes, autores, durações e resultados registrados no Hub.",
    filterAria: "Filtrar histórico por situação",
    filterAll: "Todas",
    filterActive: "Ativas",
    filterCompleted: "Concluídas",
    filterIssues: "Falhas e canceladas",
    printerFilterAria: "Filtrar histórico por impressora",
    allPrintersOption: "Todas as impressoras",
    loadingHistory: "Carregando histórico…",
    searchPlaceholder: "Arquivo, impressora ou usuário…",
    searchShortcutHint: "Ctrl+K",
    searchAria: "Buscar no histórico por arquivo, impressora ou usuário",
    columns: {
      file: "Arquivo",
      printer: "Impressora",
      user: "Usuário",
      time: "Horário",
      duration: "Duração",
      status: "Status",
      action: "Ação",
    },
    actionTrack: "Acompanhar",
    actionInspect: "Detalhes",
    actionAria: (action: string, filename: string) => `${action}: ${filename}`,
    printingPct: (pct: number) => `Imprimindo · ${pct}%`,
    pausedPct: (pct: number) => `Pausada · ${pct}%`,
    emptyTitle: "Nenhum registro encontrado",
    emptyDesc: "Nenhum trabalho corresponde aos filtros ou à busca atual.",
    emptyNoJobsTitle: "Nenhuma impressão registrada ainda",
    emptyNoJobsDesc: "Os trabalhos enviados pelo Hub aparecerão aqui com duração e resultado.",
    clearFilters: "Limpar filtros",
    footerCount: (shown: number, total: number) => `Exibindo ${shown} de ${total} registros`,
    footerSummary: (ok: number, issues: number) => `${ok} concluídas · ${issues} falhas/canceladas`,
  },
  admin: {
    title: "Administração",
    subtitle: uiCopy.adminSubtitle,
    forbiddenTitle: "Acesso restrito a administradores",
    forbiddenDesc: "Sua conta possui perfil de membro e não tem permissão para alterar cadastros.",
    printersTitle: "Impressoras cadastradas",
    printersDesc: "Configure adaptadores Moonraker, Marlin USB ou simulados e limites físicos de segurança.",
    newPrinterBtn: "Nova impressora",
    editPrinterTitle: "Editar impressora",
    createPrinterTitle: "Cadastrar nova impressora",
    deletePrinterTitle: "Remover impressora",
    deletePrinterConfirm: (name: string) =>
      `Remover "${name}" do Hub? O histórico de auditoria é preservado, mas a máquina deixará de aparecer no painel.`,
    printerSavedToast: (name: string) => `Impressora "${name}" salva com sucesso`,
    printerDeletedToast: (name: string) => `Impressora "${name}" removida`,
    usersTitle: uiCopy.adminUsersTitle,
    usersDesc: "Provisionamento exclusivo por administradores (sem auto-cadastro público).",
    masterOnlyBanner:
      "Seu perfil é Administrador: você pode cadastrar e editar impressoras e membros. Apenas um Admin Mestre pode gerenciar administradores ou remover membros e impressoras.",
    masterScopeBanner:
      "Perfil Admin Mestre ativo: você tem controle total sobre administradores, membros e remoção de impressoras.",
    newUserBtn: "Novo usuário",
    editUserTitle: "Editar usuário",
    createUserTitle: "Cadastrar novo usuário",
    deleteUserTitle: "Remover usuário",
    deleteUserConfirm: (displayName: string, username: string) =>
      `Remover a conta de "${displayName}" (@${username})? As sessões ativas serão encerradas imediatamente e o histórico de impressões será preservado.`,
    userSavedToast: (username: string) => `Usuário "${username}" salvo com sucesso`,
    userDeletedToast: (username: string) => `Usuário "@${username}" removido`,
    fields: {
      name: "Nome da impressora",
      model: "Modelo (validação do fatiador)",
      adapterType: "Tipo de conexão",
      bedX: "Mesa X (mm)",
      bedY: "Mesa Y (mm)",
      bedZ: "Altura Z (mm)",
      maxNozzleTemp: "Bico máx. (°C)",
      maxBedTemp: "Mesa máx. (°C)",
      cameraUrl: "URL da câmera",
      cameraUrlHint: "Opcional. Deixe em branco se esta impressora não possuir câmera.",
      maintenanceMode: "Modo manutenção (bloqueia novas impressões)",
      mockPreset: "Perfil simulado",
      mockSpeed: "Velocidade da simulação (x)",
      moonrakerUrl: "URL base do Moonraker",
      moonrakerApiKey: "API Key",
      moonrakerApiKeyCreateHint:
        "Opcional. Informe apenas se o Moonraker exigir autenticação.",
      moonrakerApiKeyHint: "Opcional. Deixe em branco para manter a chave atual.",
      moonrakerMinStorage: "Espaço livre mínimo (MB)",
      marlinDevicePath: "Caminho USB fixo",
      marlinDevicePathHint: uiCopy.marlinDevicePathHint,
      marlinBaudRate: "Baud rate",
      marlinDaemonUrl: "URL do serial-daemon",
      marlinDaemonUrlHint:
        "Opcional. Deixe em branco no Raspberry Pi (usa o socket UNIX automático).",
      username: "Usuário (login)",
      displayName: "Nome de exibição",
      password: "Senha",
      passwordHint: "Mínimo de 8 caracteres.",
      passwordEdit: "Nova senha",
      passwordEditHint: "Opcional. Deixe em branco para manter a senha atual.",
      role: "Perfil",
      roleRegularAdminHint: "Somente Admin Mestre pode criar ou promover administradores.",
      roleSelfHint: "Você não pode alterar o próprio perfil.",
      active: "Conta ativa (pode fazer login)",
    },
    actions: {
      edit: "Editar",
      delete: "Remover",
      save: "Salvar",
      saving: "Salvando…",
      cancel: "Cancelar",
      create: "Cadastrar",
      editPrinterAria: (name: string) => `Editar impressora ${name}`,
      deletePrinterAria: (name: string) => `Remover impressora ${name}`,
      editUserAria: (name: string) => `Editar usuário ${name}`,
      deleteUserAria: (name: string) => `Remover usuário ${name}`,
    },
    table: {
      printer: "Impressora",
      connection: "Conexão",
      limits: "Limites físicos",
      status: "Estado",
      actions: "Ações",
      user: "Usuário",
      role: "Perfil",
      accountStatus: "Situação",
      createdAt: "Criado em",
    },
    activeBadge: "Ativo",
    inactiveBadge: "Desativado",
    youBadge: "Você",
    loadingUsers: "Carregando usuários…",
    usersLoadErrorTitle: "Falha ao carregar usuários",
    usersLoadErrorDesc: "Não foi possível obter a lista de contas cadastradas.",
    printersEmpty: "Nenhuma impressora cadastrada ainda.",
    mockPresetCustom: "Personalizado",
  },
  profile: {
    title: "Meu perfil",
    subtitle: "Gerencie seu nome de exibição, foto, preferências da interface e senha.",
    identityTitle: "Identidade e foto",
    identityDesc:
      "Seu nome aparece no histórico de impressões, e sua foto aparece na barra superior e no painel de contas.",
    avatarChoose: "Escolher foto",
    avatarChange: "Alterar foto",
    avatarUploading: "Enviando foto…",
    avatarRemove: "Remover foto",
    avatarRemoving: "Removendo…",
    avatarHint: "PNG, JPEG ou WebP (recorte quadrado automático, até 512 KB).",
    avatarUpdatedToast: "Foto de perfil atualizada",
    avatarRemovedToast: "Foto de perfil removida",
    avatarInputAria: "Selecionar imagem de foto de perfil",
    displayNameLabel: "Nome de exibição",
    displayNamePlaceholder: "Ex.: Maria Silva",
    usernameLabel: "Login",
    usernameHint: uiCopy.profileUsernameHint,
    saveProfileBtn: "Salvar nome",
    savingProfileBtn: "Salvando…",
    profileSavedToast: "Nome de exibição atualizado",
    displayNameRequired: "Informe um nome de exibição.",
    prefsTitle: "Preferências da interface",
    prefsDesc: "O ajuste de tamanho do texto vale para este navegador e também fica acessível no menu da conta.",
    accountSummaryTitle: "Resumo da conta",
    memberSinceLabel: "Conta criada",
    securityTitle: "Alterar senha",
    securityDesc: "Ao trocar sua senha, todas as sessões abertas em outros dispositivos serão encerradas automaticamente.",
    currentPasswordLabel: "Senha atual",
    currentPasswordPlaceholder: "Digite sua senha atual",
    newPasswordLabel: "Nova senha",
    newPasswordPlaceholder: "Mínimo de 8 caracteres",
    confirmPasswordLabel: "Confirmar nova senha",
    confirmPasswordPlaceholder: "Repita a nova senha",
    changePasswordBtn: "Atualizar senha",
    changingPasswordBtn: "Atualizando…",
    passwordTooShort: "A nova senha precisa ter pelo menos 8 caracteres.",
    passwordMismatch: "A confirmação da nova senha não confere.",
    currentPasswordRequired: "Informe sua senha atual para confirmar a alteração.",
    passwordChangedToast: "Senha atualizada. Outras sessões foram desconectadas.",
  },
  toasts: {
    paused: (name: string) => `${name} pausada`,
    resumed: (name: string) => `Impressão retomada em ${name}`,
    canceled: (name: string) =>
      `Impressão cancelada em ${name} com resfriamento seguro; mesa marcada como ocupada`,
    errorReset: (name: string) =>
      `Estado de erro de ${name} limpo. Confirme a mesa livre antes de imprimir.`,
    refreshed: "Dados atualizados",
  },
  labels: {
    operationalState: {
      offline: "Offline",
      idle: "Parada",
      heating: "Aquecendo",
      printing: "Imprimindo",
      paused: "Pausada",
      error: "Erro",
    } satisfies Record<PrinterOperationalState, string>,
    bedState: {
      unknown: "Não verificada",
      occupied: "Mesa ocupada",
      clear_confirmed: "Pronta",
      printing: "Em impressão",
    } satisfies Record<BedState, string>,
    jobState: {
      queued: "Na fila",
      starting: "Iniciando",
      printing: "Imprimindo",
      paused: "Pausada",
      completed: "Concluída",
      canceled: "Cancelada",
      failed: "Falhou",
    } satisfies Record<JobState, string>,
    adapterType: {
      mock: "Simulador local",
      moonraker: "Klipper · Moonraker",
      "marlin-serial": "Marlin USB",
    } satisfies Record<AdapterType, string>,
    slicer: {
      orcaslicer: "OrcaSlicer",
      prusaslicer: "PrusaSlicer",
      "creality-print": "Creality Print",
      cura: "Cura",
      unknown: "Fatiador não identificado",
    } satisfies Record<SlicerType, string>,
    role: {
      master_admin: "Admin Mestre",
      admin: "Administrador",
      member: "Membro",
    } satisfies Record<UserRole, string>,
    auditAction: {
      "auth.login": "Login realizado",
      "auth.logout": "Sessão encerrada",
      "auth.password_changed": "Senha da conta alterada",
      "user.bootstrap_admin": "Admin Mestre inicial criado",
      "user.created": "Usuário cadastrado",
      "user.updated": "Usuário atualizado",
      "user.profile_updated": "Perfil atualizado",
      "user.avatar_updated": "Foto de perfil atualizada",
      "user.avatar_removed": "Foto de perfil removida",
      "user.deleted": "Usuário removido",
      "printer.created": "Impressora cadastrada",
      "printer.updated": "Impressora atualizada",
      "printer.deleted": "Impressora removida",
      "printer.error_cleared": "Erro da impressora limpo",
      "printer.external_print_detected": "Impressão externa detectada (mesa marcada ocupada)",
      "bed.confirmed_clear": "Mesa confirmada livre",
      "bed.revoked_offline": "Confirmação da mesa revogada por desconexão",
      "bed.revoked_cancel_failed": "Confirmação da mesa revogada por cancelamento não confirmado",
      "print.started": "Impressão iniciada",
      "print.start_failed": "Falha ao iniciar impressão",
      "print.paused": "Impressão pausada",
      "print.resumed": "Impressão retomada",
      "print.canceled": "Impressão cancelada com resfriamento seguro",
      "print.completed": "Impressão concluída (mesa marcada ocupada)",
      "print.failed": "Impressão interrompida por falha",
      "queue.enqueued": "Item adicionado à fila",
      "queue.reenqueued_from_job": "Trabalho reenviado para a fila",
      "queue.dispatched": "Impressão iniciada pela fila",
      "queue.canceled": "Item cancelado na fila",
      "queue.removed": "Item removido da fila",
      "queue.bulk_removed": "Itens removidos da fila em lote",
      "queue.promoted": "Item promovido ao topo da fila",
      "queue.reordered": "Ordem da fila alterada",
      "queue.updated": "Item da fila atualizado",
      "queue.note_updated": "Nota do item da fila editada",
      "queue.expired": "Item da fila expirado",
      "queue.paused": "Fila pausada na impressora",
      "queue.resumed": "Fila retomada na impressora",
    } as Record<string, string>,
  },
  errors: {
    UNAUTHORIZED: "Sessão inválida ou expirada. Faça login novamente.",
    FORBIDDEN: "Você não tem permissão para executar esta ação.",
    INVALID_CREDENTIALS: "Usuário ou senha inválidos.",
    CURRENT_PASSWORD_INVALID: "A senha atual informada está incorreta.",
    RATE_LIMITED: "Muitas tentativas em sequência. Aguarde um minuto e tente novamente.",
    USER_EXISTS: "Já existe um usuário cadastrado com esse login.",
    USER_NOT_FOUND: "Usuário não encontrado.",
    AVATAR_INVALID_FORMAT: "Formato de imagem não suportado. Envie uma foto em PNG, JPEG ou WebP.",
    AVATAR_DIMENSIONS_TOO_LARGE:
      "A imagem excede as dimensões máximas permitidas (2048 × 2048 px).",
    AVATAR_TOO_LARGE: "A imagem ultrapassa o limite máximo de 512 KB.",
    AVATAR_NOT_FOUND: "Foto de perfil não encontrada.",
    PRINTER_EXISTS: "Já existe uma impressora cadastrada com esse nome.",
    PRINTER_NOT_FOUND: "Impressora não encontrada.",
    PRINTER_OFFLINE: "A impressora está offline no momento.",
    PRINTER_BUSY: "A impressora já está executando outra impressão.",
    PRINTER_MAINTENANCE: "A impressora está em modo manutenção.",
    PRINTER_START_CONFLICT: "Outra partida já está em andamento nesta impressora. Tente novamente.",
    PRINT_JOB_NOT_ACTIVE: "O trabalho não está mais ativo. Nenhum comando foi enviado.",
    BED_NOT_CONFIRMED: "A mesa não foi confirmada como livre. Confirme antes de imprimir.",
    BED_CONFIRMATION_EXPIRED:
      "A confirmação de mesa livre expirou. Realize uma nova conferência antes de imprimir.",
    GCODE_EMPTY: "O arquivo enviado está vazio.",
    GCODE_BINARY_UNSUPPORTED: "Arquivo binário ou corrompido. Envie apenas .gcode em texto puro.",
    GCODE_NO_MOVEMENT: "O arquivo não contém comandos válidos de movimento (G0/G1).",
    GCODE_TRUNCATED: "O arquivo parece incompleto ou truncado (sem encerramento de aquecedores).",
    GCODE_DANGEROUS_COMMAND:
      "O arquivo contém comandos de firmware ou desvio de segurança não permitidos.",
    GCODE_BOUNDS_EXCEEDED: "As coordenadas do G-code ultrapassam os limites físicos da mesa.",
    GCODE_TEMP_EXCEEDED: "A temperatura pedida pelo G-code excede o limite térmico da impressora.",
    GCODE_PRINTER_MISMATCH: "O arquivo foi fatiado para outro modelo de impressora.",
    GCODE_MODEL_UNKNOWN:
      "O fatiador não informou o modelo de impressora no cabeçalho do arquivo.",
    GCODE_UPLOAD_TOO_LARGE: "O arquivo excede o tamanho máximo permitido pelo servidor.",
    GCODE_DUPLICATE_RECENT:
      "Este mesmo arquivo já foi enviado recentemente para esta impressora.",
    GCODE_CHECKSUM_MISMATCH: "Falha na verificação de integridade (SHA-256) durante o envio.",
    PRINTER_STORAGE_LOW: "Espaço livre insuficiente no armazenamento interno da impressora.",
    CAMERA_NOT_CONFIGURED: "Nenhuma câmera está conectada a esta impressora.",
    SERIAL_DAEMON_UNAVAILABLE: "O serviço USB isolado (serial-daemon) está indisponível.",
    QUEUE_ITEM_NOT_FOUND: "Este item da fila não foi encontrado.",
    QUEUE_ITEM_NOT_ACTIVE: "Este item da fila já foi iniciado, removido ou expirou.",
    QUEUE_NOT_HEAD:
      "Há peças aguardando na fila compatível desta impressora. Adicione à fila ou inicie o próximo item.",
    QUEUE_PRINTER_INCOMPATIBLE:
      "O arquivo deste item da fila não é compatível com a impressora escolhida.",
    QUEUE_PAUSED:
      "A fila desta impressora está pausada no momento. Retome a fila antes de iniciar o próximo item.",
    QUEUE_FILE_MISSING:
      "O arquivo .gcode deste registro não está mais disponível no servidor. Envie o arquivo novamente.",
    QUEUE_REORDER_INVALID:
      "Não foi possível reordenar a fila: lista inválida ou com itens de outro modelo.",
    QUEUE_MODEL_POOL_FORBIDDEN:
      "Arquivos sem modelo identificado no G-code precisam permanecer vinculados a uma impressora específica.",
    QUEUE_STORAGE_LIMIT_EXCEEDED:
      "A fila atingiu o limite configurado de armazenamento temporário no servidor.",
    STAGED_UPLOAD_EXPIRED:
      "A prévia deste arquivo não está mais no servidor. Se você já mandou imprimir ou enfileirar, confira a impressora e a fila. Para continuar, escolha o arquivo de novo.",
    STAGED_UPLOAD_USED:
      "Este arquivo já foi enviado e pode ter iniciado ou entrado na fila. Confira a impressora e a fila. Para imprimir outra cópia, escolha o arquivo de novo.",
    ADAPTER_ERROR: "Erro de comunicação com a impressora.",
    VALIDATION_ERROR: "Verifique os campos preenchidos: há dados inválidos.",
    INTERNAL_ERROR: "Erro interno no servidor do Hub. Tente novamente.",
    NETWORK_ERROR: "Não foi possível conectar ao servidor do Hub.",
  } satisfies Record<ErrorCode | "NETWORK_ERROR", string>,
  } as const;
}

export const STRINGS = createStrings(ACTIVE_BRAND, ACTIVE_BRAND_COPY);

export function formatErrorCodeMessage(
  code: ErrorCode | "NETWORK_ERROR",
  params?: Record<string, string | number>,
): string {
  if (code === "GCODE_TEMP_EXCEEDED" && params) {
    const isBed = params["target"] === "bed";
    const subject = isBed ? "da mesa" : "do bico";
    const value = params["value"] ?? params["temp"];
    const limit = params["limit"] ?? params["max"];
    if (value !== undefined && limit !== undefined) {
      return `Temperatura ${subject} (${value} °C) excede o limite de ${limit} °C desta impressora.`;
    }
  }
  if (code === "GCODE_BOUNDS_EXCEEDED" && params) {
    const axis = params["axis"];
    const value = params["value"];
    const limit = params["limit"];
    if (axis !== undefined && value !== undefined && limit !== undefined) {
      return `Coordenada no eixo ${axis} (${value} mm) ultrapassa o limite de ${limit} mm da mesa.`;
    }
  }
  if (code === "GCODE_DANGEROUS_COMMAND" && params) {
    const command = params["command"];
    if (command !== undefined) {
      return `Comando perigoso ou bloqueado por segurança detectado no G-code: ${command}.`;
    }
  }
  if (code === "GCODE_PRINTER_MISMATCH" && params) {
    const gcodeModel = params["gcodeModel"] ?? params["fileModel"];
    const printerModel = params["printerModel"];
    if (gcodeModel !== undefined && printerModel !== undefined) {
      return `Arquivo fatiado para "${gcodeModel}", mas o destino selecionado é "${printerModel}".`;
    }
  }
  if (
    code === "PRINTER_STORAGE_LOW" &&
    params &&
    params["target"] === "hub"
  ) {
    return "Espaço livre insuficiente no armazenamento local do servidor (Raspberry Pi).";
  }
  if (code === "PRINTER_START_CONFLICT" && params?.["stagedUploadId"] !== undefined) {
    return "Um envio deste arquivo ainda está em andamento. Confira a impressora e a fila antes de enviar de novo.";
  }
  if (code === "FORBIDDEN" && params?.["reason"] === "SESSION_RECHECK_REQUIRED") {
    return "A sessão mudou em outra aba. Recarregue a página para conferir a conta antes de continuar.";
  }
  if (code === "QUEUE_NOT_HEAD" && params?.["reason"] === "QUEUE_RECHECK_DISCARDED") {
    return "Não foi possível confirmar a ordem da fila. Confira a fila e tente novamente.";
  }
  if (
    code === "QUEUE_NOT_HEAD" &&
    params &&
    params["requestedQueueItemId"] !== undefined
  ) {
    const nextFilename = params["nextFilename"];
    if (typeof nextFilename === "string" && nextFilename.length > 0) {
      return `A ordem da fila mudou antes do início (próximo item atual: "${nextFilename}"). A fila foi atualizada; confira o novo próximo item antes de iniciar.`;
    }
    return "A ordem da fila mudou antes do início e este item não é mais o próximo. A fila foi atualizada; confira o novo próximo item antes de iniciar.";
  }
  if (
    code === "ADAPTER_ERROR" &&
    params &&
    typeof params["reason"] === "string"
  ) {
    if (params["reason"] === "QUEUE_PRINTER_ERROR") {
      return "A impressora está em estado de erro. Verifique a máquina antes de iniciar.";
    }
    if (
      params["reason"].includes("MARLIN_CANCEL_UNCONFIRMED") ||
      params["reason"].includes("HEATERS_MAY_BE_ON")
    ) {
      return "ATENÇÃO: A impressora USB não confirmou o desligamento dos aquecedores durante o cancelamento. Verifique e desligue a impressora fisicamente na bancada antes de tocar no bico ou na mesa.";
    }
    if (params["reason"] === "MOONRAKER_PRINT_QUEUED") {
      return "O Moonraker não iniciou a impressão agora, mas adicionou o arquivo à fila interna da impressora. O item não voltou automaticamente para a fila do Hub; confira a impressora antes de tentar novamente.";
    }
    if (params["reason"] === "MOONRAKER_START_UNCONFIRMED") {
      return "O Moonraker recebeu o envio, mas não confirmou se a impressão iniciou nem se o arquivo entrou na fila interna da impressora. O item não voltou automaticamente; confira a máquina antes de reenviar.";
    }
    if (params["reason"] === "MOONRAKER_UPLOAD_503_AMBIGUOUS") {
      return "O Moonraker respondeu erro 503 durante o envio do arquivo e não foi possível confirmar se a impressão iniciou ou ficou na fila interna. O item não voltou automaticamente; confira a máquina antes de reenviar.";
    }
  }
  return STRINGS.errors[code] ?? STRINGS.errors.INTERNAL_ERROR;
}

export function formatAuditAction(action: string): string {
  return STRINGS.labels.auditAction[action] ?? action;
}

export function formatErrorCodeString(code: string): string {
  if (Object.hasOwn(STRINGS.errors, code)) {
    return STRINGS.errors[code as ErrorCode | "NETWORK_ERROR"];
  }
  return code;
}
