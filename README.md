# Policy AI-Assistant (정책 개발 자동화 시스템)

## 프로젝트 개요
- **이름**: Policy AI-Assistant
- **목표**: 정책 자료의 수집, 검증, 분석, 초안 작성을 AI가 4단계로 자동화하여 정책 개발 업무 생산성을 5배 향상
- **핵심 엔진**: Google Gemini 2.5 Flash + Google Search Grounding
- **기술 스택**: Hono + TypeScript + Tailwind CSS + Cloudflare Pages

## 주요 기능

### 4단계 순차 분석 프로세스
| 단계 | 기능 | 설명 |
|------|------|------|
| 1단계 | 검색 및 수집 | 신뢰 사이트 기반 최신 정책 자료 자동 검색 |
| 2단계 | 팩트체크 | 교차 검증, 출처 태깅, 신뢰 등급(A/B/C) 부여 |
| 3단계 | 인사이트 | P.E.S.T 분석, 수혜자/피해자 분석, 해외 벤치마킹 |
| 4단계 | 리포트 초안 | 공공기관 표준 보고서 양식으로 A4 10페이지 수준 작성 |

### 부가 기능
- **신뢰 사이트 화이트리스트**: 기본 8개 사이트 + 사용자 추가/삭제
- **퀵 템플릿**: 청년 고용, 부동산, 저출산, 디지털, 탄소중립, 교육
- **분석 히스토리**: localStorage 기반 이전 분석 결과 저장/불러오기
- **인라인 에디터**: 생성된 리포트를 마크다운으로 직접 편집
- **다운로드**: Markdown(.md), Word(.doc) 복수 형식 지원
- **클립보드 복사**: 원클릭 복사

## URL 및 엔드포인트

### 페이지
| 경로 | 설명 |
|------|------|
| `/` | 메인 대시보드 (분석 워크스페이스) |

### API 엔드포인트
| 메서드 | 경로 | 설명 |
|--------|------|------|
| GET | `/api/health` | 서버 상태 확인 |
| GET | `/api/trusted-sites` | 기본 신뢰 사이트 목록 조회 |
| POST | `/api/step1-collect` | 1단계: 검색 및 수집 |
| POST | `/api/step2-verify` | 2단계: 팩트체크 및 검증 |
| POST | `/api/step3-insight` | 3단계: 인사이트 추출 |
| POST | `/api/step4-draft` | 4단계: 리포트 초안 작성 |

### API 요청 공통 파라미터
```json
{
  "apiKey": "Gemini API 키",
  "keyword": "분석할 정책 키워드",
  "trustedSites": ["kdi.re.kr", "nars.go.kr", ...],
  "step1Content": "(2단계부터) 이전 단계 결과",
  "step2Content": "(3단계부터) 이전 단계 결과",
  "step3Content": "(4단계에서) 이전 단계 결과"
}
```

## 기본 신뢰 사이트 (8개)
| 기관 | 도메인 |
|------|--------|
| 한국개발연구원(KDI) | kdi.re.kr |
| 국회입법조사처 | nars.go.kr |
| 국회 | assembly.go.kr |
| 기획재정부 | moef.go.kr |
| 정책브리핑 | korea.kr |
| OECD | oecd.org |
| 한국은행 | bok.or.kr |
| 통계청 | kostat.go.kr |

## 사용 방법
1. 사이드바에서 **Google Gemini API 키**를 입력합니다
2. 분석할 **정책 키워드**를 입력하거나 **퀵 템플릿**을 선택합니다
3. **분석 시작** 버튼을 클릭합니다
4. 4단계가 순차적으로 진행되며, 각 단계 결과를 탭으로 확인할 수 있습니다
5. 최종 리포트를 **편집**, **복사**, **다운로드**(MD/Word) 할 수 있습니다

## 데이터 아키텍처
- **저장소**: 브라우저 localStorage (별도 데이터베이스 없음)
- **데이터 흐름**: 사용자 입력 → Gemini API (서버측) → Google Search Grounding → 단계별 결과 → 브라우저 렌더링
- **보안**: API 키는 사이드바에서 입력, localStorage에 저장 (서버에 저장하지 않음)

## 배포
- **플랫폼**: Cloudflare Pages
- **프로젝트명**: policy-ai-assistant
- **기술 스택**: Hono v4 + Vite + TypeScript + Tailwind CSS (CDN)
- **상태**: 개발 완료, Cloudflare API 키 설정 후 배포 가능

### 로컬 개발
```bash
npm run build
npm run dev:sandbox
```

### Cloudflare 배포
```bash
npm run build
npx wrangler pages deploy dist --project-name policy-ai-assistant
```

## 리포트 출력 사양
- **분량**: A4 약 10페이지
- **참고문헌**: 3~5건 이상
- **문체**: 공공기관 격식체 (~함, ~임)
- **양식**: 개요 → 현황/문제점 → 국내외 사례 → P.E.S.T → 이해관계자 → 정책 제언 → 참고문헌
