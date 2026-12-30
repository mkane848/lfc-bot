import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  lookupManapoolPrinting,
  lookupManapoolSealedProduct,
} from '../../src/services/manapool.js';

vi.mock('../../src/utils/logger.js', () => ({ getLogger: () => ({ warn: vi.fn() }) }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('lookupManapoolPrinting', () => {
  it('returns null without calling fetch when no API key is configured', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await lookupManapoolPrinting('scryfall-id-1');
    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the access token header and scryfall_ids query, returning only the url', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test123');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [{ url: 'https://manapool.com/card/ice/89/polar-kraken', price_cents: 500 }],
        }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await lookupManapoolPrinting('scryfall-id-1');
    // A bare string, so the price in the response can't ride along.
    expect(result).toBe('https://manapool.com/card/ice/89/polar-kraken');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/products/singles?scryfall_ids=scryfall-id-1');
    expect((init.headers as Record<string, string>)['X-ManaPool-Access-Token']).toBe(
      'mpat_test123',
    );
  });

  it('returns null on a non-OK response', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test123');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, json: () => Promise.resolve({}) }),
    );
    await expect(lookupManapoolPrinting('scryfall-id-1')).resolves.toBeNull();
  });

  it('returns null on an empty data array', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test123');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ data: [] }) }),
    );
    await expect(lookupManapoolPrinting('scryfall-id-1')).resolves.toBeNull();
  });

  it('returns null when fetch throws', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test123');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network error')));
    await expect(lookupManapoolPrinting('scryfall-id-1')).resolves.toBeNull();
  });
});

describe('lookupManapoolSealedProduct', () => {
  it('returns null without calling fetch when no API key is configured', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await lookupManapoolSealedProduct('mtgjson-uuid-1');
    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null without calling fetch when the uuid is empty', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test123');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(lookupManapoolSealedProduct('')).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the access token header and mtgjson_uuids query, returning the url', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test123');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [{ url: 'https://manapool.com/sealed/blb/bundle' }],
        }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await lookupManapoolSealedProduct('mtgjson-uuid-1');
    expect(result).toBe('https://manapool.com/sealed/blb/bundle');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/products/sealed?mtgjson_uuids=mtgjson-uuid-1');
    expect((init.headers as Record<string, string>)['X-ManaPool-Access-Token']).toBe(
      'mpat_test123',
    );
    // The sealed endpoint is never asked for prices, and the response's price
    // fields must never reach a caller.
    expect(url).not.toContain('price');
  });

  it('returns only the url and never a price, even when the payload carries them', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test123');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            data: [
              {
                url: 'https://manapool.com/sealed/blb/bundle',
                low_price: 20346,
                price_market: 15000,
                price_cents: 19999,
                recent_sales: [{ price: 24498, quantity: 1 }],
              },
            ],
          }),
      }),
    );

    // Regression guard for the "no price, ever" override: the return type is a
    // bare string, so no price can ride along even when the API sends one.
    const result = await lookupManapoolSealedProduct('mtgjson-uuid-1');
    expect(result).toBe('https://manapool.com/sealed/blb/bundle');
    expect(typeof result).toBe('string');
    expect(JSON.stringify(result)).not.toMatch(/price/i);
    expect(JSON.stringify(result)).not.toContain('20346');
  });

  it('returns null on a non-OK response', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test123');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, json: () => Promise.resolve({}) }),
    );
    await expect(lookupManapoolSealedProduct('mtgjson-uuid-1')).resolves.toBeNull();
  });

  it('returns null on an empty data array, the real not-found path', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test123');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ data: [] }) }),
    );
    await expect(lookupManapoolSealedProduct('mtgjson-uuid-1')).resolves.toBeNull();
  });

  it('returns null when fetch throws', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test123');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network error')));
    await expect(lookupManapoolSealedProduct('mtgjson-uuid-1')).resolves.toBeNull();
  });
});

describe('after a 429', () => {
  const LINK = 'https://manapool.com/card/ice/89/polar-kraken';
  // The hold outlasts a test, so each test starts an hour after the last.
  let clock = Date.now();

  beforeEach(() => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test123');
    clock += 60 * 60 * 1000;
    vi.useFakeTimers({ now: clock });
  });

  /** The first request is limited, and later ones succeed. */
  function limitedOnce(retryAfter: string | null) {
    const headers = new Headers(retryAfter === null ? {} : { 'Retry-After': retryAfter });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 429, headers })
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: [{ url: LINK }] }),
      });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  async function settled<T>(lookup: Promise<T>): Promise<T> {
    // Enough for the queue's spacing, well short of any hold in these tests.
    await vi.advanceTimersByTimeAsync(200);
    return lookup;
  }

  it.each([
    ['seconds', () => '30', 30_000],
    ['a date', () => new Date(clock + 30_000).toUTCString(), 30_000],
    ['no header', () => null, 60_000],
    ['an unreadable header', () => 'later', 60_000],
  ])('holds both lookups until Retry-After has passed (%s)', async (_name, header, holdMs) => {
    const fetchMock = limitedOnce(header());

    await expect(settled(lookupManapoolPrinting('id-1'))).resolves.toBeNull();
    // Answered at once, with no request: a member's command is waiting.
    await expect(settled(lookupManapoolPrinting('id-2'))).resolves.toBeNull();
    await expect(settled(lookupManapoolSealedProduct('uuid-1'))).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(holdMs);
    await expect(settled(lookupManapoolPrinting('id-2'))).resolves.toBe(LINK);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('skips lookups that were already queued when the 429 came back', async () => {
    const fetchMock = limitedOnce('30');
    const lookups = Promise.all(['id-1', 'id-2', 'id-3'].map(lookupManapoolPrinting));
    await vi.advanceTimersByTimeAsync(1000);
    await expect(lookups).resolves.toEqual([null, null, null]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
