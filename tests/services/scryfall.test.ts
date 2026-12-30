import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as scryfall from '../../src/services/scryfall.js';
import { setupTestDb } from '../helpers/db.js';

vi.mock('../../src/utils/logger.js', () => ({ getLogger: () => ({ warn: vi.fn() }) }));

setupTestDb();

/** Run the request queue's waits on the fake clock, so no test sleeps for real. */
function settled<Args extends unknown[], T>(fn: (...args: Args) => Promise<T>) {
  return async (...args: Args): Promise<T> => {
    const result = fn(...args);
    await vi.runAllTimersAsync();
    return result;
  };
}
const autocompleteCards = settled(scryfall.autocompleteCards);
const autocompleteSets = settled(scryfall.autocompleteSets);
const resolveCard = settled(scryfall.resolveCard);

// The queues keep their state between tests, so each test starts on a later
// clock, past any spacing or lockout the one before it left behind.
let clock = Date.now();

beforeEach(() => {
  clock += 10 * 60 * 1000;
  vi.useFakeTimers({ now: clock });
  // `resolveCard` also calls the Manapool lookup, which makes a real extra
  // fetch whenever MANAPOOL_API_KEY is set. Without this, fetch-call-count
  // assertions below pass on CI (no key) and fail on any contributor machine
  // with a key in their .env -- a test outcome that depends on ambient
  // environment it does not control. The two tests that exercise the live
  // lookup stub the key themselves, overriding this.
  vi.stubEnv('MANAPOOL_API_KEY', '');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function jsonResponse(body: unknown, ok = true) {
  return { ok, json: () => Promise.resolve(body) };
}

function isManapoolUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname === 'manapool.com' || hostname.endsWith('.manapool.com');
  } catch {
    return false;
  }
}

describe('scryfall service', () => {
  // Scryfall requires both headers and may block requests missing either.
  it('sends the required User-Agent and Accept headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: [] }));
    vi.stubGlobal('fetch', fetchMock);

    await autocompleteCards('bolt');

    const init = fetchMock.mock.calls[0]?.[1] as { headers: Record<string, string> };
    expect(init.headers.Accept).toBeTruthy();
    // name/version, not a bare URL.
    expect(init.headers['User-Agent']).toMatch(/^LFCbot\/\d+\.\d+\.\d+/);
  });

  it('returns autocomplete suggestions', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ data: ['Black Lotus', 'Black Vice'] })),
    );
    await expect(autocompleteCards('black')).resolves.toEqual(['Black Lotus', 'Black Vice']);
  });

  // Discord discards autocomplete answers after 3 seconds, so a retry only
  // holds up the queue for an answer nobody will see.
  it('makes a single autocomplete attempt, with no retry', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(autocompleteCards('bolt')).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('skips an autocomplete request whose deadline passed while it was queued', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: ['Lightning Bolt'] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(autocompleteCards('bolt', Date.now() - 1)).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns an empty list for a whitespace-only query without making a network call', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: ['Should not be called'] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(autocompleteCards('   ')).resolves.toEqual([]);

    const autocompleteCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('/cards/autocomplete'),
    );
    expect(autocompleteCalls).toHaveLength(0);
  });

  it('resolves a card through the paper-preferring default search and caches it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          data: [
            {
              id: 'lotus-id',
              name: 'Black Lotus',
              set: 'LEA',
              collector_number: '232',
              games: ['paper'],
              image_uris: { normal: 'http://img/lotus.png' },
            },
          ],
        }),
      ),
    );

    const resolved = await resolveCard('Black Lotus');
    expect(resolved.resolved).toBe(true);
    expect(resolved.cardName).toBe('Black Lotus');
    expect(resolved.cardSet).toBe('LEA');
    expect(resolved.cardImageUrl).toBe('http://img/lotus.png');
    expect(resolved.collectorNumber).toBe('232');
    // No MANAPOOL_API_KEY configured, so it falls back to a locally-built link.
    expect(resolved.marketUrl).toBe('https://manapool.com/card/lea/232/black-lotus');

    const fetchMock = vi.mocked(fetch);
    const callsBefore = fetchMock.mock.calls.length;
    const cached = await resolveCard('Black Lotus');
    expect(cached.cardName).toBe('Black Lotus');
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it('prefers a paper printing over a digital-only fuzzy default when no printing filter is given', async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('/cards/search')) {
        const query = decodeURIComponent(url.split('q=')[1] ?? '');
        expect(query).toContain('game:paper');
        return Promise.resolve(
          jsonResponse({
            data: [
              {
                id: 'paper-id',
                name: 'Black Lotus',
                set: '2ed',
                collector_number: '233',
                games: ['paper'],
                image_uris: { normal: 'http://img/2ed-lotus.png' },
              },
            ],
          }),
        );
      }
      // The fuzzy endpoint would return the digital-only VMA printing; it
      // should not be reached since the paper search already found a match.
      return Promise.resolve(
        jsonResponse({
          id: 'digital-id',
          name: 'Black Lotus',
          set: 'vma',
          collector_number: '4',
          games: ['mtgo'],
          image_uris: { normal: 'http://img/vma-lotus.png' },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const resolved = await resolveCard('Black Lotus');
    expect(resolved.cardSet).toBe('2ed');
    expect(resolved.marketUrl).toBe('https://manapool.com/card/2ed/233/black-lotus');
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('/cards/named'))).toBe(
      false,
    );
  });

  it('does not build a Manapool link for a digital-only printing', async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('/cards/search')) {
        // No paper printing exists for this card.
        return Promise.resolve(jsonResponse({ data: [] }));
      }
      return Promise.resolve(
        jsonResponse({
          id: 'digital-id',
          name: 'Some Arena Card',
          set: 'ana',
          collector_number: '1',
          games: ['arena'],
          image_uris: { normal: 'http://img/arena-card.png' },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const resolved = await resolveCard('Some Arena Card');
    expect(resolved.resolved).toBe(true);
    expect(resolved.marketUrl).toBeNull();
    expect(fetchMock.mock.calls.some((call) => isManapoolUrl(String(call[0])))).toBe(false);
  });

  it('falls back to an unresolved entry when Scryfall is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({}, false)));
    const resolved = await resolveCard('Totally Fake Card');
    expect(resolved.resolved).toBe(false);
    expect(resolved.cardName).toBe('Totally Fake Card');
    expect(resolved.cardImageUrl).toBeNull();
    expect(resolved.marketUrl).toBeNull();
  });

  it('does not retry a 404 (definitive not-found)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    vi.stubGlobal('fetch', fetchMock);

    const resolved = await resolveCard('Nonexistent Card');
    expect(resolved.resolved).toBe(false);
    // One call for the paper-preferring search, one for the fuzzy fallback —
    // neither of which should be retried since both are clean 404s.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries a transient failure once before falling back', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: 'bolt-id',
              name: 'Lightning Bolt',
              set: 'mh3',
              collector_number: '128',
              games: ['paper'],
              image_uris: { normal: 'http://img/bolt.png' },
            },
          ],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const resolved = await resolveCard('Lightning Bolt');
    expect(resolved.resolved).toBe(true);
    expect(resolved.cardName).toBe('Lightning Bolt');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('builds a printing-filtered search query when set/finish/variant/collector number are given', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        data: [
          {
            id: 'bolt-id',
            name: 'Lightning Bolt',
            set: 'mh3',
            collector_number: '128',
            image_uris: { normal: 'http://img/bolt.png' },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const resolved = await resolveCard('Lightning Bolt', {
      cardSet: 'MH3',
      finish: 'foil',
      variant: 'extended',
      collectorNumber: '128',
    });

    expect(resolved.resolved).toBe(true);
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain('/cards/search?q=');
    const query = decodeURIComponent(url.split('q=')[1]);
    expect(query).toContain('set:MH3');
    expect(query).toContain('is:foil');
    expect(query).toContain('is:extended');
    expect(query).toContain('cn:128');
  });

  it('prefers a live Manapool URL over the local fallback when configured', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test');
    const manapoolCalls: string[] = [];
    const fetchMock = vi.fn((url: string) => {
      if (isManapoolUrl(url)) {
        manapoolCalls.push(url);
        return Promise.resolve(
          jsonResponse({
            data: [{ url: 'https://manapool.com/card/mh3/128/lightning-bolt', price_cents: 199 }],
          }),
        );
      }
      return Promise.resolve(
        jsonResponse({
          id: 'bolt-id',
          name: 'Lightning Bolt',
          set: 'mh3',
          collector_number: '128',
          games: ['paper'],
          image_uris: { normal: 'http://img/bolt.png' },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const resolved = await resolveCard('Lightning Bolt', {
      cardSet: 'MH3',
      collectorNumber: '128',
    });
    expect(resolved.marketUrl).toBe('https://manapool.com/card/mh3/128/lightning-bolt');
    expect(resolved.manapoolPriceCents).toBe(199);
    expect(manapoolCalls).toHaveLength(1);
    expect(manapoolCalls[0]).toContain('scryfall_ids=bolt-id');
  });

  it('falls back to a local Manapool URL when the live lookup fails', async () => {
    vi.stubEnv('MANAPOOL_API_KEY', 'mpat_test');
    const fetchMock = vi.fn((url: string) => {
      if (isManapoolUrl(url)) {
        return Promise.resolve(jsonResponse({}, false));
      }
      return Promise.resolve(
        jsonResponse({
          id: 'bolt-id',
          name: 'Lightning Bolt',
          set: 'mh3',
          collector_number: '128',
          games: ['paper'],
          image_uris: { normal: 'http://img/bolt.png' },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const resolved = await resolveCard('Lightning Bolt', {
      cardSet: 'MH3',
      collectorNumber: '128',
    });
    expect(resolved.marketUrl).toBe('https://manapool.com/card/mh3/128/lightning-bolt');
    expect(resolved.manapoolPriceCents).toBeNull();
  });

  it('returns set autocomplete choices filtered by code or name', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          data: [
            { code: 'mh3', name: 'Modern Horizons 3' },
            { code: 'lea', name: 'Limited Edition Alpha' },
          ],
        }),
      ),
    );
    const choices = await autocompleteSets('mh3');
    expect(choices).toEqual([{ name: 'Modern Horizons 3 (MH3)', value: 'MH3' }]);
  });

  it('returns all set autocomplete choices when the query is empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          data: [
            { code: 'mh3', name: 'Modern Horizons 3' },
            { code: 'lea', name: 'Limited Edition Alpha' },
          ],
        }),
      ),
    );
    const choices = await autocompleteSets('');
    expect(choices).toHaveLength(2);
  });

  it('caches the set list across multiple calls and does not re-fetch', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        data: [{ code: 'mh3', name: 'Modern Horizons 3' }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await autocompleteSets('mh3');
    const beforeCalls = fetchMock.mock.calls.length;
    await autocompleteSets('mh3');

    // The second call must not have hit the network at all. (Earlier tests
    // may have populated the in-memory `setListCache`; we test the cache
    // contract rather than the populate path.)
    expect(fetchMock.mock.calls.length).toBe(beforeCalls);
  });
  it('uses the "large" image URL as the fallback when "normal" is missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          data: [
            {
              id: 'lotus-id',
              name: 'Black Lotus',
              set: 'LEA',
              collector_number: '232',
              games: ['paper'],
              image_uris: { large: 'http://img/lotus-large.png' },
            },
          ],
        }),
      ),
    );

    const resolved = await resolveCard('Black Lotus');
    expect(resolved.cardImageUrl).toBe('http://img/lotus-large.png');
  });

  it('uses the front-face image when the card has faces and only the face has image_uris', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          data: [
            {
              id: 'split-id',
              name: 'Wear // Tear',
              set: 'isd',
              collector_number: '230',
              games: ['paper'],
              card_faces: [
                { name: 'Wear', image_uris: { normal: 'http://img/wear.png' } },
                { name: 'Tear', image_uris: { normal: 'http://img/tear.png' } },
              ],
            },
          ],
        }),
      ),
    );

    const resolved = await resolveCard('Wear // Tear');
    expect(resolved.cardImageUrl).toBe('http://img/wear.png');
  });

  it('still produces a resolved response when no image URL is available', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          data: [
            {
              id: 'noimg-id',
              name: 'Black Lotus',
              set: 'LEA',
              collector_number: '232',
              games: ['paper'],
            },
          ],
        }),
      ),
    );

    const resolved = await resolveCard('Black Lotus');
    expect(resolved.resolved).toBe(true);
    expect(resolved.cardImageUrl).toBeNull();
  });
});

// Scryfall allows 2 lookups and 10 other requests per second, and answers a 429
// with a 30-second lockout: https://scryfall.com/docs/api/rate-limits
describe('scryfall request limits', () => {
  const bolt = {
    id: 'bolt-id',
    name: 'Lightning Bolt',
    set: 'mh3',
    collector_number: '128',
    games: ['paper'],
  };

  /** Stub fetch with one answer per call (the last repeats), recording when each was sent. */
  function recordRequests(...answers: unknown[]) {
    const requests: { path: string; at: number }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        requests.push({ path: new URL(url).pathname, at: Date.now() });
        return Promise.resolve(answers[Math.min(requests.length, answers.length) - 1]);
      }),
    );
    return requests;
  }

  const found = jsonResponse({ data: [bolt] });
  const notFound = { ok: false, status: 404 };
  const limited = { ok: false, status: 429 };

  it('keeps card lookups at least 500 ms apart, the fuzzy fallback included', async () => {
    const requests = recordRequests(notFound);

    const lookups = Promise.all([
      scryfall.resolveCard('No Such Card'),
      scryfall.resolveCard('No Such Card Either'),
    ]);
    await vi.runAllTimersAsync();
    await lookups;

    expect(requests.map((request) => request.path).sort()).toEqual([
      '/cards/named',
      '/cards/named',
      '/cards/search',
      '/cards/search',
    ]);
    requests.slice(1).forEach((request, index) => {
      expect(request.at - (requests[index]?.at ?? 0)).toBeGreaterThanOrEqual(500);
    });
  });

  it('spaces the retry of a failed lookup like any other request', async () => {
    const requests = recordRequests({ ok: false, status: 503 }, found);

    await expect(resolveCard('Lightning Bolt')).resolves.toMatchObject({ resolved: true });

    expect(requests).toHaveLength(2);
    expect(requests[1]!.at - requests[0]!.at).toBeGreaterThanOrEqual(500);
  });

  it('answers autocomplete without waiting behind a queue of lookups', async () => {
    const requests = recordRequests(found);
    const lookups = Promise.all(
      ['A', 'B', 'C', 'D'].map((name) => scryfall.resolveCard(`Card ${name}`)),
    );
    const suggestions = scryfall.autocompleteCards('bolt', Date.now() + 2500);

    await vi.advanceTimersByTimeAsync(100);
    expect(requests.map((request) => request.path)).toContain('/cards/autocomplete');

    await vi.runAllTimersAsync();
    await Promise.all([lookups, suggestions]);
  });

  it('waits out the 30-second lockout after a 429, then finishes the lookup', async () => {
    const requests = recordRequests(limited, found);

    await expect(resolveCard('Lightning Bolt')).resolves.toMatchObject({
      resolved: true,
      cardName: 'Lightning Bolt',
    });

    expect(requests).toHaveLength(2);
    expect(requests[1]!.at - requests[0]!.at).toBeGreaterThanOrEqual(30_000);
  });

  it('stops after a second 429 and does not remember the card as unknown', async () => {
    const requests = recordRequests(limited, limited, found);

    await expect(resolveCard('Lightning Bolt')).resolves.toMatchObject({ resolved: false });
    // No fuzzy fallback: it would only be a third request against the limit.
    expect(requests).toHaveLength(2);

    await expect(resolveCard('Lightning Bolt')).resolves.toMatchObject({ resolved: true });
    expect(requests[2]!.at - requests[1]!.at).toBeGreaterThanOrEqual(30_000);
  });

  it('sends no autocomplete request during a lockout, and none of them wait', async () => {
    const requests = recordRequests(limited, jsonResponse({ data: ['Lightning Bolt'] }));

    await expect(autocompleteCards('bol')).resolves.toEqual([]);
    const during = Date.now();
    await expect(autocompleteCards('bolt')).resolves.toEqual([]);
    expect(Date.now() - during).toBeLessThan(1000);
    expect(requests).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(30_000);
    await expect(autocompleteCards('bolt')).resolves.toEqual(['Lightning Bolt']);
  });

  it('offers the last set list when the refresh is rate limited', async () => {
    recordRequests(jsonResponse({ data: [{ code: 'lea', name: 'Limited Edition Alpha' }] }));
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    await autocompleteSets('');

    // A day later the list is due again, but Scryfall is limiting requests.
    clock = Date.now() + 25 * 60 * 60 * 1000;
    vi.setSystemTime(clock);
    const requests = recordRequests(limited);
    await expect(autocompleteSets('lea')).resolves.toEqual([
      { name: 'Limited Edition Alpha (LEA)', value: 'LEA' },
    ]);
    expect(requests).toHaveLength(1);
  });
});
