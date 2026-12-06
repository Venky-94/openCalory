import { NextRequest, NextResponse } from 'next/server';
import { deduplicateSearchResults } from '@/lib/foods/dedup';
import { searchLiveProviders } from '@/lib/foods/live-providers';
import { searchServerCatalog } from '@/lib/foods/server-catalog';
import { runDiagnosedRoute } from '@/lib/server-diagnostics';

export const runtime = 'nodejs';

export async function GET(request: NextRequest): Promise<NextResponse> {
  return runDiagnosedRoute('food_lookup', () => handleGet(request), {
    signal: request.signal,
  });
}

async function handleGet(request: NextRequest): Promise<NextResponse> {
  const { searchParams } = new URL(request.url);
  const q = (searchParams.get('q') ?? searchParams.get('query') ?? '').trim();

  const limitParam = (searchParams.get('limit') ?? '').trim();
  const rawLimit = limitParam ? Number(limitParam) : 30;
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.max(1, Math.min(60, Math.round(rawLimit)))
    : 30;

  const region = (searchParams.get('region') ?? '').trim() || undefined;
  const onlineParam = (searchParams.get('online') ?? '0').trim().toLowerCase();
  const includeOnline = onlineParam === '1' || onlineParam === 'true';

  if (!q) {
    return NextResponse.json(
      {
        items: [],
        source: includeOnline ? 'catalog+live' : 'catalog',
        providersUsed: ['catalog'],
      },
      { status: 200 }
    );
  }

  let catalogItems: Awaited<ReturnType<typeof searchServerCatalog>> = [];
  let catalogError: string | undefined;
  try {
    catalogItems = await searchServerCatalog(q, { limit, region });
  } catch (err) {
    console.error('Server catalog search failed:', err);
    catalogError = 'Server catalog temporarily unavailable.';
  }

  if (!includeOnline) {
    const items = deduplicateSearchResults(catalogItems).slice(0, limit);
    return NextResponse.json(
      {
        items,
        source: 'catalog' as const,
        ...(catalogError ? { partialError: catalogError } : {}),
        providersUsed: ['catalog'],
      },
      {
        status: 200,
        headers: {
          'Cache-Control': 'private, max-age=60',
        },
      }
    );
  }

  const liveResult = await searchLiveProviders(q, {
    region,
    signal: request.signal,
  });

  const merged = deduplicateSearchResults([...catalogItems, ...liveResult.items]).slice(0, limit);
  const providersUsed = ['catalog', ...liveResult.providersUsed];
  const combinedPartialError = [catalogError, liveResult.partialError].filter(Boolean).join(' ');
  const showDiagnostics = process.env.VERCEL_ENV === 'preview' && searchParams.get('diagnostics') === '1';

  return NextResponse.json(
    {
      items: merged,
      source: 'catalog+live' as const,
      ...(combinedPartialError ? { partialError: combinedPartialError } : {}),
      providersUsed,
      ...(showDiagnostics ? {
        diagnostics: {
          fatsecret: {
            auth: liveResult.fatsecretAuth ?? null,
            beforeFiltering: liveResult.fatsecretResultCount ?? null,
            inResults: merged.filter((item) => item.source === 'fatsecret').length,
          },
        },
      } : {}),
    },
    {
      status: 200,
      headers: {
        'Cache-Control': showDiagnostics ? 'private, no-store' : 'private, max-age=60',
      },
    }
  );
}
