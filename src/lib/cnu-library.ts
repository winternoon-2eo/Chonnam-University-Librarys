import https from 'node:https';
import * as cheerio from 'cheerio';

export type CampusType = 'gwangju' | 'yeosu' | 'all';

export interface CnuSearchOptions {
  campus?: CampusType;
  maxResults?: number;
  fromYear?: number;
  cpp?: number; // count per page (default: 50)
  pageCount?: number; // number of pages to fetch (default: 2 -> up to 100 books)
}

export interface CnuBookSearchResult {
  controlNo: string;
  title: string;
  author: string;
  publisher: string;
  pubYear: string;
  coverUrl: string;
  statusText: string;
  isAvailable: boolean;
  location?: string;
  campus?: CampusType;
  callNumber?: string;
  isbn?: string;
  cnuDetailUrl: string;
}

export interface CnuBookDetail {
  controlNo: string;
  title: string;
  author: string;
  publisher: string;
  pubYear: string;
  isbn: string;
  callNumber: string;
  location: string;
  campus: CampusType;
  isAvailable: boolean;
  statusText: string;
  returnDueDate?: string;
  coverUrl?: string;
  cnuDetailUrl: string;
}

// 쿠키는 이름별로 최신 값 하나만 유지 (예전엔 응답마다 이어 붙여 헤더가 끝없이 커졌고,
// 서버가 요청을 거부해 검색 결과가 0권이 되는 문제가 있었음)
const cnuCookieJar = new Map<string, string>();
const cookieString = () => Array.from(cnuCookieJar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
function storeCookies(raw: string[] | undefined): string {
  if (!raw) return '';
  const pairs = raw.map((c) => c.split(';')[0]).filter((p) => p.includes('='));
  for (const p of pairs) {
    const i = p.indexOf('=');
    cnuCookieJar.set(p.slice(0, i).trim(), p.slice(i + 1).trim());
  }
  return pairs.join('; ');
}

/**
 * Resilient HTTP fetcher for CNU Library servers (handles university TLS/keep-alive quirks & WAF challenge redirects)
 */
function fetchHttps(
  url: string,
  extraCookie = '',
  maxRedirects = 3
): Promise<{ status: number; data: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const cookieHeader = [cookieString(), extraCookie].filter(Boolean).join('; ');

    const headers: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json,*/*;q=0.8',
      'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
      'Connection': 'close',
    };
    if (cookieHeader) {
      headers['Cookie'] = cookieHeader;
    }

    const options: https.RequestOptions = {
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers,
      rejectUnauthorized: false,
    };

    const req = https.request(options, (res) => {
      // Capture Set-Cookie headers from CNU Library WAF challenge
      const newCookies = storeCookies(res.headers['set-cookie']);

      // Follow 301, 302, 307, 308 redirects with cookies
      if (
        (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) &&
        res.headers.location &&
        maxRedirects > 0
      ) {
        let redirectUrl = res.headers.location;
        // 로그인 화면으로 보내면(하루 이용 한도 초과·해외 IP 등) 결과 0권으로 오해하지 않게 오류로 알림
        if (/\/login\b|ssoLogin|sso\.jnu|idpm\.jnu/i.test(redirectUrl)) {
          res.resume();
          cnuLoginWallAt = Date.now();
          return reject(new Error(`CNU_LOGIN_REQUIRED${/dailyLimit/i.test(redirectUrl) ? ':dailyLimit' : ''}`));
        }
        if (!redirectUrl.startsWith('http')) {
          redirectUrl = `${parsed.protocol}//${parsed.host}${redirectUrl.startsWith('/') ? '' : '/'}${redirectUrl}`;
        }
        res.resume();
        return fetchHttps(redirectUrl, newCookies, maxRedirects - 1).then(resolve).catch(reject);
      }

      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 200, data }));
    });

    req.setTimeout(8000, () => {
      req.destroy(new Error('Connection timeout to CNU library'));
    });

    req.on('error', (e) => reject(e));
    req.end();
  });
}

/** 전남대가 마지막으로 로그인 화면(하루 한도 등)으로 보낸 시각 */
let cnuLoginWallAt = 0;
/** 최근 10분 안에 전남대가 로그인 화면으로 막았는지 */
export function cnuLoginWallRecent(): boolean {
  return Date.now() - cnuLoginWallAt < 10 * 60 * 1000;
}

async function fetchWithRetry(url: string, retries = 2): Promise<{ status: number; data: string }> {
  // 연결 끊김(ECONNRESET 등)은 한 번 더 시도. 로그인 화면으로 막힌 경우는 다시 시도해도 같으므로 바로 실패
  const tries = Math.max(retries, 3);
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      return await fetchHttps(url);
    } catch (err: any) {
      if (attempt === tries || String(err?.message).startsWith('CNU_LOGIN_REQUIRED')) throw err;
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  throw new Error('Failed after retries');
}

/**
 * Parse CNU search result HTML into structured CnuBookSearchResult items
 */
function parseSearchResultHtml(
  html: string,
  campus: CampusType = 'gwangju'
): CnuBookSearchResult[] {
  const $ = cheerio.load(html);
  const results: CnuBookSearchResult[] = [];

  $('.resultList > li.items').each((_, el) => {
    const $item = $(el);
    const detailLink = $item.find('a[href*="/search/detail/"]').first();
    const rawHref = detailLink.attr('href') || '';
    const controlNoMatch = rawHref.match(/\/search\/detail\/(CAT[A-Z0-9]+)/i);
    const controlNo = controlNoMatch ? controlNoMatch[1] : '';

    if (!controlNo) return;

    let title = '';
    $item.find('a[href*="/search/detail/"]').each((__, a) => {
      const linkText = $(a).text().replace(/\s+/g, ' ').trim();
      if (linkText && !linkText.includes('선택') && !linkText.includes('표지이미지') && !title) {
        title = linkText;
      }
    });

    let author = '';
    let publisher = '';
    let pubYear = '';

    $item.find('dl dd').each((__, dd) => {
      const prevDt = $(dd).prev('dt').text().trim();
      const text = $(dd).text().replace(/\s+/g, ' ').trim();
      if (prevDt.includes('서명') && !title) title = text;
      if (prevDt.includes('저자') && !author) author = text;
      if (prevDt.includes('발행처') && !publisher) publisher = text;
      if (prevDt.includes('발행년') && !pubYear) pubYear = text;
    });

    const statusText = $item.find('.availableBtn, a[href="#previewLocation"]').text().replace(/\s+/g, ' ').trim();

    // Campus classification from holding location text
    const isYeosu = /여수/.test(statusText);
    const isGwangju = /중앙도서관|정보마루|본관|의학|법학/.test(statusText);

    if (campus === 'yeosu' && !isYeosu) return;
    if (campus === 'gwangju' && isYeosu && !isGwangju) return;

    const detectedCampus: CampusType = isYeosu && !isGwangju ? 'yeosu' : (isGwangju && !isYeosu ? 'gwangju' : 'all');
    const isAvailable = statusText.includes('대출가능');

    let coverUrl = $item.find('img').attr('src') || '';
    if (coverUrl.startsWith('/')) {
      coverUrl = `https://lib.jnu.ac.kr${coverUrl}`;
    }

    results.push({
      controlNo,
      title,
      author: author || '저자 미상',
      publisher: publisher || '출판사 정보 없음',
      pubYear: pubYear || new Date().getFullYear().toString(),
      coverUrl,
      statusText: statusText || '상태 확인 필요',
      isAvailable,
      campus: detectedCampus,
      cnuDetailUrl: `https://lib.jnu.ac.kr/search/detail/${controlNo}`,
    });
  });

  return results;
}

/**
 * Search CNU Library with campus filtering, pagination (cpp=50), and recent monographs filter
 */
export async function searchCnuLibrary(
  query: string,
  options: CnuSearchOptions = {}
): Promise<CnuBookSearchResult[]> {
  const {
    campus = 'gwangju',
    maxResults = 50,
    fromYear = 0,
    cpp = 50,
    pageCount = 2,
    searchField = 'TOTAL',
  } = options as any;

  try {
    const campusParam = campus === 'yeosu' ? '&bk_2=jttjvyjttj' : '';
    const cleanQ = query.trim();
    if (!cleanQ) return [];

    const siParam = searchField === 'AUTHOR' ? '&si=2' : '&si=TOTAL';
    const yearFilter = fromYear > 0 ? `&bk_rf=${fromYear}` : '';
    const pagePromises: Promise<CnuBookSearchResult[]>[] = [];
    for (let p = 1; p <= pageCount; p++) {
      const searchUrl = `https://lib.jnu.ac.kr/search/tot/result?pn=${p}&st=KWRD${siParam}&q=${encodeURIComponent(cleanQ)}&bk_0=jttjmjttj${yearFilter}&cpp=${cpp}${campusParam}`;
      pagePromises.push(
        fetchWithRetry(searchUrl, 2)
          .then((res) => (res.status === 200 ? parseSearchResultHtml(res.data, campus) : []))
          .catch(() => [])
      );
    }

    const pageResults = await Promise.all(pagePromises);
    const seen = new Set<string>();
    const combined: CnuBookSearchResult[] = [];

    for (const list of pageResults) {
      for (const item of list) {
        if (!seen.has(item.controlNo)) {
          seen.add(item.controlNo);
          combined.push(item);
          if (combined.length >= maxResults) break;
        }
      }
      if (combined.length >= maxResults) break;
    }

    return combined;
  } catch (error) {
    console.error(`[CNU Library] Error searching for '${query}':`, error);
    return [];
  }
}

/**
 * ISBN으로 소장 여부 확인 (전방일치 검색, 전자자료 제외). 결과가 있으면 소장.
 */
export async function searchCnuByIsbn(
  isbn: string,
  campus: CampusType = 'gwangju'
): Promise<CnuBookSearchResult[]> {
  const clean = (isbn || '').replace(/[^0-9X]/gi, '');
  if (clean.length < 10) return [];
  try {
    const campusParam = campus === 'yeosu' ? '&bk_2=jttjvyjttj' : '';
    const url = `https://lib.jnu.ac.kr/search/tot/result?pn=1&st=FRNT&si=6&q=${clean}&bk_0=jttjmjttj&cpp=5${campusParam}`;
    const res = await fetchWithRetry(url, 2);
    if (res.status !== 200) return [];
    return parseSearchResultHtml(res.data, campus).filter((b) => !b.title.includes('[전자자료]'));
  } catch {
    return [];
  }
}

/**
 * MARC에서 ISBN(020)과 내용주기 목차(505)만 가져오기
 */
export async function getCnuMarcInfo(controlNo: string): Promise<{ isbn: string; toc: string }> {
  try {
    const cleanId = controlNo.replace(/^CATTOT/, 'CAT');
    const res = await fetchWithRetry(`https://lib.jnu.ac.kr/search/media/ajax/marc/${cleanId}`, 2);
    if (res.status !== 200 || !res.data) return { isbn: '', toc: '' };
    const arr = JSON.parse(res.data);
    if (!Array.isArray(arr)) return { isbn: '', toc: '' };
    const $m = cheerio.load(`<table>${arr.map((d: any) => d.data || '').join('')}</table>`);
    let isbn = '';
    const toc: string[] = [];
    $m('tr').each((_, tr) => {
      const tag = $m(tr).find('th').text().trim();
      const val = $m(tr).find('td').last().text().replace(/\s+/g, ' ').trim();
      if (tag === '020' && !isbn) isbn = val.match(/97[89]\d{10}/)?.[0] || '';
      if (tag === '505') toc.push(val);
    });
    return { isbn, toc: toc.join(' ') };
  } catch {
    return { isbn: '', toc: '' };
  }
}

/**
 * Search CNU Library by DDC/KDC call number prefix (same shelf discovery)
 */
export async function searchCnuLibraryByCallNo(
  callNoPrefix: string,
  options: CnuSearchOptions = {}
): Promise<CnuBookSearchResult[]> {
  const {
    campus = 'gwangju',
    maxResults = 30,
    fromYear = 0,
    cpp = 50,
  } = options;

  try {
    const cleanPrefix = callNoPrefix.trim().replace(/\*+$/, '');
    if (!cleanPrefix) return [];

    const campusParam = campus === 'yeosu' ? '&bk_2=jttjvyjttj' : '';
    const yearFilter = fromYear > 0 ? `&bk_rf=${fromYear}` : '';
    const searchUrl = `https://lib.jnu.ac.kr/search/tot/result?pn=1&st=KWRD&si=6&q=${encodeURIComponent(cleanPrefix + '*')}&bk_0=jttjmjttj${yearFilter}&cpp=${cpp}${campusParam}`;


    const res = await fetchWithRetry(searchUrl, 2);
    if (res.status !== 200) return [];

    const list = parseSearchResultHtml(res.data, campus);
    return list.slice(0, maxResults);
  } catch (error) {
    console.error(`[CNU Library] Error searching callNo '${callNoPrefix}':`, error);
    return [];
  }
}

/**
 * Fetch detailed holding, MARC fields, and ISBN for a specific book with campus awareness
 */
export async function getCnuBookDetail(
  controlNo: string,
  campus: CampusType = 'gwangju'
): Promise<Partial<CnuBookDetail>> {
  try {
    const cleanId = controlNo.replace(/^CATTOT/, 'CAT');
    const marcUrl = `https://lib.jnu.ac.kr/search/media/ajax/marc/${cleanId}`;
    const marcRes = await fetchWithRetry(marcUrl, 2);

    let isbn = '';
    let callNumber = '';

    if (marcRes.status === 200 && marcRes.data) {
      try {
        const marcJson = JSON.parse(marcRes.data);
        if (Array.isArray(marcJson)) {
          const marcHtml = marcJson.map((d) => d.data || '').join('');
          const $m = cheerio.load(`<table>${marcHtml}</table>`);

          $m('tr').each((_, tr) => {
            const tag = $m(tr).find('th').text().trim();
            const val = $m(tr).find('td').last().text().trim();

            if (tag === '020' && !isbn) {
              const match = val.match(/\b(97[89]\d{10}|\d{10})\b/);
              if (match) isbn = match[1];
            }
            if (tag === '090' && !callNumber) {
              callNumber = val.replace(/[▼a-z]/gi, ' ').replace(/\s+/g, ' ').trim();
            }
          });
        }
      } catch (parseErr) {
        console.warn(`[CNU Library] MARC parse error for ${controlNo}:`, parseErr);
      }
    }

    // Detail holding page
    const detailUrl = `https://lib.jnu.ac.kr/search/detail/${controlNo}`;
    const detailRes = await fetchWithRetry(detailUrl, 2);

    let location = campus === 'yeosu' ? '여수캠퍼스도서관' : '중앙도서관[정보마루]';
    let isAvailable = false;
    let returnDueDate: string | undefined;
    let foundCampusMatch = false;

    if (detailRes.status === 200) {
      const $d = cheerio.load(detailRes.data);

      $d('table tr').each((_, tr) => {
        const rowText = $d(tr).text().replace(/\s+/g, ' ').trim();
        if (!rowText.includes('대출중') && !rowText.includes('대출가능')) return;

        const rowHasYeosu = /여수/.test(rowText);
        const rowHasGwangju = /중앙도서관|정보마루|본관|의학|법학/.test(rowText);

        const isTargetCampus =
          campus === 'all' ||
          (campus === 'yeosu' && rowHasYeosu) ||
          (campus === 'gwangju' && rowHasGwangju);

        if (isTargetCampus && (!foundCampusMatch || !isAvailable)) {
          foundCampusMatch = true;
          if (rowText.includes('대출가능')) {
            isAvailable = true;
            returnDueDate = undefined;
          } else if (rowText.includes('대출중') && !isAvailable) {
            isAvailable = false;
            const dateMatch = rowText.match(/\d{4}[-.]\d{2}[-.]\d{2}/);
            if (dateMatch) returnDueDate = dateMatch[0];
          }

          if (rowHasYeosu) {
            location = '여수캠퍼스도서관';
          } else if (rowText.includes('정보마루')) {
            location = '중앙도서관[정보마루]';
          } else if (rowText.includes('본관')) {
            const locMatch = rowText.match(/중앙도서관\[본관\]\s*\d*자료실[^\s]*/);
            location = locMatch ? locMatch[0] : '중앙도서관[본관]';
          } else {
            const genericMatch = rowText.match(/(중앙도서관|의학도서관|법학도서관)[^\s/]*/);
            if (genericMatch) location = genericMatch[0];
          }
        }
      });
    }

    // 상세 페이지에서 대상 캠퍼스 소장 행을 찾지 못하면 상태를 단정하지 않는다 (호출 측이 목록 상태를 유지)
    return {
      controlNo,
      isbn,
      callNumber,
      location: foundCampusMatch ? location : undefined,
      campus,
      isAvailable: foundCampusMatch ? isAvailable : undefined,
      returnDueDate,
      cnuDetailUrl: detailUrl,
    };
  } catch (err) {
    console.error(`[CNU Library] Failed to fetch book detail for ${controlNo}:`, err);
    // 조회 실패 시 가짜 청구기호/대출가능 상태를 만들지 않는다
    return {
      controlNo,
      campus,
      cnuDetailUrl: `https://lib.jnu.ac.kr/search/detail/${controlNo}`,
    };
  }
}
