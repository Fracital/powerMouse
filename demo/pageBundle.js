// Node.js 1-RTT Page Bundle v1 (`POST /_pb`, `POST /stomp/pb`) handler with
// optional bounded server-side JS execution + cyclic heap suspension &
// resumable client handoff (`ENTRY_DOM_SNAPSHOT = 9`, `ENTRY_STATE_HYDRATE = 10`).

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let vdomModPromise = null;

async function loadVdomModule() {
	if (!vdomModPromise) {
		const distPath = resolve(import.meta.dirname, '..', 'dist', 'vdom.mjs');
		if (!existsSync(distPath)) {
			throw new Error(`Missing built bundle at ${distPath}`);
		}
		vdomModPromise = import(pathToFileURL(distPath).href);
	}
	return vdomModPromise;
}

const PRIVATE_172_RE = /^172\.(?:1[6-9]|2\d|3[0-1])\./;

function isPrivateOrLoopbackHost(hostname) {
	const c0 = hostname.charCodeAt(0);
	if (c0 < 48 || c0 > 57) {
		if (hostname === 'localhost' || hostname === '::1' || hostname === '[::1]')
			return true;
		return hostname.toLowerCase() === 'localhost';
	}
	return (
		hostname.startsWith('127.') ||
		hostname.startsWith('10.') ||
		hostname.startsWith('192.168.') ||
		(hostname.startsWith('172.') && PRIVATE_172_RE.test(hostname)) ||
		hostname.startsWith('169.254.') ||
		hostname.startsWith('0.')
	);
}

function resolveHttpUrl(baseUrl, raw) {
	const trimmed = String(raw ?? '').trim();
	if (
		!trimmed ||
		trimmed.startsWith('#') ||
		/^(?:data|blob|javascript|mailto):/i.test(trimmed)
	) {
		return null;
	}
	try {
		const u = new URL(trimmed, baseUrl);
		if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
		return u.href;
	} catch {
		return null;
	}
}

const REL_WS_RE = /\s/;
function isRelWs(str, i) {
	const c = str.charCodeAt(i);
	if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11)
		return true;
	return c >= 127 && REL_WS_RE.test(str[i]);
}

function hasRelToken(rel, token) {
	if (rel === token) return true;
	const tlen = token.length;
	const rlen = rel.length;
	if (rlen < tlen) return false;
	let pos = 0;
	for (;;) {
		const idx = rel.indexOf(token, pos);
		if (idx === -1) return false;
		const beforeOk = idx === 0 || isRelWs(rel, idx - 1);
		const end = idx + tlen;
		const afterOk = end === rlen || isRelWs(rel, end);
		if (beforeOk && afterOk) return true;
		pos = idx + 1;
	}
}

function discoverHtmlResources(html, baseUrl, flags, viewport, vdom) {
	const { PB_ENTRY_TYPE, PB_FLAG, selectSrcsetCandidate } = vdom;
	const seen = new Set([baseUrl]);
	const out = [];
	const push = (entryType, rawUrl) => {
		const resolved = resolveHttpUrl(baseUrl, rawUrl);
		if (!resolved || seen.has(resolved)) return;
		seen.add(resolved);
		out.push({ entryType, url: resolved });
	};

	const tagRe = /<(link|script|img|source)\b([^>]*)>/gi;
	const attrRe =
		/([a-zA-Z0-9:_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
	let match;
	while ((match = tagRe.exec(html)) !== null && out.length < 48) {
		const tag = match[1].toLowerCase();
		const attrText = match[2] ?? '';
		const attrs = Object.create(null);
		attrRe.lastIndex = 0;
		let am;
		while ((am = attrRe.exec(attrText)) !== null) {
			attrs[am[1].toLowerCase()] = am[2] ?? am[3] ?? am[4] ?? '';
		}

		if (tag === 'link') {
			const rel = (attrs.rel ?? '').toLowerCase();
			const href = attrs.href ?? '';
			if (!href) continue;
			if (hasRelToken(rel, 'stylesheet') && flags & PB_FLAG.CSS) {
				push(PB_ENTRY_TYPE.CSS, href);
			} else if (
				(hasRelToken(rel, 'icon') || hasRelToken(rel, 'apple-touch-icon')) &&
				flags & PB_FLAG.ICONS
			) {
				push(PB_ENTRY_TYPE.ICON, href);
			} else if (
				hasRelToken(rel, 'preload') ||
				hasRelToken(rel, 'modulepreload')
			) {
				const asAttr = (attrs.as ?? '').toLowerCase();
				if (
					(hasRelToken(rel, 'modulepreload') || asAttr === 'script') &&
					flags & PB_FLAG.JS
				) {
					push(PB_ENTRY_TYPE.JS, href);
				} else if (asAttr === 'style' && flags & PB_FLAG.CSS) {
					push(PB_ENTRY_TYPE.CSS, href);
				} else if (asAttr === 'font' && flags & PB_FLAG.FONTS) {
					push(PB_ENTRY_TYPE.FONT, href);
				} else if (asAttr === 'image' && flags & PB_FLAG.ICONS) {
					push(PB_ENTRY_TYPE.ICON, href);
				}
			}
		} else if (tag === 'script' && flags & PB_FLAG.JS) {
			const src = attrs.src ?? '';
			const type = (attrs.type ?? '').toLowerCase();
			if (
				src &&
				(!type ||
					type === 'module' ||
					type.includes('javascript') ||
					type.includes('ecmascript'))
			) {
				push(PB_ENTRY_TYPE.JS, src);
			}
		} else if (tag === 'img' && flags & PB_FLAG.ICONS) {
			// Skip below-the-fold lazy images so they never stall 1-RTT bundling.
			if ((attrs.loading ?? '').toLowerCase() === 'lazy') continue;
			const chosen =
				(attrs.srcset && selectSrcsetCandidate(attrs.srcset, viewport)) ||
				attrs.src;
			if (chosen) {
				push(PB_ENTRY_TYPE.ICON, chosen);
			}
		} else if (tag === 'source' && flags & PB_FLAG.ICONS) {
			if (attrs.srcset) {
				const chosen = selectSrcsetCandidate(attrs.srcset, viewport);
				if (chosen) {
					push(PB_ENTRY_TYPE.ICON, chosen);
				}
			}
		}
	}
	return out;
}

function concatChunks(chunks) {
	let total = 0;
	for (const c of chunks) total += c.byteLength;
	const out = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.byteLength;
	}
	return out;
}

/**
 * Process one raw encrypted Page Bundle v1 request buffer and return the
 * encrypted Page Bundle v1 response bytes.
 */
export async function handlePageBundleBuffer(rawBody, options = {}) {
	const startedAt = Date.now();
	const vdom = await loadVdomModule();
	const {
		decodePageBundleRequest,
		encodePageBundleFrame,
		encodeTrailerPayload,
		fetchSubresourcesFast,
		fnv1a64UrlHash,
		parseViewportRequestHeaders,
		PB_ENTRY_TYPE,
		PB_FLAG,
		renderPageServerSide,
	} = vdom;

	const req = decodePageBundleRequest(
		rawBody instanceof Uint8Array ? rawBody : new Uint8Array(rawBody),
	);
	const targetUrl = new URL(req.url);
	if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
		throw new Error(`Unsupported scheme: ${targetUrl.protocol}`);
	}
	if (!options.allowLoopback && isPrivateOrLoopbackHost(targetUrl.hostname)) {
		throw new Error(`Blocked private/loopback target: ${targetUrl.hostname}`);
	}

	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const viewport = parseViewportRequestHeaders(req.headers);
	const clientCache = new Set(req.cacheHashes);

	const forwardHeaders = new Headers();
	let requestCookieHeader = '';
	for (const [k, v] of req.headers) {
		const lower = k.toLowerCase();
		if (
			lower === 'accept' ||
			lower === 'accept-language' ||
			lower === 'user-agent' ||
			lower === 'referer' ||
			lower === 'cookie'
		) {
			forwardHeaders.set(k, v);
			if (lower === 'cookie') requestCookieHeader = v;
		}
	}

	const docRes = await fetchImpl(req.url, {
		method: req.method,
		headers: forwardHeaders,
		redirect: 'follow',
	});
	const docFinalUrl = docRes.url || req.url;
	const docBytes = new Uint8Array(await docRes.arrayBuffer());
	const docContentType = docRes.headers.get('content-type') || 'text/html';
	const docHeaders = [];
	docRes.headers.forEach((v, k) => {
		const lower = k.toLowerCase();
		if (
			lower !== 'content-encoding' &&
			lower !== 'transfer-encoding' &&
			lower !== 'content-length'
		) {
			docHeaders.push([k, v]);
		}
	});
	if (typeof docRes.headers.getSetCookie === 'function') {
		const sc = docRes.headers.getSetCookie();
		if (sc.length > 0) {
			const filtered = docHeaders.filter(
				([k]) => k.toLowerCase() !== 'set-cookie',
			);
			docHeaders.length = 0;
			for (const pair of filtered) docHeaders.push(pair);
			for (const c of sc) docHeaders.push(['set-cookie', c]);
		}
	}

	const isHtml =
		docContentType.toLowerCase().includes('html') ||
		docContentType.trim() === '';
	const discovered =
		isHtml && req.flags !== 0
			? discoverHtmlResources(
					textDecoder.decode(docBytes),
					docFinalUrl,
					req.flags,
					viewport,
					vdom,
				)
			: [];

	const frames = [];
	let totalEntries = 0;
	let skippedCached = 0;

	const toFetch = [];
	const ackEntries = [];
	for (const item of discovered) {
		const hash = fnv1a64UrlHash(item.url);
		if (clientCache.has(hash)) {
			skippedCached += 1;
			ackEntries.push({
				entryType: PB_ENTRY_TYPE.CACHE_HIT_ACK,
				status: 304,
				urlHash: hash,
				finalUrl: item.url,
				contentType: '',
				headers: [],
				payload: new Uint8Array(0),
			});
		} else {
			toFetch.push(item);
		}
	}

	// Fetch subresources concurrently at max speed with tight fast-path deadline.
	const fetchResult = await fetchSubresourcesFast(
		toFetch,
		async (task, signal) => {
			const r = await fetchImpl(task.url, {
				method: 'GET',
				signal,
				redirect: 'follow',
			});
			const body = new Uint8Array(await r.arrayBuffer());
			const ct = r.headers.get('content-type') || 'application/octet-stream';
			const hdrs = [];
			r.headers.forEach((v, k) => {
				const lower = k.toLowerCase();
				if (
					lower !== 'content-encoding' &&
					lower !== 'transfer-encoding' &&
					lower !== 'content-length'
				) {
					hdrs.push([k, v]);
				}
			});
			return {
				status: r.status,
				finalUrl: r.url || task.url,
				contentType: ct,
				headers: hdrs,
				body,
			};
		},
		{
			maxWorkers: options.maxWorkers ?? 16,
			perAssetTimeoutMs: options.perAssetTimeoutMs ?? 400,
			totalDeadlineMs: options.totalDeadlineMs ?? 1200,
		},
	);

	const ssrEnabled =
		options.ssr === true ||
		(req.flags & PB_FLAG.SSR) !== 0 ||
		process.env.STOMP_EDGE_SSR === '1';

	let emittedSsr = false;
	if (ssrEnabled && isHtml && docRes.status >= 200 && docRes.status < 400) {
		const subMap = new Map();
		for (const item of fetchResult.completed) {
			if (
				item.task.entryType === PB_ENTRY_TYPE.JS ||
				item.task.entryType === PB_ENTRY_TYPE.CSS
			) {
				subMap.set(item.value.finalUrl, {
					body: item.value.body,
					contentType: item.value.contentType,
					status: item.value.status,
					headers: item.value.headers,
				});
				if (item.task.url !== item.value.finalUrl) {
					subMap.set(item.task.url, {
						body: item.value.body,
						contentType: item.value.contentType,
						status: item.value.status,
						headers: item.value.headers,
					});
				}
			}
		}

		const ssrResult = await renderPageServerSide({
			url: docFinalUrl,
			html: textDecoder.decode(docBytes),
			subresources: subMap,
			initialCookies: requestCookieHeader,
			ssrBudgetMs: options.ssrBudgetMs ?? 250,
			viewport,
		});

		if (!ssrResult.fellBackToRaw) {
			frames.push(encodePageBundleFrame(ssrResult.stateEntry, req.responseKey));
			totalEntries += 1;
			const snapEntry = {
				...ssrResult.snapshotEntry,
				headers: [...docHeaders, ...ssrResult.snapshotEntry.headers],
			};
			frames.push(encodePageBundleFrame(snapEntry, req.responseKey));
			totalEntries += 1;
			emittedSsr = true;
		}
	}

	if (!emittedSsr) {
		frames.push(
			encodePageBundleFrame(
				{
					entryType: PB_ENTRY_TYPE.HTML,
					status: docRes.status,
					urlHash: fnv1a64UrlHash(docFinalUrl),
					finalUrl: docFinalUrl,
					contentType: docContentType,
					headers: docHeaders,
					payload: docBytes,
				},
				req.responseKey,
			),
		);
		totalEntries += 1;
	}

	for (const ack of ackEntries) {
		frames.push(encodePageBundleFrame(ack, req.responseKey));
		totalEntries += 1;
	}

	for (const item of fetchResult.completed) {
		frames.push(
			encodePageBundleFrame(
				{
					entryType: item.task.entryType,
					status: item.value.status,
					urlHash: fnv1a64UrlHash(item.value.finalUrl),
					finalUrl: item.value.finalUrl,
					contentType: item.value.contentType,
					headers: item.value.headers,
					payload: item.value.body,
				},
				req.responseKey,
			),
		);
		totalEntries += 1;
	}

	const elapsedMs = Math.max(0, Date.now() - startedAt);
	frames.push(
		encodePageBundleFrame(
			{
				entryType: PB_ENTRY_TYPE.TRAILER,
				status: 200,
				urlHash: 0n,
				finalUrl: '',
				contentType: '',
				headers: [],
				payload: encodeTrailerPayload({
					totalEntries,
					edgeElapsedMs: elapsedMs,
					skippedCached,
				}),
			},
			req.responseKey,
		),
	);

	return {
		bytes: concatChunks(frames),
		totalEntries,
		skippedCached,
		deferredLazyCount: fetchResult.deferredLazy.length,
		emittedSsr,
		elapsedMs,
	};
}

/**
 * Returns true when `/_pb` must refuse to perform a direct (unproxied) fetch
 * from the demo server's own IP (e.g. while an upstream proxy is active).
 */
export function shouldRefuseDirectPageBundle(req, options = {}) {
	if (options.disableDirectFetch === true) return true;
	const noDirect = req?.get?.('x-stomp-no-direct-bundle');
	if (noDirect === '1' || noDirect === 'true') return true;
	const proxyActive = req?.get?.('x-stomp-proxy-active');
	if (proxyActive === '1' || proxyActive === 'true') return true;
	return false;
}

/**
 * Express route handler for `POST /_pb` and `POST /stomp/pb`.
 */
export function pageBundleHandler(options = {}) {
	return async (req, res) => {
		try {
			if (shouldRefuseDirectPageBundle(req, options)) {
				res.status(503).json({
					error:
						'Page bundle skipped: direct server fetch is disabled while an upstream proxy is active',
				});
				return;
			}
			const raw =
				req.body instanceof Buffer || req.body instanceof Uint8Array
					? req.body
					: textEncoder.encode(String(req.body ?? ''));
			if (raw.byteLength < 18) {
				res.status(400).end('Invalid page bundle request');
				return;
			}
			const ssrQuery =
				req.query?.ssr === '1' ||
				req.query?.ssr === 'true' ||
				req.get?.('x-stomp-ssr') === '1';
			const result = await handlePageBundleBuffer(raw, {
				...options,
				ssr: options.ssr ?? ssrQuery,
				allowLoopback:
					options.allowLoopback ??
					(process.env.WISP_ALLOW_LOOPBACK === '1' ||
						process.env.WISP_ALLOW_LOOPBACK === 'true'),
			});
			res.set('Content-Type', 'application/octet-stream');
			res.set('Cache-Control', 'no-store');
			res.status(200).send(Buffer.from(result.bytes));
		} catch (err) {
			res.status(502).json({
				error: err instanceof Error ? err.message : String(err),
			});
		}
	};
}
