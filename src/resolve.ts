// resolve.ts: everything in robo-vision that needs no browser. The package's
// `robo-vision/resolve` entry, for a CLI, a CI job, a Worker or an agent.

export {
  resolveMachineCopy, surveyMachineCopies, judge, rejectReason, isMarkdownType, isPublished, suffixCandidates, ORDER, BUST_PARAM,
  type Attempt, type Door, type MachineCopy, type PageFacts, type Reader, type ResolveOptions, type Step, type Verdict,
} from "./source.ts";
export { factsFromHtml } from "./facts-html.ts";
export { checkPage, type CheckOptions, type Finding, type Report, type Severity } from "./check.ts";

export { originMemory, mapStore, resolveRemembered, type OriginMemory, type Store, type PageEntry, type MemoryOptions, type MapStoreOptions } from "./memory.ts";
export { reroute, pageList, spellingChooser, exactFix, pagesFromLlmsTxt, parseSitemap, type Chooser, type Suggestion, type Rerouted, type RerouteOptions, type RerouteResult, type PageSource } from "./reroute.ts";

import { resolveMachineCopy, type Attempt, type MachineCopy, type ResolveOptions } from "./source.ts";
import { isMarkdownUrl } from "./params.ts";
import { factsFromHtml } from "./facts-html.ts";
import { originMemory, mapStore, resolveRemembered, type OriginMemory } from "./memory.ts";
import { reroute as findPage, linksIn, type RerouteOptions, type Rerouted, type Suggestion } from "./reroute.ts";

export interface Fetched {
  /** the Markdown the site serves for this page, or null if it serves none */
  copy: MachineCopy | null;
  /** the page's HTML, already in hand, for the caller's own fallback */
  html: string;
  /** the page that was read; differs from the URL asked for when rerouted */
  url: string;
  status: number;
  attempts: Attempt[];
  /** the URL asked for was a 404 and differed from one real page only in
   *  case, a trailing slash, .html or /index: that page was read instead */
  rerouted?: Rerouted;
  /** the URL was a 404 and nothing was followed: the origin's real pages
   *  ranked by the chooser, best first. Empty when it publishes no list */
  suggestions?: Suggestion[];
}

export interface FetchOptions extends Pick<ResolveOptions, "fetch" | "headers" | "cacheBust"> {
  /** what this origin has shown before. Default: one capped Map for the
   *  process, believed for an hour, and kept apart per set of `headers`: a
   *  caller with a cookie or a token never sees what another caller learned,
   *  and never leaves it a "serves nothing" mark. Pass originMemory(store) to
   *  keep it elsewhere (and scope it yourself if callers differ), or null to
   *  remember nothing */
  memory?: OriginMemory | null;
  /** what to do on a 404; false returns the 404 alone */
  reroute?: RerouteOptions | false;
}

const store = mapStore();
const shared = originMemory(store);

/**
 * The default memory as seen with these headers. A caller's headers can change
 * what an origin serves, so each header set keeps its own facts in the one
 * store, under a hash of the set. A runtime with no Web Crypto (Node 18) gets
 * a memory of its own for the call: nothing shared is safer than a weak hash.
 */
async function sharedFor(headers: Record<string, string> = {}): Promise<OriginMemory> {
  const set = Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (!set.length) return shared;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return originMemory();
  const digest = new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(set))));
  return originMemory(store, { scope: [...digest].map((b) => b.toString(16).padStart(2, "0")).join("") });
}

/**
 * For an agent's fetch tool: the site's own Markdown when it publishes one,
 * and the HTML it had to fetch anyway when it does not. One request for the
 * page, then one to three for the copy; fewer once the origin is known. A copy
 * returned here passed the same judgement the toggle uses, so a 200 that is
 * really an app shell, or HTML under a Markdown label, comes back as
 * `copy: null` rather than as text.
 *
 * On a 404 it reads the origin's page list (llms.txt by default; a sitemap if
 * asked) and either follows an exact fix, flagged in `rerouted`, or returns
 * ranked `suggestions` and follows nothing.
 */
export async function fetchMachineCopy(url: string, opts: FetchOptions = {}): Promise<Fetched> {
  const f = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const memory = opts.memory === undefined ? await sharedFor(opts.headers) : opts.memory;

  // a 404, for a page or a file alike: an exact fix is followed, anything
  // fuzzier is suggested
  const notFound = async (page: string, base: Omit<Fetched, "copy" | "attempts">): Promise<Fetched> => {
    const r = await findPage(page, { ...opts.reroute, fetch: f, memory: memory ?? undefined });
    if (r.rerouted) {
      const next = await fetchMachineCopy(r.rerouted.to, { ...opts, reroute: false });
      if (next.status < 400) return { ...next, rerouted: { ...r.rerouted, from: url } };
      // the list named a page that is gone too (a stale llms.txt): nothing was
      // followed, so rank the rest rather than call it a reroute
      const rest = await findPage(page, { ...opts.reroute, fetch: f, memory: memory ?? undefined, dead: [r.rerouted.to] });
      return { ...base, copy: null, attempts: [], suggestions: rest.suggestions };
    }
    return { ...base, copy: null, attempts: [], suggestions: r.suggestions };
  };

  // a page's HTML in hand: its doors, then its links remembered for a later 404
  const read = async (base: Omit<Fetched, "copy" | "attempts">): Promise<Fetched> => {
    // an in-page region is shown to visitors, never served; an agent skips it.
    // A declared alternate is always read, since a declaration costs no guess
    try {
      const copy = await resolveRemembered(base.url, memory, { ...opts, fetch: f, facts: factsFromHtml(base.html), order: ["link-alternate", "negotiated", "md-suffix"] });
      // the links in a copy are pages this origin has, for a later 404
      if (memory) {
        const origin = new URL(base.url).origin;
        const known = memory.pages(origin, "seen") ?? [];
        const have = new Set(known.map((p) => p.url));
        const fresh = linksIn(copy.text, base.url).filter((p) => !have.has(p.url));
        if (fresh.length) memory.setPages(origin, "seen", [...known, ...fresh].slice(-2000));
      }
      return { ...base, copy, attempts: copy.attempts };
    } catch (e) {
      return { ...base, copy: null, attempts: (e as { attempts?: Attempt[] }).attempts ?? [] };
    }
  };

  if (isMarkdownUrl(url)) {
    // the URL is the file: one request, answered by the md-url door. The tap
    // keeps that response, so its status drives the 404 handling and its body
    // is the fallback when it turns out not to be Markdown
    let seen: Response | null = null;
    let landed = "";
    const tap = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = await f(input, init);
      seen = r.clone();
      landed = r.url; // where a redirect ended; read off the original, which a clone need not keep
      return r;
    }) as typeof fetch;
    let copy: MachineCopy | null = null;
    let attempts: Attempt[] = [];
    try {
      copy = await resolveMachineCopy(url, { ...opts, fetch: tap });
      attempts = copy.attempts;
    } catch (e) {
      attempts = (e as { attempts?: Attempt[] }).attempts ?? [];
    }
    const res = seen as Response | null;
    const base = { html: copy || !res ? "" : await res.text(), url: landed || res?.url || url, status: res?.status ?? 0 };
    if (base.status === 404 && opts.reroute !== false) return notFound(base.url, base);
    // the .md redirected to a page (/x.md -> /x): its HTML is already here,
    // and the page's own doors may still serve its copy
    if (!copy && res?.ok && !isMarkdownUrl(base.url)) {
      const paged = await read(base);
      return { ...paged, attempts: [...attempts, ...paged.attempts] };
    }
    return { ...base, copy, attempts };
  }

  const res = await f(url, { headers: { ...opts.headers, accept: "text/html" }, redirect: "follow" });
  const base = { html: await res.text(), url: res.url || url, status: res.status };

  if (res.status === 404 && opts.reroute !== false) return notFound(base.url, base);
  if (!res.ok) return { ...base, copy: null, attempts: [] };
  return read(base);
}
