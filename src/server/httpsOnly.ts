/**
 * The per-site shields' strict HTTPS ('strict', Brave's "require HTTPS",
 * docs/adblock.md "Per-site shields"): the worker upgrades the site's
 * top-level page to https, and when the upgraded load fails at the
 * connection or at TLS (the site has no https), the tab shows this
 * interstitial instead of the http page, as Chromium's HTTPS-Only Mode
 * does ("Connection is not secure", chrome-error://chromewebdata/ natively).
 * Nothing goes to the site over http until the user picks "Continue to
 * site", which tells the worker (a POST to HTTPS_ONLY_ROUTE with the
 * page's one-time token; no page can make one up) and then loads the
 * http page: the host's shields upgrade nothing of it for the rest of the
 * worker's life (ShieldsStore.allowHttp). "Go back" steps back.
 *
 * The interstitial runs no inject. In a dialed tab (docs/dialing.md) it is
 * written into the call page, whose port to the host it finds where the
 * call page left it (CALLED_KEY): it asks the host for the http page and
 * for the step back as a dialed document does. In a classic tab it
 * navigates its frame.
 */
import { CALLED_KEY } from '../transport/messages';
import { fastCanonicalHost } from '../urlShape';
import { errorReportScript } from './errorPage';

/** the worker's route a "Continue to site" posts its token to, under the directory */
export const HTTPS_ONLY_ROUTE = 'https-only';

/** how long an upgrade or an offer to go on over http is remembered */
const KEPT_MS = 5 * 60_000;
const MOST = 64;

/** the routed https URLs this worker upgraded a strict site's page to, and the http URL each came from */
const upgrades = new Map<string, { from: string; expires: number }>();
/** the interstitials' tokens: the host each lets the user go on to over http */
const offers = new Map<string, { host: string; expires: number }>();

function remember<T extends { expires: number }>(
	map: Map<string, T>,
	key: string,
	value: T,
	now: number,
) {
	if (map.size) {
		for (const [old, entry] of map) {
			if (entry.expires <= now) map.delete(old);
			else break;
		}
		map.delete(key);
		if (map.size >= MOST) {
			let drop = Math.max(1, MOST >> 3);
			for (const old of map.keys()) {
				map.delete(old);
				if (--drop === 0) break;
			}
		}
	}
	map.set(key, value);
}

/** the strict upgrade of the page at `from` went to the route `routed` */
export function rememberHttpsOnlyUpgrade(routed: string, from: string) {
	const now = performance.now();
	remember(
		upgrades,
		withoutHash(routed),
		{ from, expires: now + KEPT_MS },
		now,
	);
}

/** the http URL whose strict upgrade the route `routed` is, else null */
export function httpsOnlyUpgradeOf(routed: string): string | null {
	if (!upgrades.size) return null;
	const key = withoutHash(routed);
	const entry = upgrades.get(key);
	if (!entry) return null;
	if (entry.expires <= performance.now()) {
		upgrades.delete(key);
		return null;
	}
	return entry.from;
}

/**
 * The host a "Continue to site" with `token` lets the user go on to (the
 * token is spent), else null
 */
export function takeHttpsOnlyOffer(token: string): string | null {
	if (!offers.size) return null;
	const entry = offers.get(token);
	if (!entry) return null;
	offers.delete(token);
	return entry.expires > performance.now() ? entry.host : null;
}

const withoutHash = (url: string) => {
	const at = url.indexOf('#');
	return at < 0 ? url : url.slice(0, at);
};

function hostOf(from: string): string {
	const fast = fastCanonicalHost(from);
	if (fast !== null) return fast;
	if (!from || from.indexOf(':') === -1) return '';
	try {
		return new URL(from).hostname;
	} catch {
		return '';
	}
}

const TOKEN_BYTES = new Uint8Array(16);
const HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;
const PAGE_RESPONSE_INIT: ResponseInit = {
	status: 200,
	headers: {
		'content-type': 'text/html; charset=utf-8',
		'cache-control': 'no-store',
	},
};

function escapeHTML(text: string): string {
	const len = text.length;
	let out = '';
	let start = 0;
	for (let i = 0; i < len; i++) {
		let rep: string;
		switch (text.charCodeAt(i)) {
			case 38:
				rep = '&amp;';
				break;
			case 60:
				rep = '&lt;';
				break;
			case 62:
				rep = '&gt;';
				break;
			case 34:
				rep = '&quot;';
				break;
			case 39:
				rep = '&#39;';
				break;
			default:
				continue;
		}
		if (i > start) out += text.slice(start, i);
		out += rep;
		start = i + 1;
	}
	return start === 0 ? text : start < len ? out + text.slice(start) : out;
}

/** a value in the page's script: nothing in it ends the script element */
function literal(value: unknown): string {
	const raw = JSON.stringify(value);
	if (raw === undefined) return 'undefined';
	const len = raw.length;
	let out = '';
	let start = 0;
	for (let i = 0; i < len; i++) {
		let rep: string;
		switch (raw.charCodeAt(i)) {
			case 60:
				rep = '\\u003c';
				break;
			case 62:
				rep = '\\u003e';
				break;
			case 38:
				rep = '\\u0026';
				break;
			case 0x2028:
				rep = '\\u2028';
				break;
			case 0x2029:
				rep = '\\u2029';
				break;
			default:
				continue;
		}
		if (i > start) out += raw.slice(start, i);
		out += rep;
		start = i + 1;
	}
	return start === 0 ? raw : start < len ? out + raw.slice(start) : out;
}

function token(): string {
	crypto.getRandomValues(TOKEN_BYTES);
	let out = '';
	for (let i = 0; i < TOKEN_BYTES.length; i++) out += HEX_LUT[TOKEN_BYTES[i]];
	return out;
}

/**
 * The interstitial for the strict site's page at `from` (its http URL),
 * whose https load failed. `routed`: the http page's route; `proceed`: the
 * URL of HTTPS_ONLY_ROUTE on this worker's origin; `client`: the frame's
 * client, which the classic tab's error report names.
 */
export function httpsOnlyPage(
	from: string,
	routed: string,
	proceed: string,
	client?: string,
): Response {
	const host = hostOf(from);
	let offer = '';
	if (host) {
		offer = token();
		const now = performance.now();
		remember(offers, offer, { host, expires: now + KEPT_MS }, now);
	}
	const script = `<script>(() => {
	const called = window[${literal(CALLED_KEY)}];
	const port = called && called.port;
	let going = false;
	const go = async () => {
		if (going) return;
		going = true;
		try {
			await fetch(${literal(proceed)}, { method: 'POST', body: ${literal(offer)} });
		} catch (error) {}
		if (port) port.postMessage({ op: 'navigate', url: ${literal(from)}, replace: true });
		else location.replace(${literal(routed)});
	};
	const back = () => {
		if (port) port.postMessage({ op: 'step', delta: -1 });
		else history.back();
	};
	addEventListener('DOMContentLoaded', () => {
		document.getElementById('proceed-button').addEventListener('click', go);
		document.getElementById('primary-button').addEventListener('click', back);
	});
})();</script>`;
	return new Response(
		`<!doctype html><html dir="ltr" lang="en"><head><meta charset="utf-8"><meta name="viewport" content="initial-scale=1, minimum-scale=1, width=device-width">${errorReportScript(from, client)}${script}<title>Connection is not secure</title><style>body{font-family:system-ui,sans-serif;color:#202124;margin:0;padding:14vh 24px 0}main{max-width:600px;margin:0 auto}h1{font-size:1.6em;font-weight:normal;line-height:1.25}p{line-height:1.6;font-size:15px}.nav{display:flex;gap:12px;justify-content:flex-end;margin-top:48px}button{font:inherit;font-size:14px;border-radius:4px;padding:8px 16px;cursor:pointer}#primary-button{background:#1a73e8;color:#fff;border:0}#proceed-button{background:#fff;color:#1a73e8;border:1px solid #dadce0}</style></head><body><main><h1>Connection is not secure</h1><p>The site&rsquo;s shields require HTTPS, and <strong>${escapeHTML(host)}</strong> does not support a secure connection. Attackers could see or change what you send to and get from this site.</p><div class="nav"><button id="proceed-button" type="button">Continue to site</button><button id="primary-button" type="button">Go back</button></div></main></body></html>`,
		PAGE_RESPONSE_INIT,
	);
}
