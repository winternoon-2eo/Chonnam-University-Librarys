import { NextRequest, NextResponse } from 'next/server';
import {
  searchCnuLibrary,
  searchCnuLibraryByCallNo,
  getCnuBookDetail,
  CnuBookSearchResult,
  CnuBookDetail,
  CampusType,
} from '@/lib/cnu-library';
import { fetchUnifiedBookMetadata, BookstoreMetadata } from '@/lib/bookstore';
import { enrichBookWithYes24Community, fetchYes24MarketBooks, Yes24BookInfo } from '@/lib/yes24';
import {
  curate15ThematicTracks,
  analyzeAndExpandQuery,
  enforceAvailabilityRatio,
  getBookCanonicalKey,
  generateClarificationMessage,
  RawCandidateBook,
  ThematicCuratedResult,
} from '@/lib/ai-curator';
import { getCachedCurateResult, setCachedCurateResult, recordSearchLog } from '@/lib/supabase';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Layer 2 Defense: SingleFlight Request Coalescing
// Prevents duplicate queries from hammering external APIs simultaneously
const inFlightRequests = new Map<string, Promise<NextResponse>>();

// In-memory Harvest Cache (10 minutes) to eliminate redundant OPAC crawling for page 2, 3, 4
interface HarvestCacheEntry {
  candidates: CnuBookSearchResult[];
  queryAnalysis: any;
  yes24BulkList: Yes24BookInfo[];
  callNoControlNos?: string[];
  timestamp: number;
}
const harvestCache = new Map<string, HarvestCacheEntry>();

// Layer 3 Concurrency Semaphore: Max 5 concurrent live harvest/curation pipelines
let activeLivePipelines = 0;
const MAX_CONCURRENT_LIVE_PIPELINES = 5;
const waitQueue: Array<() => void> = [];

async function acquirePipelineSlot(): Promise<void> {
  if (activeLivePipelines < MAX_CONCURRENT_LIVE_PIPELINES) {
    activeLivePipelines++;
    return;
  }
  return new Promise<void>((resolve) => {
    waitQueue.push(() => {
      activeLivePipelines++;
      resolve();
    });
  });
}

function releasePipelineSlot(): void {
  activeLivePipelines = Math.max(0, activeLivePipelines - 1);
  const next = waitQueue.shift();
  if (next) {
    next();
  }
}

// 부제·괄호·기호를 뺀 핵심 서명. 서로 다른 책 매칭은 핵심 서명이 "완전히 같을 때"만 인정한다.
// (부분 포함으로 매칭하면 '한강, 소년이 온다 깊게 읽기' 같은 해설서에 원작의 ISBN·랭킹이 붙는다)
function coreTitle(title: string): string {
  return (title || '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, '')
    .split(/[:\-=—/]/)[0]
    .replace(/[^a-zA-Z0-9가-힣]/g, '')
    .toLowerCase();
}

function isSameTitle(a: string, b: string): boolean {
  const ca = coreTitle(a);
  return ca.length >= 2 && ca === coreTitle(b);
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const query = (searchParams.get('q') || '').trim();
  const intent = (searchParams.get('intent') || 'beginner') as 'beginner' | 'practical';
  const campus = (searchParams.get('campus') || 'gwangju') as CampusType;
  const availableOnly = searchParams.get('availableOnly') === 'true';
  const forceRefresh = searchParams.get('refresh') === 'true' || searchParams.get('forceRefresh') === 'true';
  const page = Math.max(1, Math.min(4, parseInt(searchParams.get('page') || '1', 10) || 1));
  const excludeIdsRaw = searchParams.get('excludeIds') || '';
  const excludeIds = excludeIdsRaw ? excludeIdsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];

  if (!query) {
    return NextResponse.json(
      { error: '검색어를 입력해주세요. (예: 글쓰기, 바이브코딩, 시간관리)' },
      { status: 400 }
    );
  }

  const flightKey = `${query.toLowerCase()}_${intent}_${campus}_${page}_${availableOnly}_${forceRefresh}_${excludeIds.sort().join('_')}`;
  const existingFlight = inFlightRequests.get(flightKey);
  if (existingFlight) {
    return existingFlight.then((res) => res.clone());
  }

  const executionPromise = processCurateRequest(
    query,
    intent,
    campus,
    availableOnly,
    forceRefresh,
    page,
    excludeIds
  );
  inFlightRequests.set(flightKey, executionPromise);

  try {
    return await executionPromise;
  } finally {
    inFlightRequests.delete(flightKey);
  }
}

async function processCurateRequest(
  query: string,
  intent: 'beginner' | 'practical',
  campus: CampusType,
  availableOnly: boolean,
  forceRefresh = false,
  page = 1,
  excludeIds: string[] = []
): Promise<NextResponse> {
  try {
    const pageSize = 15;
    const startIndex = (page - 1) * pageSize;

    // 1. Check 2-tier cache (with campus awareness)
    if (!forceRefresh) {
      const cachedData = await getCachedCurateResult(query, intent, campus);
      if (cachedData && Array.isArray(cachedData) && cachedData.length > 0) {
        let filteredBooks = cachedData;
        if (availableOnly) {
          filteredBooks = cachedData.filter((b) => b.status === 'AVAILABLE');
        }

        const pageBooks = filteredBooks.slice(startIndex, startIndex + pageSize);

        // If the cache already has enough books for this page, return immediately!
        if (pageBooks.length > 0) {
          recordSearchLog(query, intent, campus, pageBooks).catch(() => {});

          return NextResponse.json({
            searchMeta: {
              query,
              intent,
              campus,
              cached: true,
              total: pageBooks.length,
              source: 'cache',
              pagination: {
                page,
                limit: pageSize,
                hasMore: startIndex + pageSize < Math.min(20, filteredBooks.length),
                currentCount: pageBooks.length,
                totalCuratedInCache: filteredBooks.length,
                maxBooks: 20,
              },
            },
            tracks: {
              marketBest: filteredBooks.filter((b) => b.track === 'market_best'),
              freshTrends: filteredBooks.filter((b) => b.track === 'fresh_trend'),
            },
            books: pageBooks,
          });
        }
      }
    }

    // 2. Acquire concurrency slot to protect university library server
    await acquirePipelineSlot();

    try {
      const harvestKey = `${query.toLowerCase()}_${campus}`;
      let cnuCandidates: CnuBookSearchResult[] = [];
      let queryAnalysis: any = null;
      let yes24BulkList: Yes24BookInfo[] = [];
      let callNoControlNos = new Set<string>();

      const harvestEntry = harvestCache.get(harvestKey);
      if (
        harvestEntry &&
        !forceRefresh &&
        Date.now() - harvestEntry.timestamp < 10 * 60 * 1000 &&
        Array.isArray(harvestEntry.candidates) &&
        harvestEntry.candidates.length > 0
      ) {
        cnuCandidates = harvestEntry.candidates;
        queryAnalysis = harvestEntry.queryAnalysis;
        yes24BulkList = harvestEntry.yes24BulkList || [];
        callNoControlNos = new Set(harvestEntry.callNoControlNos || []);
      } else {
        // AI Query Rewriting & Call Number (DDC/KDC) Classification Expansion
        queryAnalysis = await analyzeAndExpandQuery(query, intent);

        // Hybrid Multi-Angle Harvesting: Keywords + Same-Shelf Call Numbers + YES24 Bulk Market Search
        const allKeywords = Array.from(
          new Set([query, queryAnalysis?.correctedQuery, ...(queryAnalysis?.searchKeywords || [])].filter(Boolean) as string[])
        );

        const kwPromises = allKeywords.map((kw: string) =>
          searchCnuLibrary(kw, { campus, cpp: 50, pageCount: 1, maxResults: 50 })
        );

        const callNoPromises = (queryAnalysis?.callNumberPrefixes || []).map((prefix: string) =>
          searchCnuLibraryByCallNo(prefix, { campus, cpp: 50, maxResults: 30 })
        );

        const yes24BulkPromise = fetchYes24MarketBooks(allKeywords, 50, queryAnalysis?.yes24CategoryCode);

        const [kwSettled, callNoSettled, yBulk] = await Promise.all([
          Promise.allSettled(kwPromises),
          Promise.allSettled(callNoPromises),
          yes24BulkPromise.catch(() => [] as Yes24BookInfo[]),
        ]);
        yes24BulkList = yBulk;

        const seenControlNos = new Set<string>();
        for (const res of callNoSettled) {
          if (res.status === 'fulfilled') {
            for (const item of res.value) {
              callNoControlNos.add(item.controlNo);
              if (!seenControlNos.has(item.controlNo)) {
                seenControlNos.add(item.controlNo);
                cnuCandidates.push(item);
              }
            }
          }
        }
        for (const res of kwSettled) {
          if (res.status === 'fulfilled') {
            for (const item of res.value) {
              if (!seenControlNos.has(item.controlNo)) {
                seenControlNos.add(item.controlNo);
                cnuCandidates.push(item);
              }
            }
          }
        }

        // Multi-Stage Fallback 1: Raw query search if empty
        if (cnuCandidates.length === 0) {
          const rawCandidates = await searchCnuLibrary(query, { campus, cpp: 50, pageCount: 1, maxResults: 30 }).catch(() => []);
          for (const item of rawCandidates) {
            if (!seenControlNos.has(item.controlNo)) {
              seenControlNos.add(item.controlNo);
              cnuCandidates.push(item);
            }
          }
        }

        // Multi-Stage Fallback 2: Market-Led reverse verification from top YES24 titles if still empty
        if (cnuCandidates.length === 0 && yes24BulkList.length > 0) {
          const topMarketTitles = yes24BulkList
            .slice(0, 10)
            .map((y) => y.title.replace(/\([^)]*\)/g, '').split(/[:\-=—/]/)[0].trim());
          const marketCheckSettled = await Promise.allSettled(
            topMarketTitles.map((t) => searchCnuLibrary(t, { campus, cpp: 5, maxResults: 3 }))
          );
          for (const res of marketCheckSettled) {
            if (res.status === 'fulfilled') {
              for (const item of res.value) {
                if (!seenControlNos.has(item.controlNo)) {
                  seenControlNos.add(item.controlNo);
                  cnuCandidates.push(item);
                }
              }
            }
          }
        }

        // ONLY cache when we actually have candidates! NEVER cache empty results!
        if (cnuCandidates.length > 0) {
          harvestCache.set(harvestKey, {
            candidates: cnuCandidates,
            queryAnalysis,
            yes24BulkList,
            callNoControlNos: Array.from(callNoControlNos),
            timestamp: Date.now(),
          });
        } else {
          harvestCache.delete(harvestKey);
        }
      }

      if (cnuCandidates.length === 0) {
        return NextResponse.json({
          searchMeta: {
            query,
            correctedQuery: queryAnalysis?.correctedQuery || query,
            isTypo: queryAnalysis?.isTypo || false,
            searchKeywords: queryAnalysis?.searchKeywords || [query],
            callNumberPrefixes: queryAnalysis?.callNumberPrefixes || [],
            queryExplanation: queryAnalysis?.explanation || '',
            intent,
            campus,
            cached: false,
            total: 0,
            source: 'cnu-library-zero-match',
            needsClarification: true,
            clarificationMessage:
              queryAnalysis?.clarificationMessage ||
              generateClarificationMessage(query, queryAnalysis?.searchKeywords),
            pagination: {
              page,
              limit: pageSize,
              hasMore: false,
              currentCount: 0,
              maxBooks: 20,
            },
          },
          tracks: { marketBest: [], freshTrends: [] },
          books: [],
        });
      }

      // 3. Filter out non-monograph conference proceedings, periodic journals, symposiums
      const isJunkOrJournal = (title: string, author: string) => {
        const text = `${title} ${author}`.toLowerCase();
        return /학술대회|심포지엄|프로시딩|발표논문집|학회지|사보|동향분석|연구보고서/.test(text);
      };

      // Filter out books already delivered in previous pages (excludeIds and existing cached books when page > 1)
      const existingCachedForFilter = page > 1 ? ((await getCachedCurateResult(query, intent, campus)) || []) : [];
      const excludeSet = new Set<string>([
        ...excludeIds,
        ...existingCachedForFilter.map((b: any) => b.id),
      ]);
      const existingCanonicalKeys = new Set<string>(
        existingCachedForFilter.map((b: any) => getBookCanonicalKey(b.title, b.author))
      );

      const validCnuList = cnuCandidates.filter((cnu) => {
        if (excludeSet.has(cnu.controlNo)) return false;
        const key = getBookCanonicalKey(cnu.title, cnu.author);
        if (existingCanonicalKeys.has(key)) return false;
        if (isJunkOrJournal(cnu.title, cnu.author)) return false;
        return true;
      });

      // 4. 3-Track Thematic Composition (방식 A: 5권 + 5권 + 5권 = 총 15권)
      const matchedControlNos = new Set<string>();

      // Track 1: Market-Verified Classics & Bestsellers (YES24 Category/Market Bestsellers verified in CNU)
      const verifiedMarketHits: RawCandidateBook[] = [];
      const alreadyCheckedYGoods = new Set<string>();

      // Step 1A: Two-way Cross-reference: Check all books already harvested from CNU against YES24 Bestsellers
      for (const cnu of validCnuList) {
        if (!cnu || isJunkOrJournal(cnu.title, cnu.author)) continue;
        const cCanon = getBookCanonicalKey(cnu.title, cnu.author);
        const cClean = cnu.title.replace(/\([^)]*\)/g, '').split(/[:\-=—/]/)[0].trim().toLowerCase();

        const matchedY = yes24BulkList.find((y) => {
          if (cnu.isbn && y.isbn && cnu.isbn.replace(/-/g, '') === y.isbn.replace(/-/g, '')) return true;
          const yCanon = getBookCanonicalKey(y.title, y.author);
          if (cCanon === yCanon) return true;
          if (cClean.length >= 2 && isSameTitle(cnu.title, y.title)) return true;
          return false;
        });

        if (matchedY) {
          if (matchedY.goodsNo) alreadyCheckedYGoods.add(matchedY.goodsNo);
          const bookstoreInfo: BookstoreMetadata = {
            isbn: cnu.isbn || matchedY.isbn || '',
            goodsNo: matchedY.goodsNo,
            title: cnu.title,
            author: cnu.author,
            publisher: cnu.publisher || matchedY.publisher || '',
            coverUrl: matchedY.coverUrl || cnu.coverUrl,
            rating: matchedY.rating || 0,
            salesPoint: matchedY.salesPoint || 0,
            rankingBadge: matchedY.rankingBadge,
            toc: matchedY.toc || '',
            description: matchedY.description || '',
            source: 'yes24',
          };
          verifiedMarketHits.push({ cnu, bookstore: bookstoreInfo, aladin: bookstoreInfo } as RawCandidateBook);
        }
      }

      // Step 1B: Reverse Holdings Check: Check top 35 YES24 Bestsellers in CNU Library (parallel)
      const uncheckedYes24 = yes24BulkList
        .slice(0, 35)
        .filter((y) => !y.goodsNo || !alreadyCheckedYGoods.has(y.goodsNo));

      const holdingsCheck = await Promise.all(
        uncheckedYes24.map(async (y) => {
          try {
            const cleanTitle = y.title.replace(/\([^)]*\)/g, '').split(/[:\-=—/]/)[0].trim();
            const hits = await searchCnuLibrary(cleanTitle, { campus, cpp: 5, maxResults: 3 });
            const yCanon = getBookCanonicalKey(y.title, y.author);
            // 제목/저자가 실제로 일치하는 소장본만 인정한다 (첫 번째 검색 결과로 대체하지 않음)
            if (cleanTitle.length < 2) return null;
            const hit = hits.find((h) => {
              const hCanon = getBookCanonicalKey(h.title, h.author);
              return yCanon === hCanon || isSameTitle(h.title, y.title);
            }) || null;

            if (hit && !isJunkOrJournal(hit.title, hit.author)) {
              const bookstoreInfo: BookstoreMetadata = {
                isbn: y.isbn || hit.isbn || '',
                goodsNo: y.goodsNo,
                title: hit.title,
                author: hit.author,
                publisher: hit.publisher || y.publisher,
                coverUrl: y.coverUrl || hit.coverUrl,
                rating: y.rating || 0,
                salesPoint: y.salesPoint || 0,
                rankingBadge: y.rankingBadge,
                toc: y.toc || '',
                description: y.description || '',
                source: 'yes24',
              };
              return { cnu: hit, bookstore: bookstoreInfo, aladin: bookstoreInfo } as RawCandidateBook;
            }
            return null;
          } catch {
            return null;
          }
        })
      );

      for (const h of holdingsCheck) {
        if (h) verifiedMarketHits.push(h);
      }

      // Sort verified market hits by salesPoint descending
      verifiedMarketHits.sort((a, b) => (b.bookstore.salesPoint || 0) - (a.bookstore.salesPoint || 0));

      const track1Candidates: RawCandidateBook[] = [];
      const track1Keys = new Set<string>();

      for (const item of verifiedMarketHits) {
        if (matchedControlNos.has(item.cnu.controlNo)) continue;
        const key = getBookCanonicalKey(item.cnu.title, item.cnu.author);
        if (track1Keys.has(key)) continue;
        track1Keys.add(key);
        matchedControlNos.add(item.cnu.controlNo);
        track1Candidates.push(item);
        if (track1Candidates.length >= 14) break;
      }

      // Track 2: 2026 Fresh Published Books (newest pure monographs)
      const remainingCnu = validCnuList.filter((cnu) => !matchedControlNos.has(cnu.controlNo));
      remainingCnu.sort((a, b) => {
        const yA = parseInt(a.pubYear, 10) || 2000;
        const yB = parseInt(b.pubYear, 10) || 2000;
        if (yB !== yA) return yB - yA;
        return (b.isAvailable ? 1 : 0) - (a.isAvailable ? 1 : 0);
      });

      const track2CnuList = remainingCnu.slice(0, 8);
      for (const item of track2CnuList) {
        matchedControlNos.add(item.controlNo);
      }

      // Fast parallel enrichment for Track 2 (~0.3s)
      const enrichedTrack2 = await Promise.all(
        track2CnuList.map(async (cnuItem) => {
          try {
            const bookstoreInfo = await fetchUnifiedBookMetadata(cnuItem.isbn || '', cnuItem.title, false).catch(() => null);
            const finalBookstore: BookstoreMetadata = bookstoreInfo || {
              isbn: cnuItem.isbn || '',
              title: cnuItem.title,
              author: cnuItem.author,
              publisher: cnuItem.publisher,
              coverUrl: cnuItem.coverUrl,
              rating: 0,
              salesPoint: 0,
              toc: '',
              description: '',
              source: 'cnu-fallback',
            };

            // In-Memory matching: If this book is in the Top 40 YES24 bestsellers pool, assign its REAL rating & salesPoint!
            const matchedYes24 = yes24BulkList.find((y) => {
              const yCanon = getBookCanonicalKey(y.title, y.author);
              const cCanon = getBookCanonicalKey(cnuItem.title, cnuItem.author);
              if (y.isbn && cnuItem.isbn && y.isbn.replace(/-/g, '') === cnuItem.isbn.replace(/-/g, '')) return true;
              if (yCanon === cCanon) return true;
              return isSameTitle(y.title, cnuItem.title);
            });
            if (matchedYes24) {
              if (matchedYes24.rating) finalBookstore.rating = matchedYes24.rating;
              if (matchedYes24.salesPoint) finalBookstore.salesPoint = matchedYes24.salesPoint;
              if (matchedYes24.rankingBadge) finalBookstore.rankingBadge = matchedYes24.rankingBadge;
            }
            return {
              cnu: cnuItem,
              bookstore: finalBookstore,
              aladin: finalBookstore,
            } as RawCandidateBook;
          } catch {
            return null;
          }
        })
      );

      const track2Candidates = enrichedTrack2.filter(Boolean) as RawCandidateBook[];
      const allCandidates = [...track1Candidates, ...track2Candidates];

      if (allCandidates.length === 0) {
        return NextResponse.json({
          searchMeta: {
            query,
            correctedQuery: queryAnalysis?.correctedQuery || query,
            intent,
            campus,
            cached: false,
            total: 0,
            source: 'cnu-exhausted',
            needsClarification: true,
            clarificationMessage:
              queryAnalysis?.clarificationMessage ||
              generateClarificationMessage(query, queryAnalysis?.searchKeywords),
            pagination: {
              page: 1,
              limit: 15,
              hasMore: false,
              currentCount: 0,
              maxBooks: 15,
            },
          },
          tracks: { marketBest: [], freshTrends: [] },
          books: [],
        });
      }

      // 5. Run Thematic AI Curation (10 books for Track 1 + 5 books for Track 2)
      const thematicResult = await curate15ThematicTracks(
        queryAnalysis?.correctedQuery || query,
        intent,
        {
          marketBest: track1Candidates,
          freshTrends: track2Candidates,
        },
        queryAnalysis
      );

      // 6. Phase 2 Targeted Deep Enrichment: Parallelize detail & official ranking/reviews for all 15 books
      const finalizedAll15 = await Promise.all(
        thematicResult.allBooks.map(async (book) => {
          try {
            const matchingCand = allCandidates.find((c) => c.cnu.controlNo === book.id);
            const bookstore = matchingCand?.bookstore || matchingCand?.aladin;
            const goodsNo = (bookstore as BookstoreMetadata)?.goodsNo;

            const [cnuDetailRes, yes24CommRes] = await Promise.allSettled([
              getCnuBookDetail(book.id, campus),
              goodsNo ? enrichBookWithYes24Community(goodsNo) : Promise.resolve(null),
            ]);

            const updated = { ...book };

            if (cnuDetailRes.status === 'fulfilled' && cnuDetailRes.value) {
              const d = cnuDetailRes.value;
              if (d.location) updated.location = d.location;
              if (d.callNumber) updated.callNumber = d.callNumber;
              if (d.isAvailable !== undefined) {
                updated.status = d.isAvailable ? 'AVAILABLE' : 'CHECKED_OUT';
              }
            }

            if (yes24CommRes.status === 'fulfilled' && yes24CommRes.value) {
              const comm = yes24CommRes.value;
              if (comm?.rankingBadge) updated.rankingBadge = comm.rankingBadge;
              if (comm?.reviews && comm.reviews.length > 0) updated.reviews = comm.reviews;
            }

            return updated;
          } catch {
            return book;
          }
        })
      );

      // Enforce availability ratio per track (>= 6 available for 10-book Track 1, >= 3 available for 5-book Track 2)
      const marketBestRaw = finalizedAll15.filter((b) => b.track === 'market_best');
      const freshTrendsRaw = finalizedAll15.filter((b) => b.track === 'fresh_trend');

      const marketBest = enforceAvailabilityRatio(marketBestRaw, track1Candidates, 0, 10).map((b, i) => ({
        ...b,
        track: 'market_best' as const,
        trackName: `시장 검증 베스트 (${marketBestRaw.length}선)`,
        trackRank: i + 1,
        rank: i + 1,
      }));

      const freshTrends = enforceAvailabilityRatio(freshTrendsRaw, track2Candidates, marketBest.length, 5).map((b, i) => ({
        ...b,
        track: 'fresh_trend' as const,
        trackName: `2026 최신 책들 (${freshTrendsRaw.length}선)`,
        trackRank: i + 1,
        rank: marketBest.length + i + 1,
      }));

      const guaranteedBooks = [...marketBest, ...freshTrends];

      // 7. Store in 2-tier cache (AI 폴백 결과는 캐시하지 않아 다음 요청에서 실제 AI 분석을 재시도)
      const hasFallback = guaranteedBooks.some((b) => b.aiCuration?.isFallback);
      if (!hasFallback) {
        await setCachedCurateResult(query, intent, guaranteedBooks, campus);
      }

      let resultBooks = guaranteedBooks;
      if (availableOnly) {
        resultBooks = guaranteedBooks.filter((b) => b.status === 'AVAILABLE');
      }

      recordSearchLog(query, intent, campus, resultBooks).catch(() => {});

      return NextResponse.json({
        searchMeta: {
          query,
          correctedQuery: queryAnalysis?.correctedQuery,
          isTypo: queryAnalysis?.isTypo,
          searchKeywords: queryAnalysis?.searchKeywords,
          callNumberPrefixes: queryAnalysis?.callNumberPrefixes,
          queryExplanation: queryAnalysis?.explanation,
          needsClarification: resultBooks.length === 0,
          clarificationMessage:
            resultBooks.length === 0
              ? generateClarificationMessage(query, queryAnalysis?.searchKeywords)
              : undefined,
          intent,
          campus,
          totalHarvested: cnuCandidates.length,
          screenedCount: allCandidates.length,
          cached: false,
          total: resultBooks.length,
          source: 'thematic-15-curation',
          pagination: {
            page: 1,
            limit: 15,
            hasMore: false,
            currentCount: resultBooks.length,
            totalAccumulated: resultBooks.length,
            maxBooks: 15,
          },
        },
        tracks: {
          marketBest,
          freshTrends,
        },
        books: resultBooks,
      });
    } finally {
      releasePipelineSlot();
    }
  } catch (error: any) {
    console.error('[API /curate] Internal error:', error);
    return NextResponse.json(
      {
        error: '도서관 큐레이션 데이터를 불러오는 도중 오류가 발생했습니다.',
        details: error?.message,
      },
      { status: 500 }
    );
  }
}
