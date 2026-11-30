import { NextRequest, NextResponse } from 'next/server';
import { CampusType, getCnuBookDetail } from '@/lib/cnu-library';
import { runNeedSearch, withCnuLimit, NeedSearchResult } from '@/lib/need-search';
import { warmupEmbedding } from '@/lib/embedding';
import type { CuratedBookItem } from '@/lib/ai-curator';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// 서버가 뜬 직후 의미 검색 모델을 미리 올려 둠
warmupEmbedding();

/**
 * 필요 문장 검색 API
 *  GET /api/search?q=...&campus=gwangju&phase=first  → 먼저 5권 (빠르게)
 *  GET /api/search?q=...&campus=gwangju&phase=full   → AI 확인까지 마친 최종 15권
 * 같은 검색은 한 번만 실행하고, 두 단계가 같은 실행 결과를 나눠 씀 (30분 보관)
 */
interface Run { at: number; first: Promise<NeedSearchResult>; full: Promise<NeedSearchResult> }
const runs = new Map<string, Run>();
const RUN_TTL = 30 * 60 * 1000;

function startRun(q: string, campus: CampusType): Run {
  const key = `${q.toLowerCase()}|${campus}`;
  const old = runs.get(key);
  if (old && Date.now() - old.at < RUN_TTL) return old;
  Array.from(runs.entries()).forEach(([k, r]) => { if (Date.now() - r.at > RUN_TTL) runs.delete(k); });

  let resolveFirst!: (r: NeedSearchResult) => void;
  let rejectFirst!: (e: unknown) => void;
  const first = new Promise<NeedSearchResult>((res, rej) => { resolveFirst = res; rejectFirst = rej; });
  const full = runNeedSearch(q, campus, (r) => resolveFirst(r)).then((r) => { resolveFirst(r); return r; });
  full.catch((e) => { rejectFirst(e); runs.delete(key); });
  const run = { at: Date.now(), first, full };
  runs.set(key, run);
  return run;
}

// 청구기호·소장 위치·대출 상태: 화면에 나가는 책만 도서관 상세에서 조회 (30분 보관)
const detailCache = new Map<string, { at: number; p: Promise<Awaited<ReturnType<typeof getCnuBookDetail>>> }>();
async function withDetails(books: CuratedBookItem[], campus: CampusType): Promise<CuratedBookItem[]> {
  return Promise.all(books.map(async (b) => {
    if (!b.id || !b.id.startsWith('CAT')) return b;
    const key = `${b.id}|${campus}`;
    let hit = detailCache.get(key);
    if (!hit || Date.now() - hit.at > RUN_TTL) {
      hit = { at: Date.now(), p: withCnuLimit(() => getCnuBookDetail(b.id, campus)).catch(() => ({})) };
      detailCache.set(key, hit);
    }
    const d = await hit.p;
    return {
      ...b,
      callNumber: d.callNumber || b.callNumber,
      location: d.location || b.location,
      status: d.isAvailable === undefined ? b.status : d.isAvailable ? 'AVAILABLE' : 'CHECKED_OUT',
      returnDueDate: d.returnDueDate,
    };
  }));
}

export async function GET(request: NextRequest) {
  const sp = new URL(request.url).searchParams;
  const q = (sp.get('q') || '').trim().slice(0, 200);
  const campusRaw = sp.get('campus');
  const campus: CampusType = campusRaw === 'yeosu' || campusRaw === 'all' ? campusRaw : 'gwangju';
  const phase = sp.get('phase') === 'full' ? 'full' : 'first';

  if (!q) {
    return NextResponse.json({ error: '찾고 싶은 내용을 입력해 주세요. (예: 발표할 때 떨지 않는 법)' }, { status: 400 });
  }

  try {
    const run = startRun(q, campus);
    const r = await (phase === 'first' ? run.first : run.full);
    const books = await withDetails(r.books, campus);
    return NextResponse.json({
      phase,
      meta: {
        query: q,
        campus,
        specificity: r.plan.specificity,
        facets: r.plan.facets.map((f) => f.name),
        reader: r.plan.reader,
        aiChecked: r.aiChecked,
        inputType: r.plan.inputType || 'normal',
        notice: r.notice,
        timings: r.timings,
      },
      books,
    });
  } catch (e: any) {
    console.error('[API /search]', e);
    return NextResponse.json({ error: e?.message || '검색 중 오류가 발생했습니다.' }, { status: 500 });
  }
}
