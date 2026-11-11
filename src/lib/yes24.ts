import * as cheerio from 'cheerio';

/**
 * YES24 Developers API Client (https://developers.yes24.com)
 * Uses YES24 Official Goods API & Community Modules:
 * - /v1/goods/itemList (상품 검색 & 목차 & 판매정보)
 * - /Product/addModules/BestSellerRank_Book (실측 랭킹 뱃지)
 * - /Product/communityModules/GoodsReviewList (실제 구매자 후기)
 */

export interface Yes24Review {
  title: string;
  content: string;
  author: string;
  date: string;
  rating: number; // 10점 만점
}

export interface Yes24BookInfo {
  isbn: string;
  goodsNo?: string;
  title: string;
  author: string;
  publisher: string;
  coverUrl: string;
  rating: number;         // 10점 만점 환산 (예: 9.6)
  salesPoint: number;     // 판매지수
  toc: string;            // 상세 목차 (TOC)
  description: string;    // 책 소개
  categoryName?: string;  // 카테고리 (예: "국내도서-IT 모바일")
  rankingBadge?: {
    isBest: boolean;
    rankingText: string;  // 예: "컴퓨터 공학 75위"
  };
  reviews?: Yes24Review[];
}

/**
 * Fetch official bestseller rank badge for this book from Yes24
 */
export async function fetchYes24Ranking(
  goodsNo: string,
  categoryNumber = '001001003031004'
): Promise<{ isBest: boolean; rankingText: string } | null> {
  try {
    const url = `https://www.yes24.com/Product/addModules/BestSellerRank_Book/${goodsNo}/?categoryNumber=${categoryNumber}&FreePrice=N`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': `https://www.yes24.com/product/goods/${goodsNo}`,
      },
      signal: AbortSignal.timeout(2500),
      next: { revalidate: 86400 },
    });

    if (!res.ok) return null;
    const html = await res.text();
    if (!html || !html.includes('베스트')) return null;

    const $ = cheerio.load(html);
    const isBest = $('dt').text().trim().includes('베스트') || $('.gd_best').length > 0;
    const rankingText = $('dd a').text().trim() || $('dd').text().trim();

    if (isBest && rankingText) {
      return { isBest: true, rankingText };
    }
    return null;
  } catch (err) {
    return null;
  }
}

/**
 * Fetch real user reviews from Yes24 Goods Review module
 */
export async function fetchYes24Reviews(goodsNo: string): Promise<Yes24Review[]> {
  try {
    const url = `https://www.yes24.com/Product/communityModules/GoodsReviewList/${goodsNo}?goodsSetYn=N&Sort=1&PageNumber=1`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': `https://www.yes24.com/product/goods/${goodsNo}`,
      },
      signal: AbortSignal.timeout(2500),
      next: { revalidate: 86400 },
    });

    if (!res.ok) return [];
    const html = await res.text();
    if (!html || html.length < 500) return [];

    const $ = cheerio.load(html);
    const reviews: Yes24Review[] = [];

    $('.reviewInfoGrp').each((_, el) => {
      if (reviews.length >= 5) return;
      const title = $(el).find('.review_title .txt').text().trim();
      const content = $(el).find('.review_cont').text().replace(/\s+/g, ' ').trim();
      const author = $(el).find('.review_info .review_mem, .review_info .mem').first().text().trim() || '구매 독자';
      const date = $(el).find('.review_info .txt_date').first().text().trim();
      const ratingText = $(el).find('.review_rating .yes_b, .review_point .yes_b').first().text().trim();

      if (content || title) {
        reviews.push({
          title,
          content: content.substring(0, 300),
          author: author.replace(/([가-힣a-zA-Z0-9]{2})[가-힣a-zA-Z0-9]+/, '$1**'),
          date: date || '최근 구매자',
          rating: ratingText && Number.isFinite(Number(ratingText)) ? Number(ratingText) : 0, // 0 = 평점 미확인
        });
      }
    });

    return reviews;
  } catch (err) {
    return [];
  }
}

export async function enrichBookWithYes24Community(
  goodsNo: string
): Promise<{ rankingBadge?: { isBest: boolean; rankingText: string }; reviews?: Yes24Review[] }> {
  if (!goodsNo) return {};
  const [rankRes, reviewRes] = await Promise.allSettled([
    fetchYes24Ranking(goodsNo),
    fetchYes24Reviews(goodsNo),
  ]);
  return {
    rankingBadge: rankRes.status === 'fulfilled' && rankRes.value ? rankRes.value : undefined,
    reviews: reviewRes.status === 'fulfilled' && reviewRes.value ? reviewRes.value : [],
  };
}

export async function fetchYes24BookInfo(
  isbn: string,
  fallbackTitle = '',
  includeCommunity = false
): Promise<Yes24BookInfo | null> {
  const apiKey = process.env.YES24_API_KEY;
  if (!apiKey) {
    return null;
  }

  try {
    const searchTarget = isbn || fallbackTitle;
    if (!searchTarget) return null;

    const cleanIsbn = isbn ? isbn.replace(/[^0-9X]/gi, '') : '';
    const cleanTitle = fallbackTitle.replace(/\([^)]*\)|\[[^\]]*\]/g, '').split(/[:\-=—/]/)[0].trim();
    const query = cleanIsbn || cleanTitle;

    // 1. Goods Search (Uses 'query=' parameter confirmed by Yes24 API)
    const searchUrl = `https://apis.yes24.com/v1/goods/itemList?query=${encodeURIComponent(query)}&pageSize=1`;
    const res = await fetch(searchUrl, {
      headers: {
        'X-Api-Key': apiKey,
        'Accept': 'application/json',
      },
      signal: AbortSignal.timeout(2500), // 2.5 second fast-fail timeout
      next: { revalidate: 86400 }, // Cache for 24 hours
    });

    if (!res.ok) {
      console.warn(`[Yes24 API] Search failed with status ${res.status}`);
      return null;
    }

    const data = await res.json();
    const item = data?.data?.items?.[0] || data?.items?.[0];
    if (!item) {
      return null;
    }

    // Yes24 itemList already embeds contentDetail with full TOC and bookIntroduction!
    const toc = item.contentDetail?.tableOfContents || item.contents || '';
    const description = item.contentDetail?.bookIntroduction || item.description || '';

    // Rating in Yes24 (5-star or custom) -> standard 10 scale (0 if unavailable)
    const rawRating = Number(item.goodsReviewPoint || item.rating || 0);
    const rating10 = rawRating > 0 ? (rawRating <= 5 ? Number((rawRating * 2).toFixed(1)) : Number(rawRating.toFixed(1))) : 0;

    const goodsNo = item.itemId ? String(item.itemId) : undefined;
    let rankingBadge: { isBest: boolean; rankingText: string } | null = null;
    let reviews: Yes24Review[] = [];

    // Fetch ranking badge and reviews only when explicitly requested (Two-Phase Lazy Enrichment)
    if (includeCommunity && goodsNo) {
      const comm = await enrichBookWithYes24Community(goodsNo);
      rankingBadge = comm.rankingBadge || null;
      reviews = comm.reviews || [];
    }

    return {
      isbn: item.isbn13 || item.isbn10 || cleanIsbn,
      goodsNo,
      title: item.title || fallbackTitle,
      author: item.author || '',
      publisher: item.publisher || '',
      coverUrl: item.cover || '',
      rating: rating10,
      salesPoint: Number(item.salesPoint || item.saleCount || 0),
      toc: toc,
      description: description,
      categoryName: item.goodsSortNm,
      rankingBadge: rankingBadge || undefined,
      reviews: reviews.length > 0 ? reviews : [],
    };
  } catch (error) {
    console.warn('[Yes24 API] Request failed or timed out:', error);
    return null;
  }
}

/**
 * Bulk search books from YES24 Developers API (pageSize up to 100 in 1 HTTP call)
 */
export async function fetchYes24BulkSearch(
  query: string,
  pageSize = 50
): Promise<Yes24BookInfo[]> {
  const apiKey = process.env.YES24_API_KEY;
  if (!apiKey || !query.trim()) return [];

  try {
    const cleanQ = query.trim();
    const url = `https://apis.yes24.com/v1/goods/itemList?query=${encodeURIComponent(cleanQ)}&pageSize=${pageSize}`;
    const res = await fetch(url, {
      headers: {
        'X-Api-Key': apiKey,
        'Accept': 'application/json',
      },
      signal: AbortSignal.timeout(3500),
      next: { revalidate: 86400 },
    });

    if (!res.ok) return [];
    const data = await res.json();
    const items = (data?.data?.items || data?.items || []).filter(
      (it: any) => it.goodsType === '도서'
    );

    return items.map((item: any) => {
      const toc = item.contentDetail?.tableOfContents || item.contents || '';
      const description = item.contentDetail?.bookIntroduction || item.description || '';
      const rawRating = Number(item.goodsReviewPoint || item.rating || 0);
      const rating10 = rawRating > 0 ? (rawRating <= 5 ? Number((rawRating * 2).toFixed(1)) : Number(rawRating.toFixed(1))) : 0;

      return {
        isbn: item.isbn13 || item.isbn10 || '',
        goodsNo: item.itemId ? String(item.itemId) : undefined,
        title: item.title || '',
        author: item.author || '',
        publisher: item.publisher || '',
        coverUrl: item.cover || '',
        rating: rating10,
        salesPoint: Number(item.salesPoint || item.saleCount || 0),
        toc,
        description,
        categoryName: item.goodsSortNm,
      };
    });
  } catch (err) {
    console.warn('[Yes24 Bulk API] Request failed or timed out:', err);
    return [];
  }
}

/**
 * Official YES24 Major Academic & Practical Discipline Category Number Map
 */
export const YES24_CATEGORY_MAP: Record<string, string> = {
  // 글쓰기 / 작문 / 독서
  '글쓰기': '001001019016',
  '글짓기': '001001019016',
  '작문': '001001019016',
  '문장': '001001019016',
  '작법': '001001019016',
  '논술': '001001019016',
  '필사': '001001019016',
  '독서': '001001019017',
  '책읽기': '001001019017',
  '비평': '001001019017',
  '서평': '001001019017',

  // 인문 / 철학 / 심리
  '인문': '001001019',
  '인문학': '001001019',
  '철학': '001001019003',
  '사상': '001001019003',
  '윤리': '001001019012',
  '논리': '001001019011',
  '논리학': '001001019011',
  '심리': '001001019004',
  '심리학': '001001019004',

  // 자기계발 / 성공 / 습관 / 시간관리 / 처세
  '자기계발': '001001026',
  '습관': '001001026002',
  '시간관리': '001001026002',
  '처세': '001001026008',
  '인간관계': '001001026008',
  '대화': '001001026008',
  '화술': '001001026008',
  '성공': '001001026',

  // 경제 / 경영 / 마케팅
  '경영': '001001025',
  '경영학': '001001025',
  '마케팅': '001001025',
  '경제': '001001025',
  '경제학': '001001025',
  '투자': '001001025',
  '주식': '001001025',
  '재테크': '001001025',

  // 사회 / 정치 / 역사
  '사회': '001001022',
  '사회학': '001001022',
  '정치': '001001022',
  '외교': '001001022',
  '행정': '001001022',
  '법학': '001001022',
  '역사': '001001010',
  '한국사': '001001010',
  '세계사': '001001010',

  // 컴퓨터 / IT / 인공지능
  '컴퓨터': '001001003',
  'it': '001001003',
  '코딩': '001001003',
  '프로그래밍': '001001003',
  '인공지능': '001001003019',
  'ai': '001001003019',
  '머신러닝': '001001003019',
  '딥러닝': '001001003019',

  // 문학 / 소설 / 시 / 에세이
  '문학': '001001046',
  '소설': '001001046',
  '한국소설': '001001046',
  '세계소설': '001001046',
  '시': '001001046',
  '에세이': '001001046',
  '수필': '001001046',

  // 자연과학 / 예술 / 디자인
  '자연과학': '001001002',
  '과학': '001001002',
  '물리': '001001002',
  '수학': '001001002',
  '예술': '001001007',
  '미술': '001001007',
  '디자인': '001001007002',

  // 어학 / 외국어 / 어휘
  '어휘': '001001019016',
  '어학': '001001004',
  '영어': '001001004',
  '토익': '001001004',
  '일본어': '001001004',
  '중국어': '001001004',
};

/**
 * Fetch official category bestsellers from YES24 in a single 200ms HTTP call
 */
export async function fetchYes24CategoryBestseller(
  categoryCode: string,
  pageSize = 40
): Promise<Yes24BookInfo[]> {
  try {
    const url = `https://www.yes24.com/Product/Category/BestSeller?categoryNumber=${categoryCode}&pageNumber=1&pageSize=${pageSize}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(3500),
      next: { revalidate: 86400 },
    });

    if (!res.ok) return [];
    const html = await res.text();
    const $ = cheerio.load(html);
    const books: Yes24BookInfo[] = [];

    const seenGoodsNo = new Set<string>();

    $('li[data-goods-no], .itemUnit, tr[data-goods-no]').each((_, el) => {
      if (books.length >= pageSize) return;
      const goodsNo =
        $(el).attr('data-goods-no') ||
        $(el).find('a[href*="/product/goods/"]').attr('href')?.match(/goods\/(\d+)/)?.[1] ||
        '';
      if (goodsNo && seenGoodsNo.has(goodsNo)) return;
      if (goodsNo) seenGoodsNo.add(goodsNo);

      const title = $(el).find('.gd_name').text().replace(/\s+/g, ' ').trim();
      if (!title) return;

      const author = $(el).find('.info_auth a, .authPub .auth a, .authPub .auth').first().text().trim() || '저자 미상';
      const publisher = $(el).find('.info_pub a, .authPub .pub a, .authPub .pub').first().text().trim() || '';
      const ratingText = $(el).find('.rating_grade .yes_b, .info_rating .yes_b').first().text().trim();
      const rawRating = parseFloat(ratingText);
      const rating10 = rawRating > 0 ? (rawRating <= 5 ? Number((rawRating * 2).toFixed(1)) : Number(rawRating.toFixed(1))) : 0;

      const salesText = $(el).find('.saleNum').text().replace(/[^0-9]/g, '');
      const salesPoint = parseInt(salesText, 10) || 0;

      let coverUrl = $(el).find('img.lazy, .img_bdr img').attr('data-original') || $(el).find('img').attr('src') || '';
      if (coverUrl.startsWith('//')) coverUrl = `https:${coverUrl}`;

      const rankText = $(el).find('.ico_rank, .rankNum').first().text().trim() || `${books.length + 1}위`;

      books.push({
        isbn: '',
        goodsNo,
        title,
        author,
        publisher,
        coverUrl,
        rating: rating10,
        salesPoint,
        toc: '',
        description: '',
        rankingBadge: {
          isBest: true,
          rankingText: `YES24 베스트 ${rankText}`,
        },
      });
    });

    return books;
  } catch (err) {
    console.warn('[Yes24 Category Bestseller] Request failed or timed out:', err);
    return [];
  }
}

/**
 * Smart Market Books Harvester:
 * - Checks query, correctedQuery, and related keywords against YES24 category bestsellers
 * - If matches a broad discipline, fetches official Category Bestsellers (50 books)
 * - If query is a specific tool or niche keyword, falls back to Developers API keyword search
 */
export async function fetchYes24MarketBooks(
  queryOrKeywords: string | string[],
  pageSize = 50,
  categoryCode?: string
): Promise<Yes24BookInfo[]> {
  // 1. Dynamic AI-inferred YES24 Category Bestseller has top priority!
  if (categoryCode && /^\d+$/.test(categoryCode.trim())) {
    const catBooks = await fetchYes24CategoryBestseller(categoryCode.trim(), pageSize);
    if (catBooks.length > 0) {
      return catBooks;
    }
  }

  const keywords = (Array.isArray(queryOrKeywords) ? queryOrKeywords : [queryOrKeywords])
    .map((k) => (k || '').trim().toLowerCase())
    .filter(Boolean);

  if (keywords.length === 0) return [];

  // 2. Exact match across category dictionary
  for (const kw of keywords) {
    if (YES24_CATEGORY_MAP[kw]) {
      const catBooks = await fetchYes24CategoryBestseller(YES24_CATEGORY_MAP[kw], pageSize);
      if (catBooks.length > 0) {
        return catBooks;
      }
    }
  }

  // 3. Substring match across known categories (sort longer keys first to prevent partial word collisions)
  // 한 글자 키('시')나 영문 약어('ai','it')는 부분 문자열로 매칭하면 '시스템','digital' 같은 오매칭이 생기므로
  // 2글자 이상 한글 키만 부분 매칭하고, 그 외에는 공백 단위 토큰 일치만 허용한다.
  const sortedEntries = Object.entries(YES24_CATEGORY_MAP).sort((a, b) => b[0].length - a[0].length);
  const isSubstringSafeKey = (key: string) => key.length >= 2 && /^[가-힣]+$/.test(key);
  for (const kw of keywords) {
    const tokens = kw.split(/\s+/);
    for (const [rawKey, code] of sortedEntries) {
      const key = rawKey.toLowerCase();
      const matched = tokens.includes(key) || (isSubstringSafeKey(key) && kw.includes(key));
      if (matched) {
        const catBooks = await fetchYes24CategoryBestseller(code, pageSize);
        if (catBooks.length > 0) {
          return catBooks;
        }
      }
    }
  }

  // 4. Fallback to Developers API keyword search with primary keyword
  const primary = keywords[0];
  const apiBooks = await fetchYes24BulkSearch(primary, pageSize);
  if (apiBooks.length > 0) {
    return apiBooks;
  }

  // 5. Fallback to secondary keywords if primary returned 0
  for (let i = 1; i < keywords.length; i++) {
    const fallbackBooks = await fetchYes24BulkSearch(keywords[i], pageSize);
    if (fallbackBooks.length > 0) {
      return fallbackBooks;
    }
  }

  return [];
}
