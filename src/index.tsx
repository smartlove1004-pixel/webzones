import { Hono } from 'hono'
import { cors } from 'hono/cors'

type Bindings = {
  GEMINI_API_KEY?: string
}

const app = new Hono<{ Bindings: Bindings }>()

app.use('/api/*', cors())

// ── Trusted sites whitelist ──
const DEFAULT_TRUSTED_SITES = [
  { id: 'kdi', name: '한국개발연구원(KDI)', domain: 'kdi.re.kr' },
  { id: 'nars', name: '국회입법조사처', domain: 'nars.go.kr' },
  { id: 'assembly', name: '국회', domain: 'assembly.go.kr' },
  { id: 'moef', name: '기획재정부', domain: 'moef.go.kr' },
  { id: 'korea', name: '정책브리핑', domain: 'korea.kr' },
  { id: 'oecd', name: 'OECD', domain: 'oecd.org' },
  { id: 'bok', name: '한국은행', domain: 'bok.or.kr' },
  { id: 'kostat', name: '통계청', domain: 'kostat.go.kr' },
]

// ── Helper: Call Gemini API with Google Search Grounding ──
async function callGemini(
  apiKey: string,
  systemInstruction: string,
  userPrompt: string,
  useSearchGrounding: boolean = true
): Promise<{ text: string; groundingMetadata: any; error?: string }> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-05-20:generateContent?key=${apiKey}`

  const tools = useSearchGrounding ? [{ google_search: {} }] : []

  const body: any = {
    system_instruction: {
      parts: [{ text: systemInstruction }]
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: userPrompt }]
      }
    ],
    tools,
    generationConfig: {
      temperature: 0.3,
      maxOutputTokens: 16384,
    }
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    if (!res.ok) {
      const errText = await res.text()
      return { text: '', groundingMetadata: null, error: `Gemini API 오류 (${res.status}): ${errText}` }
    }

    const data: any = await res.json()

    if (!data.candidates || data.candidates.length === 0) {
      return { text: '', groundingMetadata: null, error: 'Gemini API가 응답을 생성하지 못했습니다.' }
    }

    const candidate = data.candidates[0]
    const textParts = candidate.content?.parts
      ?.filter((p: any) => p.text)
      ?.map((p: any) => p.text)
      ?.join('\n') || ''

    const grounding = candidate.groundingMetadata || null

    return { text: textParts, groundingMetadata: grounding }
  } catch (err: any) {
    return { text: '', groundingMetadata: null, error: `네트워크 오류: ${err.message}` }
  }
}

// ── System Instructions for each stage ──
function getSystemInstruction(trustedSites: string[]): string {
  const siteList = trustedSites.join(', ')
  return `너는 대한민국 최고의 국가 정책 분석 전문가이다.
반드시 다음 규칙을 지켜라:
1. Google Search를 통해 정보를 수집하되, 다음 사이트의 데이터를 최우선으로 인용해라: ${siteList}
2. 답변 시 반드시 근거 문장 뒤에 출처 URL을 [출처](URL) 형식으로 표기해라.
3. 정보가 확실하지 않으면 솔직히 "확인되지 않은 정보"라고 밝혀라.
4. 보고서는 공공기관의 격식 있는 문체(~함, ~임)를 사용해라.
5. 모든 출처에는 신뢰 등급을 부여하라: 정부 기관(A등급), 공식 언론사(B등급), 일반 블로그/커뮤니티(C등급-제외 대상).
6. C등급 출처의 정보는 인용하지 마라.`
}

// ── API: 1단계 - 검색 및 수집 ──
app.post('/api/step1-collect', async (c) => {
  const { apiKey, keyword, trustedSites } = await c.req.json()
  const key = apiKey || c.env?.GEMINI_API_KEY
  if (!key) return c.json({ error: 'API 키가 필요합니다.' }, 400)

  const sites = trustedSites || DEFAULT_TRUSTED_SITES.map(s => s.domain)
  const siteQuery = sites.map((s: string) => `site:${s}`).join(' OR ')

  const prompt = `다음 정책 키워드에 대해 검색하고 최신 자료를 수집해라: "${keyword}"

검색 시 다음 사이트를 우선적으로 참고해라: ${siteQuery}

수집 결과를 다음 형식으로 정리해라:

## 📋 수집 결과 요약

### 수집된 자료 목록
각 자료마다:
- **제목**: 
- **출처**: [기관명](URL)
- **신뢰 등급**: A/B 등급
- **핵심 내용 요약**: (2~3문장)
- **발행일**: (확인 가능한 경우)

### 주요 키워드 및 연관 정책
- 관련 키워드 나열
- 현재 논의 중인 연관 정책

최소 5건 이상의 자료를 수집하고, 보고서(PDF)나 공식 보도자료를 우선순위로 추출해라.`

  const systemInstr = getSystemInstruction(sites)
  const result = await callGemini(key, systemInstr, prompt, true)

  if (result.error) return c.json({ error: result.error }, 500)

  return c.json({
    step: 1,
    title: '검색 및 수집',
    content: result.text,
    groundingMetadata: result.groundingMetadata,
    keyword,
    trustedSites: sites,
  })
})

// ── API: 2단계 - 팩트체크 및 검증 ──
app.post('/api/step2-verify', async (c) => {
  const { apiKey, keyword, trustedSites, step1Content } = await c.req.json()
  const key = apiKey || c.env?.GEMINI_API_KEY
  if (!key) return c.json({ error: 'API 키가 필요합니다.' }, 400)

  const sites = trustedSites || DEFAULT_TRUSTED_SITES.map(s => s.domain)

  const prompt = `정책 키워드: "${keyword}"

아래는 1단계에서 수집된 자료이다:
${step1Content}

위 수집 자료에 대해 팩트체크 및 검증을 수행하라.

다음 기준으로 검증해라:

## ✅ 팩트체크 및 검증 결과

### 1. 출처 신뢰도 검증
각 자료에 대해:
- **출처 기관**: 
- **신뢰 등급**: A(정부기관)/B(공식언론)/C(일반-제외)
- **검증 결과**: ✅ 확인됨 / ⚠️ 추가 확인 필요 / ❌ 신뢰 불가

### 2. Cross-Check (교차 검증)
- 상충하는 정보가 있는지 확인
- 동일 사안에 대해 다른 출처가 어떻게 보도하는지 비교
- 통계 수치의 일관성 확인

### 3. Source Tagging
- 각 핵심 주장에 대해 원문 출처 링크를 매칭
- 출처가 불분명한 주장은 별도 표시

### 4. 검증 요약
- 신뢰할 수 있는 정보 요약
- 추가 확인이 필요한 사항
- 제외된 정보 및 사유`

  const systemInstr = getSystemInstruction(sites)
  const result = await callGemini(key, systemInstr, prompt, true)

  if (result.error) return c.json({ error: result.error }, 500)

  return c.json({
    step: 2,
    title: '팩트체크 및 검증',
    content: result.text,
    groundingMetadata: result.groundingMetadata,
  })
})

// ── API: 3단계 - 인사이트 추출 ──
app.post('/api/step3-insight', async (c) => {
  const { apiKey, keyword, trustedSites, step1Content, step2Content } = await c.req.json()
  const key = apiKey || c.env?.GEMINI_API_KEY
  if (!key) return c.json({ error: 'API 키가 필요합니다.' }, 400)

  const sites = trustedSites || DEFAULT_TRUSTED_SITES.map(s => s.domain)

  const prompt = `정책 키워드: "${keyword}"

[1단계 수집 결과]
${step1Content}

[2단계 검증 결과]
${step2Content}

위 검증된 자료를 바탕으로 정책적 인사이트를 추출하라.

## 🔍 인사이트 분석 결과

### 1. P.E.S.T 분석
- **Political (정치적 영향)**: 
- **Economic (경제적 영향)**: 
- **Social (사회적 영향)**: 
- **Technological (기술적 영향)**: 

### 2. 수혜자/피해자 분석
| 구분 | 대상 집단 | 예상 영향 | 갈등 요소 |
|------|----------|----------|----------|
| 수혜자 | | | |
| 피해자 | | | |

### 3. 해외 벤치마킹
- **유사 해외 사례 1**: (국가, 정책명, 내용, 성과)
- **유사 해외 사례 2**: (국가, 정책명, 내용, 성과)
- **한국 상황에의 시사점**: 

### 4. 핵심 인사이트 요약
- 인사이트 1:
- 인사이트 2:
- 인사이트 3:

각 분석 항목에 대해 반드시 출처를 [출처](URL) 형식으로 명시해라.`

  const systemInstr = getSystemInstruction(sites)
  const result = await callGemini(key, systemInstr, prompt, true)

  if (result.error) return c.json({ error: result.error }, 500)

  return c.json({
    step: 3,
    title: '인사이트 추출',
    content: result.text,
    groundingMetadata: result.groundingMetadata,
  })
})

// ── API: 4단계 - 리포트 초안 작성 ──
app.post('/api/step4-draft', async (c) => {
  const { apiKey, keyword, trustedSites, step1Content, step2Content, step3Content } = await c.req.json()
  const key = apiKey || c.env?.GEMINI_API_KEY
  if (!key) return c.json({ error: 'API 키가 필요합니다.' }, 400)

  const sites = trustedSites || DEFAULT_TRUSTED_SITES.map(s => s.domain)

  const prompt = `정책 키워드: "${keyword}"

[1단계 수집 결과]
${step1Content}

[2단계 검증 결과]
${step2Content}

[3단계 인사이트 분석]
${step3Content}

위의 모든 분석 자료를 종합하여 공공기관 표준 보고서 양식으로 최종 리포트 초안을 작성하라.

분량은 A4 약 10페이지 수준으로 상세하게 작성해라.
참고 문헌은 최소 3~5건 이상 포함해라.

## 📄 정책 분석 리포트

---

# [정책 키워드] 분석 보고서

**작성일**: ${new Date().toLocaleDateString('ko-KR')}
**분석 키워드**: ${keyword}

---

## 1. 개요 (배경 및 목적)
(정책 분석의 배경, 필요성, 목적을 상세히 기술)

## 2. 현황 및 문제점
(팩트체크 기반으로 현재 상황과 문제점을 데이터와 함께 기술)

### 2.1 국내 현황
### 2.2 주요 문제점
### 2.3 관련 통계 및 데이터

## 3. 국내외 사례 분석
(인사이트 기반 국내외 비교 분석)

### 3.1 국내 유사 사례
### 3.2 해외 벤치마킹 사례
### 3.3 시사점 도출

## 4. P.E.S.T 분석
### 4.1 정치적 영향
### 4.2 경제적 영향
### 4.3 사회적 영향
### 4.4 기술적 영향

## 5. 이해관계자 분석
### 5.1 수혜자 분석
### 5.2 피해자/갈등 요소 분석
### 5.3 사회적 합의 방안

## 6. 정책 제언 (최종 결론)
### 6.1 단기 과제 (1년 이내)
### 6.2 중기 과제 (1~3년)
### 6.3 장기 과제 (3년 이상)

## 7. 참고 문헌
(최소 3~5건 이상의 출처를 APA 스타일로 정리)

---

보고서는 격식 있는 문체(~함, ~임)로 작성하라.
모든 주장에는 반드시 출처를 명시해라.`

  const systemInstr = getSystemInstruction(sites)
  const result = await callGemini(key, systemInstr, prompt, true)

  if (result.error) return c.json({ error: result.error }, 500)

  return c.json({
    step: 4,
    title: '리포트 초안',
    content: result.text,
    groundingMetadata: result.groundingMetadata,
  })
})

// ── API: Get default trusted sites ──
app.get('/api/trusted-sites', (c) => {
  return c.json(DEFAULT_TRUSTED_SITES)
})

// ── API: Health check ──
app.get('/api/health', (c) => {
  return c.json({ status: 'ok', version: '1.0.0' })
})

// ── Serve main page ──
app.get('/', (c) => {
  return c.html(mainHTML())
})

// ── Main HTML ──
function mainHTML(): string {
  return `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Policy AI-Assistant | 정책 개발 자동화 시스템</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <link href="https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@6.5.1/css/all.min.css" rel="stylesheet">
  <script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/dompurify@3.0.6/dist/purify.min.js"></script>
  <script>
    tailwind.config = {
      theme: {
        extend: {
          colors: {
            primary: { 50:'#eff6ff',100:'#dbeafe',200:'#bfdbfe',300:'#93c5fd',400:'#60a5fa',500:'#3b82f6',600:'#2563eb',700:'#1d4ed8',800:'#1e40af',900:'#1e3a8a' },
            accent: { 50:'#f0fdf4',100:'#dcfce7',500:'#22c55e',600:'#16a34a' },
          }
        }
      }
    }
  </script>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Noto+Sans+KR:wght@300;400;500;600;700&display=swap');
    * { font-family: 'Noto Sans KR', sans-serif; }
    .prose h1 { font-size:1.5rem; font-weight:700; margin:1.5rem 0 0.75rem; color:#1e3a8a; border-bottom:2px solid #dbeafe; padding-bottom:0.5rem; }
    .prose h2 { font-size:1.25rem; font-weight:600; margin:1.25rem 0 0.5rem; color:#1e40af; }
    .prose h3 { font-size:1.1rem; font-weight:600; margin:1rem 0 0.5rem; color:#2563eb; }
    .prose p { margin:0.5rem 0; line-height:1.8; }
    .prose ul, .prose ol { margin:0.5rem 0 0.5rem 1.5rem; }
    .prose li { margin:0.25rem 0; line-height:1.7; }
    .prose table { width:100%; border-collapse:collapse; margin:1rem 0; font-size:0.9rem; }
    .prose th { background:#eff6ff; border:1px solid #bfdbfe; padding:0.5rem; text-align:left; font-weight:600; }
    .prose td { border:1px solid #dbeafe; padding:0.5rem; }
    .prose a { color:#2563eb; text-decoration:underline; }
    .prose strong { color:#1e40af; }
    .prose blockquote { border-left:4px solid #3b82f6; padding:0.5rem 1rem; margin:1rem 0; background:#f8fafc; }
    .prose hr { border:none; border-top:2px solid #e2e8f0; margin:1.5rem 0; }
    .step-active { background:linear-gradient(135deg,#2563eb,#3b82f6); color:white; box-shadow:0 4px 15px rgba(37,99,235,0.3); }
    .step-done { background:linear-gradient(135deg,#16a34a,#22c55e); color:white; }
    .step-pending { background:#f1f5f9; color:#94a3b8; }
    .step-current { animation: pulse-blue 2s infinite; }
    @keyframes pulse-blue { 0%,100%{box-shadow:0 0 0 0 rgba(59,130,246,0.4)} 50%{box-shadow:0 0 0 12px rgba(59,130,246,0)} }
    .sidebar-open { transform:translateX(0); }
    .sidebar-closed { transform:translateX(-100%); }
    @media(min-width:1024px) { .sidebar-closed { transform:translateX(0); } }
    .fade-in { animation: fadeIn 0.5s ease-in; }
    @keyframes fadeIn { from{opacity:0;transform:translateY(10px)} to{opacity:1;transform:translateY(0)} }
    .loading-dots::after { content:''; animation: dots 1.5s infinite; }
    @keyframes dots { 0%{content:''} 25%{content:'.'} 50%{content:'..'} 75%{content:'...'} }
    .report-editor { min-height: 400px; }
    .report-editor:focus { outline: 2px solid #3b82f6; outline-offset: -2px; }
    ::-webkit-scrollbar { width:6px; }
    ::-webkit-scrollbar-track { background:#f8fafc; }
    ::-webkit-scrollbar-thumb { background:#cbd5e1; border-radius:3px; }
    ::-webkit-scrollbar-thumb:hover { background:#94a3b8; }
  </style>
</head>
<body class="bg-gray-50 min-h-screen">

  <!-- Mobile sidebar overlay -->
  <div id="sidebarOverlay" class="fixed inset-0 bg-black/50 z-40 hidden lg:hidden" onclick="toggleSidebar()"></div>

  <div class="flex min-h-screen">
    <!-- ═══ SIDEBAR ═══ -->
    <aside id="sidebar" class="fixed lg:sticky top-0 left-0 z-50 lg:z-auto w-80 h-screen bg-white border-r border-gray-200 flex flex-col transition-transform duration-300 sidebar-closed lg:sidebar-open overflow-y-auto">
      <!-- Logo -->
      <div class="p-5 border-b border-gray-100 bg-gradient-to-r from-primary-700 to-primary-500">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 bg-white/20 rounded-xl flex items-center justify-center">
            <i class="fas fa-landmark text-white text-lg"></i>
          </div>
          <div>
            <h1 class="text-white font-bold text-lg leading-tight">Policy AI</h1>
            <p class="text-primary-100 text-xs">정책 개발 자동화 시스템</p>
          </div>
        </div>
      </div>

      <!-- API Key -->
      <div class="p-4 border-b border-gray-100">
        <label class="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2">
          <i class="fas fa-key text-primary-500"></i> Gemini API 키
        </label>
        <div class="mt-2 relative">
          <input id="apiKeyInput" type="password" placeholder="AI Studio API 키를 입력하세요"
            class="w-full px-3 py-2.5 border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-primary-500 focus:border-primary-500 pr-10"
            onchange="saveApiKey()">
          <button onclick="toggleApiKeyVisibility()" class="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
            <i id="apiKeyEye" class="fas fa-eye text-sm"></i>
          </button>
        </div>
        <div id="apiKeyStatus" class="mt-1.5 text-xs text-gray-400"></div>
      </div>

      <!-- Trusted Sites -->
      <div class="p-4 border-b border-gray-100 flex-1 overflow-y-auto">
        <label class="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2 mb-3">
          <i class="fas fa-shield-halved text-accent-500"></i> 신뢰 사이트 (화이트리스트)
        </label>
        <div id="trustedSitesList" class="space-y-1.5"></div>
        <div class="mt-3 flex gap-2">
          <input id="newSiteDomain" type="text" placeholder="도메인 (예: example.go.kr)" class="flex-1 px-2.5 py-1.5 border border-gray-200 rounded-lg text-xs focus:ring-2 focus:ring-primary-500">
          <button onclick="addTrustedSite()" class="px-3 py-1.5 bg-primary-500 text-white rounded-lg text-xs hover:bg-primary-600 transition"><i class="fas fa-plus"></i></button>
        </div>
      </div>

      <!-- Quick Templates -->
      <div class="p-4 border-b border-gray-100">
        <label class="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2 mb-3">
          <i class="fas fa-bolt text-yellow-500"></i> 퀵 템플릿
        </label>
        <div class="grid grid-cols-2 gap-1.5">
          <button onclick="applyTemplate('청년 고용 정책')" class="px-2.5 py-2 bg-blue-50 text-blue-700 rounded-lg text-xs hover:bg-blue-100 transition text-left">
            <i class="fas fa-user-graduate mr-1"></i>청년 고용
          </button>
          <button onclick="applyTemplate('부동산 규제 정책')" class="px-2.5 py-2 bg-green-50 text-green-700 rounded-lg text-xs hover:bg-green-100 transition text-left">
            <i class="fas fa-house mr-1"></i>부동산
          </button>
          <button onclick="applyTemplate('저출산 대응 정책')" class="px-2.5 py-2 bg-pink-50 text-pink-700 rounded-lg text-xs hover:bg-pink-100 transition text-left">
            <i class="fas fa-baby mr-1"></i>저출산
          </button>
          <button onclick="applyTemplate('디지털 전환 정책')" class="px-2.5 py-2 bg-purple-50 text-purple-700 rounded-lg text-xs hover:bg-purple-100 transition text-left">
            <i class="fas fa-microchip mr-1"></i>디지털
          </button>
          <button onclick="applyTemplate('탄소 중립 에너지 정책')" class="px-2.5 py-2 bg-emerald-50 text-emerald-700 rounded-lg text-xs hover:bg-emerald-100 transition text-left">
            <i class="fas fa-leaf mr-1"></i>탄소중립
          </button>
          <button onclick="applyTemplate('교육 혁신 정책')" class="px-2.5 py-2 bg-orange-50 text-orange-700 rounded-lg text-xs hover:bg-orange-100 transition text-left">
            <i class="fas fa-graduation-cap mr-1"></i>교육
          </button>
        </div>
      </div>

      <!-- History -->
      <div class="p-4">
        <label class="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2 mb-3">
          <i class="fas fa-clock-rotate-left text-gray-400"></i> 분석 히스토리
        </label>
        <div id="historyList" class="space-y-1.5 max-h-48 overflow-y-auto"></div>
      </div>
    </aside>

    <!-- ═══ MAIN CONTENT ═══ -->
    <main class="flex-1 flex flex-col min-w-0">
      <!-- Top Bar -->
      <header class="bg-white border-b border-gray-200 px-4 lg:px-6 py-3 flex items-center justify-between sticky top-0 z-30">
        <div class="flex items-center gap-3">
          <button onclick="toggleSidebar()" class="lg:hidden p-2 hover:bg-gray-100 rounded-lg">
            <i class="fas fa-bars text-gray-600"></i>
          </button>
          <h2 class="text-lg font-bold text-gray-800 hidden sm:block">정책 분석 워크스페이스</h2>
        </div>
        <div class="flex items-center gap-2">
          <span id="analysisCount" class="text-xs text-gray-400 bg-gray-100 px-2.5 py-1 rounded-full">분석 0회</span>
        </div>
      </header>

      <div class="flex-1 overflow-y-auto p-4 lg:p-6 space-y-6">
        <!-- Search Input -->
        <div class="bg-white rounded-2xl shadow-sm border border-gray-200 p-5">
          <label class="text-sm font-semibold text-gray-700 flex items-center gap-2 mb-3">
            <i class="fas fa-search text-primary-500"></i> 분석할 정책 키워드 또는 질문
          </label>
          <div class="flex gap-3">
            <input id="keywordInput" type="text" placeholder="예: 2025년 청년 일자리 정책, 탄소중립 로드맵, 주거 안정 대책..."
              class="flex-1 px-4 py-3 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
              onkeydown="if(event.key==='Enter')startAnalysis()">
            <button id="startBtn" onclick="startAnalysis()"
              class="px-6 py-3 bg-gradient-to-r from-primary-600 to-primary-500 text-white font-semibold rounded-xl hover:from-primary-700 hover:to-primary-600 transition-all shadow-md hover:shadow-lg flex items-center gap-2 whitespace-nowrap">
              <i class="fas fa-rocket"></i>
              <span>분석 시작</span>
            </button>
          </div>
        </div>

        <!-- Step Progress -->
        <div class="bg-white rounded-2xl shadow-sm border border-gray-200 p-5">
          <div class="flex items-center justify-between mb-1">
            <span class="text-sm font-semibold text-gray-700">진행 상태</span>
            <span id="progressText" class="text-xs text-gray-400">대기 중</span>
          </div>
          <div class="w-full bg-gray-100 rounded-full h-2 mt-2 mb-4">
            <div id="progressBar" class="bg-gradient-to-r from-primary-500 to-primary-400 h-2 rounded-full transition-all duration-700" style="width:0%"></div>
          </div>
          <div class="grid grid-cols-4 gap-3">
            <div id="stepCard1" class="step-pending rounded-xl p-3 text-center transition-all duration-300 cursor-pointer" onclick="showStepResult(1)">
              <div class="text-2xl mb-1"><i class="fas fa-magnifying-glass"></i></div>
              <div class="text-xs font-semibold">1단계</div>
              <div class="text-[10px] mt-0.5 opacity-75">검색·수집</div>
            </div>
            <div id="stepCard2" class="step-pending rounded-xl p-3 text-center transition-all duration-300 cursor-pointer" onclick="showStepResult(2)">
              <div class="text-2xl mb-1"><i class="fas fa-clipboard-check"></i></div>
              <div class="text-xs font-semibold">2단계</div>
              <div class="text-[10px] mt-0.5 opacity-75">팩트체크</div>
            </div>
            <div id="stepCard3" class="step-pending rounded-xl p-3 text-center transition-all duration-300 cursor-pointer" onclick="showStepResult(3)">
              <div class="text-2xl mb-1"><i class="fas fa-lightbulb"></i></div>
              <div class="text-xs font-semibold">3단계</div>
              <div class="text-[10px] mt-0.5 opacity-75">인사이트</div>
            </div>
            <div id="stepCard4" class="step-pending rounded-xl p-3 text-center transition-all duration-300 cursor-pointer" onclick="showStepResult(4)">
              <div class="text-2xl mb-1"><i class="fas fa-file-lines"></i></div>
              <div class="text-xs font-semibold">4단계</div>
              <div class="text-[10px] mt-0.5 opacity-75">리포트</div>
            </div>
          </div>
        </div>

        <!-- Result Area -->
        <div id="resultArea" class="hidden">
          <!-- Step tabs -->
          <div class="bg-white rounded-t-2xl border border-b-0 border-gray-200 px-4 pt-3 flex gap-1 overflow-x-auto">
            <button onclick="showStepResult(1)" id="tabBtn1" class="px-4 py-2 text-sm font-medium rounded-t-lg text-gray-500 hover:text-primary-600 transition">1단계 수집</button>
            <button onclick="showStepResult(2)" id="tabBtn2" class="px-4 py-2 text-sm font-medium rounded-t-lg text-gray-500 hover:text-primary-600 transition">2단계 검증</button>
            <button onclick="showStepResult(3)" id="tabBtn3" class="px-4 py-2 text-sm font-medium rounded-t-lg text-gray-500 hover:text-primary-600 transition">3단계 인사이트</button>
            <button onclick="showStepResult(4)" id="tabBtn4" class="px-4 py-2 text-sm font-medium rounded-t-lg text-gray-500 hover:text-primary-600 transition">4단계 리포트</button>
          </div>

          <!-- Result content -->
          <div class="bg-white rounded-b-2xl rounded-tr-2xl shadow-sm border border-gray-200">
            <!-- Toolbar -->
            <div class="flex items-center justify-between px-5 py-3 border-b border-gray-100">
              <div class="flex items-center gap-2">
                <span id="resultStepTitle" class="text-sm font-semibold text-gray-700"></span>
                <span id="resultStepBadge" class="text-xs bg-primary-100 text-primary-700 px-2 py-0.5 rounded-full"></span>
              </div>
              <div class="flex items-center gap-2">
                <button id="editToggleBtn" onclick="toggleEditMode()" class="px-3 py-1.5 text-xs bg-gray-100 text-gray-600 rounded-lg hover:bg-gray-200 transition">
                  <i class="fas fa-pen-to-square mr-1"></i>편집
                </button>
                <button onclick="copyToClipboard()" class="px-3 py-1.5 text-xs bg-primary-50 text-primary-700 rounded-lg hover:bg-primary-100 transition">
                  <i class="fas fa-copy mr-1"></i>복사
                </button>
                <div class="relative">
                  <button onclick="toggleDownloadMenu()" class="px-3 py-1.5 text-xs bg-accent-50 text-accent-600 rounded-lg hover:bg-accent-100 transition">
                    <i class="fas fa-download mr-1"></i>다운로드 <i class="fas fa-caret-down ml-1"></i>
                  </button>
                  <div id="downloadMenu" class="hidden absolute right-0 top-full mt-1 bg-white border border-gray-200 rounded-lg shadow-lg z-10 w-44">
                    <button onclick="downloadAsMarkdown()" class="w-full px-4 py-2.5 text-left text-sm hover:bg-gray-50 flex items-center gap-2 rounded-t-lg">
                      <i class="fas fa-file-code text-gray-400"></i> Markdown (.md)
                    </button>
                    <button onclick="downloadAsDocx()" class="w-full px-4 py-2.5 text-left text-sm hover:bg-gray-50 flex items-center gap-2 rounded-b-lg">
                      <i class="fas fa-file-word text-blue-500"></i> Word (.docx)
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <!-- Rendered content / Editor -->
            <div id="resultRendered" class="p-5 prose max-w-none"></div>
            <textarea id="resultEditor" class="hidden w-full p-5 report-editor text-sm text-gray-700 font-mono resize-y border-none focus:ring-0" placeholder="리포트 내용을 편집하세요..."></textarea>
          </div>
        </div>

        <!-- Sources / Grounding -->
        <div id="sourcesArea" class="hidden bg-white rounded-2xl shadow-sm border border-gray-200 p-5">
          <h3 class="text-sm font-semibold text-gray-700 flex items-center gap-2 mb-3">
            <i class="fas fa-link text-primary-500"></i> 검색 출처 (Google Search Grounding)
          </h3>
          <div id="sourcesList" class="space-y-2"></div>
        </div>
      </div>
    </main>
  </div>

  <!-- Toast -->
  <div id="toast" class="fixed bottom-6 right-6 z-[100] hidden">
    <div class="bg-gray-900 text-white px-5 py-3 rounded-xl shadow-xl text-sm flex items-center gap-2">
      <i id="toastIcon" class="fas fa-check-circle text-green-400"></i>
      <span id="toastMsg"></span>
    </div>
  </div>

  <script>
    // ═══════════════════════════════════════════════
    // State
    // ═══════════════════════════════════════════════
    const state = {
      apiKey: localStorage.getItem('policyAI_apiKey') || '',
      trustedSites: JSON.parse(localStorage.getItem('policyAI_trustedSites') || 'null'),
      stepResults: {},     // { 1: {content, raw}, 2: {...}, ... }
      currentStep: 0,
      currentViewStep: 0,
      isAnalyzing: false,
      isEditMode: false,
      history: JSON.parse(localStorage.getItem('policyAI_history') || '[]'),
      analysisCount: parseInt(localStorage.getItem('policyAI_count') || '0'),
    }

    // ═══════════════════════════════════════════════
    // Init
    // ═══════════════════════════════════════════════
    async function init() {
      // Load API key
      if (state.apiKey) {
        document.getElementById('apiKeyInput').value = state.apiKey
        document.getElementById('apiKeyStatus').innerHTML = '<i class="fas fa-check-circle text-green-500"></i> 저장됨'
      }

      // Load trusted sites
      if (!state.trustedSites) {
        try {
          const res = await fetch('/api/trusted-sites')
          state.trustedSites = await res.json()
        } catch {
          state.trustedSites = [
            { id:'kdi', name:'한국개발연구원(KDI)', domain:'kdi.re.kr' },
            { id:'nars', name:'국회입법조사처', domain:'nars.go.kr' },
            { id:'assembly', name:'국회', domain:'assembly.go.kr' },
            { id:'moef', name:'기획재정부', domain:'moef.go.kr' },
            { id:'korea', name:'정책브리핑', domain:'korea.kr' },
            { id:'oecd', name:'OECD', domain:'oecd.org' },
            { id:'bok', name:'한국은행', domain:'bok.or.kr' },
            { id:'kostat', name:'통계청', domain:'kostat.go.kr' },
          ]
        }
      }
      renderTrustedSites()
      renderHistory()
      updateAnalysisCount()
    }

    // ═══════════════════════════════════════════════
    // Sidebar
    // ═══════════════════════════════════════════════
    function toggleSidebar() {
      const sb = document.getElementById('sidebar')
      const ov = document.getElementById('sidebarOverlay')
      sb.classList.toggle('sidebar-open')
      sb.classList.toggle('sidebar-closed')
      ov.classList.toggle('hidden')
    }

    // ═══════════════════════════════════════════════
    // API Key
    // ═══════════════════════════════════════════════
    function saveApiKey() {
      state.apiKey = document.getElementById('apiKeyInput').value.trim()
      localStorage.setItem('policyAI_apiKey', state.apiKey)
      document.getElementById('apiKeyStatus').innerHTML = state.apiKey 
        ? '<i class="fas fa-check-circle text-green-500"></i> 저장됨' 
        : '<i class="fas fa-exclamation-circle text-red-400"></i> 키를 입력하세요'
    }

    function toggleApiKeyVisibility() {
      const inp = document.getElementById('apiKeyInput')
      const eye = document.getElementById('apiKeyEye')
      if (inp.type === 'password') {
        inp.type = 'text'; eye.className = 'fas fa-eye-slash text-sm'
      } else {
        inp.type = 'password'; eye.className = 'fas fa-eye text-sm'
      }
    }

    // ═══════════════════════════════════════════════
    // Trusted Sites
    // ═══════════════════════════════════════════════
    function renderTrustedSites() {
      const list = document.getElementById('trustedSitesList')
      list.innerHTML = state.trustedSites.map((site, i) => \`
        <div class="flex items-center justify-between py-1.5 px-2.5 rounded-lg hover:bg-gray-50 group">
          <div class="flex items-center gap-2 min-w-0">
            <div class="w-5 h-5 rounded bg-primary-100 flex items-center justify-center flex-shrink-0">
              <i class="fas fa-globe text-primary-500 text-[10px]"></i>
            </div>
            <div class="min-w-0">
              <div class="text-xs font-medium text-gray-700 truncate">\${site.name || site.domain}</div>
              <div class="text-[10px] text-gray-400 truncate">\${site.domain}</div>
            </div>
          </div>
          <button onclick="removeTrustedSite(\${i})" class="text-gray-300 hover:text-red-400 opacity-0 group-hover:opacity-100 transition p-1">
            <i class="fas fa-xmark text-xs"></i>
          </button>
        </div>
      \`).join('')
      localStorage.setItem('policyAI_trustedSites', JSON.stringify(state.trustedSites))
    }

    function addTrustedSite() {
      const inp = document.getElementById('newSiteDomain')
      const domain = inp.value.trim()
      if (!domain) return
      state.trustedSites.push({ id: domain.replace(/\\./g,'_'), name: domain, domain })
      renderTrustedSites()
      inp.value = ''
    }

    function removeTrustedSite(idx) {
      state.trustedSites.splice(idx, 1)
      renderTrustedSites()
    }

    // ═══════════════════════════════════════════════
    // Quick Templates
    // ═══════════════════════════════════════════════
    function applyTemplate(keyword) {
      document.getElementById('keywordInput').value = keyword
      document.getElementById('keywordInput').focus()
    }

    // ═══════════════════════════════════════════════
    // History
    // ═══════════════════════════════════════════════
    function renderHistory() {
      const list = document.getElementById('historyList')
      if (state.history.length === 0) {
        list.innerHTML = '<p class="text-xs text-gray-400 text-center py-3">아직 분석 기록이 없습니다</p>'
        return
      }
      list.innerHTML = state.history.slice(-10).reverse().map((item, i) => \`
        <button onclick="loadHistory(\${state.history.length - 1 - i})" class="w-full text-left px-3 py-2 rounded-lg hover:bg-gray-50 transition group">
          <div class="text-xs font-medium text-gray-700 truncate">\${item.keyword}</div>
          <div class="text-[10px] text-gray-400 mt-0.5">\${item.date} · \${item.steps}단계 완료</div>
        </button>
      \`).join('')
    }

    function saveToHistory(keyword, steps) {
      state.history.push({
        keyword,
        steps,
        date: new Date().toLocaleDateString('ko-KR'),
        results: { ...state.stepResults }
      })
      if (state.history.length > 20) state.history = state.history.slice(-20)
      localStorage.setItem('policyAI_history', JSON.stringify(state.history))
      renderHistory()
    }

    function loadHistory(idx) {
      const item = state.history[idx]
      if (!item) return
      document.getElementById('keywordInput').value = item.keyword
      state.stepResults = { ...item.results }
      state.currentStep = item.steps

      document.getElementById('resultArea').classList.remove('hidden')
      for (let s = 1; s <= 4; s++) {
        const card = document.getElementById('stepCard' + s)
        card.className = s <= item.steps 
          ? 'step-done rounded-xl p-3 text-center transition-all duration-300 cursor-pointer' 
          : 'step-pending rounded-xl p-3 text-center transition-all duration-300 cursor-pointer'
      }
      updateProgress(item.steps * 25)
      showStepResult(item.steps)
      showToast('히스토리에서 불러왔습니다', 'info')
    }

    function updateAnalysisCount() {
      document.getElementById('analysisCount').textContent = '분석 ' + state.analysisCount + '회'
    }

    // ═══════════════════════════════════════════════
    // Analysis Engine
    // ═══════════════════════════════════════════════
    async function startAnalysis() {
      const keyword = document.getElementById('keywordInput').value.trim()
      if (!keyword) { showToast('분석할 키워드를 입력하세요', 'error'); return }
      if (!state.apiKey) { showToast('사이드바에서 API 키를 먼저 입력하세요', 'error'); return }

      state.isAnalyzing = true
      state.stepResults = {}
      state.currentStep = 0

      // Reset UI
      document.getElementById('resultArea').classList.remove('hidden')
      document.getElementById('sourcesArea').classList.add('hidden')
      for (let s = 1; s <= 4; s++) {
        document.getElementById('stepCard' + s).className = 'step-pending rounded-xl p-3 text-center transition-all duration-300 cursor-pointer'
      }
      updateProgress(0)
      setButtonLoading(true)

      const trustedDomains = state.trustedSites.map(s => s.domain)

      try {
        // STEP 1
        setStepActive(1)
        const res1 = await fetchStep('/api/step1-collect', {
          apiKey: state.apiKey, keyword, trustedSites: trustedDomains
        })
        if (res1.error) throw new Error(res1.error)
        state.stepResults[1] = { content: res1.content, raw: res1.content, grounding: res1.groundingMetadata }
        setStepDone(1)
        showStepResult(1)
        updateProgress(25)

        // STEP 2
        setStepActive(2)
        const res2 = await fetchStep('/api/step2-verify', {
          apiKey: state.apiKey, keyword, trustedSites: trustedDomains, step1Content: res1.content
        })
        if (res2.error) throw new Error(res2.error)
        state.stepResults[2] = { content: res2.content, raw: res2.content, grounding: res2.groundingMetadata }
        setStepDone(2)
        showStepResult(2)
        updateProgress(50)

        // STEP 3
        setStepActive(3)
        const res3 = await fetchStep('/api/step3-insight', {
          apiKey: state.apiKey, keyword, trustedSites: trustedDomains, step1Content: res1.content, step2Content: res2.content
        })
        if (res3.error) throw new Error(res3.error)
        state.stepResults[3] = { content: res3.content, raw: res3.content, grounding: res3.groundingMetadata }
        setStepDone(3)
        showStepResult(3)
        updateProgress(75)

        // STEP 4
        setStepActive(4)
        const res4 = await fetchStep('/api/step4-draft', {
          apiKey: state.apiKey, keyword, trustedSites: trustedDomains, step1Content: res1.content, step2Content: res2.content, step3Content: res3.content
        })
        if (res4.error) throw new Error(res4.error)
        state.stepResults[4] = { content: res4.content, raw: res4.content, grounding: res4.groundingMetadata }
        setStepDone(4)
        showStepResult(4)
        updateProgress(100)

        state.currentStep = 4
        state.analysisCount++
        localStorage.setItem('policyAI_count', state.analysisCount.toString())
        updateAnalysisCount()
        saveToHistory(keyword, 4)
        showToast('전체 분석이 완료되었습니다!', 'success')

      } catch (err) {
        showToast(err.message || '분석 중 오류가 발생했습니다', 'error')
        document.getElementById('progressText').textContent = '오류 발생'
      } finally {
        state.isAnalyzing = false
        setButtonLoading(false)
      }
    }

    async function fetchStep(url, body) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
      return await res.json()
    }

    // ═══════════════════════════════════════════════
    // UI Helpers
    // ═══════════════════════════════════════════════
    function setStepActive(step) {
      const card = document.getElementById('stepCard' + step)
      card.className = 'step-active step-current rounded-xl p-3 text-center transition-all duration-300 cursor-pointer'
      const labels = ['', '검색·수집 중', '팩트체크 중', '인사이트 분석 중', '리포트 작성 중']
      document.getElementById('progressText').textContent = labels[step]

      // Show loading in result area
      const rendered = document.getElementById('resultRendered')
      rendered.innerHTML = \`
        <div class="flex flex-col items-center justify-center py-16 text-gray-400">
          <div class="relative w-16 h-16 mb-4">
            <div class="absolute inset-0 border-4 border-primary-100 rounded-full"></div>
            <div class="absolute inset-0 border-4 border-primary-500 border-t-transparent rounded-full animate-spin"></div>
          </div>
          <p class="text-sm font-medium">\${labels[step]}<span class="loading-dots"></span></p>
          <p class="text-xs mt-2 text-gray-300">Gemini AI가 분석하고 있습니다</p>
        </div>
      \`
    }

    function setStepDone(step) {
      const card = document.getElementById('stepCard' + step)
      card.className = 'step-done rounded-xl p-3 text-center transition-all duration-300 cursor-pointer'
    }

    function updateProgress(pct) {
      document.getElementById('progressBar').style.width = pct + '%'
      if (pct === 100) document.getElementById('progressText').textContent = '분석 완료!'
    }

    function setButtonLoading(loading) {
      const btn = document.getElementById('startBtn')
      if (loading) {
        btn.disabled = true
        btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i><span>분석 중...</span>'
        btn.classList.add('opacity-70', 'cursor-not-allowed')
      } else {
        btn.disabled = false
        btn.innerHTML = '<i class="fas fa-rocket"></i><span>분석 시작</span>'
        btn.classList.remove('opacity-70', 'cursor-not-allowed')
      }
    }

    function showStepResult(step) {
      const data = state.stepResults[step]
      if (!data) return

      state.currentViewStep = step

      // Update tabs
      for (let s = 1; s <= 4; s++) {
        const tab = document.getElementById('tabBtn' + s)
        tab.className = s === step
          ? 'px-4 py-2 text-sm font-medium rounded-t-lg bg-primary-50 text-primary-700 border border-b-0 border-primary-200'
          : 'px-4 py-2 text-sm font-medium rounded-t-lg text-gray-500 hover:text-primary-600 transition'
      }

      // Update title
      const titles = ['', '검색 및 수집', '팩트체크 및 검증', '인사이트 추출', '리포트 초안']
      document.getElementById('resultStepTitle').textContent = titles[step]
      document.getElementById('resultStepBadge').textContent = step + '단계'

      // Render markdown
      const rendered = document.getElementById('resultRendered')
      const editor = document.getElementById('resultEditor')

      if (state.isEditMode) {
        rendered.classList.add('hidden')
        editor.classList.remove('hidden')
        editor.value = data.content
      } else {
        rendered.classList.remove('hidden')
        editor.classList.add('hidden')
        rendered.innerHTML = DOMPurify.sanitize(marked.parse(data.content))
        rendered.classList.add('fade-in')
      }

      // Show grounding sources
      renderGroundingSources(data.grounding)
    }

    function renderGroundingSources(grounding) {
      const area = document.getElementById('sourcesArea')
      const list = document.getElementById('sourcesList')

      if (!grounding) {
        area.classList.add('hidden')
        return
      }

      const chunks = grounding.groundingChunks || []
      const supports = grounding.groundingSupports || []
      const searchEntries = grounding.searchEntryPoint?.renderedContent || ''

      if (chunks.length === 0 && !searchEntries) {
        area.classList.add('hidden')
        return
      }

      area.classList.remove('hidden')

      let html = ''
      const seen = new Set()
      chunks.forEach(chunk => {
        const web = chunk.web
        if (web && !seen.has(web.uri)) {
          seen.add(web.uri)
          html += \`
            <a href="\${web.uri}" target="_blank" rel="noopener" 
              class="flex items-start gap-3 p-3 rounded-lg hover:bg-gray-50 transition group">
              <div class="w-8 h-8 bg-primary-50 rounded-lg flex items-center justify-center flex-shrink-0 group-hover:bg-primary-100">
                <i class="fas fa-external-link-alt text-primary-500 text-xs"></i>
              </div>
              <div class="min-w-0">
                <div class="text-sm font-medium text-gray-700 truncate group-hover:text-primary-600">\${web.title || web.uri}</div>
                <div class="text-xs text-gray-400 truncate mt-0.5">\${web.uri}</div>
              </div>
            </a>
          \`
        }
      })

      list.innerHTML = html || '<p class="text-xs text-gray-400">출처 정보가 없습니다</p>'
    }

    // ═══════════════════════════════════════════════
    // Edit Mode
    // ═══════════════════════════════════════════════
    function toggleEditMode() {
      state.isEditMode = !state.isEditMode
      const btn = document.getElementById('editToggleBtn')
      const rendered = document.getElementById('resultRendered')
      const editor = document.getElementById('resultEditor')

      if (state.isEditMode) {
        btn.innerHTML = '<i class="fas fa-eye mr-1"></i>미리보기'
        btn.classList.add('bg-primary-100', 'text-primary-700')
        btn.classList.remove('bg-gray-100', 'text-gray-600')
        rendered.classList.add('hidden')
        editor.classList.remove('hidden')
        const data = state.stepResults[state.currentViewStep]
        if (data) editor.value = data.content
      } else {
        btn.innerHTML = '<i class="fas fa-pen-to-square mr-1"></i>편집'
        btn.classList.remove('bg-primary-100', 'text-primary-700')
        btn.classList.add('bg-gray-100', 'text-gray-600')
        // Save edits
        const data = state.stepResults[state.currentViewStep]
        if (data) {
          data.content = editor.value
        }
        rendered.classList.remove('hidden')
        editor.classList.add('hidden')
        if (data) rendered.innerHTML = DOMPurify.sanitize(marked.parse(data.content))
      }
    }

    // ═══════════════════════════════════════════════
    // Export Functions
    // ═══════════════════════════════════════════════
    function toggleDownloadMenu() {
      document.getElementById('downloadMenu').classList.toggle('hidden')
    }
    // Close download menu on click outside
    document.addEventListener('click', (e) => {
      const menu = document.getElementById('downloadMenu')
      if (!e.target.closest('#downloadMenu') && !e.target.closest('[onclick="toggleDownloadMenu()"]')) {
        menu.classList.add('hidden')
      }
    })

    function copyToClipboard() {
      const data = state.stepResults[state.currentViewStep]
      if (!data) return
      navigator.clipboard.writeText(data.content).then(() => {
        showToast('클립보드에 복사되었습니다', 'success')
      })
    }

    function downloadAsMarkdown() {
      const data = state.stepResults[state.currentViewStep]
      if (!data) return
      const blob = new Blob([data.content], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      const keyword = document.getElementById('keywordInput').value || 'report'
      a.download = \`정책분석_\${keyword}_\${state.currentViewStep}단계.md\`
      a.click()
      URL.revokeObjectURL(url)
      showToast('마크다운 파일을 다운로드합니다', 'success')
      document.getElementById('downloadMenu').classList.add('hidden')
    }

    async function downloadAsDocx() {
      const data = state.stepResults[state.currentViewStep]
      if (!data) return

      showToast('워드 파일을 생성 중입니다...', 'info')
      document.getElementById('downloadMenu').classList.add('hidden')

      try {
        // Convert markdown to simple text sections for DOCX
        const keyword = document.getElementById('keywordInput').value || 'report'
        const content = data.content

        // Simple DOCX generation using HTML-based approach
        const htmlContent = marked.parse(content)
        const docContent = \`
          <html xmlns:o="urn:schemas-microsoft-com:office:office" 
                xmlns:w="urn:schemas-microsoft-com:office:word" 
                xmlns="http://www.w3.org/TR/REC-html40">
          <head>
            <meta charset="utf-8">
            <style>
              body { font-family: '맑은 고딕', 'Malgun Gothic', sans-serif; font-size: 11pt; line-height: 1.8; color: #333; }
              h1 { font-size: 18pt; color: #1e3a8a; border-bottom: 2px solid #dbeafe; padding-bottom: 6pt; margin-top: 18pt; }
              h2 { font-size: 14pt; color: #1e40af; margin-top: 14pt; }
              h3 { font-size: 12pt; color: #2563eb; margin-top: 10pt; }
              table { border-collapse: collapse; width: 100%; margin: 10pt 0; }
              th { background: #eff6ff; border: 1px solid #bfdbfe; padding: 6pt; font-weight: bold; }
              td { border: 1px solid #dbeafe; padding: 6pt; }
              a { color: #2563eb; }
              blockquote { border-left: 3pt solid #3b82f6; padding-left: 10pt; margin: 10pt 0; background: #f8fafc; }
            </style>
          </head>
          <body>\${htmlContent}</body>
          </html>
        \`

        const blob = new Blob([docContent], { type: 'application/msword' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = \`정책분석_\${keyword}_\${state.currentViewStep}단계.doc\`
        a.click()
        URL.revokeObjectURL(url)
        showToast('워드 파일을 다운로드합니다', 'success')
      } catch (err) {
        showToast('워드 파일 생성 중 오류: ' + err.message, 'error')
      }
    }

    // ═══════════════════════════════════════════════
    // Toast
    // ═══════════════════════════════════════════════
    function showToast(msg, type = 'success') {
      const toast = document.getElementById('toast')
      const icon = document.getElementById('toastIcon')
      const msgEl = document.getElementById('toastMsg')
      msgEl.textContent = msg
      const icons = { success:'fa-check-circle text-green-400', error:'fa-times-circle text-red-400', info:'fa-info-circle text-blue-400' }
      icon.className = 'fas ' + (icons[type] || icons.info)
      toast.classList.remove('hidden')
      clearTimeout(window._toastTimer)
      window._toastTimer = setTimeout(() => toast.classList.add('hidden'), 3000)
    }

    // ═══════════════════════════════════════════════
    // Bootstrap
    // ═══════════════════════════════════════════════
    init()
  </script>
</body>
</html>`
}

export default app
