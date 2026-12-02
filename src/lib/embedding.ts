/**
 * 의미 검색용 임베딩 (서버에서 직접 계산, 외부 API 한도 없음)
 * - 모델: Xenova/multilingual-e5-small (양자화 q8, 한국어 포함 다국어)
 * - 처음 실행 시 모델 파일을 .cache/models (Vercel은 /tmp/models) 에 내려받고, 이후 서버 메모리에 올려 둠
 * - 모델을 못 불러오면 need-search 쪽에서 단어 일치 점수만으로 계속 진행
 * - e5 규칙: 검색어는 "query: ", 문서는 "passage: " 접두어
 */
import path from 'node:path';

type Extractor = (texts: string[], opts: { pooling: 'mean'; normalize: boolean }) => Promise<{ tolist(): number[][] }>;

const g = globalThis as unknown as { __vibelibExtractor?: Promise<Extractor> };

async function getExtractor(): Promise<Extractor> {
  if (!g.__vibelibExtractor) {
    g.__vibelibExtractor = (async () => {
      const T = await import('@huggingface/transformers');
      // Vercel 같은 서버리스 환경은 /tmp 만 쓸 수 있음 → 처음 실행할 때 /tmp 로 모델을 내려받음
      T.env.cacheDir = process.env.VERCEL ? '/tmp/models' : path.join(process.cwd(), '.cache', 'models');
      return (await T.pipeline('feature-extraction', 'Xenova/multilingual-e5-small', { dtype: 'q8' })) as unknown as Extractor;
    })();
    // 실패하면 다음 요청에서 다시 시도
    g.__vibelibExtractor.catch(() => { g.__vibelibExtractor = undefined; });
  }
  return g.__vibelibExtractor;
}

/** 서버 시작 직후 미리 불러 두기 (첫 검색 지연 줄이기) */
export function warmupEmbedding(): void {
  getExtractor().catch(() => {});
}

export async function embedTexts(texts: string[], kind: 'query' | 'passage'): Promise<number[][]> {
  if (!texts.length) return [];
  const ex = await getExtractor();
  const prefix = kind === 'query' ? 'query: ' : 'passage: ';
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += 16) {
    const t = await ex(texts.slice(i, i + 16).map((s) => prefix + s), { pooling: 'mean', normalize: true });
    out.push(...t.tolist());
  }
  return out;
}

/** 정규화된 벡터끼리의 코사인 유사도 = 내적 */
export function similarity(a: number[], b: number[]): number {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
}
