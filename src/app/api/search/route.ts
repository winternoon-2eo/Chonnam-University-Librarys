import { NextRequest, NextResponse } from 'next/server';
import { CampusType, getCnuBookDetail } from '@/lib/cnu-library';
import { runNeedSearch, withCnuLimit, NeedSearchResult } from '@/lib/need-search';
import { warmupEmbedding } from '@/lib/embedding';
import type { CuratedBookItem } from '@/lib/ai-curator';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// 검색 한 번에 20~50초 → Vercel 무료 플랜 최대치(300초)까지 허용
export const maxDuration = 300;

// 서버가 뜬 직후 의미 검색 모델을 미리 올려 둠
warmupEmbedding();

/**
 * 필요 문장 검색 API
 *  GET /api/search?q=...&campus=gwangju   → 한 연결로 두 줄(NDJSON)을 차례로 보냄
 *      1줄 { phase: 'first' } 먼저 5권 → 2줄 { phase: 'full' } 최종 15권
 *      한 요청 안에서 끝나므로 서버가 여러 대(Vercel)여도 같은 검색을 두 번 돌리지 않음
 *  GET ...&phase=first | phase=full        → 한 단계만 JSON으로 (점검 스크립트용)
 * 같은 서버 안에서는 같은 검색 결과를 30분 동안 다시 씀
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
  const phaseParam = sp.get('phase');

  if (!q) {
    return NextResponse.json({ error: '찾고 싶은 내용을 입력해 주세요. (예: 발표할 때 떨지 않는 법)' }, { status: 400 });
  }

  const payload = async (phase: 'first' | 'full', r: NeedSearchResult) => ({
    phase,
    meta: {
      query: q,
      campus,
      specificity: r.plan.specificity,
      facets: r.plan.facets.map((f) => f.name),
      reader: r.plan.reader,
      aiChecked: r.aiChecked,
      inputType: r.plan.inputType || 'normal',
      wantType: r.plan.wantType || 'none',
      notice: r.notice,
      timings: r.timings,
    },
    books: await withDetails(r.books, campus),
  });
  const errorMessage = (e: any) => e?.message || '검색 중 오류가 발생했습니다.';

  // 한 단계만 JSON으로
  if (phaseParam === 'first' || phaseParam === 'full') {
    try {
      const run = startRun(q, campus);
      return NextResponse.json(await payload(phaseParam, await (phaseParam === 'first' ? run.first : run.full)));
    } catch (e: any) {
      console.error('[API /search]', e?.message);
      return NextResponse.json({ error: errorMessage(e) }, { status: 500 });
    }
  }

  // 기본: 한 연결로 먼저 5권 → 최종 15권을 차례로 보냄
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(ctrl) {
      const send = (o: unknown) => ctrl.enqueue(enc.encode(JSON.stringify(o) + '\n'));
      try {
        const run = startRun(q, campus);
        send(await payload('first', await run.first));
        try {
          send(await payload('full', await run.full));
        } catch (e: any) {
          console.error('[API /search full]', e?.message);
          send({ phase: 'full-error', error: errorMessage(e) });
        }
      } catch (e: any) {
        console.error('[API /search]', e?.message);
        send({ phase: 'error', error: errorMessage(e) });
      }
      ctrl.close();
    },
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' },
  });
}
