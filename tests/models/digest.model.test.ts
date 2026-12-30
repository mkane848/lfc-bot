/**
 * The digest watermark: `servers.last_digest_at` decides which listings the
 * next digest carries. A run selects active listings created in
 * `[last_digest_at, cutoff]`, where the cutoff is the time it started, awaits
 * delivery, and on success moves the watermark forward to that cutoff. Of the
 * listings created in the watermark's own millisecond, `last_digest_listing_id`
 * says which were sent. Turning digests off records when; turning them back on
 * skips what was posted in between, either by moving the watermark to now or,
 * when listings from before the pause are still unsent, by keeping the pause as
 * a window that selection leaves out. Listings of a disabled game are left out
 * too, and once the watermark has moved past them they are not sent even if the
 * game is enabled again. A scheduled run and `/admin digest` can
 * start at the same time, and the second joins the run already in flight.
 *
 * The model has a clock of a few discrete ticks (one tick is one millisecond of
 * real time) and up to two listings. Each run is split into the
 * `start` that selects listings and the `ok`/`fail` that finishes delivery, so
 * the search covers everything that can happen while a send is awaited.
 */
import type { Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execute as modeExecute } from '../../src/commands/admin/mode.js';
import { getDb } from '../../src/db/index.js';
import { digestLog } from '../../src/db/schema.js';
import { getServerConfig, upsertServerConfig } from '../../src/services/digest-state.js';
import { runDigest } from '../../src/services/digest.js';
import { createListing } from '../../src/services/listings.js';
import { setupTestDb } from '../helpers/db.js';
import { FAKE_GAME_ID, registerFakeGame, unregisterFakeGame } from '../helpers/games.js';
import { fakeChatInputInteraction } from '../helpers/interaction.js';
import {
  explore,
  formatTrace,
  run,
  traces,
  violationOf,
  type Machine,
} from '../helpers/model-check.js';
import { clearTables, seedServer } from './support.js';

vi.mock('node-cron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node-cron')>();
  return { ...actual, default: { ...actual.default, schedule: () => ({ stop: () => undefined }) } };
});
// One attempt per send, so a failed delivery fails now instead of after real backoff delays.
vi.mock('../../src/utils/retry.js', () => ({
  retryWithBackoff: <T>(fn: () => Promise<T>) => fn(),
}));
vi.mock('../../src/services/alerts.js', () => ({ sendCriticalAlert: vi.fn() }));
vi.mock('../../src/services/game-catalogs.js', () => ({ refreshCatalogIfStale: vi.fn() }));

type Game = 'a' | 'b';
type Event =
  | 'tick'
  | 'modeOn'
  | 'modeOff'
  | 'toggleB'
  | { post: Game }
  | 'start'
  | { ok: number }
  | { fail: number };

interface Listing {
  created: number;
  game: Game;
  sent: number;
  /** Ghost: digests were on when it was posted, so a digest owes it delivery. */
  owed: boolean;
  /** Ghost: a digest was sent without it, and moved past it, because its game was disabled. */
  skipped: boolean;
}

interface State {
  t: number;
  on: boolean;
  watermark: number | null;
  /** `last_digest_listing_id`. A listing's id here is its index plus one. */
  lastSentId: number;
  /** Game `a` is always enabled; `b` can be switched off and on. */
  bEnabled: boolean;
  listings: Listing[];
  /** `digest_paused_at` and `digest_resumed_at`. */
  pausedAt: number | null;
  resumedAt: number | null;
  /**
   * Runs in flight: when each started, the indexes of the listings it selected,
   * and (ghost) of those it left out because their game was disabled.
   */
  runs: Array<{ cutoff: number; selected: number[]; leftOut: number[] }>;
}

interface Options {
  maxTicks: number;
  maxListings: number;
  /**
   * Whether two events can share a millisecond. With `false`, the clock moves
   * after every post, start and finish, which rules out ties with the watermark.
   */
  sameMillisecond: boolean;
}

/** Whether selection has moved past the listing at `i`, so no later run picks it. */
function isPassed(s: State, i: number): boolean {
  const { created } = s.listings[i]!;
  return (
    s.watermark !== null &&
    (s.watermark > created || (s.watermark === created && i + 1 <= s.lastSentId))
  );
}

export function digestMachine(options: Options): Machine<State, Event> {
  const selectable = (s: State, game: Game) =>
    s.listings.flatMap((l, i) =>
      l.game === game &&
      !isPassed(s, i) &&
      l.created <= s.t &&
      !(
        s.pausedAt !== null &&
        s.resumedAt !== null &&
        l.created > s.pausedAt &&
        l.created < s.resumedAt
      )
        ? [i]
        : [],
    );
  // Without shared milliseconds, an event that reads the clock is followed by a tick.
  const after = (s: State): State | null =>
    options.sameMillisecond ? s : s.t < options.maxTicks ? { ...s, t: s.t + 1 } : null;
  return {
    init: {
      t: 0,
      on: false,
      watermark: null,
      lastSentId: 0,
      bEnabled: true,
      listings: [],
      pausedAt: null,
      resumedAt: null,
      runs: [],
    },
    events: (s) => [
      'tick',
      'modeOn',
      'modeOff',
      'toggleB',
      { post: 'a' },
      { post: 'b' },
      'start',
      ...s.runs.flatMap((_, i) => [{ ok: i }, { fail: i }]),
    ],
    step(s, event) {
      if (event === 'tick') {
        return s.t < options.maxTicks ? { ...s, t: s.t + 1 } : null;
      }
      if (event === 'modeOn') {
        if (s.on) return null;
        // A listing posted in the same millisecond digests turn on is owed too.
        const turnedOn: State = {
          ...s,
          on: true,
          listings: s.listings.map((l) => (l.created === s.t ? { ...l, owed: true } : l)),
        };
        // `initializeWatermarkIfNeeded` the first time, `pauseChange` after that.
        if (s.watermark === null) return { ...turnedOn, watermark: s.t };
        return s.pausedAt !== null && s.watermark <= s.pausedAt
          ? { ...turnedOn, resumedAt: s.t }
          : { ...turnedOn, watermark: s.t, pausedAt: null, resumedAt: null };
      }
      if (event === 'modeOff') {
        return s.on ? { ...s, on: false, pausedAt: s.t, resumedAt: null } : null;
      }
      if (event === 'toggleB') {
        return { ...s, bEnabled: !s.bEnabled };
      }
      if (event === 'start') {
        // Both the cron callback and `/admin digest` check the mode first; a
        // run that selects nothing returns before sending anything.
        if (!s.on) return null;
        // `runDigest`: a start while a run is in flight joins it.
        if (s.runs.length > 0) return s;
        const b = selectable(s, 'b');
        const selected = [...selectable(s, 'a'), ...(s.bEnabled ? b : [])].sort((x, y) => x - y);
        const leftOut = s.bEnabled ? [] : b;
        return selected.length === 0
          ? null
          : after({ ...s, runs: [...s.runs, { cutoff: s.t, selected, leftOut }] });
      }
      if ('post' in event) {
        if (s.listings.length >= options.maxListings) return null;
        const listing: Listing = {
          created: s.t,
          game: event.post,
          sent: 0,
          // Posted in the very millisecond digests were paused, it is still sent.
          owed: s.on || s.pausedAt === s.t,
          skipped: false,
        };
        return after({ ...s, listings: [...s.listings, listing] });
      }
      if ('ok' in event) {
        const finished = s.runs[event.ok];
        if (!finished) return null;
        // `advanceServerWatermark`: forward to the run's cutoff and newest listing, never back.
        const moved: State = {
          ...s,
          watermark: Math.max(s.watermark ?? 0, finished.cutoff),
          lastSentId: Math.max(s.lastSentId, ...finished.selected.map((i) => i + 1)),
          runs: s.runs.filter((_, i) => i !== event.ok),
        };
        return after({
          ...moved,
          listings: s.listings.map((l, i) => ({
            ...l,
            sent: l.sent + (finished.selected.includes(i) ? 1 : 0),
            skipped: l.skipped || (finished.leftOut.includes(i) && isPassed(moved, i)),
          })),
        });
      }
      if (!s.runs[event.fail]) return null;
      return { ...s, runs: s.runs.filter((_, i) => i !== event.fail) };
    },
    invariants: {
      // A listing posted while digests were on is only ever passed by the watermark
      // unsent when a digest skipped it because its game was disabled.
      noListingLost: (s) =>
        s.listings.every((l, i) => !(l.owed && !l.skipped && l.sent === 0 && isPassed(s, i))),
      // Turning digests back on does not send what was posted while they were off.
      noBacklogFlood: (s) => s.listings.every((l) => l.owed || l.sent === 0),
      noDuplicate: (s) => s.listings.every((l) => l.sent <= 1),
      // Intended (#169): enabling the game again returns a skipped listing to search only.
      skippedListingsStayOut: (s) => s.listings.every((l) => !(l.skipped && l.sent > 0)),
    },
  };
}

const full = digestMachine({ maxTicks: 2, maxListings: 2, sameMillisecond: true });

describe('digest model', () => {
  const result = explore(full, 8);
  const trace = (invariant: string) => {
    const violation = violationOf(result, invariant);
    return violation && formatTrace(violation.trace);
  };

  it('a listing posted while a digest is being sent is not skipped', () => {
    expect(violationOf(result, 'noListingLost'), trace('noListingLost')).toBeUndefined();
  });

  it('turning digests off and on again does not send the backlog', () => {
    expect(violationOf(result, 'noBacklogFlood'), trace('noBacklogFlood')).toBeUndefined();
  });

  it('no listing is sent twice', () => {
    expect(violationOf(result, 'noDuplicate'), trace('noDuplicate')).toBeUndefined();
  });

  it('a listing skipped while its game was disabled is not sent once it is enabled again', () => {
    const violation = violationOf(result, 'skippedListingsStayOut');
    expect(violation, trace('skippedListingsStayOut')).toBeUndefined();
  });

  it('with no shared milliseconds, no listing is sent twice', () => {
    // A longer clock than the search above, for runs that overlap over time.
    const distinct = explore(
      digestMachine({ maxTicks: 6, maxListings: 2, sameMillisecond: false }),
      8,
    );
    const violation = violationOf(distinct, 'noDuplicate');
    expect(violation, violation && formatTrace(violation.trace)).toBeUndefined();
  });
});

describe('digest model conforms to the real code', () => {
  setupTestDb();

  const base = new Date('2026-01-01T00:00:00Z').getTime();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    registerFakeGame();
  });

  afterEach(() => {
    unregisterFakeGame();
    vi.useRealTimers();
  });

  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  interface Pending {
    content: string | null;
    resolve: () => void;
    reject: (err: Error) => void;
  }

  /** A client whose channel holds each send open until the test settles it. */
  function runClient(pending: Pending): Client {
    const send = vi.fn(({ content }: { content: string }) => {
      pending.content = content;
      return new Promise<void>((resolve, reject) => {
        pending.resolve = resolve;
        pending.reject = reject;
      });
    });
    return {
      channels: {
        fetch: vi.fn().mockResolvedValue({ isTextBased: () => true, isSendable: () => true, send }),
      },
      users: { fetch: vi.fn() },
    } as unknown as Client;
  }

  function sentCounts(): number[] {
    const counts = [0, 0];
    for (const row of getDb().select().from(digestLog).all()) {
      if (!(JSON.parse(row.deliveryResults) as { channel: boolean }).channel) continue;
      for (const id of JSON.parse(row.listingIdsIncluded) as number[]) {
        counts[ids.indexOf(id)]! += 1;
      }
    }
    return counts;
  }

  let ids: number[] = [];

  it('every trace of five events leaves the digest where the model says', async () => {
    const machine = digestMachine({
      maxTicks: 1,
      maxListings: 2,
      sameMillisecond: true,
    });
    const all = traces(machine, 5);
    expect(all.length).toBeGreaterThan(500);
    for (const trace of all) {
      clearTables();
      vi.setSystemTime(base);
      seedServer({
        adminChannelId: 'channel-1',
        enabledGames: JSON.stringify(['mtg', FAKE_GAME_ID]),
      });
      ids = [];
      const runs: Array<{ pending: Pending; done: Promise<unknown> }> = [];
      const expected = run(machine, trace);
      for (const [index, event] of trace.entries()) {
        if (event === 'tick') {
          vi.setSystemTime(Date.now() + 1);
        } else if (event === 'modeOn' || event === 'modeOff') {
          await modeExecute(
            fakeChatInputInteraction({
              client: runClient({
                content: null,
                resolve: () => undefined,
                reject: () => undefined,
              }),
              options: { strings: { mode: event === 'modeOn' ? 'channel' : 'disabled' } },
            }),
          );
        } else if (event === 'toggleB') {
          const games = JSON.parse(getServerConfig('guild-1')!.enabledGames) as string[];
          upsertServerConfig({
            serverId: 'guild-1',
            enabledGames: games.includes(FAKE_GAME_ID)
              ? games.filter((id) => id !== FAKE_GAME_ID)
              : [...games, FAKE_GAME_ID],
          });
        } else if (event === 'start') {
          const pending: Pending = {
            content: null,
            resolve: () => undefined,
            reject: () => undefined,
          };
          const done = runDigest(runClient(pending), getServerConfig('guild-1')!, 'manual');
          await settle();
          if (pending.content !== null) runs.push({ pending, done });
        } else if ('post' in event) {
          ids.push(
            createListing({
              serverId: 'guild-1',
              userId: `user-${ids.length}`,
              username: 'alice',
              intent: 'have',
              accepts: 'cash',
              cardName: `Card${ids.length}`,
              cardNameNormalized: `card${ids.length}`,
              game: event.post === 'a' ? 'mtg' : FAKE_GAME_ID,
            }).listing.id,
          );
        } else {
          const at = 'ok' in event ? event.ok : event.fail;
          const [finished] = runs.splice(at, 1);
          if ('ok' in event) finished!.pending.resolve();
          else finished!.pending.reject(new Error('send failed'));
          await finished!.done;
        }

        const model = expected[index]!;
        const server = getServerConfig('guild-1')!;
        const counts = sentCounts();
        const actual = {
          t: Date.now() - base,
          on: server.digestMode !== 'disabled',
          watermark: server.lastDigestAt === null ? null : server.lastDigestAt - base,
          lastSentId:
            server.lastDigestListingId === null ? 0 : ids.indexOf(server.lastDigestListingId) + 1,
          bEnabled: server.enabledGames.includes(FAKE_GAME_ID),
          sent: ids.map((_, i) => counts[i]),
          runs: runs.map(({ pending }) =>
            ids.flatMap((_, i) => (pending.content?.includes(`Card${i} `) ? [i] : [])),
          ),
        };
        expect(actual, formatTrace(trace.slice(0, index + 1))).toEqual({
          t: model.t,
          on: model.on,
          watermark: model.watermark,
          lastSentId: model.lastSentId,
          bEnabled: model.bEnabled,
          sent: model.listings.map((l) => l.sent),
          runs: model.runs.map((r) => r.selected),
        });
      }
      for (const { pending, done } of runs) {
        pending.resolve();
        await done;
      }
    }
  }, 60_000);
});
