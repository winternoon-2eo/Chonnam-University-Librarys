'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { SearchHero } from '@/components/search-hero';
import { BookCard } from '@/components/book-card';
import { PushModal } from '@/components/push-modal';
import { AdBanner } from '@/components/ad-banner';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { CuratedBookItem } from '@/lib/ai-curator';
import { CampusType } from '@/lib/cnu-library';
import { Sparkles, Library, AlertCircle, RefreshCw, Loader2 } from 'lucide-react';

interface SearchMeta {
  query: string;
  campus: string;
  specificity: string;
  facets: string[];
  reader: string;
  aiChecked: number;
  inputType?: string;
  notice?: { level: 'info' | 'warn' | 'care'; title: string; body: string } | null;
}

const NOTICE_STYLE = {
  info: 'border-sky-500/30 bg-sky-50/80 text-sky-900 dark:bg-sky-950/40 dark:text-sky-200',
  warn: 'border-amber-500/40 bg-amber-50/80 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200',
  care: 'border-rose-500/40 bg-rose-50/90 text-rose-900 dark:bg-rose-950/40 dark:text-rose-200',
};

const MAX_BOOKS = 15;

/**
 * 메인 검색 화면 (필요 문장 검색)
 *  1) 먼저 5권: /api/search?phase=first
 *  2) 뒤에서 최종 15권(AI 확인 완료): /api/search?phase=full
 *  3) "+5권 더 보기" / "15권 한 번에 보기" — 이미 보여준 5권은 그대로 두고 나머지를 이어 붙임
 */
export default function HomePage() {
  const [searchQuery, setSearchQuery] = useState('');
  const [campus, setCampus] = useState<CampusType>('gwangju');
  const [availableOnly, setAvailableOnly] = useState(false);

  const [isLoading, setIsLoading] = useState(false);
  const [firstBooks, setFirstBooks] = useState<CuratedBookItem[]>([]);
  const [fullBooks, setFullBooks] = useState<CuratedBookItem[] | null>(null);
  const [fullError, setFullError] = useState(false);
  const [shownCount, setShownCount] = useState(5);
  const [meta, setMeta] = useState<SearchMeta | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [loadingStage, setLoadingStage] = useState('');
  const searchSeq = useRef(0); // 이전 검색의 늦은 응답이 새 결과를 덮어쓰지 않게

  const [selectedBookForPush, setSelectedBookForPush] = useState<CuratedBookItem | null>(null);
  const [isPushModalOpen, setIsPushModalOpen] = useState(false);

  useEffect(() => {
    if (!isLoading) return;
    setLoadingStage('고민을 분석해 찾아볼 내용을 정리하는 중...');
    const t1 = setTimeout(() => setLoadingStage('전남대 도서관과 YES24에서 후보 도서를 모으는 중...'), 2500);
    const t2 = setTimeout(() => setLoadingStage('목차를 비교해 가장 맞는 책을 고르는 중...'), 6000);
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [isLoading]);

  const performSearch = async (targetQuery?: string, targetCampus?: CampusType) => {
    const q = (targetQuery ?? searchQuery).trim();
    const c = targetCampus ?? campus;
    if (!q) return;
    const seq = ++searchSeq.current;

    setIsLoading(true);
    setErrorMessage(null);
    setFirstBooks([]);
    setFullBooks(null);
    setFullError(false);
    setShownCount(5);
    setMeta(null);

    const url = (phase: 'first' | 'full') => `/api/search?q=${encodeURIComponent(q)}&campus=${c}&phase=${phase}`;

    // 최종 결과는 먼저 5권과 동시에 요청해 둠 (서버에서는 같은 검색 한 번만 실행)
    const fullP = fetch(url('full')).then(async (res) => {
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      return data;
    });

    try {
      const res = await fetch(url('first'));
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '검색 중 오류가 발생했습니다.');
      if (seq !== searchSeq.current) return;
      setFirstBooks(data.books || []);
      setMeta(data.meta || null);
    } catch (err: any) {
      if (seq !== searchSeq.current) return;
      setErrorMessage(err?.message?.includes('fetch') ? '서버와 연결이 잠시 끊겼습니다. 다시 시도해 주세요.' : err?.message || '검색 중 오류가 발생했습니다.');
      setIsLoading(false);
      return;
    }
    setIsLoading(false);

    try {
      const data = await fullP;
      if (seq !== searchSeq.current) return;
      setFullBooks(data.books || []);
      setMeta(data.meta || null);
    } catch {
      if (seq === searchSeq.current) setFullError(true);
    }
  };

  const handleCampusChange = (next: CampusType) => {
    setCampus(next);
    if (searchQuery.trim() && meta) performSearch(searchQuery, next);
  };

  // 먼저 보여준 5권은 그대로, 그 뒤는 최종 결과 순서대로 이어 붙임
  const allBooks = useMemo(() => {
    const ids = new Set(firstBooks.map((b) => b.id));
    const merged = fullBooks
      ? [...firstBooks.map((b) => fullBooks.find((f) => f.id === b.id) || b), ...fullBooks.filter((b) => !ids.has(b.id))]
      : firstBooks;
    return merged.slice(0, MAX_BOOKS).map((b, i) => ({ ...b, rank: i + 1 }));
  }, [firstBooks, fullBooks]);

  const filtered = availableOnly ? allBooks.filter((b) => b.status === 'AVAILABLE') : allBooks;
  const displayed = filtered.slice(0, shownCount);
  const moreAvailable = fullBooks ? filtered.length > shownCount : true;

  const showMore = (n: number) => setShownCount((s) => Math.min(MAX_BOOKS, n === MAX_BOOKS ? MAX_BOOKS : s + n));

  return (
    <div className="container mx-auto max-w-5xl px-4 sm:px-6">
      <SearchHero
        searchQuery={searchQuery}
        setSearchQuery={setSearchQuery}
        campus={campus}
        setCampus={handleCampusChange}
        availableOnly={availableOnly}
        setAvailableOnly={setAvailableOnly}
        onSearch={(customQ) => performSearch(customQ)}
        isLoading={isLoading}
      />

      <div className="mt-8">
        {/* 검색 요약 */}
        {meta && !isLoading && !errorMessage && (
          <div className="mb-6 space-y-3">
            <div className="flex flex-wrap items-center gap-2 border-b border-border/60 pb-3">
              <span className="text-sm font-bold text-foreground sm:text-base">‘{meta.query}’ 추천 결과</span>
              <span className="rounded-md border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground">
                {meta.campus === 'yeosu' ? '🌊 여수캠퍼스' : meta.campus === 'all' ? '🌐 전남대 전체' : '🏛️ 광주캠퍼스'}
              </span>
            </div>
            {meta.notice && (
              <div role={meta.notice.level === 'care' ? 'alert' : 'status'} className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 shadow-sm ${NOTICE_STYLE[meta.notice.level]}`}>
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="space-y-1">
                  <p className={meta.notice.level === 'care' ? 'text-sm font-bold' : 'text-xs font-bold'}>{meta.notice.title}</p>
                  <p className="text-xs leading-relaxed">{meta.notice.body}</p>
                  {meta.notice.level === 'care' && (
                    <p className="pt-1 text-sm font-bold">
                      📞 <a href="tel:109" className="underline">자살예방 상담전화 109</a> (24시간 · 무료)
                    </p>
                  )}
                </div>
              </div>
            )}
            {meta.facets?.length > 0 && (
              <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/30 bg-emerald-50/80 px-4 py-3 text-xs text-emerald-900 shadow-sm dark:bg-emerald-950/40 dark:text-emerald-200">
                <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span>
                  이런 내용을 다루는 책을 찾았습니다: <strong>{meta.facets.join(' · ')}</strong>
                  {meta.reader ? <> (대상: {meta.reader})</> : null}
                </span>
              </div>
            )}
          </div>
        )}

        {/* 로딩 */}
        {isLoading && (
          <div className="space-y-6">
            <div className="flex items-center justify-center gap-2.5 rounded-xl border border-emerald-500/30 bg-emerald-50/70 p-4 text-xs font-medium text-emerald-900 shadow-sm dark:bg-emerald-950/40 dark:text-emerald-200">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-emerald-600 dark:text-emerald-400" />
              <span>{loadingStage}</span>
            </div>
            {[1, 2, 3].map((n) => (
              <div key={n} className="rounded-2xl border border-border/70 bg-card p-6 shadow-sm">
                <div className="flex flex-col gap-4 sm:flex-row">
                  <Skeleton className="h-44 w-32 flex-shrink-0 rounded-xl" />
                  <div className="flex-1 space-y-3">
                    <Skeleton className="h-6 w-3/4 rounded-md" />
                    <Skeleton className="h-4 w-1/2 rounded-md" />
                    <Skeleton className="h-16 w-full rounded-xl" />
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* 오류 */}
        {errorMessage && !isLoading && (
          <div className="my-10 rounded-2xl border border-destructive/30 bg-destructive/5 p-6 text-center">
            <AlertCircle className="mx-auto h-8 w-8 text-destructive" />
            <h3 className="mt-3 text-base font-bold text-foreground">책을 찾지 못했습니다</h3>
            <p className="mt-1 text-xs text-muted-foreground">{errorMessage}</p>
            <Button variant="outline" size="sm" onClick={() => performSearch()} className="mt-4 gap-1.5">
              <RefreshCw className="h-3.5 w-3.5" />
              다시 시도
            </Button>
          </div>
        )}

        {/* 검색 전 안내 */}
        {!isLoading && !errorMessage && !meta && (
          <div className="my-10 rounded-2xl border border-dashed border-emerald-600/20 bg-emerald-50/20 p-8 text-center dark:bg-emerald-950/10">
            <Library className="mx-auto h-10 w-10 text-emerald-600/70" />
            <h3 className="mt-3 text-base font-semibold text-foreground">지금 필요한 것을 문장으로 적어보세요</h3>
            <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
              전남대학교 도서관 소장 도서 중 목차가 내 고민을 다루는 책을 먼저 5권 보여드리고, 이어서 더 많은 책을 찾아드립니다.
            </p>
          </div>
        )}

        {/* 결과 없음 */}
        {!isLoading && !errorMessage && meta && allBooks.length === 0 && !(meta.inputType === 'nonsense' || meta.inputType === 'blocked') && (
          <div className="my-12 rounded-2xl border border-dashed border-border/80 p-8 text-center">
            <Library className="mx-auto h-10 w-10 text-muted-foreground/60" />
            <h3 className="mt-3 text-base font-semibold text-foreground">전남대 도서관에서 맞는 책을 찾지 못했습니다</h3>
            <p className="mx-auto mt-2 max-w-md text-xs leading-relaxed text-muted-foreground">
              조금 다르게 표현해서 다시 찾아보시거나, 도서관에 희망도서를 신청해 보세요.
            </p>
          </div>
        )}

        {/* 결과 목록 */}
        {!isLoading && displayed.length > 0 && (
          <div className="space-y-6">
            {displayed.map((book, index) => (
              <React.Fragment key={book.id || index}>
                <BookCard book={book} onOpenPushModal={(b) => { setSelectedBookForPush(b); setIsPushModalOpen(true); }} />
                {index === 2 && <AdBanner slotId="mid-feed" className="my-4" />}
              </React.Fragment>
            ))}

            <div className="flex flex-col items-center justify-center gap-3 pb-12 pt-6">
              {shownCount < MAX_BOOKS && moreAvailable ? (
                fullBooks ? (
                  <div className="flex w-full max-w-md flex-col gap-2 sm:flex-row">
                    <Button size="lg" variant="outline" onClick={() => showMore(5)} className="h-12 flex-1 border-emerald-500/40 bg-emerald-50/60 font-bold text-emerald-900 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:text-emerald-200">
                      +5권 더 보기
                    </Button>
                    <Button size="lg" onClick={() => showMore(MAX_BOOKS)} className="h-12 flex-1 bg-emerald-700 font-bold text-white hover:bg-emerald-800 dark:bg-emerald-600">
                      15권 한 번에 보기
                    </Button>
                  </div>
                ) : fullError ? (
                  <p className="text-xs text-muted-foreground">추가 도서를 불러오지 못했습니다. 다시 검색해 주세요.</p>
                ) : (
                  <p className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-600" />
                    목차를 꼼꼼히 비교해 더 맞는 책을 찾는 중입니다...
                  </p>
                )
              ) : (
                <div className="w-full rounded-2xl border border-emerald-500/20 bg-emerald-50/40 p-4 text-center text-xs font-medium text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-300">
                  🎉 전남대 도서관에서 찾은 추천 도서 {displayed.length}권을 모두 확인하셨습니다.
                </div>
              )}
              <p className="text-[11px] text-muted-foreground">도서 정보 제공: YES24 · 소장 정보: 전남대학교 도서관</p>
            </div>
          </div>
        )}
      </div>

      <PushModal book={selectedBookForPush} isOpen={isPushModalOpen} onClose={() => setIsPushModalOpen(false)} />
    </div>
  );
}
