// memory.ts: what an origin has shown about how it serves copies.
//
// Each origin tends to serve every page the same way, so the door that worked
// last is tried first next time: after one .md hit, the next page is asked for
// its .md before anything is negotiated.
//
// The negative is remembered too. A site that serves no Markdown cost 3 failed
// requests per page (a negotiation and up to two .md spellings, each a 404 in
// the site's logs) before giving up: median 494 ms to a pane in the dry run,
// nearly all of it waiting on those misses. After one miss the rest of the
// SECTION (first path segment) is not asked. Scoped to a section rather than
// the origin because a site often serves Markdown under /docs/ and nothing on
// its marketing pages; a miss on / must not stop /docs/ from being asked.
//
// And the origin's list of real pages (reroute.ts), which costs a request to
// read and is the same for every 404 on that origin.
//
// WHERE it is kept is the caller's: a tab keeps it in sessionStorage
// (copies.ts), an agent in a Map for the life of its process. That Map is
// capped, since a process can visit origins without end and a sitemap list
// alone can run to megabytes. Nothing here touches a DOM.

import { resolveMachineCopy, suffixCandidates, failedStatus, isPublished, ORDER, type Attempt, type MachineCopy, type ResolveOptions, type Step } from "./source.ts";
import { keyOf } from "./params.ts";

/** string keys to string values; null deletes. sessionStorage fits, so does a Map */
export interface Store {
  get(key: string): string | null;
  set(key: string, value: string | null): void;
}

/** the first path segment: the unit a "serves nothing" mark covers */
export const sectionOf = (url: string) => new URL(url).pathname.split("/")[1] ?? "";

export interface MapStoreOptions {
  /** entries kept at most; default 10,000 */
  entries?: number;
  /** characters kept at most, keys and values together; default 16 million
   *  (about 32 MB as JS strings) */
  chars?: number;
}

/** a Store in a Map. Past either cap the least recently used entry goes: a
 *  Map iterates in insertion order, so a read re-inserts its entry at the end
 *  and the first entry is always the stalest */
export function mapStore({ entries = 10_000, chars = 16_000_000 }: MapStoreOptions = {}): Store {
  const m = new Map<string, string>();
  let size = 0;
  const drop = (k: string) => {
    const v = m.get(k);
    if (v === undefined) return;
    m.delete(k);
    size -= k.length + v.length;
  };
  return {
    get(k) {
      const v = m.get(k);
      if (v === undefined) return null;
      m.delete(k);
      m.set(k, v);
      return v;
    },
    set(k, v) {
      drop(k);
      // a value bigger than the whole budget would only evict everything else
      if (v === null || k.length + v.length > chars) return;
      m.set(k, v);
      size += k.length + v.length;
      while (m.size > entries || size > chars) drop(m.keys().next().value!);
    },
  };
}

/** the doors that are guesses: nothing on the page says they are there */
export type Guessed = "negotiated" | "md-suffix";

/** a page the origin says it has */
export interface PageEntry {
  url: string;
  title?: string;
  description?: string;
}

export interface OriginMemory {
  /** the guessed door that last served a copy on this origin, if any has */
  servedBy(url: string): Guessed | null;
  /** the guessed doors, the one that last worked first */
  order(url: string): Guessed[];
  /** a copy was found for `page`: remember which door served it */
  learn(page: string, copy: MachineCopy): void;
  /** this URL's section was asked earlier and served no Markdown */
  servesNothing(url: string): boolean;
  noteNothing(url: string, nothing: boolean): void;
  /** the origin's page list as read from one source; null if not read yet */
  pages(origin: string, source: string): PageEntry[] | null;
  setPages(origin: string, source: string, entries: PageEntry[]): void;
}

export interface MemoryOptions {
  /** keeps these facts apart from other memories on the same store. An
   *  origin can serve different callers different pages (a cookie, a token),
   *  so what one caller learned must not answer for another */
  scope?: string;
  /** how long a fact is believed, in ms. A tab's session is its own limit, so
   *  it passes Infinity; a long-lived process should not trust a miss forever */
  ttl?: number;
  now?: () => number;
}

export function originMemory(store: Store = mapStore(), { scope, ttl = 3_600_000, now = Date.now }: MemoryOptions = {}): OriginMemory {
  // a store can refuse (a private window, a full quota): the memory is an
  // optimisation, so a refusal reads as "nothing known"
  const read = <T>(key: string): T | null => {
    try {
      const raw = store.get(key);
      if (!raw) return null;
      const { t, v } = JSON.parse(raw) as { t: number; v: T };
      if (now() - t <= ttl) return v;
      // never believed again, so not kept either
      store.set(key, null);
      return null;
    } catch { return null; }
  };
  const write = (key: string, v: unknown) => {
    try { store.set(key, v === null ? null : JSON.stringify({ t: now(), v })); } catch { /* fine without it */ }
  };

  // an origin starts with its scheme, so a scope cannot be mistaken for one
  const prefix = scope ? `robo-vision:${scope}:` : "robo-vision:";
  const origin = (url: string) => new URL(url).origin;
  const served = (url: string) => `${prefix}${origin(url)}:served-by`;
  const none = (url: string) => `${prefix}${origin(url)}:none:${sectionOf(url)}`;
  const list = (o: string, source: string) => `${prefix}${o}:pages:${source}`;

  const servedBy = (url: string) => read<Guessed>(served(url));

  return {
    servedBy,
    order: (url) => (servedBy(url) === "md-suffix" ? ["md-suffix", "negotiated"] : ["negotiated", "md-suffix"]),
    learn(page, copy) {
      // a declared alternate that happens to sit at the .md spelling tells us
      // the suffix works on this origin, which the next page can use without
      // its HTML
      let step: Guessed | null = null;
      if (copy.step === "negotiated" || copy.step === "md-suffix") step = copy.step;
      else if (copy.step === "link-alternate" && copy.url && suffixCandidates(page).includes(keyOf(copy.url))) step = "md-suffix";
      if (step) write(served(page), step);
    },
    servesNothing: (url) => read<boolean>(none(url)) === true,
    noteNothing: (url, nothing) => write(none(url), nothing ? true : null),
    pages: (o, source) => read<PageEntry[]>(list(o, source)),
    setPages: (o, source, entries) => write(list(o, source), entries),
  };
}

// ---- the policy: resolving with what the origin has shown -------------------
//
// Every caller used to apply the memory itself, and the three disagreed: the
// loaded page ignored the learned door order, a linked page never cleared a
// quiet mark, and the agent's fetch let a declared twin leave one standing.
// This is the one place the rules live:
//
//   - the guessed doors are asked in the order that worked last on the origin,
//     in whatever slots the caller's own order gives them
//   - in a section marked quiet they are not asked at all, and the first is
//     recorded as skipped, with the reason
//   - published Markdown, by any door, clears the mark. A page's plain HTML
//     reaches every agent and still clears nothing
//   - a result marks the section quiet only if the guessed doors were asked,
//     every answer arrived, and none hit. A page that skipped them, or stopped
//     at an in-page region before reaching them, proves nothing either way;
//     nor does a dropped connection or a 503, which says nothing about the
//     site and would have cost every page in the section its copy for the hour

const GUESSED: Step[] = ["negotiated", "md-suffix"];

/** were the guessed doors asked, and did every answer arrive? */
function guessed(attempts: Attempt[]): { asked: boolean } {
  const answers = attempts.filter((a) => GUESSED.includes(a.step) && a.verdict !== undefined);
  const arrived = answers.every((a) => a.verdict !== "fetch-failed" && !(a.status !== undefined && failedStatus(a.status)));
  return { asked: answers.length > 0 && arrived };
}

/**
 * resolveMachineCopy, with the origin's memory applied and updated. The
 * caller's options say which doors exist (its facts, its generator, its
 * order); the memory says how to ask the guessed ones. Throws as
 * resolveMachineCopy does. A null memory resolves plainly.
 */
export async function resolveRemembered(url: string, memory: OriginMemory | null, opts: ResolveOptions = {}): Promise<MachineCopy> {
  if (!memory) return resolveMachineCopy(url, opts);
  const base = opts.order ?? ORDER;
  const quiet = memory.servesNothing(url);
  // the learned order, dealt into the slots the caller gave its guessed doors
  const learned = memory.order(url).filter((s) => base.includes(s));
  let next = 0;
  const order = base.map((s) => (GUESSED.includes(s) ? learned[next++] : s));
  const skip: ResolveOptions["skip"] = [...(opts.skip ?? [])];
  if (quiet) {
    const first = order.find((s) => GUESSED.includes(s));
    for (const s of order.filter((x) => GUESSED.includes(x))) {
      skip.push(s === first ? { step: s, reason: `not asked: /${sectionOf(url)} served no Markdown on an earlier page` } : s);
    }
  }
  try {
    const copy = await resolveMachineCopy(url, { ...opts, order, skip });
    memory.learn(url, copy);
    if (isPublished(copy)) memory.noteNothing(url, false);
    else if (guessed(copy.attempts).asked) memory.noteNothing(url, true);
    return copy;
  } catch (e) {
    if (guessed((e as { attempts?: Attempt[] }).attempts ?? []).asked) memory.noteNothing(url, true);
    throw e;
  }
}
