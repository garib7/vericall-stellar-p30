export type Lang = "en" | "tr" | "zh" | "es" | "ru" | "ja";

export const LANGUAGES: { code: Lang; label: string }[] = [
  { code: "en", label: "EN · English" },
  { code: "tr", label: "TR · Türkçe" },
  { code: "zh", label: "ZH · 中文" },
  { code: "es", label: "ES · Español" },
  { code: "ru", label: "RU · Русский" },
  { code: "ja", label: "JA · 日本語" },
];

export interface Dict {
  tagline: string;
  networkPill: string;
  connectFreighter: string;
  disconnect: string;
  demoAgent: string;
  freighter: string;
  runLive: string;
  signAndRun: string;
  runningOnChain: string;
  explainerSummary: string;
  explainerLead: string;
  explainerSteps: [
    { title: string; body: string },
    { title: string; body: string },
    { title: string; body: string }
  ];
  scenarios: {
    title: string;
    text: string;
    expect: string;
  }[];
  customHeading: string;
  customDesc: string;
  customPresets: string[];
  customUrlLabel: string;
  customFieldsLabel: string;
  customRunBtn: string;
  latency: string;
  dataQuality: string;
  walletDelta: string;
  source: string;
  value: string;
  reclaimBtn: string;
  controlsHeading: string;
  budgetTitle: string;
  budgetDesc: string;
  budgetSaveBtn: string;
  budgetSaving: string;
  budgetUnlimitedBtn: string;
  killTitle: string;
  killDesc: string;
  pauseBtn: string;
  resumeBtn: string;
  updatingBtn: string;
  promoTitle: string;
  promoDesc: string;
  tryFreeBtn: string;
  auditHeading: string;
  refreshBtn: string;
  noEscrows: string;
  thProvider: string;
  thPayer: string;
  thMode: string;
  thAmount: string;
  thSlashed: string;
  thState: string;
  thHash: string;
  paidMode: string;
  freeTrialMode: string;
  stateHeading: string;
  ledger: string;
  agentBalance: string;
  pqKey: string;
  thStatus: string;
  thServed: string;
  thBreached: string;
  thBond: string;
  thPromoPool: string;
  thSla: string;
  contractLabel: string;
  ecoHeading: string;
  ecoDesc: string;
  ecoManifest: string;
  ecoAudit: string;
  ecoSdk: string;
  ecoMcp: string;
  copied: string;
  copy: string;
  footer: string;
}

export const DICT: Record<Lang, Dict> = {
  en: {
    tagline:
      "AI agents pay per API call. A quantum-safe verifier signs what really happened, Stellar checks the signature on-chain, and providers that break their promise lose their bond.",
    networkPill: "Stellar Testnet · Protocol 30 · ML-DSA-44",
    connectFreighter: "Connect Freighter",
    disconnect: "Disconnect",
    demoAgent: "Demo Agent",
    freighter: "Freighter",
    runLive: "Run live",
    signAndRun: "Sign & run",
    runningOnChain: "Running on-chain…",
    explainerSummary: "How it works in 30 seconds (no crypto jargon)",
    explainerLead:
      "Think of Orbit Escrow like ordering food with a deposit guarantee: your payment waits in a locked box until an independent inspector confirms the delivery arrived on time and intact.",
    explainerSteps: [
      {
        title: "1. Deposit locked",
        body: "Before calling an API, the AI agent locks the tiny call fee (e.g. 0.35 XLM) in a smart escrow box.",
      },
      {
        title: "2. Quantum-safe inspector checks",
        body: "A verifier times the response, cross-checks multiple real sources, and stamps a tamper-proof ML-DSA-44 receipt.",
      },
      {
        title: "3. Paid or 2× penalty",
        body: "Fast & accurate data releases payment. Slow, wrong, or missing data refunds the agent AND pays 2× from the provider's bond.",
      },
    ],
    scenarios: [
      { title: "Healthy BTC price", text: "5 exchanges are asked for the BTC price. Median wins.", expect: "Provider gets paid" },
      { title: "Istanbul weather quorum", text: "MET Norway, DWD ICON and NOAA GFS must agree on today's temperature.", expect: "Provider gets paid" },
      { title: "Provider too slow", text: "The provider stalls past its 3500 ms promise.", expect: "Refund + bond slashed" },
      { title: "Broken sensor (+18 °C)", text: "One source reports garbage. The sources no longer agree.", expect: "Refund + bond slashed" },
      { title: "Forged signature", text: "An attacker flips ONE bit of the quantum-safe signature.", expect: "Contract rejects it" },
    ],
    customHeading: "Test any live HTTPS JSON API (SSRF-safe gateway)",
    customDesc:
      "Paste any public HTTPS JSON endpoint (or click a preset). Orbit locks XLM on Stellar Testnet, fetches the API, validates required JSON fields and latency, signs with ML-DSA-44, and settles or slashes on-chain.",
    customPresets: ["USD → TRY Rate", "CoinGecko BTC", "GitHub Repo Info", "Missing Field (Triggers Refund)"],
    customUrlLabel: "HTTPS JSON URL",
    customFieldsLabel: "Required fields (dot-paths ok)",
    customRunBtn: "Run custom API",
    latency: "Latency",
    dataQuality: "Data quality",
    walletDelta: "Wallet Δ",
    source: "Source",
    value: "Value",
    reclaimBtn: "Reclaim funds after expiry",
    controlsHeading: "On-chain security & sponsored free-trial controls",
    budgetTitle: "Agent SpendGuard (set_budget)",
    budgetDesc: "Set a per-call XLM ceiling on-chain. Set 0.1 XLM then run BTC Oracle (0.5 XLM) to watch Soroban block it with Error #9.",
    budgetSaveBtn: "Set XLM cap",
    budgetSaving: "Saving…",
    budgetUnlimitedBtn: "Unlimited (0)",
    killTitle: "Admin Kill-Switch (set_paused)",
    killDesc: "Instantly halt a misbehaving provider on-chain. Audit fix A-01 prevents paused providers from self-unpausing.",
    pauseBtn: "Pause",
    resumeBtn: "Resume",
    updatingBtn: "Updating…",
    promoTitle: "Sponsored Free Trial (lock_sponsored)",
    promoDesc: "Hard-capped promo pool pays the call price (0 XLM from agent). Anti-Sybil: breaches replenish the pool, never the caller.",
    tryFreeBtn: "Try free",
    auditHeading: "On-chain audit trail (latest 10 escrows)",
    refreshBtn: "Refresh",
    noEscrows: "No escrows loaded yet.",
    thProvider: "Provider",
    thPayer: "Payer",
    thMode: "Mode",
    thAmount: "Amount",
    thSlashed: "Slashed",
    thState: "State",
    thHash: "Request Hash",
    paidMode: "Paid",
    freeTrialMode: "Free Trial",
    stateHeading: "Live protocol state",
    ledger: "Ledger",
    agentBalance: "Agent balance",
    pqKey: "PQ key",
    thStatus: "Status",
    thServed: "Served",
    thBreached: "Breached",
    thBond: "Bond (XLM)",
    thPromoPool: "Promo Pool",
    thSla: "SLA",
    contractLabel: "Contract",
    ecoHeading: "AI Agent & Developer Ecosystem",
    ecoDesc: "Machine-readable discovery manifest, zero-dependency TypeScript SDK, stdio MCP server, and adversarial security audit.",
    ecoManifest: "Live x402 Manifest",
    ecoAudit: "Security Audit (A-01..A-06)",
    ecoSdk: "SDK (Node 20+)",
    ecoMcp: "MCP Server (stdio)",
    copied: "Copied",
    copy: "Copy",
    footer: "Every button above sends real transactions to Stellar Testnet. Nothing is mocked. Source: github.com/garib7/vericall-stellar-p30",
  },
  tr: {
    tagline:
      "Yapay zeka ajanları API çağrısı başına ödeme yapar. Kuantum güvenli doğrulayıcı gerçekleşen sonucu imzalar, Stellar zincir üzerinde kontrol eder; sözünü bozan sağlayıcı teminatını kaybeder.",
    networkPill: "Stellar Testnet · Protokol 30 · ML-DSA-44",
    connectFreighter: "Freighter Bağla",
    disconnect: "Ayır",
    demoAgent: "Demo Ajan",
    freighter: "Freighter",
    runLive: "Canlı çalıştır",
    signAndRun: "İmzala ve çalıştır",
    runningOnChain: "Zincirde çalışıyor…",
    explainerSummary: "30 saniyede nasıl çalışır? (teknik terimsiz)",
    explainerLead:
      "Orbit Escrow'u kaporalı yemek siparişi gibi düşünün: bağımsız bir denetçi verinin zamanında ve sağlam geldiğini onaylayana kadar ödeme kilitli kasada bekler.",
    explainerSteps: [
      {
        title: "1. Ücret emanete kilitlenir",
        body: "Yapay zeka ajanı API'yi çağırmadan önce küçük çağrı ücretini (ör. 0.35 XLM) akıllı kontrata kilitler.",
      },
      {
        title: "2. Kuantum güvenli denetçi kontrol eder",
        body: "Doğrulayıcı hızı ölçer, birden fazla gerçek kaynağı karşılaştırır ve değiştirilemez ML-DSA-44 mührü basar.",
      },
      {
        title: "3. Ödeme veya 2× ceza",
        body: "Veri hızlı ve doğruysa ücret ödenir. Yavaş, hatalı veya eksikse ajan iade alır ve sağlayıcının teminatından 2× ceza kesilir.",
      },
    ],
    scenarios: [
      { title: "Sağlıklı BTC fiyatı", text: "5 borsadan BTC fiyatı sorulur. Medyan değer kazanır.", expect: "Sağlayıcı ödeme alır" },
      { title: "İstanbul hava durumu konsensüsü", text: "MET Norway, DWD ICON ve NOAA GFS bugünkü sıcaklıkta anlaşmalıdır.", expect: "Sağlayıcı ödeme alır" },
      { title: "Sağlayıcı çok yavaş", text: "Sağlayıcı 3500 ms sözünü aşar.", expect: "İade + teminat kesintisi" },
      { title: "Bozuk sensör (+18 °C)", text: "Bir kaynak hatalı veri üretir; kaynaklar uyuşmaz.", expect: "İade + teminat kesintisi" },
      { title: "Sahte imza", text: "Saldırgan kuantum güvenli imzada TEK bir biti değiştirir.", expect: "Kontrat reddeder" },
    ],
    customHeading: "Canlı HTTPS JSON API test et (SSRF korumalı geçit)",
    customDesc:
      "Herhangi bir açık HTTPS JSON adresi yapıştırın (veya örnek seçin). Orbit Testnet'te XLM kilitler, API'yi çağırır, zorunlu alanları ve süreyi kontrol eder, ML-DSA-44 ile imzalayıp zincirde sonuçlandırır.",
    customPresets: ["USD → TRY Kuru", "CoinGecko BTC", "GitHub Repo Bilgisi", "Eksik Alan (İade Tetikler)"],
    customUrlLabel: "HTTPS JSON URL",
    customFieldsLabel: "Zorunlu alanlar (nokta yolu destekler)",
    customRunBtn: "Özel API çalıştır",
    latency: "Gecikme",
    dataQuality: "Veri kalitesi",
    walletDelta: "Cüzdan Δ",
    source: "Kaynak",
    value: "Değer",
    reclaimBtn: "Süre dolunca fonları geri al",
    controlsHeading: "Zincir üstü güvenlik ve sponsorlu ücretsiz deneme kontrolleri",
    budgetTitle: "Ajan Harcama Sınırı (set_budget)",
    budgetDesc: "Çağrı başına maksimum XLM tavanı belirleyin. 0.1 XLM ayarlayıp BTC Oracle'ı (0.5 XLM) çalıştırarak Error #9 engelini görün.",
    budgetSaveBtn: "XLM sınırı koy",
    budgetSaving: "Kaydediliyor…",
    budgetUnlimitedBtn: "Sınırsız (0)",
    killTitle: "Admin Kill-Switch (set_paused)",
    killDesc: "Sorunlu sağlayıcıyı anında durdurun. A-01 yaması, durdurulan sağlayıcının kendini yeniden açmasını engeller.",
    pauseBtn: "Durdur",
    resumeBtn: "Başlat",
    updatingBtn: "Güncelleniyor…",
    promoTitle: "Sponsorlu Ücretsiz Deneme (lock_sponsored)",
    promoDesc: "Sınırlı promosyon havuzu çağrı ücretini öder (ajandan 0 XLM). Anti-Sybil: ihlal iadesi çağırana değil havuza döner.",
    tryFreeBtn: "Ücretsiz dene",
    auditHeading: "Zincir üstü denetim kaydı (son 10 emanet)",
    refreshBtn: "Yenile",
    noEscrows: "Henüz emanet kaydı yüklenmedi.",
    thProvider: "Sağlayıcı",
    thPayer: "Ödeyen",
    thMode: "Tür",
    thAmount: "Tutar",
    thSlashed: "Kesilen",
    thState: "Durum",
    thHash: "İstek Özeti",
    paidMode: "Ücretli",
    freeTrialMode: "Ücretsiz",
    stateHeading: "Canlı protokol durumu",
    ledger: "Blok (Ledger)",
    agentBalance: "Ajan bakiyesi",
    pqKey: "PQ anahtar",
    thStatus: "Durum",
    thServed: "Başarılı",
    thBreached: "İhlal",
    thBond: "Teminat (XLM)",
    thPromoPool: "Promo Havuzu",
    thSla: "SLA",
    contractLabel: "Kontrat",
    ecoHeading: "Yapay Zeka Ajanı ve Geliştirici Ekosistemi",
    ecoDesc: "Makine tarafından okunabilir keşif bildirimi, sıfır bağımlılıklı TypeScript SDK, stdio MCP sunucusu ve güvenlik denetimi.",
    ecoManifest: "Canlı x402 Bildirimi",
    ecoAudit: "Güvenlik Denetimi (A-01..A-06)",
    ecoSdk: "SDK (Node 20+)",
    ecoMcp: "MCP Sunucusu (stdio)",
    copied: "Kopyalandı",
    copy: "Kopyala",
    footer: "Yukarıdaki her buton Stellar Testnet'e gerçek işlem gönderir. Hiçbir veri sahte değildir. Kaynak: github.com/garib7/vericall-stellar-p30",
  },
  zh: {
    tagline:
      "AI 代理按次付费调用 API。抗量子验证者对真实结果签名，Stellar 链上原生验签，违约提供方将损失保证金。",
    networkPill: "Stellar 测试网 · 协议 30 · ML-DSA-44",
    connectFreighter: "连接 Freighter",
    disconnect: "断开连接",
    demoAgent: "演示代理",
    freighter: "Freighter",
    runLive: "立即运行",
    signAndRun: "签名并运行",
    runningOnChain: "链上执行中…",
    explainerSummary: "30 秒看懂工作原理（零术语）",
    explainerLead:
      "把 Orbit Escrow 想象成带押金担保的外卖订单：独立质检员确认按时且准确送达前，货款锁在保险箱里。",
    explainerSteps: [
      { title: "1. 锁定调用费", body: "调用 API 前，AI 代理先将小额费用（如 0.35 XLM）锁入智能合约托管。" },
      { title: "2. 抗量子质检", body: "验证者测量延迟并交叉校验多个真实数据源，加盖 ML-DSA-44 防篡改签名。" },
      { title: "3. 放款或 2× 罚没", body: "达标即放款；超时或数据错误将退款，并从提供方保证金罚没 2× 赔偿代理。" },
    ],
    scenarios: [
      { title: "正常 BTC 价格", text: "向 5 家交易所查询 BTC 价格，取中位数。", expect: "提供方获得付款" },
      { title: "伊斯坦布尔天气共识", text: "MET Norway、DWD ICON 与 NOAA GFS 温度必须一致。", expect: "提供方获得付款" },
      { title: "提供方超时", text: "响应超过其承诺的 3500 毫秒 SLA。", expect: "退款 + 罚没保证金" },
      { title: "传感器故障 (+18 °C)", text: "某个数据源异常偏离，无法达成共识。", expect: "退款 + 罚没保证金" },
      { title: "伪造签名", text: "攻击者翻转抗量子签名中的 1 个比特。", expect: "合约拒绝交易" },
    ],
    customHeading: "测试任意实时 HTTPS JSON API（防 SSRF 网关）",
    customDesc:
      "输入任意公开 HTTPS JSON 接口（或选择预设）。Orbit 在测试网锁定 XLM、请求接口、校验字段与延迟、使用 ML-DSA-44 签名并在链上结算或罚没。",
    customPresets: ["USD → TRY 汇率", "CoinGecko BTC", "GitHub 仓库信息", "缺失字段（触发退款）"],
    customUrlLabel: "HTTPS JSON URL",
    customFieldsLabel: "必填字段（支持点路径）",
    customRunBtn: "运行自定义 API",
    latency: "延迟",
    dataQuality: "数据质量",
    walletDelta: "钱包变化",
    source: "来源",
    value: "数值",
    reclaimBtn: "过期后取回资金",
    controlsHeading: "链上安全与赞助免费试用控制",
    budgetTitle: "代理消费上限 (set_budget)",
    budgetDesc: "链上设置单次调用 XLM 上限。设为 0.1 XLM 再调用 BTC Oracle（0.5 XLM）即可看到合约 Error #9 拦截。",
    budgetSaveBtn: "设置上限",
    budgetSaving: "保存中…",
    budgetUnlimitedBtn: "不限制 (0)",
    killTitle: "管理员熔断开关 (set_paused)",
    killDesc: "立即暂停异常提供方。审计修复 A-01 阻止被暂停方自行恢复。",
    pauseBtn: "暂停",
    resumeBtn: "恢复",
    updatingBtn: "更新中…",
    promoTitle: "赞助免费试用 (lock_sponsored)",
    promoDesc: "硬上限补贴池支付调用费（代理 0 XLM）。防女巫：违约退款与罚金回流补贴池。",
    tryFreeBtn: "免费试用",
    auditHeading: "链上审计记录（最近 10 笔托管）",
    refreshBtn: "刷新",
    noEscrows: "暂无托管记录。",
    thProvider: "提供方",
    thPayer: "付款方",
    thMode: "模式",
    thAmount: "金额",
    thSlashed: "罚没",
    thState: "状态",
    thHash: "请求哈希",
    paidMode: "付费",
    freeTrialMode: "免费试用",
    stateHeading: "实时协议状态",
    ledger: "账本高度",
    agentBalance: "代理余额",
    pqKey: "抗量子公钥",
    thStatus: "状态",
    thServed: "成功",
    thBreached: "违约",
    thBond: "保证金 (XLM)",
    thPromoPool: "补贴池",
    thSla: "SLA",
    contractLabel: "合约",
    ecoHeading: "AI 代理与开发者生态",
    ecoDesc: "机器可读发现清单、零依赖 TypeScript SDK、stdio MCP 服务器与安全审计报告。",
    ecoManifest: "实时 x402 清单",
    ecoAudit: "安全审计 (A-01..A-06)",
    ecoSdk: "SDK (Node 20+)",
    ecoMcp: "MCP 服务器 (stdio)",
    copied: "已复制",
    copy: "复制",
    footer: "以上每个按钮都会向 Stellar 测试网发送真实交易，绝无模拟数据。源码：github.com/garib7/vericall-stellar-p30",
  },
  es: {
    tagline:
      "Los agentes de IA pagan por cada llamada API. Un verificador post-cuántico firma lo ocurrido, Stellar lo comprueba on-chain y quien incumple pierde su garantía.",
    networkPill: "Stellar Testnet · Protocolo 30 · ML-DSA-44",
    connectFreighter: "Conectar Freighter",
    disconnect: "Desconectar",
    demoAgent: "Agente Demo",
    freighter: "Freighter",
    runLive: "Ejecutar",
    signAndRun: "Firmar y ejecutar",
    runningOnChain: "Ejecutando on-chain…",
    explainerSummary: "Cómo funciona en 30 segundos (sin jerga)",
    explainerLead:
      "Piensa en Orbit Escrow como un pedido con depósito: el pago espera en una caja fuerte hasta que un inspector confirma que los datos llegaron a tiempo y correctos.",
    explainerSteps: [
      { title: "1. Depósito bloqueado", body: "Antes de llamar a la API, el agente bloquea la pequeña tarifa (ej. 0.35 XLM) en el contrato." },
      { title: "2. Inspector post-cuántico", body: "El verificador mide la latencia, cruza varias fuentes reales y firma un recibo ML-DSA-44." },
      { title: "3. Pago o multa 2×", body: "Si es rápido y correcto, se paga. Si falla o tarda, hay reembolso y multa de 2× desde la fianza." },
    ],
    scenarios: [
      { title: "Precio BTC saludable", text: "Se consulta BTC en 5 exchanges. Gana la mediana.", expect: "Proveedor recibe pago" },
      { title: "Clima en Estambul", text: "MET Norway, DWD ICON y NOAA GFS deben coincidir.", expect: "Proveedor recibe pago" },
      { title: "Proveedor lento", text: "Supera su promesa de 3500 ms.", expect: "Reembolso + multa" },
      { title: "Sensor roto (+18 °C)", text: "Una fuente reporta error y rompe el consenso.", expect: "Reembolso + multa" },
      { title: "Firma falsificada", text: "Un atacante cambia UN bit de la firma post-cuántica.", expect: "Contrato rechaza" },
    ],
    customHeading: "Prueba cualquier API HTTPS JSON (pasarela anti-SSRF)",
    customDesc:
      "Pega un endpoint HTTPS JSON público. Orbit bloquea XLM en Testnet, consulta la API, valida campos y latencia, firma con ML-DSA-44 y liquida o penaliza on-chain.",
    customPresets: ["Tipo USD → TRY", "CoinGecko BTC", "Info Repo GitHub", "Campo faltante (Reembolso)"],
    customUrlLabel: "URL HTTPS JSON",
    customFieldsLabel: "Campos requeridos (dot-paths)",
    customRunBtn: "Ejecutar API",
    latency: "Latencia",
    dataQuality: "Calidad de datos",
    walletDelta: "Δ Cartera",
    source: "Fuente",
    value: "Valor",
    reclaimBtn: "Reclamar fondos al expirar",
    controlsHeading: "Controles de seguridad y prueba gratuita patrocinada",
    budgetTitle: "Límite de gasto (set_budget)",
    budgetDesc: "Fija un techo por llamada. Pon 0.1 XLM y ejecuta BTC Oracle (0.5 XLM) para ver el bloqueo Error #9.",
    budgetSaveBtn: "Fijar límite",
    budgetSaving: "Guardando…",
    budgetUnlimitedBtn: "Ilimitado (0)",
    killTitle: "Interruptor admin (set_paused)",
    killDesc: "Pausa al instante a un proveedor defectuoso. El parche A-01 impide que se reactive solo.",
    pauseBtn: "Pausar",
    resumeBtn: "Reanudar",
    updatingBtn: "Actualizando…",
    promoTitle: "Prueba gratuita (lock_sponsored)",
    promoDesc: "Fondo limitado paga la llamada (0 XLM del agente). Anti-Sybil: los reembolsos vuelven al fondo.",
    tryFreeBtn: "Probar gratis",
    auditHeading: "Registro de auditoría on-chain (últimos 10)",
    refreshBtn: "Actualizar",
    noEscrows: "Aún no hay depósitos cargados.",
    thProvider: "Proveedor",
    thPayer: "Pagador",
    thMode: "Modo",
    thAmount: "Monto",
    thSlashed: "Penalizado",
    thState: "Estado",
    thHash: "Hash",
    paidMode: "Pagado",
    freeTrialMode: "Gratis",
    stateHeading: "Estado del protocolo en vivo",
    ledger: "Ledger",
    agentBalance: "Saldo agente",
    pqKey: "Clave PQ",
    thStatus: "Estado",
    thServed: "Servidos",
    thBreached: "Incumplidos",
    thBond: "Fianza (XLM)",
    thPromoPool: "Fondo Promo",
    thSla: "SLA",
    contractLabel: "Contrato",
    ecoHeading: "Ecosistema para Agentes IA y Desarrolladores",
    ecoDesc: "Manifiesto x402, SDK TypeScript sin dependencias, servidor MCP stdio y auditoría de seguridad.",
    ecoManifest: "Manifiesto x402",
    ecoAudit: "Auditoría (A-01..A-06)",
    ecoSdk: "SDK (Node 20+)",
    ecoMcp: "Servidor MCP (stdio)",
    copied: "Copiado",
    copy: "Copiar",
    footer: "Cada botón envía transacciones reales a Stellar Testnet. Nada es simulado. Código: github.com/garib7/vericall-stellar-p30",
  },
  ru: {
    tagline:
      "ИИ-агенты платят за каждый вызов API. Постквантовый верификатор подписывает результат, Stellar проверяет подпись ончейн, а нарушитель теряет залог.",
    networkPill: "Stellar Testnet · Протокол 30 · ML-DSA-44",
    connectFreighter: "Подключить Freighter",
    disconnect: "Отключить",
    demoAgent: "Демо-агент",
    freighter: "Freighter",
    runLive: "Запустить",
    signAndRun: "Подписать и запустить",
    runningOnChain: "Выполняется ончейн…",
    explainerSummary: "Как это работает за 30 секунд (простыми словами)",
    explainerLead:
      "Представьте Orbit Escrow как заказ с залогом: оплата хранится в сейфе, пока независимый инспектор не подтвердит, что данные пришли вовремя и без ошибок.",
    explainerSteps: [
      { title: "1. Блокировка оплаты", body: "Перед вызовом API агент блокирует небольшую сумму (напр. 0.35 XLM) в смарт-контракте." },
      { title: "2. Постквантовая проверка", body: "Верификатор измеряет задержку, сверяет несколько реальных источников и ставит подпись ML-DSA-44." },
      { title: "3. Выплата или штраф 2×", body: "Качественные данные — оплата провайдеру. Сбой или задержка — возврат и штраф 2× из залога." },
    ],
    scenarios: [
      { title: "Корректная цена BTC", text: "Опрос 5 бирж, выбирается медиана.", expect: "Провайдер получает оплату" },
      { title: "Погода в Стамбуле", text: "MET Norway, DWD ICON и NOAA GFS должны совпасть.", expect: "Провайдер получает оплату" },
      { title: "Медленный провайдер", text: "Превышен лимит 3500 мс.", expect: "Возврат + штраф" },
      { title: "Сбой датчика (+18 °C)", text: "Один источник искажает данные.", expect: "Возврат + штраф" },
      { title: "Поддельная подпись", text: "Атакующий меняет ОДИН бит подписи ML-DSA-44.", expect: "Контракт отклоняет" },
    ],
    customHeading: "Тест любого HTTPS JSON API (защита от SSRF)",
    customDesc:
      "Вставьте любой публичный HTTPS JSON URL. Orbit блокирует XLM в Testnet, вызывает API, проверяет поля и скорость, подписывает ML-DSA-44 и рассчитывает ончейн.",
    customPresets: ["Курс USD → TRY", "CoinGecko BTC", "Данные GitHub", "Нет поля (Возврат)"],
    customUrlLabel: "HTTPS JSON URL",
    customFieldsLabel: "Обязательные поля (dot-path)",
    customRunBtn: "Запустить API",
    latency: "Задержка",
    dataQuality: "Качество данных",
    walletDelta: "Δ Кошелька",
    source: "Источник",
    value: "Значение",
    reclaimBtn: "Вернуть после истечения",
    controlsHeading: "Ончейн-безопасность и бесплатный промо-пул",
    budgetTitle: "Лимит расходов (set_budget)",
    budgetDesc: "Задайте потолок XLM за вызов. Установите 0.1 XLM и запустите BTC Oracle (0.5 XLM) — увидите Error #9.",
    budgetSaveBtn: "Задать лимит",
    budgetSaving: "Сохранение…",
    budgetUnlimitedBtn: "Без лимита (0)",
    killTitle: "Аварийный стоп (set_paused)",
    killDesc: "Мгновенная остановка провайдера. Фикс A-01 запрещает самовольное снятие паузы.",
    pauseBtn: "Пауза",
    resumeBtn: "Запуск",
    updatingBtn: "Обновление…",
    promoTitle: "Спонсорский триал (lock_sponsored)",
    promoDesc: "Лимитированный пул оплачивает вызов (0 XLM с агента). Анти-Сибил: возвраты идут обратно в пул.",
    tryFreeBtn: "Попробовать",
    auditHeading: "Журнал ончейн-эскроу (последние 10)",
    refreshBtn: "Обновить",
    noEscrows: "Записи ещё не загружены.",
    thProvider: "Провайдер",
    thPayer: "Плательщик",
    thMode: "Режим",
    thAmount: "Сумма",
    thSlashed: "Штраф",
    thState: "Статус",
    thHash: "Хэш запроса",
    paidMode: "Платный",
    freeTrialMode: "Триал",
    stateHeading: "Состояние протокола",
    ledger: "Леджер",
    agentBalance: "Баланс агента",
    pqKey: "PQ-ключ",
    thStatus: "Статус",
    thServed: "Успешно",
    thBreached: "Сбоев",
    thBond: "Залог (XLM)",
    thPromoPool: "Промо-пул",
    thSla: "SLA",
    contractLabel: "Контракт",
    ecoHeading: "Экосистема для ИИ-агентов и разработчиков",
    ecoDesc: "Машиночитаемый манифест x402, SDK без зависимостей, MCP-сервер stdio и аудит безопасности.",
    ecoManifest: "Манифест x402",
    ecoAudit: "Аудит (A-01..A-06)",
    ecoSdk: "SDK (Node 20+)",
    ecoMcp: "MCP-сервер (stdio)",
    copied: "Скопировано",
    copy: "Копировать",
    footer: "Каждая кнопка отправляет реальные транзакции в Stellar Testnet. Никаких моков. Код: github.com/garib7/vericall-stellar-p30",
  },
  ja: {
    tagline:
      "AIエージェントがAPI呼び出し単位で支払い。耐量子検証者が結果を署名し、Stellarがオンチェーンで検証。違反した提供者は保証金を失います。",
    networkPill: "Stellar Testnet · Protocol 30 · ML-DSA-44",
    connectFreighter: "Freighter接続",
    disconnect: "切断",
    demoAgent: "デモエージェント",
    freighter: "Freighter",
    runLive: "ライブ実行",
    signAndRun: "署名して実行",
    runningOnChain: "オンチェーン実行中…",
    explainerSummary: "30秒でわかる仕組み（専門用語なし）",
    explainerLead:
      "Orbit Escrowは保証金付きのデリバリーのようなものです。独立検査員が時間通り・正確な到着を確認するまで代金は金庫で保管されます。",
    explainerSteps: [
      { title: "1. 代金をロック", body: "APIを呼ぶ前に、少額の料金（例: 0.35 XLM）をスマートコントラクトへロックします。" },
      { title: "2. 耐量子チェック", body: "検証者が遅延を計測し複数ソースを照合、改ざん不能なML-DSA-44署名を発行します。" },
      { title: "3. 支払い or 2倍罰金", body: "正常なら支払い。遅延・異常時は返金に加え、保証金から2倍を補償します。" },
    ],
    scenarios: [
      { title: "正常なBTC価格", text: "5取引所からBTC価格を取得し中央値を採用。", expect: "提供者へ支払い" },
      { title: "イスタンブール天気合意", text: "MET Norway・DWD ICON・NOAA GFSが一致。", expect: "提供者へ支払い" },
      { title: "応答遅延", text: "3500 msのSLAを超過。", expect: "返金＋保証金没収" },
      { title: "センサー異常 (+18 °C)", text: "1ソースが異常値となり不一致。", expect: "返金＋保証金没収" },
      { title: "偽造署名", text: "耐量子署名の1ビットを改ざん。", expect: "コントラクトが拒否" },
    ],
    customHeading: "任意のHTTPS JSON APIをテスト（SSRF防御）",
    customDesc:
      "公開HTTPS JSONエンドポイントを指定できます。XLMをロックし、必須フィールドと遅延を検証、ML-DSA-44で署名してオンチェーン決済します。",
    customPresets: ["USD → TRY レート", "CoinGecko BTC", "GitHub リポジトリ", "項目不足（返金）"],
    customUrlLabel: "HTTPS JSON URL",
    customFieldsLabel: "必須フィールド（ドット指定可）",
    customRunBtn: "カスタムAPI実行",
    latency: "レイテンシ",
    dataQuality: "データ品質",
    walletDelta: "ウォレット増減",
    source: "ソース",
    value: "値",
    reclaimBtn: "期限後に回収",
    controlsHeading: "オンチェーン安全制御・無料トライアル管理",
    budgetTitle: "支出ガード (set_budget)",
    budgetDesc: "1回あたりのXLM上限を設定。0.1 XLMにしてBTC Oracle（0.5 XLM）を実行するとError #9で遮断されます。",
    budgetSaveBtn: "上限を設定",
    budgetSaving: "保存中…",
    budgetUnlimitedBtn: "無制限 (0)",
    killTitle: "管理者キルスイッチ (set_paused)",
    killDesc: "異常な提供者を即時停止。修正A-01により自己解除を防ぎます。",
    pauseBtn: "停止",
    resumeBtn: "再開",
    updatingBtn: "更新中…",
    promoTitle: "無料トライアル (lock_sponsored)",
    promoDesc: "上限付きプロモプールが料金を負担（0 XLM）。耐Sybil：返金・罰金はプールへ戻ります。",
    tryFreeBtn: "無料で試す",
    auditHeading: "オンチェーン監査ログ（最新10件）",
    refreshBtn: "更新",
    noEscrows: "エスクロー記録はまだありません。",
    thProvider: "提供者",
    thPayer: "支払者",
    thMode: "種別",
    thAmount: "金額",
    thSlashed: "没収",
    thState: "状態",
    thHash: "リクエストハッシュ",
    paidMode: "有料",
    freeTrialMode: "無料",
    stateHeading: "プロトコル状態",
    ledger: "レジャー",
    agentBalance: "エージェント残高",
    pqKey: "PQ公開鍵",
    thStatus: "状態",
    thServed: "成功",
    thBreached: "違反",
    thBond: "保証金 (XLM)",
    thPromoPool: "プロモプール",
    thSla: "SLA",
    contractLabel: "コントラクト",
    ecoHeading: "AIエージェント・開発者エコシステム",
    ecoDesc: "機械可読x402マニフェスト、依存ゼロSDK、stdio MCPサーバー、セキュリティ監査。",
    ecoManifest: "x402 マニフェスト",
    ecoAudit: "監査 (A-01..A-06)",
    ecoSdk: "SDK (Node 20+)",
    ecoMcp: "MCPサーバー (stdio)",
    copied: "コピー済",
    copy: "コピー",
    footer: "すべてのボタンはStellar Testnetに実トランザクションを送信します。モックなし。github.com/garib7/vericall-stellar-p30",
  },
};
