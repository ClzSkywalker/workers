/*
 * https://github.com/netnr/workers
 *
 * 2019-10-12 - 2026-05-03
 * netnr
 *
 * WebDAV relay on Cloudflare Pages, adapted from netnr's cors.js (MIT, see LICENSE).
 * Web pages cannot talk to a WebDAV server that sends no CORS headers, so a client sends its requests
 * through here instead, with the server's own address in the path:
 *
 *   https://<project>.pages.dev/[<RELAY_TOKEN>/]<server address>/<path>
 *
 * Left as it is, the relay is open: any page may reach any http(s) server through it. RELAY_TOKEN
 * limits it to clients that open the path with the token, UPSTREAM_BASE to one server and what lies
 * below it. The relay answers preflights itself, forwards everything else as is, and points the hrefs
 * of 207 listings back at itself so the client resolves entries under its own base. Nothing in here
 * knows a particular app or a particular WebDAV service.
 */

const ALLOW_METHODS = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK";
const MAX_AGE = "86400";
// Statuses whose responses never carry a body
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
// Request bodies up to this size are buffered so that they survive a redirect of the upstream
const BUFFERED_BODY = 64 * 1024;
// Details of the relay's own connection, which the upstream has no use for. cf-* and x-forwarded-* go as well.
const DROP_REQUEST_HEADERS = new Set(["host", "content-length", "origin", "x-real-ip"]);

export default {
    async fetch(request, env) {
        const token = String(env?.RELAY_TOKEN ?? "").trim();
        const allowedOrigins = splitList(env?.ALLOWED_ORIGINS);
        const url = new URL(request.url);

        // The token opens the path and gates everything; without one the whole path is the target
        const rest = url.pathname.slice(1);
        let rawTarget = rest;
        if (token) {
            const slash = rest.indexOf("/");
            if (slash === -1 || !sameSecret(rest.slice(0, slash), token)) {
                return text(404, "Not Found", "*");
            }
            rawTarget = rest.slice(slash + 1);
        }

        const allowOrigin = allowOriginFor(request, allowedOrigins);
        if (allowOrigin === null) {
            return text(403, "Forbidden", "*");
        }

        let route;
        try {
            route = resolveRoute(rawTarget, env?.UPSTREAM_BASE, url.search);
        } catch {
            return text(500, "Relay misconfigured", allowOrigin);
        }
        if (route === null) {
            return text(403, "Forbidden", allowOrigin);
        }
        const { target, base } = route;

        if (request.method === "OPTIONS" && request.headers.has("Access-Control-Request-Method")) {
            const headers = new Headers({ "Access-Control-Max-Age": MAX_AGE });
            setCors(headers, request.headers.get("Access-Control-Request-Headers") ?? "*", allowOrigin);
            return new Response(null, { status: 204, headers });
        }

        const headers = new Headers(request.headers);
        for (const name of [...headers.keys()]) {
            if (DROP_REQUEST_HEADERS.has(name) || name.startsWith("cf-") || name.startsWith("x-forwarded-")) {
                headers.delete(name);
            }
        }
        const init = {
            method: request.method,
            headers,
            redirect: "follow"
        };

        try {
            if (request.method !== "GET" && request.method !== "HEAD") {
                init.body = await forwardableBody(request);
            }
            const upstream = await fetch(target, init);
            const outHeaders = new Headers(upstream.headers);
            setCors(outHeaders, "*", allowOrigin);

            // A listing's hrefs name the server; the client needs them under the relay instead
            if (upstream.status === 207 && isXml(upstream.headers.get("Content-Type"))) {
                const xml = await upstream.text();
                outHeaders.delete("Content-Length");
                outHeaders.delete("Content-Encoding");
                return new Response(rewriteHrefs(xml, base, token ? `/${token}/${base}` : `/${base}`), {
                    status: upstream.status,
                    statusText: upstream.statusText,
                    headers: outHeaders
                });
            }

            return new Response(NULL_BODY_STATUSES.has(upstream.status) ? null : upstream.body, {
                status: upstream.status,
                statusText: upstream.statusText,
                headers: outHeaders
            });
        } catch {
            return text(502, "Bad Gateway", allowOrigin);
        }
    }
};

function parseBase(value) {
    const url = new URL(String(value ?? "").trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("UPSTREAM_BASE must be an http(s) URL");
    }
    return url.href.replace(/\/+$/, "");
}

/**
 * Where a request goes: its target, and the base that the hrefs of its listings are rewritten against,
 * which is UPSTREAM_BASE where that is set and otherwise the target's own host. null when the target is
 * refused, being no plain http(s) address or outside UPSTREAM_BASE. Throws when UPSTREAM_BASE is no
 * http(s) URL.
 */
function resolveRoute(rawTarget, upstreamBase, search) {
    let target;
    try {
        target = new URL(rawTarget);
    } catch {
        return null;
    }
    if (!["http:", "https:"].includes(target.protocol) || target.username !== "" || target.password !== "") {
        return null;
    }
    const base = String(upstreamBase ?? "").trim() === "" ? target.origin : parseBase(upstreamBase);
    if (base !== target.origin && target.href !== base && !target.href.startsWith(`${base}/`)) {
        return null;
    }
    target.search = search;
    return { target, base };
}

/** The Allow-Origin value for a request, or null when its Origin is not on the list */
function allowOriginFor(request, allowedOrigins) {
    const origin = request.headers.get("Origin");
    if (allowedOrigins.length === 0 || origin === null) {
        return "*";
    }
    return allowedOrigins.includes(origin.trim().toLowerCase()) ? origin : null;
}

function splitList(value) {
    return String(value ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
}

function isXml(contentType) {
    return contentType !== null && /\bxml\b/i.test(contentType);
}

/**
 * The request body in a form that survives a redirect: Apache answers a collection path without its trailing
 * slash with a 301, and the runtime re-sends a buffered body across one but never a stream. A request without
 * a body arrives as a stream too, so it is told apart by reading it. Gives null for no body, a buffer up to
 * BUFFERED_BODY, and beyond that the stream behind its buffered start.
 */
async function forwardableBody(request) {
    if (request.body === null) {
        return null;
    }
    const reader = request.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            if (size === 0) {
                return null;
            }
            const buffer = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) {
                buffer.set(chunk, offset);
                offset += chunk.byteLength;
            }
            return buffer;
        }
        chunks.push(value);
        size += value.byteLength;
        if (size > BUFFERED_BODY) {
            return new ReadableStream({
                start(controller) {
                    for (const chunk of chunks) {
                        controller.enqueue(chunk);
                    }
                },
                async pull(controller) {
                    const next = await reader.read();
                    if (next.done) {
                        controller.close();
                    } else {
                        controller.enqueue(next.value);
                    }
                },
                cancel(reason) {
                    return reader.cancel(reason);
                }
            });
        }
    }
}

/**
 * Rewrite the href of every response in a multistatus body so that it leads through the relay:
 * /dav/x and https://host/dav/x become <prefix>/dav/x when the base is https://host/dav. With the base
 * being a bare host, every path-absolute href lies under it. Any other href is left alone.
 */
function rewriteHrefs(xml, base, prefix) {
    const forms = [base, new URL(base).pathname.replace(/\/+$/, "")];
    return xml.replace(/(<([\w.-]+:)?href\s*>)([^<]*)(<\/\2href\s*>)/gi, (element, open, _prefix, value, close) => {
        const href = value.trim();
        for (const form of forms) {
            if (href === form) {
                return `${open}${prefix}${close}`;
            }
            if (href.startsWith(`${form}/`)) {
                return `${open}${prefix}${href.slice(form.length)}${close}`;
            }
        }
        return element;
    });
}

function setCors(headers, allowHeaders, allowOrigin) {
    headers.set("Access-Control-Allow-Origin", allowOrigin);
    headers.set("Access-Control-Allow-Methods", ALLOW_METHODS);
    headers.set("Access-Control-Allow-Headers", allowHeaders);
    headers.set("Access-Control-Expose-Headers", "*");
    const vary = headers.get("Vary");
    headers.set("Vary", vary ? `${vary}, Origin, Access-Control-Request-Headers` : "Origin, Access-Control-Request-Headers");
}

/** A response of the relay's own, in plain text and without a trace of the request */
function text(status, message, allowOrigin) {
    const headers = new Headers({ "Content-Type": "text/plain; charset=utf-8" });
    setCors(headers, "*", allowOrigin);
    return new Response(message, { status, headers });
}

/** Compares every character, so a wrong token cannot be found by measuring the response time */
function sameSecret(presented, expected) {
    const encoder = new TextEncoder();
    const a = encoder.encode(presented);
    const b = encoder.encode(expected);
    let diff = a.length ^ b.length;
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
    }
    return diff === 0;
}
