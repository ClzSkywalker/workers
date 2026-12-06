// A stand-in for the WebDAV server with the signature of fetch(input, init). It behaves like an
// Apache-style server: OPTIONS gets 200 without CORS headers, PUT into a missing directory gets
// 409, DELETE gets 204, a collection asked for without its trailing slash gets a 301.
// href "path" answers /dav/..., "absolute" answers the full URL.
export const UPSTREAM = "https://futtsu.teracloud.jp/dav";
export const AUTH = `Basic ${Buffer.from("user:secret").toString("base64")}`;

const parent = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const escapeXml = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

export function createFakeUpstream({ href = "path", base = UPSTREAM } = {}) {
    const dirs = new Set([""]);
    const files = new Map();
    const calls = [];
    const basePath = new URL(base).pathname.replace(/\/+$/, "");
    const root = href === "absolute" ? base : basePath;

    const entry = (rel, isDir) => `<D:response><D:href>${escapeXml(`${root}/${rel}`)}</D:href><D:propstat><D:prop><D:resourcetype>${isDir ? "<D:collection/>" : ""}</D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
    const multistatus = (body) => new Response(`<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`, {
        status: 207,
        headers: { "content-type": "application/xml; charset=utf-8", dav: "1,2" }
    });

    async function fetch(input, init) {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = String((init && init.method) || "GET").toUpperCase();
        const headers = new Headers(init && init.headers);
        const rawBody = init && init.body;
        const buffered = rawBody instanceof ArrayBuffer || ArrayBuffer.isView(rawBody);
        const body = rawBody == null ? "" : typeof rawBody === "string" ? rawBody : await new Response(rawBody).text();
        calls.push({ url: url.href, method, headers, body, kind: rawBody == null ? "none" : buffered ? "buffer" : "stream", redirect: init && init.redirect });

        const rel = url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length).replace(/^\/+|\/+$/g, "") : null;
        const depth = headers.get("depth");
        if (method === "OPTIONS") return new Response(null, { status: 200 });
        if (headers.get("authorization") !== AUTH) {
            return new Response("401", { status: 401, headers: { "www-authenticate": 'Basic realm="webdav"' } });
        }
        if (rel === null) return new Response("404", { status: 404 });
        // Like Apache, a collection asked for without its trailing slash gets a 301. The runtime cannot re-send
        // a body that came in as a stream (a buffered one it can), so a relayed request carrying a stream
        // fails to follow the redirect.
        if (dirs.has(rel) && !url.pathname.endsWith("/") && method !== "MKCOL" && method !== "PUT") {
            const location = new URL(url);
            location.pathname = `${url.pathname}/`;
            if ((init && init.redirect) !== "follow") return new Response(null, { status: 301, headers: { location: location.href } });
            if (rawBody != null && !buffered) {
                throw new TypeError("A request with a one-time-use body (it was initialized from a stream, not a buffer) encountered a redirect requiring the body to be retransmitted.");
            }
            return fetch(location.href, init);
        }
        if (method === "PROPFIND") {
            const isDir = dirs.has(rel);
            if (!isDir && !files.has(rel)) return new Response("404", { status: 404 });
            if (!isDir || depth === "0") return multistatus(entry(rel, isDir));
            const kids = [...dirs, ...files.keys()].filter((kid) => kid !== rel && parent(kid) === rel).sort();
            return multistatus([entry(`${rel}/`, true), ...kids.map((kid) => entry(`${kid}${dirs.has(kid) ? "/" : ""}`, dirs.has(kid)))].join(""));
        }
        if (method === "MKCOL") {
            if (dirs.has(rel)) return new Response(null, { status: 405 });
            if (!dirs.has(parent(rel))) return new Response(null, { status: 409 });
            dirs.add(rel);
            return new Response(null, { status: 201 });
        }
        if (method === "PUT") {
            if (dirs.has(rel) || !dirs.has(parent(rel))) return new Response(null, { status: 409 });
            files.set(rel, body);
            return new Response(null, { status: 201 });
        }
        if (method === "GET") return files.has(rel) ? new Response(files.get(rel), { status: 200 }) : new Response("404", { status: 404 });
        if (method === "DELETE") {
            if (dirs.has(rel)) {
                for (const kid of [...dirs, ...files.keys()]) {
                    if (kid === rel || kid.startsWith(`${rel}/`)) {
                        dirs.delete(kid);
                        files.delete(kid);
                    }
                }
            } else if (files.has(rel)) {
                files.delete(rel);
            } else {
                return new Response("404", { status: 404 });
            }
            return new Response(null, { status: 204 });
        }
        return new Response("501", { status: 501 });
    }

    return { fetch, calls, dirs, files };
}
