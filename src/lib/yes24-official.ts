/**
 * YES24 공식 Open API (https://developers.yes24.com)
 * - detail=Y 로 판매지수(salePoint)·평점(starScore)·목차·책 소개까지 받음
 * - 기본키 한도: 초당 10회, 하루 2만 회 → 호출 시작 간격을 110ms로 띄움
 * - 운영 정책: 서비스에 필요한 범위의 캐싱은 허용, 전체 도서 DB 축적은 금지
 */

export interface Yes24Item {
  itemId?: number;
  title: string;
  subTitle?: string | null;
  author?: string;
  publisher?: string;
  isbn13?: string;
  publishDate?: string;
  goodsSortNm?: string;
  salePoint?: number;
  starScore?: number;
  cover?: string;
  link?: string;
  contentDetail?: { bookIntroduction?: string | null; tableOfContents?: string | null } | null;
}

export interface Yes24Category {
  id: string;
  path: string; // 예: "자기계발>인간관계"
}

const BASE = 'https://apis.yes24.com/v1';
let nextSlot = 0;

async function callYes24(path: string): Promise<any> {
  const key = process.env.YES24_API_KEY;
  if (!key) return null;
  const now = Date.now();
  const start = Math.max(now, nextSlot);
  nextSlot = start + 110;
  if (start > now) await new Promise((r) => setTimeout(r, start - now));
  try {
    const res = await fetch(`${BASE}/${path}`, {
      headers: { 'X-Api-Key': key, Accept: 'application/json' },
      signal: AbortSignal.timeout(6000),
      cache: 'no-store',
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** 국내도서만, ISBN 있는 상품만 */
function books(json: any): Yes24Item[] {
  const items: Yes24Item[] = json?.data?.items || [];
  return items.filter((i) => i.isbn13 && (i.goodsSortNm || '').startsWith('국내도서'));
}

export async function yes24Search(query: string, pageSize = 30): Promise<Yes24Item[]> {
  return books(await callYes24(`goods/itemList?query=${encodeURIComponent(query)}&pageSize=${pageSize}&detail=Y`));
}

export async function yes24DetailByIsbn(isbn: string): Promise<Yes24Item | null> {
  return books(await callYes24(`goods/itemDetail?searchType=ISBN13&query=${encodeURIComponent(isbn)}&detail=Y`))[0] || null;
}

export async function yes24Bestseller(categoryId: string, pageSize = 100): Promise<Yes24Item[]> {
  return books(await callYes24(`category/bestseller?categoryId=${encodeURIComponent(categoryId)}&pageSize=${pageSize}&detail=Y`));
}

let categoryCache: { at: number; list: Yes24Category[] } | null = null;

/** 국내도서 2단계 분야 목록 (예: 자기계발>인간관계). 하루 캐시 */
export async function yes24Categories(): Promise<Yes24Category[]> {
  if (categoryCache && Date.now() - categoryCache.at < 24 * 3600 * 1000) return categoryCache.list;
  const json = await callYes24('category/list');
  const all: Array<{ categoryId: string; categoryFullPath: string }> = json?.data?.data || [];
  const list = all
    .filter((c) => c.categoryFullPath.startsWith('국내도서>') && c.categoryFullPath.split('>').length === 3)
    .map((c) => ({ id: c.categoryId, path: c.categoryFullPath.replace('국내도서>', '') }));
  if (list.length) categoryCache = { at: Date.now(), list };
  return list;
}
