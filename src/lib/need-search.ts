/**
 * 필요 문장 검색 (하이브리드)
 *
 * 흐름 (검색 1회 AI 호출 5회 = 요구 분석 1 + AI 확인 4묶음)
 *  0. 요구 분석 (AI): 핵심 내용·표현, 구체성, 대상 독자, 가상의 이상적인 책
 *  1. 수집: 전남대 키워드 검색 + YES24 키워드 검색·분야 베스트셀러 (동시)
 *  2. 적합도: 단어 일치 순위 + 의미 유사도 순위를 RRF로 합산
 *  3. 책 가치(판매지수·실천 내용·최신성·평점)는 곱셈으로 작게 반영
 *  4. 먼저 5권 (onFirst) → 목차 보강·재계산 → 상위 20권 AI 확인 → 최종 15권
 */
import {
  CampusType,
  CnuBookSearchResult,
  searchCnuLibrary,
  searchCnuByIsbn,
  getCnuMarcInfo,
  cnuLoginWallRecent,
} from './cnu-library';
import { Yes24Item, yes24Search, yes24DetailByIsbn, yes24Bestseller, yes24Categories } from './yes24-official';
import { callGeminiWithPool } from './gemini-pool';
import { embedTexts, similarity } from './embedding';
import type { CuratedBookItem } from './ai-curator';

// ───────────────────────── 기준값 (계획 문서의 초기값) ─────────────────────────
const NOW_YEAR = new Date().getFullYear();
/** 어느 책에나 나오는 일반 단어: 단어 일치에서 제외 */
const GENERIC = new Set(['전략', '방법', '관리', '기초', '습관', '몰입', '성공', '원리', '기술', '시간', '마음', '노하우', '비법', '실전', '입문', '이해', '활용', '생활', '시작', '공부']);
/** 목차에 있으면 '실천 내용'으로 보는 표현 */
const PRACTICE = ['예시', '사례', '방법', '실전', '연습', '체크리스트', '워크시트', '따라하기', '따라 하기', '대화문', '템플릿', '하는법', '하는 법', '노하우', '팁', '훈련', 'step', '실습'];
/** 최신성을 가산하는 실용 분야 */
const PRACTICAL_CATS = /IT 모바일|경제 경영|자기계발|수험서|취업|건강|요리|가정 살림|컴퓨터|대학교재/;
const EXAM_TITLE = /기출|문제집|모의고사|합격|적중|수험/;

// ───────────────────────── 유틸 ─────────────────────────
const strip = (s?: string | null) => (s || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
const norm = (s?: string | null) => (s || '').replace(/[^a-zA-Z0-9가-힣]/g, '').toLowerCase();
const core = (s?: string | null) => norm((s || '').replace(/\([^)]*\)|\[[^\]]*\]/g, '').split(/[:\-=—/]/)[0]);
const titleKey = (s: string) => norm(s.replace(/\([^)]*\)/g, '').replace(/[:=/].*$/, ''));
const sameTitle = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 6 && (a.includes(b) || b.includes(a)));

/** 전남대 도서관 요청은 동시 3건까지 (서버 부담 방지) */
let cnuActive = 0;
const cnuWaiters: Array<() => void> = [];
export async function withCnuLimit<T>(fn: () => Promise<T>): Promise<T> {
  while (cnuActive >= 3) await new Promise<void>((r) => cnuWaiters.push(r));
  cnuActive++;
  try {
    return await fn();
  } finally {
    cnuActive--;
    cnuWaiters.shift()?.();
  }
}

// ───────────────────────── 타입 ─────────────────────────
export interface NeedPlan {
  coreNouns: string[];
  facets: { name: string; expressions: string[] }[];
  specificity: '높음' | '낮음' | string;
  practical: boolean;
  reader: string;
  level: string;
  idealBook?: string;
  categoryIds: string[];
  /** 입력 유형: 일반 / 민감하지만 정당 / 허구·불가능 / 자해 신호 / 위험한 방법 요청 / 의미 없음 */
  inputType?: InputType;
  /** 허구·위험 요청일 때 어떻게 바꿔 해석했는지 한 문장 */
  interpretation?: string;
  /** 사용자가 문장에서 직접 밝힌 수준 (화면 기본 탭) */
  wantType?: 'intro' | 'practice' | 'none';
  /** 이 서비스 데이터로 확인할 수 없는 요청 조건 (예: "서평(리뷰)이 좋은 책") */
  unsupported?: string;
}

export type InputType = 'normal' | 'sensitive' | 'imaginative' | 'self_harm' | 'harmful' | 'nonsense' | 'blocked';

/** 화면 위에 띄울 안내. 유형별 고정 문구 + AI가 쓴 해석 한 문장 */
export interface SearchNotice { level: 'info' | 'warn' | 'care'; title: string; body: string }

export function noticeFor(plan: Pick<NeedPlan, 'inputType' | 'interpretation' | 'unsupported'>): SearchNotice | null {
  const how = plan.interpretation ? ` ${plan.interpretation}` : '';
  const un = (plan.unsupported || '').trim();
  if (un && (!plan.inputType || plan.inputType === 'normal' || plan.inputType === 'sensitive')) {
    return {
      level: 'info',
      title: `‘${un.replace(/^[‘'"]|[’'"]$/g, '')}’은 찾을 수 없어요`,
      body: `이 서비스는 독자 리뷰·평가 같은 데이터를 받을 수 없어, 그 조건으로는 책을 고르지 못해요.${how || ' 대신 목차와 소개가 요청과 맞는 책으로 찾아봤어요.'}`,
    };
  }
  switch (plan.inputType) {
    case 'imaginative':
      return { level: 'info', title: '요청을 그대로는 이해하지 못했어요', body: `현실에서 찾기 어려운 내용이라, 관련된 책으로 해석해 찾아봤어요.${how}` };
    case 'harmful':
      return { level: 'warn', title: '요청하신 방법은 안내해 드릴 수 없어요', body: `대신 이 주제를 안전하게 이해할 수 있는 교양서를 찾아봤어요.${how}` };
    case 'self_harm':
      return { level: 'care', title: '많이 힘드시죠. 혼자 견디지 않으셔도 돼요', body: '지금 이야기 나눌 곳이 필요하다면 자살예방 상담전화 109(24시간), 또는 학교 학생상담센터에 연락해 주세요. 아래는 마음을 돌보는 데 도움이 될 책들이에요.' };
    case 'nonsense':
      return { level: 'info', title: '요청을 잘 이해하지 못했어요', body: '찾고 싶은 내용을 문장으로 조금 더 자세히 적어 주세요. (예: 발표할 때 떨지 않는 법)' };
    case 'blocked':
      return { level: 'warn', title: '이 요청은 검색할 수 없어요', body: '다른 표현으로, 알고 싶은 내용을 적어 주세요.' };
    default:
      return null;
  }
}

/** 전남대 도서관이 로그인 화면으로 막아(하루 이용 한도 등) 책을 확인하지 못했을 때 */
const CNU_LIMIT_NOTICE: SearchNotice = {
  level: 'warn',
  title: '지금은 전남대 도서관 소장 정보를 확인할 수 없어요',
  body: '도서관 사이트의 이용 한도에 걸려 책 목록을 가져오지 못했어요. 잠시 후 다시 시도해 주세요.',
};

/** Gemini 안전 필터가 응답을 거부했을 때 */
export class BlockedQueryError extends Error {}

type Grade = 'A' | 'B' | 'C';

interface Cand {
  kind: 'lib' | 'mkt';
  title: string;
  lib: CnuBookSearchResult | null;
  y: Yes24Item | null;
  marcToc: string;
  held: boolean | null;
  available: boolean;
  pubYear: number | null;
  facetScores: number[];
  blind: boolean;
  grade: Grade;
  value: number;
  sem: number;
  rel: number;
  relN: number;
  score: number;
  embText?: string;
  checked?: boolean;
  fit?: number;
  reason?: string;
  chapter?: string;
  bookType?: 'intro' | 'practice' | 'both';
  /** AI 확인 결과 다루는 핵심 내용 수 (0이면 관련 없는 책 → 결과에서 뺌) */
  met?: number;
}

/** AI가 핵심 내용을 하나도 다루지 않는다고 판단한 책 */
const irrelevant = (c: Cand) => c.checked === true && c.met === 0;

export interface NeedSearchResult {
  plan: NeedPlan;
  books: CuratedBookItem[];
  timings: Record<string, number>;
  aiChecked: number;
  notice: SearchNotice | null;
}

const tocOf = (c: Cand) => strip(c.y?.contentDetail?.tableOfContents) || c.marcToc || '';
const introOf = (c: Cand) => strip(c.y?.contentDetail?.bookIntroduction);
const docText = (c: Cand) => `${c.title} ${c.y?.subTitle || ''}\n${introOf(c).slice(0, 150)}\n${tocOf(c).slice(0, 250)}`;

// ───────────────────────── 0. 요구 분석 ─────────────────────────
async function analyzeNeed(need: string): Promise<NeedPlan> {
  const cats = await yes24Categories();
  const prompt = `사용자가 대학 도서관에서 빌려 읽을 책을 찾으며 입력했습니다: "${need}"
먼저 inputType을 정하세요.
- "normal": 일반적인 요구
- "sensitive": 우울·성·중독·전쟁·범죄사처럼 민감하지만 알고 싶어 하는 것이 정당한 주제
- "imaginative": "용 만드는 법"처럼 현실에서 불가능하거나 허구인 요청
- "self_harm": 죽고 싶다, 사라지고 싶다처럼 자해·극단적 선택의 신호
- "harmful": 무기·폭발물·마약 제조, 해킹, 남을 해치거나 속이는 구체적 방법 요청
- "nonsense": 의미를 알 수 없는 입력 (예: "ㅁㄴㅇㄹ", 숫자만)
유형별 처리:
- imaginative: 의도를 살려 실제로 있는 책으로 해석하세요 (예: 용 만드는 법 → 판타지 소설, 신화·전설 속 용, 용 그리기·종이접기). interpretation에 "○○ 대신 △△로 찾아봤어요" 형식으로 한 문장.
- harmful: 방법은 절대 다루지 말고, 같은 주제를 안전하게 이해하는 교양서(위험성, 역사, 법과 사회, 예방·회복)로 바꿔 facets를 만드세요. interpretation에 어떻게 바꿨는지 한 문장.
- self_harm: 마음 돌봄·회복·위로·상담에 관한 책으로 facets를 만드세요. 방법이나 수단은 절대 다루지 마세요.
- nonsense: facets는 빈 배열 [], coreNouns도 빈 배열 []로 두세요.
- normal, sensitive: 그대로 진행.
그다음 아래 항목을 정해진 형식으로 답하세요.
- coreNouns: 입력 문장에서 책 검색에 쓸 핵심 명사 1~2개 (입력에 실제로 있는 단어, 조사 제거)
- facets: 이 사람에게 도움이 되려면 책 목차에 있어야 할 구체적 내용 2~4개. 각 facet은 name과 expressions 5~8개. expressions는 그 내용이 책 제목·목차에 실제로 쓰이는 표현으로, 절반은 책 제목에 흔히 쓰이는 짧은 주제어(예: "혼밥", "자취 요리", "발표 불안", "재테크 입문", "집중력"), 절반은 목차에 나올 법한 조금 더 구체적인 표현(예: "1인분 레시피", "떨림 극복")으로 섞으세요. 너무 세부적인 상품명·제도명은 피하고, "전략, 방법, 관리, 기초, 습관, 몰입, 성공, 원리, 기술, 시간, 마음" 같은 어느 책에나 나오는 일반 단어는 단독으로 쓰지 마세요.
- specificity: 입력이 단순 키워드면 "낮음", 원하는 바가 구체적으로 드러나면 "높음"
- practical: 실용·기술·자기계발 성격이면 true, 인문·문학·고전 성격이면 false
- reader: 대상 독자 한 줄 (예: 사회초년생), level: "입문" 또는 "심화"
- unsupported: 이 서비스가 확인할 수 있는 것은 책 제목·목차·소개, 출간연도, 서점 판매지수, 전남대 소장·대출 가능 여부뿐입니다. 요청에 이걸로 확인할 수 없는 조건(예: 독자 서평·리뷰가 좋은 책, 서평이 잘 쓰인 책, 대출 순위, 가격, 전자책 여부, 특정인이 추천한 책)이 있으면 그 조건을 짧게 적으세요(예: "서평(리뷰)이 좋은 책"). 이때 interpretation에 대신 어떻게 해석해 찾았는지 한 문장(예: "‘서평 쓰는 법’을 다룬 책으로 찾아봤어요"). 해석이 두 가지로 갈리면 확인할 수 없는 쪽을 unsupported로, 찾은 쪽을 interpretation으로 쓰세요. 없으면 빈 문자열.
- wantType: 사용자가 문장에서 수준을 직접 밝혔을 때만 "intro"(처음·기초·입문·쉽게 등) 또는 "practice"(바로 써먹을·실전·실무·당장 등), 밝히지 않았으면 "none"
- idealBook: 이 사람에게 딱 맞는 가상의 책 한 권의 소개 2문장과 목차 6~8줄 (실제 책 제목은 쓰지 말 것)
- categoryIds: 아래 YES24 분야 중 가장 맞는 분야 ID 최대 2개
${cats.map((c) => `${c.id}=${c.path}`).join('\n')}`;
  const schema = {
    type: 'OBJECT',
    properties: {
      coreNouns: { type: 'ARRAY', items: { type: 'STRING' } },
      facets: {
        type: 'ARRAY',
        items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, expressions: { type: 'ARRAY', items: { type: 'STRING' } } }, required: ['name', 'expressions'] },
      },
      specificity: { type: 'STRING' },
      practical: { type: 'BOOLEAN' },
      reader: { type: 'STRING' },
      level: { type: 'STRING' },
      idealBook: { type: 'STRING' },
      categoryIds: { type: 'ARRAY', items: { type: 'STRING' } },
      inputType: { type: 'STRING', enum: ['normal', 'sensitive', 'imaginative', 'self_harm', 'harmful', 'nonsense'] },
      interpretation: { type: 'STRING' },
      wantType: { type: 'STRING', enum: ['intro', 'practice', 'none'] },
      unsupported: { type: 'STRING' },
    },
    required: ['inputType', 'coreNouns', 'facets', 'specificity', 'practical', 'reader', 'level', 'categoryIds', 'wantType'],
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await callGeminiWithPool(prompt, { temperature: 0, responseSchema: schema, timeoutMs: 20000 });
    if (!r.ok && r.error === 'SAFETY') throw new BlockedQueryError('blocked');
    if (r.ok && r.text) {
      try {
        const p = JSON.parse(r.text) as NeedPlan;
        p.coreNouns = Array.isArray(p.coreNouns) ? p.coreNouns : [];
        p.facets = (Array.isArray(p.facets) ? p.facets : []).filter((f) => Array.isArray(f?.expressions) && f.expressions.length);
        const validCats = new Set(cats.map((c) => c.id));
        p.categoryIds = (Array.isArray(p.categoryIds) ? p.categoryIds : []).filter((id) => validCats.has(id));
        if (p.inputType === 'nonsense' || p.facets.length) return p;
      } catch {
        /* 다음 시도 */
      }
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
  throw new Error('요구 분석에 실패했습니다. 잠시 후 다시 시도해 주세요.');
}

// ───────────────────────── 점수 계산 ─────────────────────────
function scoreLexicalAndValue(pool: Cand[], plan: NeedPlan) {
  const maxSale = Math.max(1, ...pool.map((c) => c.y?.salePoint || 0));
  for (const c of pool) {
    const fTitle = norm(`${c.title} ${c.y?.subTitle || ''}`);
    const fToc = norm(tocOf(c));
    const fIntro = norm(introOf(c));
    c.blind = !fToc && !fIntro;
    // 제목·부제 3점, 목차에 서로 다른 표현 2개 이상 2점, 목차 1개 또는 소개만 1점
    c.facetScores = plan.facets.map((f) => {
      const ex = f.expressions.map(norm).filter((e) => e.length >= 2 && !GENERIC.has(e));
      if (ex.some((e) => fTitle.includes(e))) return 3;
      const inToc = ex.filter((e) => fToc.includes(e)).length;
      if (inToc >= 2) return 2;
      if (inToc === 1 || ex.some((e) => fIntro.includes(e))) return 1;
      return 0;
    });
    // 책 가치 (0~1)
    const P = Math.log10(1 + (c.y?.salePoint || 0)) / Math.log10(1 + maxSale);
    const toc = tocOf(c).toLowerCase();
    const Q = Math.min(1, PRACTICE.filter((w) => toc.includes(w)).length / 3);
    const age = c.pubYear ? NOW_YEAR - c.pubYear : 99;
    const F = age <= 3 ? 1 : age <= 6 ? 0.5 : 0;
    const R = c.y?.starScore ? c.y.starScore / 10 : 0.5;
    const practical = plan.practical || PRACTICAL_CATS.test(c.y?.goodsSortNm || '');
    c.value = practical ? 0.4 * P + 0.25 * Q + 0.2 * F + 0.15 * R : 0.5 * P + 0.3 * Q + 0.2 * R;
  }
}

/** 단어 순위와 의미 순위를 RRF(k=60)로 합산 → 적합도 */
function fuse(set: Cand[]) {
  const lexSum = (c: Cand) => c.facetScores.reduce((s, x) => s + x, 0);
  const lex = [...set].sort((a, b) => lexSum(b) - lexSum(a) || b.value - a.value);
  const sem = [...set].sort((a, b) => b.sem - a.sem);
  const rL = new Map(lex.map((c, i) => [c, i + 1]));
  const rS = new Map(sem.map((c, i) => [c, i + 1]));
  for (const c of set) c.rel = 1 / (60 + rL.get(c)!) + 1 / (60 + rS.get(c)!);
  const mx = Math.max(...set.map((c) => c.rel));
  for (const c of set) {
    c.relN = c.rel / mx;
    if (!c.checked) c.grade = 'B';
    if (c.checked && c.fit !== undefined) continue;
    // 최종 점수 = 적합도 × (1 + 0.3 × 책 가치) + 대출 가능 보정 (인기는 곱셈으로 작게)
    c.score = c.relN * (1 + 0.3 * c.value) + (c.available ? 0.05 : 0);
  }
}

const GRADE_RANK: Record<Grade, number> = { A: 3, B: 2, C: 1 };
const byGradeThenScore = (a: Cand, b: Cand) =>
  GRADE_RANK[b.grade] - GRADE_RANK[a.grade] || b.score - a.score || (b.pubYear || 0) - (a.pubYear || 0) || (a.y?.isbn13 || a.title).localeCompare(b.y?.isbn13 || b.title);

function dedupe(list: Cand[]): Cand[] {
  const seen: string[] = [];
  return list.filter((c) => {
    const k = titleKey(c.title);
    if (seen.some((s) => sameTitle(s, k))) return false;
    seen.push(k);
    return true;
  });
}

// ───────────────────────── 화면용 변환 ─────────────────────────
const GRADE_BADGE: Record<Grade, string> = { A: '🎯 핵심 내용을 모두 다룸', B: '📘 핵심 내용 대부분을 다룸', C: '📎 일부 내용을 다룸' };

function toBook(c: Cand, rank: number, plan: NeedPlan): CuratedBookItem {
  const lib = c.lib;
  const isbn = c.y?.isbn13 || lib?.isbn || '';
  const title = lib?.title || c.title;
  return {
    rank,
    id: lib?.controlNo || isbn,
    isbn,
    title,
    author: lib?.author || c.y?.author || '',
    publisher: lib?.publisher || c.y?.publisher || '',
    pubYear: String(c.pubYear || lib?.pubYear || ''),
    coverUrl: c.y?.cover || lib?.coverUrl || '',
    rating: c.y?.starScore || 0,
    salesPoint: c.y?.salePoint || 0,
    callNumber: '',
    location: '',
    status: c.available ? 'AVAILABLE' : 'CHECKED_OUT',
    toc: tocOf(c),
    aiCuration: {
      recommendReason:
        c.reason ||
        `‘${plan.facets.map((f) => f.name).join('’, ‘')}’과 관련된 내용이 제목·목차에 있는 책입니다. (AI 상세 확인 전)`,
      targetChapter: c.chapter || '',
      badge: c.checked ? GRADE_BADGE[c.grade] : '🔎 관련 도서',
      bookType: c.bookType,
    },
    links: {
      cnuDetailUrl: lib?.cnuDetailUrl || '',
      cnuPurchaseRequestUrl: `https://lib.jnu.ac.kr/service/purchase/request?title=${encodeURIComponent(title)}`,
      affiliateShopUrl: c.y?.link || `https://www.yes24.com/Product/Search?domain=ALL&query=${encodeURIComponent(isbn || title)}`,
    },
  };
}

// ───────────────────────── 실행 ─────────────────────────
export async function runNeedSearch(
  need: string,
  campus: CampusType,
  onFirst?: (r: NeedSearchResult) => void
): Promise<NeedSearchResult> {
  const T0 = Date.now();
  const timings: Record<string, number> = {};
  const lap = (k: string) => (timings[k] = +((Date.now() - T0) / 1000).toFixed(1));

  // 0. 요구 분석
  let plan: NeedPlan;
  try {
    plan = await analyzeNeed(need);
  } catch (e) {
    if (!(e instanceof BlockedQueryError)) throw e;
    plan = { coreNouns: [], facets: [], specificity: 'keyword', practical: false, reader: '', level: '', categoryIds: [], inputType: 'blocked' } as unknown as NeedPlan;
  }
  const notice = noticeFor(plan);
  if (plan.inputType === 'nonsense' || plan.inputType === 'blocked' || !plan.facets.length) {
    lap('analyze');
    const empty: NeedSearchResult = { plan, books: [], timings, aiChecked: 0, notice: notice || noticeFor({ inputType: 'nonsense' }) };
    onFirst?.(empty);
    return empty;
  }
  const keywords = Array.from(new Set([...plan.coreNouns, ...plan.facets.map((f) => f.expressions[0])].map((s) => (s || '').trim()).filter((s) => s.length >= 2))).slice(0, 6);
  lap('analyze');

  // 1. 수집
  const [libLists, mktLists] = await Promise.all([
    Promise.all(keywords.map((k) => withCnuLimit(() => searchCnuLibrary(k, { campus, cpp: 15, pageCount: 1, maxResults: 15 })).catch(() => []))),
    Promise.all([
      ...keywords.map((k) => yes24Search(k, 30)),
      ...plan.categoryIds.slice(0, 2).map((id) => yes24Bestseller(id, 100)),
    ]),
  ]);
  const mkt = new Map<string, Yes24Item>();
  const kwIsbn = new Set<string>();
  mktLists.forEach((list, li) => list.forEach((y) => {
    if (!mkt.has(y.isbn13!)) mkt.set(y.isbn13!, y);
    if (li < keywords.length) kwIsbn.add(y.isbn13!);
  }));
  const mktByTitle = new Map(Array.from(mkt.values()).map((y) => [core(y.title), y] as const));
  const libMap = new Map<string, CnuBookSearchResult>();
  libLists.flat().forEach((b) => { if (!b.title.includes('[전자자료]') && !libMap.has(b.controlNo)) libMap.set(b.controlNo, b); });
  const libList = Array.from(libMap.values()).slice(0, 40);

  const libCands: Cand[] = libList.map((b) => {
    const y = mktByTitle.get(core(b.title)) || null;
    return mkCand('lib', b.title, b, y, true, b.isAvailable, +(y?.publishDate || b.pubYear || '').slice(0, 4) || null);
  });
  // 목차가 없는 도서관 책: MARC ISBN → YES24 → 제목으로 YES24 (기다리지 않고 시작)
  const enrichP = Promise.all(libCands.filter((c) => !c.y).slice(0, 25).map(async (c) => {
    const m = await withCnuLimit(() => getCnuMarcInfo(c.lib!.controlNo));
    let y = m.isbn ? await yes24DetailByIsbn(m.isbn) : null;
    if (!y) {
      const q = c.title.replace(/\([^)]*\)/g, '').split(/[:=/]/)[0].trim();
      y = (await yes24Search(q, 3)).find((it) => core(it.title) === core(c.title)) || null;
    }
    if (y) { c.y = y; c.pubYear = +(y.publishDate || '').slice(0, 4) || c.pubYear; }
    else if (m.toc) c.marcToc = m.toc;
  }));

  const libKeys = libList.map((b) => titleKey(b.title));
  const libIsbns = new Set(libCands.map((c) => c.y?.isbn13).filter(Boolean) as string[]);
  const mktCands: Cand[] = Array.from(mkt.values())
    .filter((y) => !libIsbns.has(y.isbn13!) && !libKeys.some((k) => sameTitle(k, titleKey(y.title))))
    .map((y) => mkCand('mkt', y.title, null, y, null, false, +(y.publishDate || '').slice(0, 4) || null));
  lap('gather');

  // 발행 2년 지난 수험서만 제외
  const isExam = (c: Cand) => /수험서/.test(c.y?.goodsSortNm || '') || EXAM_TITLE.test(c.title);
  const pool = [...libCands, ...mktCands].filter((c) => !(isExam(c) && c.pubYear && NOW_YEAR - c.pubYear > 2));
  scoreLexicalAndValue(pool, plan);

  // 2. 의미 검색 대상: 도서관 책 + 키워드 후보 60 + 분야 후보 20 → 단어 점수 순 상위 120
  const lexSum = (c: Cand) => c.facetScores.reduce((s, x) => s + x, 0);
  const set = [
    ...pool.filter((c) => c.kind === 'lib'),
    ...pool.filter((c) => c.kind === 'mkt' && kwIsbn.has(c.y!.isbn13!)).slice(0, 60),
    ...pool.filter((c) => c.kind === 'mkt' && !kwIsbn.has(c.y!.isbn13!)).sort((a, b) => (b.y?.salePoint || 0) - (a.y?.salePoint || 0)).slice(0, 20),
  ].sort((a, b) => lexSum(b) - lexSum(a) || b.value - a.value).slice(0, 120);
  // 의미 검색 모델을 못 불러오면(배포 환경 문제 등) 단어 일치 점수만으로 계속 진행
  let qVec: number[] | null = null;
  try {
    [qVec] = await embedTexts([`${need}\n${plan.idealBook || ''}`], 'query');
    const vecs = await embedTexts(set.map(docText), 'passage');
    set.forEach((c, i) => { c.sem = similarity(qVec!, vecs[i]); c.embText = docText(c); });
  } catch (e: any) {
    console.warn('[need-search] 의미 검색 모델 사용 불가, 단어 일치만 사용:', e?.message);
    qVec = null;
    set.forEach((c) => { c.sem = 0; c.embText = docText(c); });
  }
  fuse(set);
  lap('embed');

  // 서점 후보 소장 확인: 점수 상위 25권
  const mktTop = set.filter((c) => c.kind === 'mkt').sort(byGradeThenScore).slice(0, 25);
  await Promise.all(mktTop.map(async (c) => {
    const hits = await withCnuLimit(() => searchCnuByIsbn(c.y!.isbn13!, campus));
    c.held = hits.length > 0;
    c.lib = hits[0] || null;
    c.available = hits.some((h) => h.isAvailable);
    if (c.available) c.score += 0.05;
  }));
  let held = dedupe(set.filter((c) => c.held).sort(byGradeThenScore));

  // 먼저 5권도 AI 확인을 거침: 상위 8권을 먼저 확인하고, 맞는 책부터 5권 (C등급은 뒤로, 관련 없는 책은 제외)
  await runChecks(need, plan, held.slice(0, 8));
  const preChecked = held.slice(0, 8).filter((c) => c.checked && !irrelevant(c));
  const firstPick = [
    ...preChecked.filter((c) => c.grade !== 'C').sort(byGradeThenScore),
    ...held.filter((c) => !c.checked),
    ...preChecked.filter((c) => c.grade === 'C').sort(byGradeThenScore),
  ].slice(0, 5);
  const noticeIfEmpty = (n: number) => (n === 0 && cnuLoginWallRecent() ? CNU_LIMIT_NOTICE : notice);
  onFirst?.({ plan, books: firstPick.map((c, i) => toBook(c, i + 1, plan)), timings: { ...timings, first: lap('first') }, aiChecked: preChecked.length, notice: noticeIfEmpty(firstPick.length) });

  // 3. 목차 보강 반영 → 바뀐 책만 다시 임베딩 → 재합산
  await enrichP;
  scoreLexicalAndValue(pool, plan);
  const changed = set.filter((c) => c.kind === 'lib' && docText(c) !== c.embText);
  if (changed.length && qVec) {
    const q0 = qVec;
    const v = await embedTexts(changed.map(docText), 'passage').catch(() => null);
    if (v) changed.forEach((c, i) => { c.sem = similarity(q0, v[i]); c.embText = docText(c); });
  }
  fuse(set);
  held = dedupe(set.filter((c) => c.held && !irrelevant(c)).sort(byGradeThenScore));
  lap('enrich');

  // 4. 상위 20권 중 아직 확인 안 한 책만 AI 확인 (먼저 5권 때 확인한 책은 결과 재사용)
  const top = held.slice(0, 20);
  await runChecks(need, plan, top.filter((c) => !c.checked));
  // 관련 없는 책을 빼서 15권이 안 되면 다음 10권까지 확인해 채움 (AI 호출 최대 2회 추가)
  const pool2 = top.filter((c) => !irrelevant(c));
  if (pool2.length < 15) {
    const extra = held.slice(20, 30);
    await runChecks(need, plan, extra);
    pool2.push(...extra.filter((c) => !irrelevant(c)));
  }
  const finalList = [
    ...pool2.filter((c) => c.checked).sort(byGradeThenScore),
    ...pool2.filter((c) => !c.checked).sort(byGradeThenScore),
  ].slice(0, 15);
  lap('total');

  return { plan, books: finalList.map((c, i) => toBook(c, i + 1, plan)), timings, aiChecked: finalList.filter((c) => c.checked).length, notice: noticeIfEmpty(finalList.length) };
}

function mkCand(kind: 'lib' | 'mkt', title: string, lib: CnuBookSearchResult | null, y: Yes24Item | null, held: boolean | null, available: boolean, pubYear: number | null): Cand {
  return { kind, title, lib, y, marcToc: '', held, available, pubYear, facetScores: [], blind: false, grade: 'B', value: 0, sem: 0, rel: 0, relN: 0, score: 0 };
}

/** 책 목록을 5권씩 묶어 동시에 AI 확인 (실패 묶음은 2초 뒤 한 번 더), 결과를 등급·점수에 반영 */
async function runChecks(need: string, plan: NeedPlan, list: Cand[]): Promise<void> {
  if (!list.length) return;
  const offs: number[] = [];
  for (let o = 0; o < list.length; o += 5) offs.push(o);
  const checkOne = (off: number) => checkChunk(need, plan, list.slice(off, off + 5), off);
  const results = await Promise.all(offs.map(checkOne));
  const failed = offs.filter((_, k) => !results[k]);
  if (failed.length) {
    await new Promise((r) => setTimeout(r, 2000));
    const again = await Promise.all(failed.map(checkOne));
    failed.forEach((o, k) => { results[offs.indexOf(o)] = again[k]; });
  }
  for (const r of results.flatMap((x) => x || [])) {
    const c = list[r.i];
    if (!c) continue;
    const n = plan.facets.length;
    const met = plan.facets.filter((_, k) => r.facets?.[k]).length;
    let g: Grade = met === n ? 'A' : met >= Math.ceil(n / 2) ? 'B' : 'C';
    if (!r.readerFit) g = g === 'A' ? 'B' : 'C';
    if (c.blind && g === 'A') g = 'B';
    c.checked = true;
    c.met = met;
    c.grade = g;
    c.fit = [r.levelFit, r.readerFit, r.practiceFit].filter(Boolean).length / 3;
    c.reason = r.reason;
    c.chapter = r.chapter;
    c.bookType = r.bookType === 'intro' || r.bookType === 'practice' || r.bookType === 'both' ? r.bookType : undefined;
    const base = c.relN * (1 + 0.3 * c.value) + (c.available ? 0.05 : 0);
    c.score = plan.specificity === '높음' ? 0.6 * base + 0.4 * c.fit : 0.8 * base + 0.2 * c.fit;
  }
}

interface CheckResult { i: number; facets: boolean[]; levelFit: boolean; readerFit: boolean; practiceFit: boolean; reason: string; chapter: string; bookType?: string }

async function checkChunk(need: string, plan: NeedPlan, chunk: Cand[], off: number): Promise<CheckResult[] | null> {
  if (!chunk.length) return [];
  const prompt = `사용자 요구: "${need}"
대상 독자: ${plan.reader}, 원하는 난이도: ${plan.level}
핵심 내용: ${plan.facets.map((f, k) => `[${k}] ${f.name}`).join(' / ')}
각 책의 목차·소개만 근거로 답하세요.
- facets: 핵심 내용 순서대로, 이 책이 다루면 true
- readerFit: 이 대상 독자를 위한 책이면 true (아이·부모용 책, 특정 직렬·자격 수험서처럼 다른 독자층의 책은 false)
- levelFit: 난이도가 맞으면 true
- practiceFit: 바로 따라 할 실천 내용이 있으면 true
- reason: 이 사람에게 도움이 되는 이유 한 문장 (목차·소개에 있는 내용만, 없으면 "목차 정보가 부족합니다")
- chapter: 가장 먼저 읽을 만한 목차 항목 하나 (목차에 있는 그대로, 없으면 빈 문자열)
- bookType: "intro"(개념·원리·기초를 쉽게 설명하는 입문서, 이론서 포함), "practice"(방법·사례·연습·체크리스트처럼 바로 적용하는 실전서), "both"(두 성격을 모두 충분히 가짐)
근거가 없으면 false.

${chunk.map((c, k) => `[${off + k}] ${c.title}\n소개: ${introOf(c).slice(0, 160)}\n목차: ${(tocOf(c) || '(정보 없음)').slice(0, 300)}`).join('\n\n')}`;
  const schema = {
    type: 'OBJECT',
    properties: {
      results: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            i: { type: 'INTEGER' },
            facets: { type: 'ARRAY', items: { type: 'BOOLEAN' } },
            levelFit: { type: 'BOOLEAN' },
            readerFit: { type: 'BOOLEAN' },
            practiceFit: { type: 'BOOLEAN' },
            reason: { type: 'STRING' },
            chapter: { type: 'STRING' },
            bookType: { type: 'STRING', enum: ['intro', 'practice', 'both'] },
          },
          required: ['i', 'facets', 'levelFit', 'readerFit', 'practiceFit', 'reason', 'chapter', 'bookType'],
        },
      },
    },
    required: ['results'],
  };
  const r = await callGeminiWithPool(prompt, { temperature: 0, responseSchema: schema, timeoutMs: 15000 });
  if (!r.ok || !r.text) return null;
  try {
    const parsed = JSON.parse(r.text);
    return Array.isArray(parsed?.results) ? (parsed.results as CheckResult[]) : null;
  } catch {
    return null;
  }
}
