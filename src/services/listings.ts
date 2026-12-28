import { and, count, desc, eq, gt, gte, inArray, or, sql } from 'drizzle-orm';
import { getDb } from '../db/index.js';
import { listings, type ListingRow, type NewListingRow } from '../db/schema.js';
import {
  DUPLICATE_WINDOW_MS,
  LISTING_COOLDOWN_MS,
  LISTING_TTL_MS,
  MY_LISTINGS_PAGE_SIZE,
  SEARCH_PAGE_SIZE,
} from '../utils/constants.js';
import type { Accepts, ListingCreateInput, ListingIntent } from '../types/index.js';

const now = () => Date.now();

export interface CreateListingResult {
  listing: ListingRow;
  warning?: string;
}

function insertListingRow(input: ListingCreateInput, created: number): ListingRow {
  const db = getDb();
  const row: NewListingRow = {
    serverId: input.serverId,
    userId: input.userId,
    username: input.username,
    intent: input.intent,
    accepts: input.accepts,
    game: input.game ?? 'mtg',
    language: input.language ?? 'en',
    cardName: input.cardName,
    cardNameNormalized: input.cardNameNormalized,
    cardSet: input.cardSet ?? null,
    cardImageUrl: input.cardImageUrl ?? null,
    finish: input.finish ?? null,
    variant: input.variant ?? null,
    collectorNumber: input.collectorNumber ?? null,
    marketUrl: input.marketUrl ?? null,
    condition: input.condition ?? null,
    gradingCompany: input.gradingCompany ?? null,
    grade: input.grade ?? null,
    priceCents: input.priceCents ?? null,
    kind: input.kind ?? 'card',
    catalogId: input.catalogId ?? null,
    sealedCategory: input.sealedCategory ?? null,
    sealedSubtype: input.sealedSubtype ?? null,
    quantity: input.quantity ?? 1,
    notes: input.notes ?? null,
    status: 'active',
    expiresAt: created + LISTING_TTL_MS,
    createdAt: created,
    updatedAt: created,
  };
  return db.insert(listings).values(row).returning().get();
}

/**
 * Create an active listing after applying the cooldown and duplicate guards.
 * Throws a human-readable error when the user is on cooldown.
 */
export function createListing(input: ListingCreateInput): CreateListingResult {
  const created = now();
  const warning = duplicateWarning(input, created);
  enforceCooldown(input.serverId, input.userId, created);
  const inserted = insertListingRow(input, created);
  return { listing: inserted, warning };
}

/**
 * Create several listings from one batch submission. The cooldown is checked once
 * for the whole batch rather than once per card, since cards created milliseconds
 * apart within the same submission would otherwise trip each other's cooldown.
 * Throws the same cooldown error as `createListing` if the batch itself is blocked;
 * otherwise every input is inserted (duplicate warnings still apply per card).
 */
export function createListingsBatch(inputs: ListingCreateInput[]): CreateListingResult[] {
  const [first] = inputs;
  if (!first) {
    return [];
  }
  const created = now();
  enforceCooldown(first.serverId, first.userId, created);
  return inputs.map((input) => {
    const warning = duplicateWarning(input, created);
    const inserted = insertListingRow(input, created);
    return { listing: inserted, warning };
  });
}

function enforceCooldown(serverId: string, userId: string, at: number): void {
  const db = getDb();
  const last = db
    .select({ createdAt: listings.createdAt })
    .from(listings)
    .where(and(eq(listings.serverId, serverId), eq(listings.userId, userId)))
    .orderBy(desc(listings.createdAt))
    .limit(1)
    .all()
    .at(0);
  if (last && at - last.createdAt < LISTING_COOLDOWN_MS) {
    const wait = Math.ceil((LISTING_COOLDOWN_MS - (at - last.createdAt)) / 1000);
    throw new Error(
      `You are posting too quickly. Try again in ${wait} second${wait === 1 ? '' : 's'}.`,
    );
  }
}

function duplicateWarning(input: ListingCreateInput, at: number): string | undefined {
  const db = getDb();
  const windowStart = at - DUPLICATE_WINDOW_MS;
  const dup = db
    .select({ id: listings.id })
    .from(listings)
    .where(
      and(
        eq(listings.serverId, input.serverId),
        eq(listings.userId, input.userId),
        eq(listings.status, 'active'),
        eq(listings.cardNameNormalized, input.cardNameNormalized),
        eq(listings.intent, input.intent),
        eq(listings.accepts, input.accepts),
        eq(listings.kind, input.kind ?? 'card'),
        eq(listings.game, input.game ?? 'mtg'),
        eq(listings.language, input.language ?? 'en'),
        sql`${listings.finish} IS ${input.finish ?? null}`,
        sql`${listings.variant} IS ${input.variant ?? null}`,
        sql`${listings.collectorNumber} IS ${input.collectorNumber ?? null}`,
        sql`${listings.condition} IS ${input.condition ?? null}`,
        sql`${listings.gradingCompany} IS ${input.gradingCompany ?? null}`,
        sql`${listings.grade} IS ${input.grade ?? null}`,
        sql`${listings.priceCents} IS ${input.priceCents ?? null}`,
        gte(listings.createdAt, windowStart),
      ),
    )
    .get();
  if (dup) {
    return `Note: you already have an active matching listing (#${dup.id}) posted in the last 24 hours.`;
  }
  return undefined;
}

/**
 * Search active listings in a server with pagination, newest first. `games`
 * limits the search to those games' listings; leave it out to search every game.
 */
export function searchListings(
  serverId: string,
  cardNameNormalized: string,
  intent: ListingIntent | undefined,
  accepts: Accepts | undefined,
  page: number,
  games?: readonly string[],
): ListingRow[] {
  const db = getDb();
  const conditions = searchConditions(serverId, cardNameNormalized, intent, accepts, games);
  const offset = Math.max(0, page - 1) * SEARCH_PAGE_SIZE;
  return db
    .select()
    .from(listings)
    .where(and(...conditions))
    .orderBy(desc(listings.createdAt))
    .limit(SEARCH_PAGE_SIZE)
    .offset(offset)
    .all();
}

/** Count matching active listings for pagination. */
export function countSearchResults(
  serverId: string,
  cardNameNormalized: string,
  intent: ListingIntent | undefined,
  accepts: Accepts | undefined,
  games?: readonly string[],
): number {
  const db = getDb();
  const conditions = searchConditions(serverId, cardNameNormalized, intent, accepts, games);
  const row = db
    .select({ value: count() })
    .from(listings)
    .where(and(...conditions))
    .get();
  return row?.value ?? 0;
}

function searchConditions(
  serverId: string,
  cardNameNormalized: string,
  intent?: ListingIntent,
  accepts?: Accepts,
  games?: readonly string[],
) {
  const conditions = [
    eq(listings.serverId, serverId),
    eq(listings.status, 'active'),
    // The hourly sweep marks a listing expired up to an hour late; hide it now.
    gt(listings.expiresAt, now()),
    eq(listings.cardNameNormalized, cardNameNormalized),
  ];
  if (games) {
    // No games at all matches nothing; `inArray` rejects an empty list.
    conditions.push(games.length > 0 ? inArray(listings.game, [...games]) : sql`0`);
  }
  if (intent) {
    conditions.push(eq(listings.intent, intent));
  }
  if (accepts) {
    // A listing that accepts 'both' should match a filter for either 'cash'
    // or 'trade'; only an exact 'both' filter should require 'both' itself.
    const clause =
      accepts === 'both'
        ? eq(listings.accepts, 'both')
        : or(eq(listings.accepts, accepts), eq(listings.accepts, 'both'));
    if (clause) {
      conditions.push(clause);
    }
  }
  return conditions;
}

/** List the user's own active listings, newest first, paginated. */
export function myListings(serverId: string, userId: string, page: number): ListingRow[] {
  const db = getDb();
  const offset = Math.max(0, page - 1) * MY_LISTINGS_PAGE_SIZE;
  return db
    .select()
    .from(listings)
    .where(
      and(
        eq(listings.serverId, serverId),
        eq(listings.userId, userId),
        eq(listings.status, 'active'),
        gt(listings.expiresAt, now()),
      ),
    )
    .orderBy(desc(listings.createdAt))
    .limit(MY_LISTINGS_PAGE_SIZE)
    .offset(offset)
    .all();
}

/**
 * The user's most recent active listings, uncapped by page size (up to `limit`).
 * Used to populate the batch-action select menus on `/mylistings`, which can
 * reference listings beyond whatever page is currently displayed.
 */
export function activeListingsForUser(serverId: string, userId: string, limit = 25): ListingRow[] {
  const db = getDb();
  return db
    .select()
    .from(listings)
    .where(
      and(
        eq(listings.serverId, serverId),
        eq(listings.userId, userId),
        eq(listings.status, 'active'),
        gt(listings.expiresAt, now()),
      ),
    )
    .orderBy(desc(listings.createdAt))
    .limit(limit)
    .all();
}

/** Fetch a single listing regardless of status. */
export function getListingById(id: number): ListingRow | undefined {
  const db = getDb();
  return db.select().from(listings).where(eq(listings.id, id)).get();
}

/** Update owner-editable fields on a listing. */
export function updateListing(
  id: number,
  fields: {
    condition?: string | null;
    gradingCompany?: string | null;
    grade?: string | null;
    priceCents?: number | null;
    quantity?: number;
    notes?: string | null;
    cardSet?: string | null;
    cardName?: string;
    cardNameNormalized?: string;
    cardImageUrl?: string | null;
    collectorNumber?: string | null;
    marketUrl?: string | null;
    catalogId?: string | null;
    sealedCategory?: string | null;
    sealedSubtype?: string | null;
  },
): ListingRow | undefined {
  const db = getDb();
  const update: Partial<NewListingRow> = { updatedAt: now() };
  if (fields.condition !== undefined) update.condition = fields.condition;
  if (fields.gradingCompany !== undefined) update.gradingCompany = fields.gradingCompany;
  if (fields.grade !== undefined) update.grade = fields.grade;
  if (fields.priceCents !== undefined) update.priceCents = fields.priceCents;
  if (fields.quantity !== undefined) update.quantity = fields.quantity;
  if (fields.notes !== undefined) update.notes = fields.notes;
  if (fields.cardSet !== undefined) update.cardSet = fields.cardSet;
  if (fields.cardName !== undefined) update.cardName = fields.cardName;
  if (fields.cardNameNormalized !== undefined)
    update.cardNameNormalized = fields.cardNameNormalized;
  if (fields.cardImageUrl !== undefined) update.cardImageUrl = fields.cardImageUrl;
  if (fields.collectorNumber !== undefined) update.collectorNumber = fields.collectorNumber;
  if (fields.marketUrl !== undefined) update.marketUrl = fields.marketUrl;
  if (fields.catalogId !== undefined) update.catalogId = fields.catalogId;
  if (fields.sealedCategory !== undefined) update.sealedCategory = fields.sealedCategory;
  if (fields.sealedSubtype !== undefined) update.sealedSubtype = fields.sealedSubtype;
  // Only an active listing can be edited; a closed one is left as it was.
  db.update(listings)
    .set(update)
    .where(and(eq(listings.id, id), eq(listings.status, 'active')))
    .run();
  return getListingById(id);
}

/**
 * Why a listing can no longer be changed, or `null` while it is active.
 * Fulfilled, deleted and expired are final.
 */
export function closedListingMessage(listing: ListingRow): string | null {
  return listing.status === 'active'
    ? null
    : `Listing #${listing.id} is already ${listing.status}, so it can't be changed.`;
}

/**
 * Mark an active listing fulfilled. Only the owner may do this. Returns whether
 * it changed: a listing that is already fulfilled, deleted or expired stays so.
 */
export function fulfillListing(id: number): boolean {
  return setStatus(id, 'fulfilled');
}

/**
 * Soft-delete an active listing. Only the owner or an admin may do this.
 * Returns whether it changed, like `fulfillListing`.
 */
export function softDeleteListing(id: number): boolean {
  return setStatus(id, 'deleted');
}

function setStatus(id: number, status: 'fulfilled' | 'deleted'): boolean {
  const db = getDb();
  const result = db
    .update(listings)
    .set({ status, updatedAt: now() })
    .where(and(eq(listings.id, id), eq(listings.status, 'active')))
    .run();
  return result.changes > 0;
}
