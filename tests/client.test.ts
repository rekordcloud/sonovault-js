import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { SonoVault, SonoVaultError, paginate, verifyWebhookSignature } from "../src/index.js";
import type { KeySource, Track, TrackKey } from "../src/index.js";

function mockFetch(responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>) {
  let call = 0;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const r = responses[Math.min(call++, responses.length - 1)];
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
      status: r.status,
      headers: { "Content-Type": "application/json", ...(r.headers ?? {}) },
    });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

const track = {
  id: 123,
  title: "One More Time",
  artists: [{ id: 1, name: "Daft Punk" }],
  isrc: "GBDUW0000053",
  releases: [],
  duration: 320,
  bpm: 123,
  key_alphanumeric: "10B",
  key_musical: "D",
  key_open: "3d",
  keys: [{ key_alphanumeric: "10B", key_musical: "D", key_open: "3d", source: "openkeyscan" }],
  genre: ["House"],
  subgenre: [],
} satisfies Track;

describe("SonoVault", () => {
  it("requires an apiKey", () => {
    expect(() => new SonoVault({ apiKey: "" })).toThrow(/apiKey/);
  });

  it("sends the x-api-key header and builds query strings", async () => {
    const { fetchImpl, calls } = mockFetch([{ status: 200, body: { results: [track], next_cursor: null } }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const page = await sv.tracks.search({ artist: "Daft Punk", title: "One More Time", limit: 5 });

    expect(page.results[0].isrc).toBe("GBDUW0000053");
    expect(calls[0].url).toContain("https://api.sonovault.now/v1/tracks/search?");
    expect(calls[0].url).toContain("artist=Daft+Punk");
    expect(calls[0].url).toContain("limit=5");
    expect((calls[0].init.headers as Record<string, string>)["x-api-key"]).toBe("svk_test");
  });

  it("passes from / until to the label and artist release lists", async () => {
    const { fetchImpl, calls } = mockFetch([{ status: 200, body: { results: [], next_cursor: null } }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    await sv.labels.releases(11933, { from: "2026-09-11", until: "2026-09-11" });
    await sv.artists.releases(42, { from: "2001-01-01" });

    expect(calls[0].url).toContain("/v1/labels/11933/releases?");
    expect(calls[0].url).toContain("from=2026-09-11");
    expect(calls[0].url).toContain("until=2026-09-11");
    expect(calls[1].url).toContain("/v1/artists/42/releases?from=2001-01-01");
    expect(calls[1].url).not.toContain("until");
  });

  it("omits undefined query params", async () => {
    const { fetchImpl, calls } = mockFetch([{ status: 200, body: { results: [], next_cursor: null } }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    await sv.tracks.search({ artist: "Daft Punk", title: "Around the World", cursor: undefined });

    expect(calls[0].url).not.toContain("cursor");
  });

  it("URL-encodes path params", async () => {
    const { fetchImpl, calls } = mockFetch([{ status: 200, body: track }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    await sv.tracks.byIsrc("GBDUW0000053");

    expect(calls[0].url).toBe("https://api.sonovault.now/v1/tracks/isrc/GBDUW0000053");
  });

  it("POSTs JSON bodies for resolve", async () => {
    const { fetchImpl, calls } = mockFetch([
      { status: 200, body: { results: [], partial: false, processed: 0, credits_used: 0, credits_remaining: 1000, message: null } },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    await sv.tracks.resolve({ input_type: "isrc", items: ["GBDUW0000053"] });

    expect(calls[0].init.method).toBe("POST");
    expect((calls[0].init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ input_type: "isrc", items: ["GBDUW0000053"] });
  });

  it("looks up links by Deezer and SoundCloud id", async () => {
    const body = {
      track_id: 123,
      title: "One More Time",
      isrc: "GBDUW0000053",
      links: [
        { source: "deezer", external_id: "3135556", url: "https://www.deezer.com/track/3135556" },
        { source: "soundcloud", external_id: "255227981", url: "https://soundcloud.com/daftpunk/one-more-time" },
      ],
    };
    const { fetchImpl, calls } = mockFetch([{ status: 200, body }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const byDeezer = await sv.tracks.links({ deezer_id: "3135556" });
    await sv.tracks.links({ soundcloud_id: "255227981" });

    expect(calls[0].url).toBe("https://api.sonovault.now/v1/tracks/links?deezer_id=3135556");
    expect(calls[1].url).toBe("https://api.sonovault.now/v1/tracks/links?soundcloud_id=255227981");
    expect(byDeezer.links.map((l) => l.source)).toEqual(["deezer", "soundcloud"]);
  });

  it("resolves Deezer and SoundCloud ids", async () => {
    const { fetchImpl, calls } = mockFetch([
      { status: 200, body: { results: [], partial: false, processed: 0, credits_used: 0, credits_remaining: 1000, message: null } },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    await sv.tracks.resolve({ input_type: "deezer_id", items: ["3135556"] });
    await sv.tracks.resolve({ input_type: "soundcloud_id", items: ["255227981"] });

    expect(JSON.parse(calls[0].init.body as string)).toEqual({ input_type: "deezer_id", items: ["3135556"] });
    expect(JSON.parse(calls[1].init.body as string)).toEqual({ input_type: "soundcloud_id", items: ["255227981"] });
  });

  it("throws SonoVaultError with status on API errors", async () => {
    const { fetchImpl } = mockFetch([{ status: 403, body: { error: "Paid plan required" } }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const err = await sv.tracks.browse({ genre: "House" }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SonoVaultError);
    expect((err as SonoVaultError).status).toBe(403);
    expect((err as SonoVaultError).isForbidden).toBe(true);
    expect((err as SonoVaultError).message).toBe("Paid plan required");
  });

  it("retries 429 with Retry-After, then succeeds", async () => {
    const { fetchImpl, calls } = mockFetch([
      { status: 429, body: { error: "rate limited" }, headers: { "Retry-After": "0" } },
      { status: 200, body: track },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const result = await sv.tracks.get(123);

    expect(result.title).toBe("One More Time");
    expect(calls.length).toBe(2);
  });

  it("does not retry a 429 without Retry-After (quota exhaustion)", async () => {
    const { fetchImpl, calls } = mockFetch([{ status: 429, body: { error: "Monthly quota exceeded" } }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    await expect(sv.tracks.get(123)).rejects.toThrow(/quota/i);
    expect(calls.length).toBe(1);
  });

  it("attaches a timeout signal to requests", async () => {
    const { fetchImpl, calls } = mockFetch([{ status: 200, body: { genres: [] } }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl, timeoutMs: 5000 });

    await sv.genres.list();

    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it("omits the signal when timeoutMs is 0", async () => {
    const { fetchImpl, calls } = mockFetch([{ status: 200, body: { genres: [] } }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl, timeoutMs: 0 });

    await sv.genres.list();

    expect(calls[0].init.signal).toBeUndefined();
  });

  it("supports a custom baseUrl", async () => {
    const { fetchImpl, calls } = mockFetch([{ status: 200, body: { genres: [] } }]);
    const sv = new SonoVault({ apiKey: "svk_test", baseUrl: "http://localhost:3000/", fetch: fetchImpl });

    await sv.genres.list();

    expect(calls[0].url).toBe("http://localhost:3000/v1/genres");
  });

  it("streams.live parses SSE frames into events", async () => {
    const frames =
      'data: {"id":"e1","type":"stream.play.started","created":1,"data":{"stream_id":"s1"}}\n\n' +
      ": keep-alive comment\n\n" +
      "event: stream.online\n" +
      'data: {"id":"e2","type":"stream.online","created":2,"data":{"stream_id":"s1"}}\n\n';
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frames));
        controller.close();
      },
    });
    const fetchImpl = (async () =>
      new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } })) as unknown as typeof fetch;
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const events = [];
    for await (const event of sv.streams.live()) events.push(event);

    expect(events.map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(events[1].type).toBe("stream.online");
  });

  it("streams.live throws SonoVaultError on a non-2xx response", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: "nope" }), { status: 401 })) as unknown as typeof fetch;
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const iterate = async () => {
      for await (const _ of sv.streams.live()) void _;
    };
    await expect(iterate()).rejects.toMatchObject({ status: 401 });
  });

  it("verifyWebhookSignature accepts a valid header and rejects tampering", () => {
    const secret = "whsec_test";
    const payload = '{"id":"evt_1","type":"stream.play.started"}';
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");
    const header = `t=${t},v1=${v1}`;

    expect(verifyWebhookSignature({ secret, header, payload })).toBe(true);
    expect(verifyWebhookSignature({ secret, header, payload: Buffer.from(payload) })).toBe(true);
    expect(verifyWebhookSignature({ secret, header, payload: payload + "x" })).toBe(false);
    expect(verifyWebhookSignature({ secret: "whsec_other", header, payload })).toBe(false);
    expect(verifyWebhookSignature({ secret, header: "garbage", payload })).toBe(false);
  });

  it("verifyWebhookSignature rejects stale timestamps unless tolerance is 0", () => {
    const secret = "whsec_test";
    const payload = "{}";
    const t = Math.floor(Date.now() / 1000) - 3600;
    const v1 = createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");
    const header = `t=${t},v1=${v1}`;

    expect(verifyWebhookSignature({ secret, header, payload })).toBe(false);
    expect(verifyWebhookSignature({ secret, header, payload, toleranceSeconds: 0 })).toBe(true);
  });

  it("returns undefined for 204 responses", async () => {
    const { fetchImpl, calls } = mockFetch([{ status: 204 }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    await sv.webhooks.delete("wh_1");

    expect(calls[0].init.method).toBe("DELETE");
  });
});

describe("user agent", () => {
  it("sends a sonovault-js User-Agent header", async () => {
    const { fetchImpl, calls } = mockFetch([{ status: 200, body: { genres: [] } }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    await sv.genres.list();

    expect((calls[0].init.headers as Record<string, string>)["User-Agent"]).toMatch(/^sonovault-js\/\d+\.\d+\.\d+$/);
  });
});

describe("paginate", () => {
  it("walks all pages and yields every item", async () => {
    const { fetchImpl } = mockFetch([
      { status: 200, body: { results: [{ id: 1 }, { id: 2 }], next_cursor: "c1" } },
      { status: 200, body: { results: [{ id: 3 }], next_cursor: null } },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const items = [];
    for await (const item of paginate((cursor) => sv.suggestions.list({ cursor }))) {
      items.push(item);
    }

    expect(items.map((i) => (i as { id: number }).id)).toEqual([1, 2, 3]);
  });
});

describe("release tracklists and artist MBID", () => {
  it("exposes disc_number and track_number on a release tracklist", async () => {
    const { fetchImpl } = mockFetch([
      {
        status: 200,
        body: {
          id: 7, title: "Discovery",
          artist: { id: 1, name: "Daft Punk" },
          tracks: [
            { id: 1, title: "One More Time", artists: [], isrc: null, duration: 320, bpm: 123, key_alphanumeric: "10B", key_musical: "D", key_open: "3d", keys: [{ key_alphanumeric: "10B", key_musical: "D", key_open: "3d", source: "openkeyscan" }], genre: [], subgenre: [], disc_number: 1, track_number: 1 },
            { id: 2, title: "Aerodynamic", artists: [], isrc: null, duration: 212, bpm: null, key_alphanumeric: null, key_musical: null, key_open: null, keys: [], genre: [], subgenre: [], disc_number: 1, track_number: 2 },
          ],
        },
      },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const release = await sv.releases.get(7);

    expect(release.tracks?.map((t) => t.track_number)).toEqual([1, 2]);
    expect(release.tracks?.[0].disc_number).toBe(1);
  });

  it("looks a release up by UPC, encoding the barcode into the path", async () => {
    const { fetchImpl, calls } = mockFetch([
      {
        status: 200,
        body: {
          upc: "724384960650",
          results: [
            { id: 1384, title: "Discovery", artist: { id: 1, name: "Daft Punk" }, label: { id: 10, name: "Virgin Records" }, release_date: "2001-03-12", digital_upc: "724384960650", formats: ["digital"] },
          ],
        },
      },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const res = await sv.releases.byUpc("724384960650");

    expect(calls[0].url).toContain("/v1/releases/upc/724384960650");
    expect(res.upc).toBe("724384960650");
    expect(res.results[0].title).toBe("Discovery");
    expect(res.results[0].formats).toEqual(["digital"]);
  });

  it("rejects releases.byUpc with a 404 SonoVaultError when no release carries the barcode", async () => {
    const { fetchImpl } = mockFetch([{ status: 404, body: { error: "No release found for that UPC" } }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl, maxRetries: 0 });

    await expect(sv.releases.byUpc("012345678905")).rejects.toMatchObject({ status: 404 });
  });

  it("keeps a null position null rather than coercing it to 0", async () => {
    const { fetchImpl } = mockFetch([
      {
        status: 200,
        body: {
          id: 7, title: "Partly Positioned",
          tracks: [
            { id: 1, title: "Unknown Slot", artists: [], isrc: null, duration: null, bpm: null, key_alphanumeric: null, key_musical: null, key_open: null, keys: [], genre: [], subgenre: [], disc_number: null, track_number: null },
          ],
        },
      },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const release = await sv.releases.get(7);

    expect(release.tracks?.[0].track_number).toBeNull();
    expect(release.tracks?.[0].disc_number).toBeNull();
  });

  it("exposes the release MBID arrays", async () => {
    const { fetchImpl } = mockFetch([
      {
        status: 200,
        body: {
          id: 7, title: "Discovery",
          musicbrainz_release_ids: ["bd3bb36e-16c8-438f-850e-dfbf4d1478f0"],
          musicbrainz_release_group_ids: ["48117b90-a16e-34ca-a514-19c702df1158"],
          tracks: [],
        },
      },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const release = await sv.releases.get(7);

    expect(release.musicbrainz_release_ids).toEqual(["bd3bb36e-16c8-438f-850e-dfbf4d1478f0"]);
    expect(release.musicbrainz_release_group_ids).toEqual(["48117b90-a16e-34ca-a514-19c702df1158"]);
  });

  it("returns empty MBID arrays rather than null when unmapped", async () => {
    const { fetchImpl } = mockFetch([
      { status: 200, body: { id: 8, title: "Unmapped", musicbrainz_release_ids: [], musicbrainz_release_group_ids: [], tracks: [] } },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const release = await sv.releases.get(8);

    expect(release.musicbrainz_release_ids).toEqual([]);
    expect(release.musicbrainz_release_group_ids).toEqual([]);
  });

  it("exposes musicbrainz_id on an artist", async () => {
    const { fetchImpl } = mockFetch([
      {
        status: 200,
        body: {
          id: 1, name: "Daft Punk", country: "France",
          wikidata_id: "Q185828",
          musicbrainz_id: "056e4f3e-d505-4dad-8ec1-d04f521cbb56",
          release_count: 42,
        },
      },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const artist = await sv.artists.get(1);

    expect(artist.musicbrainz_id).toBe("056e4f3e-d505-4dad-8ec1-d04f521cbb56");
    expect(artist.wikidata_id).toBe("Q185828");
  });
});

describe("BPM and musical key", () => {
  it("passes bpm, the three key notations, and keys[] through on a track", async () => {
    const { fetchImpl } = mockFetch([{ status: 200, body: track }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const t: Track = await sv.tracks.get(123);

    const bpm: number | null = t.bpm;
    const alphanumeric: string | null = t.key_alphanumeric;
    expect(bpm).toBe(123);
    expect(alphanumeric).toBe("10B");
    expect(t.key_musical).toBe("D");
    expect(t.key_open).toBe("3d");
    const first: TrackKey = t.keys[0];
    const source: KeySource = first.source;
    expect(source).toBe("openkeyscan");
    expect(first).toEqual({ key_alphanumeric: "10B", key_musical: "D", key_open: "3d", source: "openkeyscan" });
  });

  it("accepts a key source the client does not know yet", () => {
    const k: TrackKey = { key_alphanumeric: "8A", key_musical: "Am", key_open: "1m", source: "some-future-source" };
    expect(k.source).toBe("some-future-source");
  });

  it("keeps an unanalysed track null / empty", async () => {
    const unanalysed = { ...track, bpm: null, key_alphanumeric: null, key_musical: null, key_open: null, keys: [] };
    const { fetchImpl } = mockFetch([{ status: 200, body: { results: [unanalysed], next_cursor: null } }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const { results } = await sv.tracks.search({ artist: "Daft Punk", title: "One More Time" });

    expect(results[0].bpm).toBeNull();
    expect(results[0].key_alphanumeric).toBeNull();
    expect(results[0].keys).toEqual([]);
  });

  it("carries bpm and key on release tracklist entries", async () => {
    const { fetchImpl } = mockFetch([
      {
        status: 200,
        body: {
          id: 7, title: "Discovery",
          tracks: [
            { id: 1, title: "One More Time", artists: [], isrc: null, duration: 320, bpm: 123, key_alphanumeric: "10B", key_musical: "D", key_open: "3d", keys: [{ key_alphanumeric: "10B", key_musical: "D", key_open: "3d", source: "openkeyscan" }], genre: [], subgenre: [], disc_number: 1, track_number: 1 },
          ],
        },
      },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const release = await sv.releases.get(7);

    expect(release.tracks?.[0].bpm).toBe(123);
    expect(release.tracks?.[0].key_musical).toBe("D");
    expect(release.tracks?.[0].keys[0].source).toBe("openkeyscan");
  });
});

describe("catalog change feed", () => {
  const removed = { seq: 41, entity_type: "track", entity_id: 48213377, kind: "removed", merged_into: null, reason: "takedown", created_at: "2026-12-11T09:14:02.000Z" };
  const merged = { seq: 42, entity_type: "track", entity_id: 51007231, kind: "merged", merged_into: 17725318, reason: "duplicate", created_at: "2026-12-11T09:20:45.000Z" };

  it("lists one page with cursor and limit", async () => {
    const { fetchImpl, calls } = mockFetch([{ status: 200, body: { changes: [removed], next_cursor: "41", has_more: false } }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    const page = await sv.changes.list({ cursor: "40", limit: 10 });

    expect(calls[0].url).toContain("/v1/changes?");
    expect(calls[0].url).toContain("cursor=40");
    expect(calls[0].url).toContain("limit=10");
    expect(page.changes[0].kind).toBe("removed");
    expect(page.next_cursor).toBe("41");
  });

  it("syncs every page, hands each page its cursor, and returns the last cursor", async () => {
    const { fetchImpl, calls } = mockFetch([
      { status: 200, body: { changes: [removed], next_cursor: "41", has_more: true } },
      { status: 200, body: { changes: [merged], next_cursor: "42", has_more: false } },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });
    const seen: Array<[number[], string]> = [];

    const next = await sv.changes.sync("40", (changes, cursor) => {
      seen.push([changes.map((c) => c.seq), cursor]);
    });

    expect(next).toBe("42");
    expect(seen).toEqual([[[41], "41"], [[42], "42"]]);
    expect(calls[0].url).toContain("cursor=40");
    expect(calls[1].url).toContain("cursor=41");
  });

  it("does not call apply on an empty feed and keeps the cursor", async () => {
    const { fetchImpl } = mockFetch([{ status: 200, body: { changes: [], next_cursor: "40", has_more: false } }]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });
    const apply = vi.fn();

    expect(await sv.changes.sync("40", apply)).toBe("40");
    expect(apply).not.toHaveBeenCalled();
  });

  it("stops without advancing past a page whose apply throws", async () => {
    const { fetchImpl, calls } = mockFetch([
      { status: 200, body: { changes: [removed], next_cursor: "41", has_more: true } },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl });

    await expect(sv.changes.sync(undefined, () => { throw new Error("db down"); })).rejects.toThrow("db down");
    expect(calls).toHaveLength(1);
  });

  it("returns merged_into on a merged track and rejects a removed one with 410", async () => {
    const { fetchImpl } = mockFetch([
      { status: 200, body: { id: 17725318, title: "One More Time", merged_into: 17725318 } },
      { status: 410, body: { error: "Track removed from the catalog" } },
    ]);
    const sv = new SonoVault({ apiKey: "svk_test", fetch: fetchImpl, maxRetries: 0 });

    expect((await sv.tracks.get(51007231)).merged_into).toBe(17725318);
    await expect(sv.tracks.get(48213377)).rejects.toMatchObject({ status: 410 });
  });
});
