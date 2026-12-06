import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import worker from "../public/_worker.js";
import { AUTH, UPSTREAM, createFakeUpstream } from "./fakeUpstream.mjs";

const RELAY = "https://relay.pages.dev";
// A stand-in for the secret, made up for these tests
const TOKEN = "e2cb1c7d1f4e4a5c9d2b7e6f3a1c8d0b";
// The same upstream, reached with the token in the path and without it
const BASE = `${RELAY}/${TOKEN}/${UPSTREAM}`;
const OPEN_BASE = `${RELAY}/${UPSTREAM}`;
const ORIGIN = "http://192.168.0.10:4173";
const ALLOW_METHODS = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK";
const XML = { "content-type": "application/xml; charset=utf-8" };

// Every request starts from the relay at its most closed, token in the path and pinned to UPSTREAM.
// A test opens one of the two up by passing RELAY_TOKEN or UPSTREAM_BASE as undefined.
const send = (path, init, env = {}) => worker.fetch(
    new Request(path.startsWith("http") ? path : `${RELAY}${path}`, init),
    { RELAY_TOKEN: TOKEN, UPSTREAM_BASE: UPSTREAM, ...env },
    {}
);
/** A preflight as the browser sends it; origin: null leaves the Origin header out */
const preflight = (path, method, { origin = ORIGIN, ...headers } = {}, env = {}) => send(path, {
    method: "OPTIONS",
    headers: { ...(origin === null ? {} : { Origin: origin }), "Access-Control-Request-Method": method, ...headers }
}, env);

/** Replaces the upstream and returns how many requests reached it */
function stubUpstream(t, handler) {
    const mocked = t.mock.method(globalThis, "fetch", handler);
    return () => mocked.mock.calls.length;
}

function assertCors(res, allowOrigin = "*", message) {
    assert.equal(res.headers.get("access-control-allow-origin"), allowOrigin, `${message}: allow-origin`);
    assert.equal(res.headers.get("access-control-allow-methods"), ALLOW_METHODS, `${message}: allow-methods`);
    assert.notEqual(res.headers.get("access-control-allow-headers"), null, `${message}: allow-headers`);
    assert.equal(res.headers.get("access-control-expose-headers"), "*", `${message}: expose-headers`);
}

const listing = (hrefs) => `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">\n${hrefs.join("\n")}\n</D:multistatus>`;
const entry = (href, tag = "D:href") => ` <D:response><${tag}>${href}</${tag}></D:response>`;

test("token gate", async (t) => {
    await t.test("answers 404 in plain text, without a word of usage, to any path that does not open with the token", async () => {
        const upstream = createFakeUpstream();
        t.mock.method(globalThis, "fetch", upstream.fetch);
        const paths = [
            "/",
            "/favicon.ico",
            `/${TOKEN}`,
            "/wrong-token/https://example.com/",
            `/${UPSTREAM}/Notebook`,
            `/${TOKEN}x/${UPSTREAM}/Notebook`
        ];
        for (const path of paths) {
            const res = await send(path);
            assert.equal(res.status, 404, path);
            assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
            assert.equal(await res.text(), "Not Found");
            assertCors(res, "*", path);
        }
        assert.equal(upstream.calls.length, 0);
    });

    await t.test("forwards a matching token to the path the client built with it", async () => {
        const count = stubUpstream(t, () => new Response("ok"));
        const res = await send(`${BASE}/Notebook`, {}, { RELAY_TOKEN: ` ${TOKEN}\n` });
        assert.equal(res.status, 200);
        assert.equal(count(), 1);
    });
});

test("without RELAY_TOKEN", async (t) => {
    const open = { RELAY_TOKEN: undefined };

    await t.test("takes the whole path as the target and forwards to it", async () => {
        const upstream = createFakeUpstream();
        t.mock.method(globalThis, "fetch", upstream.fetch);
        const res = await send(`${OPEN_BASE}/Notebook/nope.json`, { headers: { Authorization: AUTH } }, open);
        assert.equal(res.status, 404);
        assert.deepEqual(upstream.calls.map((call) => call.url), [`${UPSTREAM}/Notebook/nope.json`]);
        assertCors(res);
    });

    await t.test("answers 403 to a path that is no plain http(s) address, without contacting anyone", async () => {
        const count = stubUpstream(t, () => new Response("ok"));
        const paths = [
            "/",
            "/favicon.ico",
            "/Notebook",
            "/dav/Notebook",
            "/deadbeef/https://example.com/",
            "/ftp://example.com/",
            "/data:text/plain,hi",
            "/https://user:pass@example.com/"
        ];
        for (const path of paths) {
            const res = await send(path, {}, open);
            assert.equal(res.status, 403, path);
            assert.equal(await res.text(), "Forbidden", path);
            assertCors(res, "*", path);
        }
        assert.equal(count(), 0);
    });

    await t.test("keeps the limits that do not depend on the token", async () => {
        const count = stubUpstream(t, () => new Response("ok"));
        const pinned = await send(OPEN_BASE, {}, { ...open, UPSTREAM_BASE: "https://dav.example.com/dav/" });
        assert.equal(pinned.status, 403);
        const listed = { ...open, ALLOWED_ORIGINS: "https://app.example.com" };
        assert.equal((await preflight(OPEN_BASE, "PROPFIND", { origin: "https://stranger.example" }, listed)).status, 403);
        assert.equal((await send(OPEN_BASE, { method: "DELETE", headers: { Origin: "https://stranger.example" } }, listed)).status, 403);
        assert.equal(count(), 0);
    });

    await t.test("points listing hrefs at the relay, with no token in the way", async () => {
        t.mock.method(globalThis, "fetch", () => new Response(listing([
            entry("/dav/Notebook/manual/"),
            entry(`${UPSTREAM}/Notebook/manual/a.json`)
        ]), { status: 207, headers: XML }));
        const res = await send(`${OPEN_BASE}/Notebook/manual/`, { method: "PROPFIND", headers: { Depth: "1" } }, open);
        assert.equal(await res.text(), listing([
            entry(`/${UPSTREAM}/Notebook/manual/`),
            entry(`/${UPSTREAM}/Notebook/manual/a.json`)
        ]));
    });
});

test("without UPSTREAM_BASE", async (t) => {
    const any = { UPSTREAM_BASE: undefined };
    const elsewhere = "https://dav.example.com/remote.php/dav";

    await t.test("forwards to any server, with the token in the path or without it", async () => {
        const upstream = createFakeUpstream({ base: elsewhere });
        t.mock.method(globalThis, "fetch", upstream.fetch);
        const withToken = await send(`/${TOKEN}/${elsewhere}/files/a.json`, { headers: { Authorization: AUTH } }, any);
        assert.equal(withToken.status, 404);
        const bare = await send(`${RELAY}/${elsewhere}/files/a.json`, { headers: { Authorization: AUTH } }, { ...any, RELAY_TOKEN: undefined });
        assert.equal(bare.status, 404);
        assert.deepEqual(upstream.calls.map((call) => call.url), Array(2).fill(`${elsewhere}/files/a.json`));

        const refused = await send(`/${TOKEN}/ftp://example.com/`, {}, any);
        assert.equal(refused.status, 403);
        assert.equal(upstream.calls.length, 2);
    });

    await t.test("answers 500 when UPSTREAM_BASE is set to something that is no http(s) URL", async () => {
        const count = stubUpstream(t, () => new Response("ok"));
        for (const UPSTREAM_BASE of ["dav.example.com", "ftp://dav.example.com/"]) {
            const asks = [[`${BASE}/Notebook`, {}], [`${OPEN_BASE}/Notebook`, { RELAY_TOKEN: undefined }]];
            for (const [path, env] of asks) {
                const res = await send(path, {}, { ...env, UPSTREAM_BASE });
                assert.equal(res.status, 500, `${UPSTREAM_BASE} ${path}`);
                assert.equal(await res.text(), "Relay misconfigured");
                assertCors(res, "*", UPSTREAM_BASE);
            }
        }
        assert.equal(count(), 0);
    });

    await t.test("rewrites listing hrefs against the host of the target", async () => {
        t.mock.method(globalThis, "fetch", () => new Response(listing([
            entry("/remote.php/dav/files/alice/"),
            entry("/other/place.json"),
            entry(`${elsewhere}/files/b.json`),
            entry("https://elsewhere.example/dav/x.json")
        ]), { status: 207, headers: XML }));
        const res = await send(`/${TOKEN}/${elsewhere}/files/alice/`, { method: "PROPFIND", headers: { Depth: "1" } }, any);
        assert.equal(await res.text(), listing([
            entry(`/${TOKEN}/https://dav.example.com/remote.php/dav/files/alice/`),
            entry(`/${TOKEN}/https://dav.example.com/other/place.json`),
            entry(`/${TOKEN}/https://dav.example.com/remote.php/dav/files/b.json`),
            entry("https://elsewhere.example/dav/x.json")
        ]));
    });
});

test("target check", async (t) => {
    const outside = [
        "https://evil.example/dav/Notebook",
        "https://futtsu.teracloud.jp.evil.example/dav/Notebook",
        "https://futtsu.teracloud.jp@evil.example/dav/Notebook",
        "https://futtsu.teracloud.jp/other/Notebook",
        "https://futtsu.teracloud.jp/dav-other/Notebook",
        "https://futtsu.teracloud.jp/dav/../other",
        "http://futtsu.teracloud.jp/dav/Notebook",
        "/dav/Notebook",
        "Notebook",
        ""
    ];

    await t.test("answers 403 to a target outside UPSTREAM_BASE and never contacts the upstream", async () => {
        const upstream = createFakeUpstream();
        t.mock.method(globalThis, "fetch", upstream.fetch);
        for (const target of outside) {
            const res = await send(`/${TOKEN}/${target}`);
            assert.equal(res.status, 403, target);
            assert.equal(await res.text(), "Forbidden");
            assertCors(res, "*", target);
        }
        assert.equal(upstream.calls.length, 0);
    });

    await t.test("keeps that target out even on a preflight", async () => {
        const count = stubUpstream(t, () => new Response(null, { status: 200 }));
        for (const target of outside) {
            const res = await preflight(`/${TOKEN}/${target}`, "PROPFIND");
            assert.equal(res.status, 403, target);
        }
        assert.equal(count(), 0);
    });

    await t.test("accepts the base itself and everything below it", async () => {
        const count = stubUpstream(t, () => new Response("ok"));
        for (const target of [UPSTREAM, `${UPSTREAM}/`, `${UPSTREAM}/Notebook`, `${UPSTREAM}/Notebook/a%20b.json`]) {
            const res = await send(`/${TOKEN}/${target}`);
            assert.equal(res.status, 200, target);
        }
        assert.equal(count(), 4);
    });

    await t.test("checks against a custom UPSTREAM_BASE, trailing slashes aside", async () => {
        const upstream = createFakeUpstream();
        t.mock.method(globalThis, "fetch", upstream.fetch);
        const env = { UPSTREAM_BASE: "https://dav.example.com/remote.php/dav/" };
        const res = await send(`/${TOKEN}/https://dav.example.com/remote.php/dav/files/a.json`, { headers: { Authorization: AUTH } }, env);
        assert.equal(res.status, 404);
        assert.equal(upstream.calls[0].url, "https://dav.example.com/remote.php/dav/files/a.json");
        const rejected = await send(`/${TOKEN}/${UPSTREAM}/Notebook`, {}, env);
        assert.equal(rejected.status, 403);
        assert.equal(upstream.calls.length, 1);
    });
});

test("preflight", async (t) => {
    await t.test("answers the preflight of every WebDAV verb itself, without contacting the upstream", async () => {
        const upstream = createFakeUpstream();
        t.mock.method(globalThis, "fetch", upstream.fetch);
        for (const method of ["PROPFIND", "MKCOL", "PUT", "GET", "DELETE", "LOCK", "PROPPATCH", "COPY", "MOVE"]) {
            const res = await preflight(`${BASE}/Notebook/manual/`, method, {
                "Access-Control-Request-Headers": "authorization,depth,content-type"
            });
            assert.equal(res.status, 204, method);
            assert.equal(await res.text(), "", method);
            assertCors(res);
            assert.equal(res.headers.get("access-control-allow-headers"), "authorization,depth,content-type");
            assert.equal(res.headers.get("access-control-max-age"), "86400");
        }
        assert.equal(upstream.calls.length, 0);
    });

    await t.test("lists every verb the client may need", async () => {
        stubUpstream(t, () => new Response("ok"));
        const res = await preflight(`${BASE}/Notebook`, "PROPFIND");
        assert.equal(res.headers.get("access-control-allow-methods"), ALLOW_METHODS);
    });

    await t.test("lets an OPTIONS that is not a preflight through to the upstream", async () => {
        const upstream = createFakeUpstream();
        t.mock.method(globalThis, "fetch", upstream.fetch);
        const res = await send(`${BASE}/Notebook`, { method: "OPTIONS" });
        assert.equal(res.status, 200);
        assert.equal(upstream.calls[0].method, "OPTIONS");
    });
});

test("allowed origins", async (t) => {
    const env = { ALLOWED_ORIGINS: ` https://app.example.com , ${ORIGIN.toUpperCase()},` };

    await t.test("lets every origin in while ALLOWED_ORIGINS is unset", async () => {
        stubUpstream(t, () => new Response("ok"));
        assertCors(await preflight(`${BASE}/Notebook`, "PROPFIND"));
        assertCors(await send(`${BASE}/Notebook`, { headers: { Origin: "https://any.example" } }));
    });

    await t.test("echoes an origin that is on the list, on the preflight and the response", async () => {
        stubUpstream(t, () => new Response("ok"));
        const pre = await preflight(`${BASE}/Notebook`, "PROPFIND", {}, env);
        assertCors(pre, ORIGIN, "preflight");
        const res = await send(`${BASE}/Notebook`, { headers: { Origin: "https://app.example.com" } }, env);
        assertCors(res, "https://app.example.com", "response");
    });

    await t.test("answers 403 to an origin that is not on the list, without contacting the upstream", async () => {
        const count = stubUpstream(t, () => new Response("ok"));
        const pre = await preflight(`${BASE}/Notebook`, "PROPFIND", { origin: "https://stranger.example" }, env);
        assert.equal(pre.status, 403);
        const res = await send(`${BASE}/Notebook`, { method: "DELETE", headers: { Origin: "https://stranger.example" } }, env);
        assert.equal(res.status, 403);
        assert.equal(await res.text(), "Forbidden");
        assertCors(res, "*", "response");
        assert.equal(count(), 0);
    });

    await t.test("does not check requests that carry no Origin", async () => {
        const count = stubUpstream(t, () => new Response("ok"));
        assert.equal((await send(`${BASE}/Notebook`, {}, env)).status, 200);
        assert.equal((await preflight(`${BASE}/Notebook`, "PROPFIND", { origin: null }, env)).status, 204);
        // Only the GET reaches the upstream: the preflight is answered here
        assert.equal(count(), 1);
    });
});

test("forwarding", async (t) => {
    await t.test("passes method, Authorization, Depth and body to the upstream untouched", async () => {
        const upstream = createFakeUpstream();
        upstream.dirs.add("Notebook");
        t.mock.method(globalThis, "fetch", upstream.fetch);

        const res = await send(`${BASE}/Notebook`, {
            method: "PROPFIND",
            headers: { Authorization: AUTH, Depth: "0", Accept: "text/plain,application/xml" }
        });
        assert.equal(res.status, 207);
        // The collection sits behind the upstream's redirect to its trailing slash, so look at the first hop
        const [propfind] = upstream.calls;
        assert.equal(propfind.url, `${UPSTREAM}/Notebook`);
        assert.equal(propfind.method, "PROPFIND");
        assert.equal(propfind.headers.get("authorization"), AUTH);
        assert.equal(propfind.headers.get("depth"), "0");
        assert.equal(propfind.headers.get("accept"), "text/plain,application/xml");
        assert.equal(propfind.redirect, "follow");

        const put = await send(`${BASE}/Notebook/all-settings.json`, {
            method: "PUT",
            headers: { Authorization: AUTH, "Content-Type": "application/json" },
            body: '{"hello":"world"}'
        });
        assert.equal(put.status, 201);
        assert.equal(upstream.files.get("Notebook/all-settings.json"), '{"hello":"world"}');
        const upload = upstream.calls.find((call) => call.method === "PUT");
        assert.equal(upload.body, '{"hello":"world"}');
        assert.equal(upload.headers.get("content-type"), "application/json");
        // Small enough to be buffered, which is what lets it cross a redirect
        assert.equal(upload.kind, "buffer");

        await send(`${BASE}/Notebook`, { method: "PROPFIND", headers: { Authorization: AUTH }, body: "<D:propfind/>" });
        // The small body reaches the upstream again after the redirect
        const withBody = upstream.calls.filter((call) => call.method === "PROPFIND" && call.body !== "");
        assert.deepEqual(withBody.map((call) => call.url), [`${UPSTREAM}/Notebook`, `${UPSTREAM}/Notebook/`]);
        assert.ok(withBody.every((call) => call.body === "<D:propfind/>"));
    });

    await t.test("keeps the headers of the relay's own connection from the upstream", async () => {
        const upstream = createFakeUpstream();
        upstream.dirs.add("Notebook");
        t.mock.method(globalThis, "fetch", upstream.fetch);
        await send(`${BASE}/Notebook`, {
            method: "PROPFIND",
            headers: {
                Authorization: AUTH,
                Depth: "0",
                Origin: ORIGIN,
                Host: "relay.pages.dev",
                "Content-Length": "999",
                "CF-Connecting-IP": "203.0.113.7",
                "CF-Ray": "abc",
                "X-Forwarded-For": "203.0.113.7",
                "X-Forwarded-Proto": "https",
                "X-Real-IP": "203.0.113.7"
            }
        });
        const { headers } = upstream.calls[0];
        for (const name of ["origin", "host", "content-length", "cf-connecting-ip", "cf-ray", "x-forwarded-for", "x-forwarded-proto", "x-real-ip"]) {
            assert.equal(headers.get(name), null, name);
        }
        assert.equal(headers.get("authorization"), AUTH);
    });

    await t.test("returns 207, 204, 401, 404 and the rest as they are, with CORS headers", async () => {
        const upstream = createFakeUpstream();
        upstream.dirs.add("Notebook");
        t.mock.method(globalThis, "fetch", upstream.fetch);
        const dav = { Authorization: AUTH };
        const cases = [
            ["PROPFIND", `${BASE}/Notebook`, { method: "PROPFIND", headers: { ...dav, Depth: "0" } }, 207, "dav", "<?xml"],
            ["MKCOL", `${BASE}/Notebook/manual`, { method: "MKCOL", headers: dav }, 201, null, ""],
            ["MKCOL on an existing directory", `${BASE}/Notebook/manual`, { method: "MKCOL", headers: dav }, 405, null, ""],
            ["MKCOL under a missing parent", `${BASE}/Notebook/missing/round`, { method: "MKCOL", headers: dav }, 409, null, ""],
            ["DELETE", `${BASE}/Notebook/manual`, { method: "DELETE", headers: dav }, 204, null, ""],
            ["GET a missing file", `${BASE}/Notebook/nope.json`, { headers: dav }, 404, null, "404"],
            ["wrong password", `${BASE}/Notebook`, { method: "PROPFIND", headers: { Depth: "0", Authorization: "Basic d3Jvbmc6d3Jvbmc=" } }, 401, "www-authenticate", "401"]
        ];
        for (const [name, path, init, status, kept, body] of cases) {
            const res = await send(path, init);
            assert.equal(res.status, status, name);
            assert.ok((await res.text()).startsWith(body), `${name}: body`);
            assertCors(res, "*", name);
            if (kept) assert.notEqual(res.headers.get(kept), null, `${name}: ${kept}`);
        }
    });

    await t.test("keeps the status text and the headers of the upstream", async () => {
        const upstreamResponse = new Response("x", { status: 207, statusText: "Multi-Status", headers: { ...XML, etag: '"abc"', vary: "Accept-Encoding" } });
        t.mock.method(globalThis, "fetch", () => upstreamResponse);
        const res = await send(`${BASE}/Notebook`, { method: "PROPFIND" });
        assert.equal(res.statusText, "Multi-Status");
        assert.equal(res.headers.get("etag"), '"abc"');
        assert.equal(res.headers.get("vary"), "Accept-Encoding, Origin, Access-Control-Request-Headers");
    });

    await t.test("hands the upstream's stream to the response as it is", async () => {
        const upstreamResponse = new Response('{"big":"file"}', { status: 200, headers: { "content-type": "application/json", "content-length": "14" } });
        t.mock.method(globalThis, "fetch", () => upstreamResponse);
        const res = await send(`${BASE}/Notebook/a.json`);
        assert.equal(res.body, upstreamResponse.body);
        assert.equal(res.headers.get("content-length"), "14");
        assert.equal(await res.text(), '{"big":"file"}');
    });

    await t.test("answers 502 when the upstream cannot be reached", async () => {
        t.mock.method(globalThis, "fetch", () => {
            throw new TypeError("fetch failed");
        });
        const res = await send(`${BASE}/Notebook`, { headers: { Origin: ORIGIN } });
        assert.equal(res.status, 502);
        assert.equal(await res.text(), "Bad Gateway");
        assertCors(res);
    });

    await t.test("passes the query string along", async () => {
        const upstream = createFakeUpstream();
        t.mock.method(globalThis, "fetch", upstream.fetch);
        await send(`${BASE}/Notebook/a.json?x=1&y=2`);
        assert.equal(upstream.calls[0].url, `${UPSTREAM}/Notebook/a.json?x=1&y=2`);
    });

    await t.test("follows the upstream's redirect to a collection's trailing slash without a body to re-send", async () => {
        const upstream = createFakeUpstream();
        upstream.dirs.add("Notebook");
        t.mock.method(globalThis, "fetch", upstream.fetch);
        // The runtime hands over an empty stream for a request without a body, not null
        const res = await send(`${BASE}/Notebook`, {
            method: "PROPFIND",
            headers: { Authorization: AUTH, Depth: "0", "Content-Length": "0" },
            body: new ReadableStream({ start(controller) { controller.close(); } }),
            duplex: "half"
        });
        assert.equal(res.status, 207);
        assert.deepEqual(upstream.calls.map((call) => call.url), [`${UPSTREAM}/Notebook`, `${UPSTREAM}/Notebook/`]);
        assert.deepEqual(upstream.calls.map((call) => call.kind), ["none", "none"]);
    });

    await t.test("streams a body larger than the buffer as it is", async () => {
        const upstream = createFakeUpstream();
        upstream.dirs.add("Notebook");
        t.mock.method(globalThis, "fetch", upstream.fetch);
        const content = "x".repeat(70 * 1024);
        const res = await send(`${BASE}/Notebook/big.json`, {
            method: "PUT",
            headers: { Authorization: AUTH, "Transfer-Encoding": "chunked" },
            body: new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode(content));
                    controller.close();
                }
            }),
            duplex: "half"
        });
        assert.equal(res.status, 201);
        assert.equal(upstream.files.get("Notebook/big.json"), content);
        assert.equal(upstream.calls[0].kind, "stream");
    });
});

test("207 listings", async (t) => {
    const manual = `${BASE}/Notebook/manual`;
    const dav = { Authorization: AUTH };

    await t.test("points path-form hrefs at the relay", async () => {
        t.mock.method(globalThis, "fetch", () => new Response(listing([
            entry("/dav/Notebook/manual/"),
            entry("/dav/Notebook/manual/20261206-101010/"),
            entry("/dav/Notebook/manual/all-settings.json")
        ]), { status: 207, headers: XML }));
        const res = await send(manual, { method: "PROPFIND", headers: { ...dav, Depth: "1" } });
        assert.equal(res.status, 207);
        assertCors(res);
        assert.equal(await res.text(), listing([
            entry(`/${TOKEN}/${UPSTREAM}/Notebook/manual/`),
            entry(`/${TOKEN}/${UPSTREAM}/Notebook/manual/20261206-101010/`),
            entry(`/${TOKEN}/${UPSTREAM}/Notebook/manual/all-settings.json`)
        ]));
    });

    await t.test("points absolute hrefs at the relay", async () => {
        t.mock.method(globalThis, "fetch", () => new Response(listing([
            entry(`${UPSTREAM}/Notebook/manual/`),
            entry(`${UPSTREAM}/Notebook/manual/20261206-101010/`)
        ]), { status: 207, headers: XML }));
        const res = await send(manual, { method: "PROPFIND", headers: { ...dav, Depth: "1" } });
        assert.equal(await res.text(), listing([
            entry(`/${TOKEN}/${UPSTREAM}/Notebook/manual/`),
            entry(`/${TOKEN}/${UPSTREAM}/Notebook/manual/20261206-101010/`)
        ]));
    });

    await t.test("also redirects the href of the base itself", async () => {
        t.mock.method(globalThis, "fetch", () => new Response(listing([entry("/dav"), entry(`${UPSTREAM}/`)]), { status: 207, headers: XML }));
        const res = await send(`${BASE}`, { method: "PROPFIND", headers: dav });
        assert.equal(await res.text(), listing([entry(`/${TOKEN}/${UPSTREAM}`), entry(`/${TOKEN}/${UPSTREAM}/`)]));
    });

    await t.test("leaves every other href alone", async () => {
        const hrefs = [
            "/other/Notebook/manual/",
            "https://elsewhere.example/dav/Notebook/manual/",
            "/dav-other/Notebook/manual/",
            "dav/Notebook/manual/"
        ];
        t.mock.method(globalThis, "fetch", () => new Response(listing(hrefs.map((href) => entry(href))), { status: 207, headers: XML }));
        const res = await send(manual, { method: "PROPFIND", headers: { ...dav, Depth: "1" } });
        assert.equal(await res.text(), listing(hrefs.map((href) => entry(href))));
    });

    await t.test("finds the href whatever the namespace prefix or case, and keeps entities", async () => {
        const body = listing([
            entry("/dav/Notebook/a/", "d:href"),
            entry("/dav/Notebook/b/", "lp1:href"),
            entry("/dav/Notebook/c/", "HREF"),
            entry("/dav/Notebook/?a=1&amp;b=2"),
            entry("/dav/Notebook/d/", "href"),
            entry("<![CDATA[/dav/Notebook/e/]]>")
        ]);
        t.mock.method(globalThis, "fetch", () => new Response(body, { status: 207, headers: { "content-type": "text/xml" } }));
        const res = await send(manual, { method: "PROPFIND", headers: { ...dav, Depth: "1" } });
        assert.equal(await res.text(), listing([
            entry(`/${TOKEN}/${UPSTREAM}/Notebook/a/`, "d:href"),
            entry(`/${TOKEN}/${UPSTREAM}/Notebook/b/`, "lp1:href"),
            entry(`/${TOKEN}/${UPSTREAM}/Notebook/c/`, "HREF"),
            entry(`/${TOKEN}/${UPSTREAM}/Notebook/?a=1&amp;b=2`),
            entry(`/${TOKEN}/${UPSTREAM}/Notebook/d/`, "href"),
            entry("<![CDATA[/dav/Notebook/e/]]>")
        ]));
        assert.equal(res.headers.get("content-type"), "text/xml");
    });

    await t.test("drops content-length and content-encoding once the body is rewritten", async () => {
        t.mock.method(globalThis, "fetch", () => new Response(listing([entry("/dav/Notebook/")]), {
            status: 207,
            headers: { ...XML, "content-length": "999", "content-encoding": "gzip", dav: "1,2" }
        }));
        const res = await send(manual, { method: "PROPFIND", headers: { ...dav, Depth: "1" } });
        assert.equal(res.headers.get("content-length"), null);
        assert.equal(res.headers.get("content-encoding"), null);
        assert.equal(res.headers.get("dav"), "1,2");
        assert.equal(res.headers.get("content-type"), XML["content-type"]);
    });

    await t.test("rewrites against a custom UPSTREAM_BASE", async () => {
        const custom = "https://dav.example.com/remote.php/dav";
        t.mock.method(globalThis, "fetch", () => new Response(listing([
            entry("/remote.php/dav/files/"),
            entry(`${custom}/files/a.json`),
            entry("/dav/elsewhere/")
        ]), { status: 207, headers: XML }));
        const res = await send(`/${TOKEN}/${custom}/files`, { method: "PROPFIND", headers: { ...dav, Depth: "1" } }, { UPSTREAM_BASE: `${custom}/` });
        assert.equal(await res.text(), listing([
            entry(`/${TOKEN}/${custom}/files/`),
            entry(`/${TOKEN}/${custom}/files/a.json`),
            entry("/dav/elsewhere/")
        ]));
    });

    await t.test("leaves a 207 that is not XML, and XML that is not a 207, untouched", async () => {
        const upstreamResponse = new Response(listing([entry("/dav/Notebook/")]), { status: 207, headers: { "content-type": "application/json" } });
        t.mock.method(globalThis, "fetch", () => upstreamResponse);
        const res = await send(manual, { method: "PROPFIND", headers: dav });
        assert.equal(res.status, 207);
        assert.equal(res.body, upstreamResponse.body);

        const forbidden = new Response(listing([entry("/dav/Notebook/")]), { status: 403, headers: XML });
        t.mock.method(globalThis, "fetch", () => forbidden);
        const res403 = await send(manual, { method: "PROPFIND", headers: dav });
        assert.equal(await res403.text(), listing([entry("/dav/Notebook/")]));
        assertCors(res403);
    });
});

test("source", async (t) => {
    const workerSource = await readFile(new URL("../public/_worker.js", import.meta.url), "utf8");
    const configSource = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");

    await t.test("no longer reports to Loggly", () => {
        assert.doesNotMatch(workerSource, /loggly/i);
        assert.doesNotMatch(configSource, /loggly/i);
    });

    await t.test("keeps the token out of the repository", () => {
        assert.doesNotMatch(workerSource, /RELAY_TOKEN"\s*:\s*"/);
        assert.doesNotMatch(configSource, /"RELAY_TOKEN"\s*:/);
    });

    await t.test("names no particular app or site", () => {
        assert.doesNotMatch(workerSource, /torn/i);
        assert.doesNotMatch(configSource, /torn/i);
    });
});
