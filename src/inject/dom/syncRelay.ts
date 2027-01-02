// A page's own synchronous request where no answer of the bridge can reach
// a page that waits (Config syncFrozen, src/server/syncFrozen.ts: WebKit,
// where the wait stops the service worker). A deferred part (./deferred.ts):
// the bridge (./modules/Sync.ts) hands it the request it would have sent.
//
// WebKit sends a page's synchronous request to the network, past its
// worker, and runs it while the page waits, so the request goes to the
// host's server (demo/syncRelay.js) as one of the page's own: the server
// makes it through the Wisp relay and answers with the whole response. What
// the browser adds natively is added here: its headers, and the cookies
// the document knows (its view of the jar, with the HttpOnly ones its shell
// carried, Config syncSeed). The cookies the response sets go to the jar
// afterwards, and to what this document knows at once. A response of
// another origin is read only where its CORS headers allow it.
import { acceptLanguage } from '../../acceptLanguage';
import { encodeBase64 } from '../../base64';
import { sealedFromHost } from '../../config';
import { partitionSite } from '../../partition';
import {
	compareCookies,
	cookieMatches,
	formatCookies,
	parseCookie,
	type CookieRequestContext,
	type JarCookie,
} from '../../server/Cookies';
import type { ProcessData, ProcessResult } from '../../sync';
import { SYNC_RELAY_ROUTE } from '../../transport/messages';
import { routedPrefix, unrouteURL } from '../modules/Unroute';
import { getDomain, getPublicSuffix } from '../rewriter';
import type DocumentClient from './Client';
import { CookiesModule } from './modules/Cookies';

/** the server's answer (demo/syncRelay.js) */
interface Relayed {
	error?: string;
	status: number;
	statusText: string;
	url: string;
	headers: [string, string][];
	body: string;
	cookies?: [string, string][];
}

let encoder: TextEncoder | undefined;
const ignore = () => {};
const JSON_HEADERS = { 'content-type': 'application/json' } as const;
const publicSuffix = (host: string) => getPublicSuffix(host);

/** the HttpOnly cookies this realm knows: its shell's, with what responses set since */
let held: JarCookie[] | undefined;

/** `cookie` replaces the one of its id in `lists` (an expired one only goes) */
function took(lists: (JarCookie[] | null | undefined)[], cookie: JarCookie) {
	for (const list of lists) {
		if (!list) continue;
		const index = list.findIndex((other) => other.id === cookie.id);
		if (index !== -1) list.splice(index, 1);
	}
	if (cookie.expires !== undefined && cookie.expires <= Date.now()) return;
	(cookie.httpOnly ? lists[0] : lists[1])?.push(cookie);
}

export function syncRelay(
	client: DocumentClient,
	data: ProcessData,
): ProcessResult {
	const failed = (message: string) => ({ error: { message } });
	// the request would name its URL, its cookies and its body to the host's
	// server, which must read nothing of such a controller's pages (Tor
	// mode): it fails here, before anything is sent
	if (sealedFromHost(client.config.codec))
		return failed('The synchronous request cannot be relayed');
	const real = unrouteURL(client, data.url);
	if (real === null) return failed('Not found');
	const target = new URL(real);
	const page = client.url.url;
	const init = data.init;
	const rawMethod = init.method ?? 'GET';
	const method =
		rawMethod === 'GET' ||
		rawMethod === 'POST' ||
		rawMethod === 'HEAD' ||
		rawMethod === 'PUT' ||
		rawMethod === 'OPTIONS'
			? rawMethod
			: rawMethod.toUpperCase();
	const cross = target.origin !== page.origin;
	const credentials = init.credentials === 'include';
	const partitionKey = partitionSite(client.partition) ?? undefined;
	const seed = client.syncSeed;
	held ??=
		seed?.key === client.storageKey
			? seed.cookies.filter((cookie) => cookie.httpOnly)
			: [];
	const cookies = client.getModule(CookiesModule);

	const headers: [string, string][] = [];
	const seenHeaders = new Set<string>();
	const rawHeaders = init.headers;
	if (rawHeaders) {
		for (const name in rawHeaders) {
			if (!Object.prototype.hasOwnProperty.call(rawHeaders, name)) continue;
			const lower = name.toLowerCase();
			// (the proxy's own markers stay here)
			if (lower.startsWith('x-stomp-')) continue;
			seenHeaders.add(lower);
			const value = rawHeaders[name];
			if (typeof value === 'string') headers.push([name, value]);
			else
				for (let i = 0; i < value.length; i++) headers.push([name, value[i]]);
		}
	}
	const add = (name: string, value: string) => {
		if (!seenHeaders.has(name)) {
			seenHeaders.add(name);
			headers.push([name, value]);
		}
	};
	const site: CookieRequestContext['site'] = !cross
		? 'same-origin'
		: getDomain(target.hostname) === getDomain(page.hostname)
			? 'same-site'
			: 'cross-site';
	add('accept', '*/*');
	add('user-agent', client.userAgentIdentity?.userAgent ?? navigator.userAgent);
	const languages = acceptLanguage(client.global.navigator.languages);
	if (languages) add('accept-language', languages);
	if (cross || (method !== 'GET' && method !== 'HEAD'))
		add('origin', page.origin);
	// strict-origin-when-cross-origin, the default policy
	if (page.protocol !== 'https:' || target.protocol === 'https:') {
		let referer: string;
		if (cross) referer = `${page.origin}/`;
		else {
			const href = page.href;
			const hash = href.indexOf('#');
			referer = hash === -1 ? href : href.slice(0, hash);
		}
		add('referer', referer);
	}
	add('sec-fetch-dest', 'empty');
	add('sec-fetch-mode', 'cors');
	add('sec-fetch-site', site);
	if ((!cross || credentials) && (held.length || cookies?.known?.length)) {
		const context = {
			partitionKey,
			site: partitionKey === undefined ? site : ('cross-site' as const),
		};
		const now = Date.now();
		const matched: JarCookie[] = [];
		for (let i = 0; i < held.length; i++) {
			const cookie = held[i];
			if (
				!(cookie.expires !== undefined && cookie.expires <= now) &&
				cookieMatches(cookie, target, context)
			) {
				matched.push(cookie);
			}
		}
		const known = cookies?.known;
		if (known) {
			for (let i = 0; i < known.length; i++) {
				const cookie = known[i];
				if (
					!(cookie.expires !== undefined && cookie.expires <= now) &&
					cookieMatches(cookie, target, context)
				) {
					matched.push(cookie);
				}
			}
		}
		if (matched.length > 1) {
			let sorted = true;
			let prevPathLen = matched[0].path.length;
			let prevCreated = matched[0].created;
			for (let i = 1; i < matched.length; i++) {
				const c = matched[i];
				const pLen = c.path.length;
				if (
					pLen > prevPathLen ||
					(pLen === prevPathLen && c.created < prevCreated)
				) {
					sorted = false;
					break;
				}
				prevPathLen = pLen;
				prevCreated = c.created;
			}
			if (!sorted) matched.sort(compareCookies);
		}
		const line = formatCookies(matched);
		if (line) add('cookie', line);
	}
	let body = data.bodyBase64;
	if (data.body !== undefined) {
		body = encodeBase64((encoder ??= new TextEncoder()).encode(data.body));
		add('content-type', 'text/plain;charset=UTF-8');
	}

	// the snapshot's class, whose prototype no page reaches (./syncAnswer.ts)
	const methods = XMLHttpRequest.prototype;
	const request = new XMLHttpRequest();
	let answer: Relayed;
	try {
		Reflect.apply(methods.open, request, [
			'POST',
			`${client.scope}${SYNC_RELAY_ROUTE}`,
			false,
		]);
		Reflect.apply(methods.send, request, [
			JSON.stringify({
				url: target.href,
				method,
				headers,
				body,
				redirect: init.redirect ?? 'follow',
			}),
		]);
		const text = Reflect.getOwnPropertyDescriptor(
			methods,
			'responseText',
		)!.get!;
		answer = JSON.parse(Reflect.apply(text, request, []) as string);
	} catch (error) {
		// no relay on this host, or it could not be reached
		return failed('The synchronous request could not be relayed');
	}
	if (!answer || typeof answer !== 'object')
		return failed('The synchronous request could not be relayed');
	if (answer.error !== undefined) return failed(answer.error);

	// what the response set: this document knows it now, and the jar soon
	if (answer.cookies?.length) {
		const lists = [held, cookies?.known];
		const byURL = new Map<string, string[]>();
		for (const [url, header] of answer.cookies) {
			let parsedUrl: URL;
			try {
				parsedUrl = new URL(url);
			} catch {
				continue;
			}
			const cookie = parseCookie(header, parsedUrl, publicSuffix, {
				partitionKey,
				crossSite: site === 'cross-site',
			});
			if (cookie) took(lists, cookie);
			let list = byURL.get(url);
			if (!list) byURL.set(url, (list = []));
			list.push(header);
		}
		for (const [url, values] of byURL)
			client
				.routedFetch(`${routedPrefix(client)}cookies/set`, {
					method: 'POST',
					headers: JSON_HEADERS,
					body: JSON.stringify([values, url, 'http', partitionKey]),
				})
				.catch(ignore)
				.finally(() => cookies?.invalidate());
	}

	if (cross) {
		const header = (name: string) => {
			const len = name.length;
			for (let i = 0; i < answer.headers.length; i++) {
				const k = answer.headers[i][0];
				if (k.length === len && (k === name || k.toLowerCase() === name))
					return answer.headers[i][1];
			}
			return undefined;
		};
		const allowed = header('access-control-allow-origin');
		if (
			!(allowed === page.origin || (allowed === '*' && !credentials)) ||
			(credentials && header('access-control-allow-credentials') !== 'true')
		)
			return failed('The response was refused by CORS');
	}
	return {
		base64: answer.body,
		init: {
			status: answer.status,
			statusText: answer.statusText,
			headers: answer.headers,
		},
		url: answer.url,
	};
}
