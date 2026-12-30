import { PROJECT_NAME, PROJECT_REPOSITORY } from '../utils/constants.js';
import { PROJECT_VERSION } from '../utils/version.js';
import { buildManapoolUrl } from '../utils/manapool.js';
import type { CardFinish, CardVariant, ResolvedCard } from '../types/index.js';
import { normalizeCardName } from '../utils/validation.js';
import { getLogger } from '../utils/logger.js';
import { retryWithBackoff } from '../utils/retry.js';
import { buildCacheKey, getCachedCard, upsertCachedCard } from './card-cache.js';
import { lookupManapoolPrinting } from './manapool.js';

const SCRYFALL_BASE = 'https://api.scryfall.com';

// Scryfall's published limits (https://scryfall.com/docs/api/rate-limits).
/** `/cards/search` and `/cards/named`: 2 requests per second. */
const LOOKUP_INTERVAL_MS = 500;
/** Every other method this bot calls: 10 requests per second. */
const SUGGESTION_INTERVAL_MS = 100;
/** How long Scryfall limits access after a 429. Ignoring one can end in a ban. */
const LOCKOUT_MS = 30_000;

const SET_LIST_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const ATTEMPT_TIMEOUT_MS = 5000;
/** Upper bound for one autocomplete request; Discord allows 3 seconds in all. */
const AUTOCOMPLETE_TIMEOUT_MS = 2000;

interface ScryfallCard {
  id?: string | null;
  name?: string | null;
  set?: string | null;
  collector_number?: string | null;
  games?: string[] | null;
  image_uris?: { normal?: string | null; large?: string | null } | null;
  card_faces?: Array<{
    image_uris?: { normal?: string | null; large?: string | null } | null;
  }> | null;
}

interface AutocompleteResponse {
  data: string[];
}

interface ScryfallSet {
  code?: string | null;
  name?: string | null;
}

interface SetListResponse {
  data: ScryfallSet[];
}

export interface ResolveCardOptions {
  cardSet?: string | null;
  finish?: CardFinish | null;
  variant?: CardVariant | null;
  collectorNumber?: string | null;
}

/** Thrown when Scryfall answers 429, or instead of calling it during the lockout. */
class RateLimitedError extends Error {}

/** When Scryfall's last 429 stops applying, in epoch ms. Shared by both queues. */
let lockedOutUntil = 0;

/**
 * A tiny sequential queue that keeps requests at least `intervalMs` apart and
 * sends none while Scryfall has the bot locked out. A queue either waits the
 * lockout out or, when nobody could wait that long, fails its requests at once.
 */
class RateLimiter {
  private lastRequestAt = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly intervalMs: number;
  private readonly waitsOutLockout: boolean;

  constructor(intervalMs: number, waitsOutLockout: boolean) {
    this.intervalMs = intervalMs;
    this.waitsOutLockout = waitsOutLockout;
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.chain.then(async () => {
      await this.waitForTurn();
      this.lastRequestAt = Date.now();
      return task();
    });
    this.chain = result.catch(() => undefined);
    return result;
  }

  private async waitForTurn(): Promise<void> {
    // Checked again after each wait: the other queue may have hit a 429 since.
    for (;;) {
      const now = Date.now();
      if (now < lockedOutUntil && !this.waitsOutLockout) {
        throw new RateLimitedError('Scryfall is limiting requests');
      }
      const wait = Math.max(this.lastRequestAt + this.intervalMs, lockedOutUntil) - now;
      if (wait <= 0) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** Card lookups. Their commands defer the reply, so they have 15 minutes. */
const lookups = new RateLimiter(LOOKUP_INTERVAL_MS, true);
/**
 * Autocomplete, which has 3 seconds and can't be deferred. Its own queue, so a
 * suggestion never waits behind the slower card lookups.
 */
const suggestions = new RateLimiter(SUGGESTION_INTERVAL_MS, false);

/**
 * One Scryfall request attempt. A 404 is a definitive "not found" and
 * resolves to `null` without retrying; any other non-2xx status or thrown
 * network/timeout error throws so the caller can retry it. A 429 also starts
 * the lockout that both queues respect.
 */
async function scryfallFetchOnce<T>(
  path: string,
  timeoutMs = ATTEMPT_TIMEOUT_MS,
): Promise<T | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${SCRYFALL_BASE}${path}`, {
      // Scryfall requires BOTH of these and may block requests that omit
      // either. The User-Agent must identify the application by name and
      // version -- a bare URL does not satisfy that -- and the Accept header
      // must be present even if it only states a generic preference.
      // See https://scryfall.com/docs/api (Required Headers).
      headers: {
        'User-Agent': `${PROJECT_NAME}/${PROJECT_VERSION} (+${PROJECT_REPOSITORY})`,
        Accept: 'application/json;q=0.9,*/*;q=0.8',
      },
      signal: controller.signal,
    });
    if (response.status === 404) {
      return null;
    }
    if (response.status === 429) {
      lockedOutUntil = Date.now() + LOCKOUT_MS;
      getLogger().warn({ path: path.split('?')[0] }, 'Scryfall rate limit hit; pausing requests');
      throw new RateLimitedError('Scryfall request failed with status 429');
    }
    if (!response.ok) {
      throw new Error(`Scryfall request failed with status ${response.status}`);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch from Scryfall through `queue`, retrying a transient failure (timeout,
 * network error, non-404 error response) once before giving up with `null`. The
 * retry takes its own turn in the queue, so it is spaced like any other request
 * and never lands inside a lockout. Still being limited after that throws
 * `RateLimitedError`, so a caller can tell it from "no such card".
 */
async function scryfallFetch<T>(queue: RateLimiter, path: string): Promise<T | null> {
  try {
    return await retryWithBackoff(() => queue.run(() => scryfallFetchOnce<T>(path)), {
      attempts: 2,
      baseDelayMs: 300,
      maxDelayMs: 1500,
    });
  } catch (err) {
    if (err instanceof RateLimitedError) {
      throw err;
    }
    return null;
  }
}

/**
 * Return autocomplete suggestions from Scryfall for a partial card name.
 * Limited to 25 choices to keep Discord embeds compact.
 *
 * Discord discards an autocomplete response after 3 seconds, so this makes one
 * short attempt with no retry, bounded by `deadline` (epoch ms) when given. A
 * request whose deadline passes while it waits in the rate-limit queue is
 * skipped, so a burst of stale keystrokes can't delay the newest one. During a
 * lockout there are no suggestions, and no request is made.
 */
export async function autocompleteCards(query: string, deadline = Infinity): Promise<string[]> {
  const q = query.trim();
  if (!q) {
    return [];
  }
  try {
    const data = await suggestions.run(async () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return null;
      }
      return await scryfallFetchOnce<AutocompleteResponse>(
        `/cards/autocomplete?q=${encodeURIComponent(q)}&include_extras=true`,
        Math.min(AUTOCOMPLETE_TIMEOUT_MS, remaining),
      );
    });
    return data?.data.slice(0, 25) ?? [];
  } catch {
    return [];
  }
}

function pickImageUrl(card: ScryfallCard): string | null {
  const faces = card.card_faces;
  if (faces && faces.length > 0) {
    const first = faces[0];
    if (first?.image_uris?.normal) {
      return first.image_uris.normal;
    }
  }
  if (card.image_uris?.normal) {
    return card.image_uris.normal;
  }
  if (card.image_uris?.large) {
    return card.image_uris.large;
  }
  return null;
}

const FINISH_PREDICATES: Record<CardFinish, string> = {
  nonfoil: '',
  foil: ' is:foil',
  etched: ' is:etched',
  // Not an MTG finish: the game rules reject it before a lookup is made.
  reverse: '',
};

const VARIANT_PREDICATES: Record<CardVariant, string> = {
  extended: ' is:extended',
  showcase: ' is:showcase',
  borderless: ' is:borderless',
  retro: ' is:retro',
  full: ' is:full',
};

/**
 * Resolve a full card name against Scryfall. Uses the database cache first,
 * then a printing-filtered search (when any printing details are given) or
 * the fuzzy endpoint, and falls back to an unresolved raw-name entry when
 * Scryfall is unreachable. A lookup that hits Scryfall's rate limit waits out
 * the lockout and tries once more. Also resolves the card's Manapool link,
 * preferring a live lookup and falling back to a locally-built URL.
 */
export async function resolveCard(
  input: string,
  options: ResolveCardOptions = {},
): Promise<ResolvedCard> {
  const { cardSet, finish, variant, collectorNumber } = options;
  const normalizedInput = normalizeCardName(input);
  const cacheKey = buildCacheKey(input, cardSet, finish, variant, collectorNumber);
  const cached = getCachedCard(cacheKey);
  if (cached) {
    return {
      scryfallId: cached.scryfallId,
      cardName: cached.cardName,
      cardNameNormalized: cached.cardNameNormalized,
      cardSet: cached.cardSet,
      cardImageUrl: cached.cardImageUrl,
      collectorNumber: cached.collectorNumber,
      marketUrl: cached.manapoolUrl,
      manapoolPriceCents: cached.manapoolPriceCents,
      resolved: cached.resolved === 1,
    };
  }

  let card: ScryfallCard | null = null;
  let rateLimited = false;
  try {
    card = await findCard(input, options);
  } catch (err) {
    if (!(err instanceof RateLimitedError)) {
      throw err;
    }
    rateLimited = true;
  }

  if (card?.name) {
    const scryfallId = card.id ?? null;
    const cardSetCode = card.set ?? null;
    const cardCollectorNumber = card.collector_number ?? null;
    const isPaperCard = card.games?.includes('paper') ?? false;
    const manapool = isPaperCard && scryfallId ? await lookupManapoolPrinting(scryfallId) : null;
    const marketUrl = isPaperCard
      ? (manapool?.url ??
        buildManapoolUrl({
          cardName: card.name,
          cardSet: cardSetCode,
          collectorNumber: cardCollectorNumber,
        }))
      : null;
    const resolved: ResolvedCard = {
      scryfallId,
      cardName: card.name,
      cardNameNormalized: normalizeCardName(card.name),
      cardSet: cardSetCode,
      cardImageUrl: pickImageUrl(card),
      collectorNumber: cardCollectorNumber,
      marketUrl,
      manapoolPriceCents: manapool?.priceCents ?? null,
      resolved: true,
    };
    upsertCachedCard({
      cacheKey,
      scryfallId: resolved.scryfallId,
      cardName: resolved.cardName,
      cardNameNormalized: resolved.cardNameNormalized,
      cardSet: resolved.cardSet,
      cardImageUrl: resolved.cardImageUrl,
      collectorNumber: resolved.collectorNumber,
      manapoolUrl: resolved.marketUrl,
      manapoolPriceCents: resolved.manapoolPriceCents,
      resolved: true,
    });
    return resolved;
  }

  // Scryfall is unavailable or the card is unknown. Store an unresolved
  // fallback so retries are throttled, but still let the listing be created
  // with the raw name and no image per the spec.
  const fallback: ResolvedCard = {
    scryfallId: null,
    cardName: input,
    cardNameNormalized: normalizedInput,
    cardSet: cardSet ?? null,
    cardImageUrl: null,
    collectorNumber: null,
    marketUrl: null,
    manapoolPriceCents: null,
    resolved: false,
  };
  // Being rate limited says nothing about the card, so don't remember it as
  // unknown for a day.
  if (rateLimited) {
    return fallback;
  }
  upsertCachedCard({
    cacheKey,
    scryfallId: null,
    cardName: input,
    cardNameNormalized: normalizedInput,
    cardSet: cardSet ?? null,
    cardImageUrl: null,
    collectorNumber: null,
    manapoolUrl: null,
    manapoolPriceCents: null,
    resolved: false,
  });
  return fallback;
}

/** Look a card up by exact name and printing, then by Scryfall's fuzzy match. */
async function findCard(input: string, options: ResolveCardOptions): Promise<ScryfallCard | null> {
  const { cardSet, finish, variant, collectorNumber } = options;
  let query = `!"${input}"`;
  if (cardSet || finish || variant || collectorNumber) {
    if (cardSet) query += ` set:${cardSet.replace(/[^a-zA-Z0-9]/g, '')}`;
    if (finish) query += FINISH_PREDICATES[finish];
    if (variant) query += VARIANT_PREDICATES[variant];
    if (collectorNumber) query += ` cn:${collectorNumber.replace(/[^A-Za-z0-9★-]/g, '')}`;
  } else {
    // With no printing filter, prefer a paper printing over Scryfall's fuzzy
    // default, which can land on a digital-only (MTGO/Arena) printing that
    // has no real-world market and therefore no Manapool listing.
    query += ' game:paper';
  }
  const search = await scryfallFetch<{ data: ScryfallCard[] }>(
    lookups,
    `/cards/search?q=${encodeURIComponent(query)}`,
  );
  // The exact search can be brittle; fall back to a plain fuzzy lookup.
  return (
    search?.data?.[0] ??
    (await scryfallFetch<ScryfallCard>(lookups, `/cards/named?fuzzy=${encodeURIComponent(input)}`))
  );
}

let setListCache: { sets: ScryfallSet[]; fetchedAt: number } | null = null;

async function loadSetList(): Promise<ScryfallSet[]> {
  if (setListCache && Date.now() - setListCache.fetchedAt < SET_LIST_TTL_MS) {
    return setListCache.sets;
  }
  let data: SetListResponse | null;
  try {
    data = await scryfallFetch<SetListResponse>(suggestions, '/sets');
  } catch {
    // Rate limited: offer the last list, however old, rather than none.
    return setListCache?.sets ?? [];
  }
  const sets = data?.data ?? [];
  if (sets.length > 0) {
    setListCache = { sets, fetchedAt: Date.now() };
  }
  return sets;
}

/**
 * Return set-code autocomplete choices for a partial set name or code.
 * Scryfall has no set-search endpoint, so the full set list is fetched once
 * and cached in memory, then filtered by prefix/substring match here.
 */
export async function autocompleteSets(
  query: string,
): Promise<Array<{ name: string; value: string }>> {
  const q = query.trim().toLowerCase();
  const sets = await loadSetList();
  const matches = sets.filter((set) => {
    const code = (set.code ?? '').toLowerCase();
    const name = (set.name ?? '').toLowerCase();
    return q.length === 0 || code.startsWith(q) || name.includes(q);
  });
  return matches.slice(0, 25).map((set) => ({
    name: `${set.name} (${(set.code ?? '').toUpperCase()})`.slice(0, 100),
    value: (set.code ?? '').toUpperCase(),
  }));
}
