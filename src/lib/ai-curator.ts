import { CnuBookSearchResult } from './cnu-library';
import { BookstoreMetadata } from './bookstore';
import { Yes24Review } from './yes24';
import { callGeminiWithPool } from './gemini-pool';

export interface RawCandidateBook {
  cnu: CnuBookSearchResult;
  bookstore: BookstoreMetadata;
  aladin?: BookstoreMetadata; // backward compatibility alias
}

export interface CuratedBookItem {
  rank: number;
  id: string;
  isbn: string;
  title: string;
  author: string;
  publisher: string;
  pubYear: string;
  coverUrl: string;
  rating: number;
  salesPoint: number;
  rankingBadge?: {
    isBest: boolean;
    rankingText: string;
  };
  reviews?: Yes24Review[];
  callNumber: string;
  location: string;
  status: 'AVAILABLE' | 'CHECKED_OUT' | 'NOT_HELD';
  returnDueDate?: string;
  toc: string;
  aiCuration: {
    recommendReason: string;
    targetChapter: string;
    badge: string;
    /** 입문용 / 실전용 / 둘 다 (필요 문장 검색의 AI 확인에서 판정) */
    bookType?: 'intro' | 'practice' | 'both';
    targetAudience?: string;
    cautionAudience?: string;
    difficulty?: string;
    solvedProblems?: string[];
    /** true면 AI 분석 실패로 규칙 기반 선정만 된 항목 (추천 문구는 사실 기반 안내문) */
    isFallback?: boolean;
  };
  links: {
    cnuDetailUrl: string;
    cnuPurchaseRequestUrl: string;
    affiliateShopUrl: string;
  };
  track?: 'market_best' | 'campus_shelf' | 'fresh_trend';
  trackName?: string;
  trackRank?: number;
}

export interface QueryAnalysisResult {
  originalQuery: string;
  correctedQuery: string;
  isTypo: boolean;
  searchKeywords: string[];
  callNumberPrefixes: string[];
  yes24CategoryCode?: string;
  explanation: string;
  needsClarification?: boolean;
  clarificationMessage?: string;
}

/**
 * Universal DDC / KDC Call Number Prefix Resolver for ALL Academic & Practical Disciplines
 * Guarantees that every single keyword search ALWAYS triggers same-shelf call number harvesting.
 */
export function resolveCallNumberPrefixes(query: string): string[] {
  const q = query.trim().toLowerCase();

  // 1. 심리학 / 정신의학 / 상담 / 멘탈
  if (/심리|상담|마음|멘탈|우울|불안|성격|인지|프로이트|아들러|도파민/i.test(q)) {
    return ['180', '150'];
  }
  // 2. 인공지능 / 클로드 / LLM / 생성형
  // 영문 약어 'ai'는 'email','paint' 등과 충돌하므로 단어 경계로만 매칭
  if (/클로드|claude|챗gpt|gpt|\bai\b|인공지능|llm|생성형|머신러닝|딥러닝|프롬프트|에이전트|바이브/i.test(q)) {
    return ['006.3', '005.13'];
  }
  // 3. 컴퓨터 / 코딩 / 프론트엔드 / 백엔드 / 웹 / 소프트웨어
  if (/프론트|백엔드|웹|코딩|파이썬|자바|자바스크립트|타입스크립트|리액트|스프링|c언어|프로그래밍|개발|알고리즘|자료구조|소프트웨어|html|css/i.test(q)) {
    return ['005.13', '005.1'];
  }
  // 4. 지식관리 / 생산성 / 도구
  if (/옵시디언|노션|메모|생산성|지식관리|기록/i.test(q)) {
    return ['005.5', '005.1'];
  }
  // 5. 자기계발 / 처세 / 습관
  if (/자기계발|습관|시간관리|동기부여|처세|역행자|원씽|카네기|인간관계/i.test(q)) {
    return ['325.211', '158.1', '650.1'];
  }
  // 6. 경영 / 마케팅 / 비즈니스
  if (/경영|마케팅|비즈니스|전략|회계|재무|스타트업|피터\s*드러커/i.test(q)) {
    return ['325', '658'];
  }
  // 7. 경제 / 금융 / 투자 / 주식
  if (/경제|금융|주식|투자|부동산|재테크|화폐|인플레이션/i.test(q)) {
    return ['320', '327'];
  }
  // 8. 사회과학 / 정치 / 행정
  if (/정치|외교|행정|사회학|복지|정책/i.test(q)) {
    return ['340', '330'];
  }
  // 9. 법학 / 법률
  if (/법학|헌법|민법|형법|법률|판례|소송/i.test(q)) {
    return ['360', '340'];
  }
  // 10. 교육학 / 학습법
  if (/교육|교수법|학습법|공부|학교|수업/i.test(q)) {
    return ['370'];
  }
  // 11. 철학 / 윤리
  if (/철학|윤리|사상|동양철학|서양철학|논리학/i.test(q)) {
    return ['100', '160'];
  }
  // 12. 역사
  if (/역사|한국사|세계사|조선|고대사|전쟁사/i.test(q)) {
    return ['900', '911'];
  }
  // 13. 문학 / 소설 / 시
  // '시' 한 글자는 '시스템','도시' 등과 충돌하므로 단독 단어일 때만 문학으로 본다
  if (/문학|소설|시집|(^|\s)시($|\s)|수필|에세이|작가|한강|김영하/i.test(q)) {
    return ['813', '800'];
  }
  // 14. 글쓰기 / 작문 / 글짓기 / 독서 / 필사 / 편집 / 출판
  if (/글쓰기|글짓기|작문|문장|작법|보고서|논문|레포트|서평|독서|책읽기|필사|편집|출판|교정|교열|에디터/i.test(q)) {
    return ['070', '808'];
  }
  // 15. 자연과학 / 수학 / 물리 / 화학 / 생물
  if (/물리|화학|생물|수학|통계|지구과학|우주/i.test(q)) {
    return ['410', '420'];
  }
  // 16. 의학 / 간호 / 보건
  if (/의학|간호|보건|약학|해부|질병/i.test(q)) {
    return ['510', '610'];
  }
  // 17. 디자인 (UI/UX, 시각, 산업, 인터랙션)
  if (/디자인|\bui\b|\bux\b|인터랙션|시각디자인|산업디자인|제품디자인/i.test(q)) {
    return ['745.4', '741.6', '745.2'];
  }
  // 18. 예술 / 미술 / 음악 / 사진 / 건축
  if (/예술|미술|음악|사진|영화|건축|회화/i.test(q)) {
    return ['700', '745.4'];
  }

  return [];
}

/**
 * Dynamically derives high-relevance clarification sub-keywords based on the user's specific query.
 * Guarantees that the recommendation examples NEVER use unrelated generic examples.
 */
export function deriveDynamicClarificationExamples(query: string): string[] {
  const q = query.trim().toLowerCase();

  if (/디자인/i.test(q)) return ['UI/UX 디자인', '시각 디자인', '제품 디자인'];
  if (/편집/i.test(q)) return ['출판 기획/교열', '영상 편집', '잡지 에디팅'];
  if (/운동|헬스|피트니스|웨이트/i.test(q)) return ['웨이트 트레이닝', '러닝/마라톤', '필라테스'];
  if (/법|법학|법률/i.test(q)) return ['민법 판례', '형법 강론', '생활 법률'];
  if (/경제|금융/i.test(q)) return ['거시경제학', '행동경제학', '주식/채권 투자'];
  if (/경영|마케팅/i.test(q)) return ['마케팅 전략', '스타트업 창업', '재무/회계 실무'];
  if (/코딩|프로그래밍|개발/i.test(q)) return ['파이썬 데이터 분석', '웹 프론트엔드', '스프링 백엔드'];
  if (/음악|악기/i.test(q)) return ['기초 화성학', '피아노 연주법', '작곡 및 미디'];
  if (/미술|그림/i.test(q)) return ['서양 미술사', '인체 드로잉', '수채화/유화 기법'];
  if (/사진/i.test(q)) return ['DSLR 조작법', '인물 사진 구도', '라이트룸 보정'];
  if (/영상|유튜브/i.test(q)) return ['유튜브 영상 제작', '프리미어 프로 편집', '시나리오 작법'];
  if (/요리|베이킹|조리/i.test(q)) return ['가정식 한식 조리', '홈베이킹 제과제빵', '이탈리안 요리'];
  if (/심리|상담/i.test(q)) return ['상담 심리학', '인지 심리학', '대인관계 대화법'];
  if (/철학|윤리/i.test(q)) return ['서양 철학사', '동양 고전 철학', '현대 윤리학'];
  if (/역사/i.test(q)) return ['한국 근현대사', '조선왕조실록', '세계사 개설'];
  if (/수학/i.test(q)) return ['선형대수학', '미적분학', '확률과 통계'];
  if (/물리/i.test(q)) return ['일반물리학', '양자역학 입문', '상대성 이론'];
  if (/화학/i.test(q)) return ['유기화학', '일반화학', '생화학'];
  if (/생물/i.test(q)) return ['세포생물학', '유전학', '분자생물학'];
  if (/의학|간호|보건/i.test(q)) return ['해부생리학', '임상간호학', '약리학'];
  if (/교육/i.test(q)) return ['교육심리학', '수업설계 및 교수법', '유아교육론'];
  if (/영어|외국어/i.test(q)) return ['토익/토플 RC', '비즈니스 영어회화', '기초 영문법'];
  if (/일본어/i.test(q)) return ['JLPT N1/N2 문법', '기초 일본어 회화', '상용한자'];
  if (/중국어/i.test(q)) return ['HSK 5급/6급', '기초 중국어 회화', '중국어 어법'];
  if (/여행/i.test(q)) return ['국내 힐링 여행', '유럽 배낭여행 가이드', '일본 도시별 여행'];
  if (/건축/i.test(q)) return ['현대 건축사', '건축 도면 설계', '인테리어 구조'];
  if (/기타/i.test(q)) return ['통기타 교본', '클래식기타 입문', '어쿠스틱 핑거스타일'];

  // Default: dynamically derive 3 meaningful sub-dimensions using the user's EXACT query
  const clean = query.trim();
  return [`${clean} 입문 기초`, `${clean} 실무 활용`, `${clean} 최신 트렌드`];
}

/**
 * Generates user-facing clarification message dynamically customized to the user's specific query.
 */
export function generateClarificationMessage(query: string, customExamples?: string[]): string {
  const cleanQ = query.trim();
  const examples =
    customExamples && customExamples.length > 0
      ? customExamples.filter((ex) => ex && ex.trim() !== cleanQ && ex.trim().length > 1).slice(0, 3)
      : deriveDynamicClarificationExamples(cleanQ);

  const finalExamples = examples.length > 0 ? examples : deriveDynamicClarificationExamples(cleanQ);
  return `'${cleanQ}' 키워드로는 어떤 책을 찾고 싶은 것인지 알 수 없습니다. 더 구체적인 검색어(예: ${finalExamples.join(', ')})를 입력해 주세요.`;
}


/**
 * Extract a canonical fingerprint from book title & author
 * to prevent duplicate editions/copies of the exact same work in recommendations.
 */
export function getBookCanonicalKey(title: string, author = ''): string {
  // 1. Resolve canonical author
  let cleanAuthor = author
    .replace(/\([^)]*\)/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/(지음|옮김|저|원작|글|그림|역|외|공저|엮음|편저).*/g, '')
    .replace(/[^a-zA-Z0-9가-힣]/g, '')
    .toLowerCase()
    .trim();

  if (/carnegie|카네기/i.test(cleanAuthor) || /카네기/i.test(title)) cleanAuthor = '카네기';
  else if (/자청/i.test(cleanAuthor) || /자청/i.test(title)) cleanAuthor = '자청';
  else if (/한강/i.test(cleanAuthor) || /한강/i.test(title)) cleanAuthor = '한강';
  else if (/김영하/i.test(cleanAuthor) || /김영하/i.test(title)) cleanAuthor = '김영하';
  else if (/마틴|martin/i.test(cleanAuthor) || /로버트.*마틴/i.test(title)) cleanAuthor = '로버트마틴';

  // 2. Clean title: remove brackets, parentheses, subtitles, edition labels
  let cleanTitle = title
    .replace(/\([^)]*\)/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .split(/[:\-=—/]/)[0]
    .replace(/(개정증보판|개정판|개정\s*\d*판|전면개정판|확장판|완전판|특별판|신장판|\d*판)/gi, '')
    .replace(/데일\s*카네기|카네기|dale\s*carnegie|carnegie/gi, '')
    .replace(/자청/gi, '')
    .replace(/한강/gi, '')
    .replace(/김영하/gi, '')
    .replace(/[^a-zA-Z0-9가-힣]/g, '')
    .toLowerCase()
    .trim();

  // Core canonical title normalization
  if (/인간관계론/i.test(cleanTitle)) cleanTitle = '인간관계론';
  else if (/역행자/i.test(cleanTitle)) cleanTitle = '역행자';
  else if (/원씽|theonething/i.test(cleanTitle)) cleanTitle = '원씽';
  else if (/세이노/i.test(cleanTitle)) cleanTitle = '세이노의가르침';
  else if (/미움받을\s*용기/i.test(cleanTitle)) cleanTitle = '미움받을용기';
  else if (/클린\s*코드/i.test(cleanTitle)) cleanTitle = '클린코드';

  return `${cleanTitle}_${cleanAuthor}`;
}

export function getAuthorCanonicalKey(author: string, title = ''): string {
  if (/carnegie|카네기/i.test(author) || /카네기/i.test(title)) return '카네기';
  if (/자청/i.test(author) || /자청/i.test(title)) return '자청';
  if (/한강/i.test(author) || /한강/i.test(title)) return '한강';
  if (/김영하/i.test(author) || /김영하/i.test(title)) return '김영하';
  if (/마틴|martin/i.test(author) || /로버트.*마틴/i.test(title)) return '로버트마틴';
  return author.replace(/[^a-zA-Z0-9가-힣]/g, '').slice(0, 4).toLowerCase().trim() || '저자미상';
}

/**
 * Universal NLP Korean modifier cleaner & core keyword extractor
 * Extracts root nouns and search variants from conversational phrases
 * e.g. "재밌는 소설" -> ["소설", "재밌는 소설"], "쉽게 배우는 파이썬" -> ["파이썬", "쉽게 배우는 파이썬"]
 */
export function extractCoreKeywords(text: string): string[] {
  const cleaned = text
    .replace(/\b(재밌는|재미있는|쉬운|쉽게\s*읽는|쉽게\s*배우는|알기\s*쉬운|초보자를\s*위한|입문자를\s*위한|처음\s*만나는|만화로\s*보는|핵심|기초|입문|추천|공부|이야기|관련)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const set = new Set<string>();
  if (cleaned && cleaned.length >= 2) {
    set.add(cleaned);
  }
  const words = text.split(/\s+/).filter((w) => w.length >= 2);
  for (const w of words) {
    const subClean = w.replace(/(재밌는|재미있는|쉬운|기초|입문|추천|공부)/g, '').trim();
    if (subClean.length >= 2) set.add(subClean);
    set.add(w);
  }
  set.add(text);
  return Array.from(set);
}

/**
 * Intelligent Query Rewriter & Keyword Expansion using Gemini 3.5 Flash
 * Automatically detects typos (e.g. '클롣' -> '클로드'), maps colloquial queries ('코딩 공부' -> '프로그래밍 입문'),
 * derives DDC/KDC call number classification prefixes (e.g. '글쓰기' -> ['808'], '코딩' -> ['005.1', '005.13']),
 * and generates 2-3 optimal library OPAC keywords to harvest rich candidates.
 */
export async function analyzeAndExpandQuery(
  rawQuery: string,
  intent: 'beginner' | 'practical'
): Promise<QueryAnalysisResult> {
  const cleanQ = rawQuery.trim();
  const extractedKeywords = extractCoreKeywords(cleanQ);
  const coreNoun = extractedKeywords[0] || cleanQ;
  const resolvedPrefixes = [
    ...resolveCallNumberPrefixes(cleanQ),
    ...resolveCallNumberPrefixes(coreNoun),
  ];
  const uniquePrefixes = Array.from(new Set(resolvedPrefixes)).slice(0, 2);

  const defaultResult: QueryAnalysisResult = {
    originalQuery: cleanQ,
    correctedQuery: coreNoun,
    isTypo: false,
    searchKeywords: extractedKeywords,
    callNumberPrefixes: uniquePrefixes,
    explanation: '',
  };

  // Deterministic Domain & Author Knowledge Map (Prevents degradation on Gemini 429 rate limit)
  const DOMAIN_KNOWLEDGE_MAP: Record<string, Partial<QueryAnalysisResult>> = {
    '한강': {
      correctedQuery: '한강',
      searchKeywords: ['한강', '소년이 온다', '작별하지 않는다', '채식주의자'],
      callNumberPrefixes: ['813'],
      explanation: '소설가 한강의 문학 세계를 대표하는 주요 작품 서가를 함께 안내합니다.',
    },
    '김영하': {
      correctedQuery: '김영하',
      searchKeywords: ['김영하', '살인자의 기억법', '작별인사', '여행의 이유'],
      callNumberPrefixes: ['813'],
      explanation: '소설가 김영하의 대표 장편소설 및 산문 서가를 함께 탐색합니다.',
    },
    '유발 하라리': {
      correctedQuery: '유발 하라리',
      searchKeywords: ['유발 하라리', '사피엔스', '호모 데우스', '넥서스'],
      callNumberPrefixes: ['909', '303'],
      explanation: '인류학 및 문명사 분야를 대표하는 유발 하라리의 저작을 안내합니다.',
    },
    '글쓰기': {
      searchKeywords: ['글쓰기', '문장론', '보고서 작성', '논문작성'],
      callNumberPrefixes: ['808'],
    },
    '코딩': {
      searchKeywords: ['코딩', '프로그래밍', '파이썬', '자료구조'],
      callNumberPrefixes: ['005.1', '005.13'],
    },
    '자기계발': {
      searchKeywords: ['자기계발', '역행자', '원씽', '세이노의 가르침', '인간관계론'],
      callNumberPrefixes: ['325.211', '158.1'],
      explanation: '전남대 도서관에 소장된 검증된 인생 명저와 스테디셀러 서가를 함께 탐색합니다.',
    },
    '경영학': {
      searchKeywords: ['경영학', '마케팅', '회계원리', '피터 드러커'],
      callNumberPrefixes: ['325', '658'],
      explanation: '경영학 기초 원리와 권위 있는 비즈니스 명저 서가를 함께 안내합니다.',
    },
    '심리학': {
      searchKeywords: ['심리학', '미움받을 용기', '프레임', '생각에 관한 생각', '설득의 심리학'],
      callNumberPrefixes: ['180', '150'],
      explanation: '전남대 도서관에 소장된 기초 심리학 및 대중적으로 검증된 심리 명저 서가를 함께 탐색합니다.',
    },
    '클로드': {
      searchKeywords: ['클로드', 'claude', '바이브 코딩', 'ai 에이전트', '옵시디언'],
      callNumberPrefixes: ['006.3', '005.13'],
      explanation: '앤트로픽 클로드(Claude), 바이브 코딩 및 최신 AI 에이전트 개발 서가를 함께 탐색합니다.',
    },
    '인공지능': {
      searchKeywords: ['인공지능', '머신러닝', '딥러닝', '생성형 ai'],
      callNumberPrefixes: ['006.3', '005.13'],
      explanation: '최신 인공지능 및 딥러닝/머신러닝 핵심 서가를 함께 안내합니다.',
    },
    '경제학': {
      searchKeywords: ['경제학', '맨큐의 경제학', '국부론', '자본주의'],
      callNumberPrefixes: ['320', '327'],
      explanation: '경제학 원론 및 기초 경제 교양 명저 서가를 함께 안내합니다.',
    },
    '옵시디언': {
      searchKeywords: ['옵시디언', '세컨드 브레인', '제텔카스텐', '생산성'],
      callNumberPrefixes: ['005.5', '005.1'],
      yes24CategoryCode: '001001026002',
      explanation: '지식 관리 및 제텔카스텐/세컨드 브레인 생산성 서가를 함께 탐색합니다.',
    },
    '프론트엔드': {
      searchKeywords: ['프론트엔드', '리액트', '자바스크립트', '웹 프로그래밍', '모던 웹'],
      callNumberPrefixes: ['005.13', '005.1'],
      explanation: '전남대 도서관에 소장된 프론트엔드 및 리액트/자바스크립트 최신 개발 서가를 함께 탐색합니다.',
    },
    '백엔드': {
      searchKeywords: ['백엔드', '스프링', '자바', '서버 개발', '시스템 아키텍처'],
      callNumberPrefixes: ['005.13', '005.1'],
      explanation: '전남대 도서관에 소장된 백엔드 및 서버/스프링 아키텍처 서가를 함께 탐색합니다.',
    },
    '반도체': {
      searchKeywords: ['반도체', '반도체 공정', '반도체 소자', '반도체 설계', '집적회로'],
      callNumberPrefixes: ['621.3815', '621.38'],
      explanation: '전남대 도서관에 소장된 최신 반도체 공학 및 산업/공정/소자 핵심 서가를 함께 탐색합니다.',
    },
    '디자인': {
      searchKeywords: ['디자인', '디자인 씽킹', '시각 디자인', 'UX 디자인', '인터랙션 디자인'],
      callNumberPrefixes: ['745.4', '741.6', '745.2'],
      explanation: '전남대 도서관에 소장된 시각/산업/UX/인터랙션 디자인 및 디자인 씽킹 명저 서가를 함께 탐색합니다.',
    },
    '편집': {
      searchKeywords: ['편집', '편집의 기술', '출판 기획', '문장 편집', '에디터'],
      callNumberPrefixes: ['070', '808'],
      explanation: '전남대 도서관에 소장된 출판 기획, 도서 편집 실무 및 글쓰기/교열 서가를 함께 안내합니다.',
    },
  };

  const matchedKnowledge = DOMAIN_KNOWLEDGE_MAP[cleanQ];
  if (matchedKnowledge) {
    Object.assign(defaultResult, matchedKnowledge);
    return defaultResult; // Skip Gemini API when domain knowledge is already registered
  }

  const geminiApiKey = process.env.GEMINI_API_KEY;
  if (!geminiApiKey || !cleanQ) {
    return defaultResult;
  }

  try {
    const prompt = `
당신은 전남대학교 도서관 검색 시스템의 'AI 쿼리 분석 및 확장 엔진'입니다.
사용자가 입력한 검색어는 특정 소설가/학자/인물명(예: "한강", "유발 하라리"), 거대 주제(예: "자기계발", "경영학"), 오탈자(예: "클롣" -> "클로드"), 구어체/자연어(예: "코딩 공부"), 특정 도구명(예: "옵시디언")일 수 있습니다.
대학 도서관 서명 검색(단순 키워드 매칭) 및 사서 십진분류 청구기호(DDC/KDC) 서가 탐색에서 가장 우수하고 실질적인 소장 도서를 많이 발굴할 수 있도록 분석해 주세요.

[중요 규칙]:
1. 만약 검색어가 특정 소설가/작가/인물(예: "한강", "김영하")인 경우:
   - 도서관 서명 검색에서 실제 작가의 명저가 검색될 수 있도록 searchKeywords에 작가 이름과 함께 그 작가의 유명 대표작 도서명 2~3개(예: ["한강", "소년이 온다", "작별하지 않는다", "채식주의자"])를 반드시 포함하세요.
   - callNumberPrefixes에는 해당 문학/학문 분류기호(예: 한국소설 -> ["813"])를 반드시 지정하세요.
   - yes24CategoryCode에는 문학/소설 카테고리("001001046")를 지정하세요.
2. 만약 검색어가 "자기계발", "인문학" 등 방대한 대주제인 경우:
   - 도서관의 단순 최신순 쏠림을 방지하기 위해 해당 분야의 공인된 스테디셀러 명저(예: ["역행자", "원씽", "세이노의 가르침", "인간관계론"])를 searchKeywords에 함께 포함하세요.
3. [생소하거나 낯선 전문 키워드의 DDC/KDC 청구기호 필수 도출]:
   - 검색어가 시스템 사전이나 기존 목록에 없는 생소한 키워드(예: "하네스 엔지니어링", "조향", "사운드엔지니어링", "수력발전", "양자컴퓨팅", "로봇제어" 등)여도, 키워드의 실제 학문/기술 문맥을 정확히 파악하여 대학 도서관 DDC 청구기호 서가(예: 하네스 엔지니어링/AI코딩 -> ["006.3", "005.13"], 조향 -> ["668.5"])를 반드시 1~2개 정확히 추론하세요.
4. [YES24 카테고리 코드(yes24CategoryCode) 동적 추론]:
   - 검색어의 본질적인 지식 분야에 가장 일치하는 YES24 공식 카테고리 코드를 1개 지정하세요.
   - 주요 카테고리 코드 가이드:
     * 컴퓨터/IT/인공지능: "001001003" (소분류: 인공지능/AI "001001003019", 프로그래밍 "001001003023", 웹디자인/UI "001001003016", 모바일 "001001003018")
     * 경제/경영: "001001025" (소분류: 마케팅/세일즈 "001001025008", 경영전략 "001001025007", 투자/재테크 "001001025010")
     * 자기계발: "001001026" (소분류: 성공/시간관리/생산성 "001001026002", 인간관계/처세 "001001026008")
     * 인문학: "001001019" (소분류: 심리학 "001001019004", 철학 "001001019003", 글쓰기/독서 "001001019016")
     * 예술/디자인: "001001007" (소분류: 디자인 "001001007002", 미술 "001001007001")
     * 자연과학: "001001002", 기술/공학: "001001027", 사회/정치: "001001022", 역사: "001001010", 문학: "001001046"
     (예: "하네스 엔지니어링" -> "001001003019" (인공지능), "UI/UX 디자인" -> "001001003016" (웹디자인/UI), "마케팅" -> "001001025008" (마케팅/세일즈), "옵시디언" -> "001001026002" (생산성/시간관리) 또는 "001001003" (컴퓨터))
5. 오탈자가 있으면 올바르게 교정하세요.
6. 검색어가 의미를 알 수 없는 무작위 문자열이거나 실존하지 않는 단어인 경우:
   - 절대로 '입문', '교양', '책' 같은 일반 명사를 searchKeywords에 임의로 지어내지 말고, 원본 검색어 단어만 searchKeywords에 반환하며, callNumberPrefixes는 빈 배열 []로 반환하세요.

[사용자 입력 검색어]: "${cleanQ}"
[사용자 학습 목적]: ${intent === 'beginner' ? '입문/교양 (기초, 첫걸음)' : '실무/실습 (실전, 심화)'}

반드시 다음 JSON 단일 객체 형식으로만 응답하세요:
{
  "correctedQuery": string (오탈자가 있으면 바르게 교정한 단어, 없으면 원본 단어),
  "isTypo": boolean (오탈자가 있었는지 여부),
  "searchKeywords": string[] (대학 도서관 OPAC에서 소장 도서를 검색할 최적의 핵심 단어 2~4개. 작가 이름인 경우 대표작 도서명 포함),
  "callNumberPrefixes": string[] (이 학문/실무 영역에 해당하는 대학 도서관 DDC/KDC 분류번호 1~2개. 예: 문학/한국소설 -> ["813"], 컴퓨터/코딩 -> ["005.1", "005.13"], 인공지능 -> ["006.3"], 글쓰기/작문 -> ["808"], 자기계발/생산성 -> ["325", "199"]),
  "yes24CategoryCode": string (이 검색어의 상위 지식 분야에 해당하는 YES24 카테고리 코드, 예: "001001003019"),
  "explanation": string (오탈자가 교정되었거나, 연관 지식 영역으로 확장되었을 때 사용자에게 친절하게 보여줄 1문장의 안내 문구. 변화가 없으면 빈 문자열 "")
}
`;

    const geminiRes = await callGeminiWithPool(prompt, {
      temperature: 0.1,
      responseMimeType: 'application/json',
      timeoutMs: 12000,
    });

    if (geminiRes.ok && geminiRes.text) {
      const parsed = JSON.parse(geminiRes.text);
      return {
        originalQuery: cleanQ,
        correctedQuery: parsed.correctedQuery || defaultResult.correctedQuery || cleanQ,
        isTypo: Boolean(parsed.isTypo),
        searchKeywords: Array.from(
          new Set([
            parsed.correctedQuery || defaultResult.correctedQuery || cleanQ,
            cleanQ,
            ...(Array.isArray(parsed.searchKeywords) ? parsed.searchKeywords : []),
            ...extractedKeywords,
          ])
        ).slice(0, 5),
        callNumberPrefixes:
          Array.isArray(parsed.callNumberPrefixes) && parsed.callNumberPrefixes.length > 0
            ? Array.from(new Set([...parsed.callNumberPrefixes, ...defaultResult.callNumberPrefixes])).slice(0, 2)
            : defaultResult.callNumberPrefixes,
        yes24CategoryCode: parsed.yes24CategoryCode || defaultResult.yes24CategoryCode,
        explanation: parsed.explanation || defaultResult.explanation || '',
        needsClarification: false,
      };
    }
  } catch (err) {
    console.warn('[AI Curator] Query expansion error:', err);
  }

  return defaultResult;
}

/**
 * Screen 50~100 candidate books down to 30 books:
 * - Up to 10 newest (2025~2026)
 * - Up to 20 popular (YES24 salesPoint / rating)
 */
export function screenCandidatePool(
  candidates: RawCandidateBook[],
  maxPool = 15
): RawCandidateBook[] {
  // Deduplicate candidates representing the same canonical work (e.g. multiple editions of Carnegie or 자청)
  const canonicalMap = new Map<string, RawCandidateBook>();
  for (const cand of candidates) {
    const key = getBookCanonicalKey(cand.cnu.title, cand.cnu.author);
    const existing = canonicalMap.get(key);
    if (!existing) {
      canonicalMap.set(key, cand);
    } else {
      // If new candidate has higher salesPoint, or is available while existing is checked out, keep the better one
      const candBs = cand.bookstore || cand.aladin;
      const existBs = existing.bookstore || existing.aladin;
      const candScore = (candBs?.salesPoint || 0) + (cand.cnu.isAvailable ? 5000 : 0);
      const existScore = (existBs?.salesPoint || 0) + (existing.cnu.isAvailable ? 5000 : 0);
      if (candScore > existScore) {
        canonicalMap.set(key, cand);
      }
    }
  }
  const deduplicatedCandidates = Array.from(canonicalMap.values());

  if (deduplicatedCandidates.length <= maxPool) {
    return deduplicatedCandidates;
  }

  // 1. Sort by recency to pick newest 5 (2025~2026)
  const sortedByYear = [...deduplicatedCandidates].sort((a, b) => {
    const yearA = parseInt(a.cnu.pubYear, 10) || 0;
    const yearB = parseInt(b.cnu.pubYear, 10) || 0;
    return yearB - yearA;
  });
  const newest = sortedByYear.slice(0, 5);
  const selectedControlNos = new Set<string>(newest.map((c) => c.cnu.controlNo));

  // 2. Sort remaining by salesPoint and rating to pick 10 popular
  const remaining = deduplicatedCandidates.filter((c) => !selectedControlNos.has(c.cnu.controlNo));
  remaining.sort((a, b) => {
    const aBs = a.bookstore || a.aladin;
    const bBs = b.bookstore || b.aladin;
    const scoreA = (aBs?.salesPoint || 0) + (aBs?.rating || 0) * 1000;
    const scoreB = (bBs?.salesPoint || 0) + (bBs?.rating || 0) * 1000;
    return scoreB - scoreA;
  });

  const popular = remaining.slice(0, maxPool - newest.length);
  return [...newest, ...popular];
}

/**
 * Enforce availability ratio in curated items:
 * Guarantees that all items are distinct canonical works and adjusts ordering
 * so that available books are prioritized to satisfy the availability ratio,
 * without force-backfilling unvetted books from the raw candidate pool.
 */
export function enforceAvailabilityRatio(
  curatedItems: CuratedBookItem[],
  allCandidates: RawCandidateBook[],
  rankOffset = 0,
  targetCount = 5
): CuratedBookItem[] {
  if (!curatedItems || curatedItems.length === 0) {
    return [];
  }

  // 1. Deduplicate curatedItems by canonical work key
  const deduplicatedItems: CuratedBookItem[] = [];
  const seenCanonicalKeys = new Set<string>();

  for (const item of curatedItems) {
    const key = getBookCanonicalKey(item.title, item.author);
    if (!seenCanonicalKeys.has(key)) {
      seenCanonicalKeys.add(key);
      deduplicatedItems.push(item);
    }
  }

  if (deduplicatedItems.length <= 2) {
    return deduplicatedItems.map((item, idx) => ({
      ...item,
      rank: rankOffset + idx + 1,
    }));
  }

  const effectiveCount = Math.min(deduplicatedItems.length, targetCount);
  const maxCheckedOut = Math.floor(effectiveCount * 0.4); // e.g. 2 for 5 books, 4 for 10 books
  const availableItems = deduplicatedItems.filter((item) => item.status === 'AVAILABLE');
  const checkedOutItems = deduplicatedItems.filter((item) => item.status !== 'AVAILABLE');

  // If checked out items already <= maxCheckedOut, order is kept
  if (checkedOutItems.length <= maxCheckedOut) {
    return deduplicatedItems.slice(0, effectiveCount).map((item, idx) => ({
      ...item,
      rank: rankOffset + idx + 1,
    }));
  }

  // Prioritize available items first, then allow up to maxCheckedOut checked-out items
  const sorted = [...availableItems, ...checkedOutItems];
  return sorted.slice(0, effectiveCount).map((item, idx) => ({
    ...item,
    rank: rankOffset + idx + 1,
  }));
}

function extractJsonArray(text: string): any[] | null {
  if (!text) return null;
  const trimmed = text.trim();
  try {
    const res = JSON.parse(trimmed);
    if (Array.isArray(res)) return res;
  } catch {}

  try {
    const cleaned = trimmed.replace(/```(?:json)?\s*([\s\S]*?)\s*```/gi, '$1').trim();
    const res = JSON.parse(cleaned);
    if (Array.isArray(res)) return res;
  } catch {}

  const firstBracket = trimmed.indexOf('[');
  const lastBracket = trimmed.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    try {
      const slice = trimmed.substring(firstBracket, lastBracket + 1);
      const res = JSON.parse(slice);
      if (Array.isArray(res)) return res;
    } catch {}
  }

  return null;
}

/**
 * Curate Top 5 books based on Table of Contents and user intent
 */
export async function curateTop5Books(
  query: string,
  intent: 'beginner' | 'practical',
  candidates: RawCandidateBook[],
  rankOffset = 0
): Promise<CuratedBookItem[]> {
  if (!candidates || candidates.length === 0) {
    return [];
  }
  return curateTrackBooks(query, intent, candidates, 'market_best', '시장 검증 베스트 5선', rankOffset, 5);
}

export interface ThematicCuratedResult {
  marketBest: CuratedBookItem[];
  freshTrends: CuratedBookItem[];
  allBooks: CuratedBookItem[];
}

/**
 * Curate a single thematic track (up to targetCount books) with dedicated prompt & availability enforcement
 */
export async function curateTrackBooks(
  query: string,
  intent: 'beginner' | 'practical',
  candidates: RawCandidateBook[],
  trackType: 'market_best' | 'campus_shelf' | 'fresh_trend',
  trackTitle: string,
  globalRankOffset = 0,
  targetCount = 5,
  queryAnalysis?: QueryAnalysisResult
): Promise<CuratedBookItem[]> {
  if (!candidates || candidates.length === 0) {
    return [];
  }

  const targetCandidates = candidates.slice(0, targetCount + 5);

  const geminiApiKey = process.env.GEMINI_API_KEY;
  if (geminiApiKey) {
    try {
      const intentDesc = intent === 'beginner' ? '입문/교양' : '실습/실무';
      const relatedScope = queryAnalysis?.searchKeywords && queryAnalysis.searchKeywords.length > 1
        ? `[연관 지식 및 핵심 키워드 범위]: ${queryAnalysis.searchKeywords.join(', ')}`
        : '';
      const prompt = `
당신은 전남대학교 도서관의 수석 AI 큐레이터 'VibeLib'입니다.
[테마: ${trackTitle}]에 배정된 다음 후보 도서들을 분석하여, 학생 학습 목적(${intentDesc})에 가장 완벽히 부합하는 상위 ${targetCount}권의 추천 큐레이션을 작성하세요.

[사용자 검색어]: "${query}"
${relatedScope}

[★ 핵심 작성 원칙 - 검색어("${query}") 및 연관 지식 영역 실질 부합도 심사]:
1. recommendReason(추천 사유 및 한줄 요약):
   사용자의 검색어("${query}") 또는 그에 직결된 상위/하위 지식 영역(예: "옵시디언" 검색 시 제텔카스텐, 세컨드 브레인, 디지털 메모/지식관리, 생산성)을 이 책이 어떻게 실질적으로 다루고 있는지 구체적 사실에 근거하여 1~2문장으로 설명하세요. 검색어 맥락과 완전히 무관한 일반론(주식, 부동산, 자동차 등)을 억지로 추천하는 것은 엄격히 금지합니다.
2. targetAudience(이런 분께 추천):
   "${query}" 및 연관 지식 영역을 학습하거나 실무/과제에 적용하려는 학생 관점에서 구체적인 페르소나를 서술하세요.
3. cautionAudience(이런 분께 비추천):
   이 책이 적합하지 않은 대상을 명확히 서술하세요.
4. solvedProblems(이 책으로 해결 가능한 대학 과제/고민):
   "${query}" 및 해당 분야와 직결된 대학 과제, 캡스톤, 프로젝트, 취업 고민 2가지를 명확히 제시하세요.
5. [무관한 도서 엄격 배제 원칙]:
   후보 도서 중 검색어 "${query}" 및 그 연관 분야와 실질적 관련이 없는 도서(예: 전혀 다른 전공/분야의 서적)는 절대 선발하지 마세요. 관련된 책이 단 한 권도 없다면 반드시 빈 배열 [] 로 응답하세요. 무관한 도서를 억지로 채워 넣는 것은 엄격히 금지됩니다.
6. 가상의 'YES24 분야 베스트'나 'MIT 명강의' 같은 허위 수식어는 절대 금지.

[후보 도서 목록]:
${targetCandidates.map((c, i) => {
  const bs = c.bookstore || c.aladin;
  return `[${i}] 제목: ${c.cnu.title} | 저자: ${c.cnu.author} | 출판사: ${c.cnu.publisher} (${c.cnu.pubYear}) | 상태: ${c.cnu.isAvailable ? '대출가능' : '대출중'} | 판매지수: ${bs?.salesPoint ? bs.salesPoint.toLocaleString() + '점' : '미확인'} | 평점: ${bs?.rating ? bs.rating + '점' : '미확인'} | 목차: ${(bs?.toc || bs?.description || '').slice(0, 200)}`;
}).join('\n\n')}

반드시 다음 JSON 배열 형식으로만 응답하세요:
[
  {
    "index": number (선택한 도서 index),
    "trackRank": number (1~${targetCount}),
    "badge": string (학습 관점의 짧은 특성 태그. 예: "${trackType === 'market_best' ? '📘 입문 필독' : '✨ 최신 출간'}". 순위·수상·베스트셀러 등 후보 목록에 없는 사실은 절대 쓰지 말 것),
    "recommendReason": string (검색어와 연계된 1~2문장 추천 사유),
    "targetChapter": string (핵심 챕터명),
    "targetAudience": string (검색어 기반 타깃 학생),
    "cautionAudience": string (검색어 기반 비추천 대상),
    "difficulty": string (난이도),
    "solvedProblems": [string, string]
  }
]
`;

      const geminiRes = await callGeminiWithPool(prompt, {
        temperature: 0.2,
        responseMimeType: 'application/json',
      });

      if (geminiRes.ok && geminiRes.text) {
        const parsed = extractJsonArray(geminiRes.text);
        if (Array.isArray(parsed)) {
          const rawItems: CuratedBookItem[] = [];
          const seenKeys = new Set<string>();

          for (let i = 0; i < parsed.length; i++) {
            const ai = parsed[i];
            // index가 유효한 정수가 아니면 건너뛴다 (순서로 대체하면 다른 책에 추천 사유가 붙음)
            if (!ai || !Number.isInteger(ai.index)) continue;
            const cand = targetCandidates[ai.index];
            if (!cand) continue;
            const key = getBookCanonicalKey(cand.cnu.title, cand.cnu.author);
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);

            const trackRank = rawItems.length + 1;
            const globalRank = globalRankOffset + trackRank;

            rawItems.push(formatCuratedItem(cand, globalRank, {
              recommendReason: ai.recommendReason,
              targetChapter: ai.targetChapter,
              badge: ai.badge,
              targetAudience: ai.targetAudience,
              cautionAudience: ai.cautionAudience,
              difficulty: ai.difficulty,
              solvedProblems: Array.isArray(ai.solvedProblems) ? ai.solvedProblems : undefined,
            }, {
              track: trackType,
              trackName: trackTitle,
              trackRank,
            }));

            if (rawItems.length >= targetCount) break;
          }

          if (rawItems.length > 0) {
            return enforceAvailabilityRatio(rawItems, targetCandidates, globalRankOffset, targetCount).map((item, idx) => ({
              ...item,
              track: trackType,
              trackName: trackTitle,
              trackRank: idx + 1,
              rank: globalRankOffset + idx + 1,
            }));
          }

          // If Gemini successfully evaluated candidates and determined NONE are relevant to query, return []
          return [];
        }
      }
    } catch (err) {
      console.warn(`[AI Curator] Gemini failed for track ${trackType}, falling back to heuristic:`, err);
    }
  }

  // Fallback Heuristic
  const fallbackItems = fallbackHeuristicCuration(query, intent, targetCandidates, globalRankOffset, targetCount);
  return enforceAvailabilityRatio(fallbackItems, targetCandidates, globalRankOffset, targetCount).slice(0, targetCount).map((item, idx) => ({
    ...item,
    track: trackType,
    trackName: trackTitle,
    trackRank: idx + 1,
    rank: globalRankOffset + idx + 1,
  }));
}

/**
 * Curate 15 books across the 2 unified tracks:
 * - Track 1: Market-Verified Classics & Bestsellers (10 books)
 * - Track 2: 2026 Fresh Published Books (5 books)
 */
export async function curate15ThematicTracks(
  query: string,
  intent: 'beginner' | 'practical',
  rawTracks: {
    marketBest: RawCandidateBook[];
    freshTrends: RawCandidateBook[];
  },
  queryAnalysis?: QueryAnalysisResult
): Promise<ThematicCuratedResult> {
  const [bestItems, trendItems] = await Promise.all([
    curateTrackBooks(query, intent, rawTracks.marketBest, 'market_best', '시장 검증 베스트 10선', 0, 10, queryAnalysis),
    curateTrackBooks(query, intent, rawTracks.freshTrends, 'fresh_trend', '2026 최신 책들 5선', 10, 5, queryAnalysis),
  ]);

  return {
    marketBest: bestItems,
    freshTrends: trendItems,
    allBooks: [...bestItems, ...trendItems],
  };
}

/**
 * Sanitize TOC text and extract a concise, clean chapter title (max 40 chars)
 * Completely eliminates raw HTML tags, &lt;/br&gt; entities, and long walls of text.
 */
export function extractCleanChapter(rawToc: string): string {
  if (!rawToc || typeof rawToc !== 'string') {
    return '제1장 핵심 기초와 적용 전략';
  }

  // 1. Replace all HTML line breaks and entities
  const decoded = rawToc
    .replace(/&lt;\s*\/?\s*br\s*\/?\s*&gt;/gi, '\n')
    .replace(/<\s*\/?\s*br\s*\/?\s*>/gi, '\n')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, ' ');

  // 2. Split by newlines and clean lines
  const lines = decoded
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 3);

  if (lines.length === 0) {
    return '제1장 핵심 기초와 적용 전략';
  }

  // 3. Prefer a line that looks like a chapter/part heading
  const chapterLine = lines.find((l) =>
    /^(chapter\s*\d+|part\s*\d+|제\s*\d+\s*[장부편]|\d+\s*[장부]|프롤로그)/i.test(l) && l.length <= 60
  );

  let candidate = chapterLine || lines[Math.min(1, lines.length - 1)];
  candidate = candidate.replace(/[\[\]]/g, '').trim();
  if (candidate.length > 40) {
    candidate = candidate.slice(0, 37) + '...';
  }

  return candidate || '제1장 핵심 기초와 적용 전략';
}

/**
 * Intelligent deterministic heuristic curation fallback for arbitrary queries
 */
function fallbackHeuristicCuration(
  query: string,
  intent: 'beginner' | 'practical',
  candidates: RawCandidateBook[],
  rankOffset = 0,
  targetCount = 5
): CuratedBookItem[] {
  // Sort candidates by relevance and bestseller proof
  const scored = candidates.map((item) => {
    const bs = item.bookstore || item.aladin;
    let score = bs?.rating ? bs.rating * 10 : 80;

    // YES24 SalesPoint weighting (Bestsellers & Steadysellers get massive boost)
    const salesPoint = bs?.salesPoint || 0;
    if (salesPoint >= 50000) score += 60; // Mega bestseller (e.g. 한강 소설)
    else if (salesPoint >= 20000) score += 40;
    else if (salesPoint >= 10000) score += 20;

    // Official Bestseller Ranking Badge bonus
    if (bs?.rankingBadge?.isBest) {
      score += 40;
    }

    // Author & Literature Disambiguation: Strongly prioritize books by the requested author
    const isLiteratureOrAuthor = /한강|김영하|유발|소설|문학|시집|(^|\s)시($|\s)|에세이|작가/i.test(query);
    const cleanQ = query.trim().toLowerCase();
    const itemAuthor = (item.cnu.author || '').toLowerCase();
    const itemTitle = (item.cnu.title || '').toLowerCase();

    if (isLiteratureOrAuthor) {
      if (itemAuthor.includes(cleanQ)) {
        score += 90; // Definite authorship match (e.g. 한강 저자)!
      } else if (itemTitle.includes(cleanQ) && !itemAuthor.includes(cleanQ)) {
        score -= 60; // Homonym penalty: Title mentions "한강" but written by someone else!
      }
    }

    // Balanced recency score (capped at 5, NOT unbounded 18 points)
    const year = parseInt(item.cnu.pubYear, 10) || 2020;
    if (year >= 2024) score += 5;

    const toc = (bs?.toc || '').toLowerCase();
    const title = (item.cnu.title || '').toLowerCase();

    if (intent === 'beginner') {
      if (toc.includes('기초') || toc.includes('입문') || toc.includes('시작') || title.includes('혼자') || title.includes('쉬운') || title.includes('이해')) {
        score += 25;
      }
    } else {
      if (toc.includes('실전') || toc.includes('고급') || toc.includes('아키텍처') || toc.includes('배포') || title.includes('실무') || title.includes('마스터')) {
        score += 25;
      }
    }

    if (item.cnu.isAvailable) {
      score += 15;
    }

    return { item, score };
  });

  scored.sort((a, b) => b.score - a.score);

  const distinctScored: { item: RawCandidateBook; score: number }[] = [];
  const seenCanonicalKeys = new Set<string>();
  const seenAuthors = new Set<string>();
  const isAuthorSpecificSearch = /한강|김영하|유발|소설|문학|시집|(^|\s)시($|\s)|에세이|작가/i.test(query);

  // Pass 1: Distinct works with diverse authors
  for (const entry of scored) {
    const key = getBookCanonicalKey(entry.item.cnu.title, entry.item.cnu.author);
    const authorKey = getAuthorCanonicalKey(entry.item.cnu.author, entry.item.cnu.title);

    if (seenCanonicalKeys.has(key)) continue;
    if (!isAuthorSpecificSearch && seenAuthors.has(authorKey)) continue;

    seenCanonicalKeys.add(key);
    seenAuthors.add(authorKey);
    distinctScored.push(entry);
    if (distinctScored.length >= targetCount) break;
  }

  // Pass 2: Fill remaining up to targetCount with distinct canonical works if author cap was too strict
  if (distinctScored.length < targetCount) {
    for (const entry of scored) {
      const key = getBookCanonicalKey(entry.item.cnu.title, entry.item.cnu.author);
      if (!seenCanonicalKeys.has(key)) {
        seenCanonicalKeys.add(key);
        distinctScored.push(entry);
        if (distinctScored.length >= targetCount) break;
      }
    }
  }

  return distinctScored.map((entry, idx) => {
    const { item } = entry;
    const rank = rankOffset + idx + 1;
    const bs = item.bookstore || item.aladin;

    let badge = '🏆 추천 도서';
    if (bs?.rankingBadge?.isBest) badge = bs.rankingBadge.rankingText;
    else if (rank === 1) badge = intent === 'beginner' ? '🌱 입문 최우수' : '⚡ 실전 필독 1위';
    else if (rank === 6) badge = '✨ 주목할 추천작';
    else if (rank === 11) badge = '💡 깊이 있는 심화서';
    else if (rank === 16) badge = '📖 서가 속 숨은 명저';
    else if (bs?.rating && bs.rating >= 9.5) badge = `⭐ 평점 ${bs.rating}점`;
    else if (item.cnu.isAvailable) badge = '✅ 즉시 대출가능';
    else badge = '📚 핵심 필독서';

    const targetChapter = extractCleanChapter(bs?.toc || '');

    // AI 분석을 쓸 수 없을 때는 책 내용을 지어내지 않고, 실제로 가진 데이터(판매지수·평점·발행년·대출상태)만 안내한다
    const facts: string[] = [];
    if (bs?.salesPoint) facts.push(`YES24 판매지수 ${bs.salesPoint.toLocaleString()}점`);
    if (bs?.rating) facts.push(`독자 평점 ${bs.rating}점`);
    if (item.cnu.pubYear) facts.push(`${item.cnu.pubYear}년 발행`);
    facts.push(item.cnu.isAvailable ? '현재 대출 가능' : '현재 대출중');
    const recommendReason = `'${query}' 검색 결과 중 소장·판매 데이터 기준으로 선정한 도서입니다 (${facts.join(', ')}). AI 상세 분석은 일시적으로 제공되지 않습니다.`;

    return formatCuratedItem(item, rank, {
      recommendReason,
      targetChapter: bs?.toc ? targetChapter : '목차 정보 없음',
      badge,
      isFallback: true,
    });
  });
}

function formatCuratedItem(
  candidate: RawCandidateBook,
  rank: number,
  ai: {
    recommendReason: string;
    targetChapter: string;
    badge: string;
    targetAudience?: string;
    cautionAudience?: string;
    difficulty?: string;
    solvedProblems?: string[];
    isFallback?: boolean;
  },
  trackInfo?: {
    track?: 'market_best' | 'campus_shelf' | 'fresh_trend';
    trackName?: string;
    trackRank?: number;
  }
): CuratedBookItem {
  const cnu = candidate.cnu;
  const bookstore = candidate.bookstore || candidate.aladin;
  const cleanIsbn = bookstore?.isbn || cnu.isbn || '';
  const rankingBadge = bookstore?.rankingBadge;
  const reviews = bookstore?.reviews;

  return {
    rank,
    track: trackInfo?.track,
    trackName: trackInfo?.trackName,
    trackRank: trackInfo?.trackRank || rank,
    id: cnu.controlNo,
    isbn: cleanIsbn,
    title: cnu.title,
    author: cnu.author,
    publisher: cnu.publisher,
    pubYear: cnu.pubYear,
    coverUrl: bookstore?.coverUrl || cnu.coverUrl,
    rating: bookstore?.rating || 0,
    salesPoint: bookstore?.salesPoint || 0,
    rankingBadge,
    reviews,
    callNumber: cnu.callNumber || '',
    location: cnu.location || '',
    status: cnu.isAvailable ? 'AVAILABLE' : 'CHECKED_OUT',
    toc: (bookstore?.toc || '')
      .replace(/&lt;\s*\/?\s*br\s*\/?\s*&gt;/gi, '\n')
      .replace(/<\s*\/?\s*br\s*\/?\s*>/gi, '\n')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim(),
    aiCuration: ai,
    links: {
      cnuDetailUrl: cnu.cnuDetailUrl,
      cnuPurchaseRequestUrl: `https://lib.jnu.ac.kr/service/purchase/request?title=${encodeURIComponent(cnu.title)}`,
      affiliateShopUrl: `https://www.yes24.com/Product/Search?domain=ALL&query=${encodeURIComponent(cleanIsbn || cnu.title)}`,
    },
  };
}
