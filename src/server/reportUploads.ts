// The Reporting API's delivery of the reports a page's policy sends to its
// report-to endpoint (Reporting-Endpoints), in the browser's place: the
// browser never gets the page's report-to (src/csp.ts browserPolicy, the
// header is stripped, filterHeaders.ts), so the inject hands each report
// to this worker (src/inject/dom/violationDelivery.ts, a `reports` load),
// which delivers it as Chrome's network service does (measured, Chrome
// 157): the first report at once, the ones queued after it together about
// a minute after the last upload, or at once when their document goes away
// (navigated from, or its frame removed), each document's reports for one
// endpoint in one POST of application/reports+json (a list of { age, body, type, url,
// user_agent }, the members in alphabetical order); no Referer and no
// Sec-Fetch- headers; an endpoint of another origin asked first by a CORS
// preflight and sent no cookies, one of the document's origin sent them.
// A report outlives its document: the fetch event that handed it over
// waits until it is delivered. One that fails goes again with the next
// upload, up to MAX_ATTEMPTS times.
import type { BareCompatibleClient } from '@mercuryworkshop/proxy-transports';
import { acceptLanguage } from '../acceptLanguage';
import { fastCanonicalOrigin } from '../urlShape';
import { preflightAllows } from './cors';

/** how long Chrome's delivery waits after an upload before the next (measured) */
const DELIVERY_INTERVAL_MS = 60_000;
/** how many uploads a report is tried in before it is dropped */
const MAX_ATTEMPTS = 5;
/** the preflight cache partition these preflights would use, which none reads */
const PREFLIGHT_PARTITION = 'reporting';
/** how often the documents of waiting reports are looked for while they wait */
const GONE_POLL_MS = 1000;
const MAX_GROUPS = 64;
const MAX_GROUP_REPORTS = 100;
const MAX_SORT_DEPTH = 16;
const RESOLVED = Promise.resolve();
const isLoopbackHost = (host: string): boolean => {
	if (host === 'localhost' || host.endsWith('.localhost') || host === '[::1]')
		return true;
	const len = host.length;
	if (
		len < 9 ||
		host.charCodeAt(0) !== 49 ||
		host.charCodeAt(1) !== 50 ||
		host.charCodeAt(2) !== 55 ||
		host.charCodeAt(3) !== 46
	)
		return false;
	let i = 4;
	for (let part = 0; part < 3; part++) {
		if (part > 0) {
			if (i >= len || host.charCodeAt(i) !== 46) return false;
			i++;
		}
		const start = i;
		while (i < len) {
			const c = host.charCodeAt(i);
			if (c < 48 || c > 57) break;
			i++;
		}
		if (i === start) return false;
	}
	return i === len;
};
const isEpWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
const isEpKeyStart = (c: number): boolean => (c >= 97 && c <= 122) || c === 42;
const isEpKeyChar = (c: number): boolean =>
	(c >= 97 && c <= 122) ||
	(c >= 48 && c <= 57) ||
	c === 95 ||
	c === 45 ||
	c === 46 ||
	c === 42;

function unescapeBackslash(s: string): string {
	let i = s.indexOf('\\');
	if (i === -1) return s;
	let out = '';
	let last = 0;
	const len = s.length;
	while (i !== -1 && i + 1 < len) {
		const next = s.charCodeAt(i + 1);
		if (next === 10 || next === 13 || next === 0x2028 || next === 0x2029) {
			i = s.indexOf('\\', i + 1);
			continue;
		}
		out += s.slice(last, i) + s[i + 1];
		last = i + 2;
		i = s.indexOf('\\', last);
	}
	return last === 0 ? s : out + s.slice(last);
}
const ignore = () => {};
const toUndefined = () => undefined;
const toFalse = () => false;

/** a report as the inject hands it over: its type, url and body */
export interface HandedReport {
	type: string;
	url: string;
	body: Record<string, unknown>;
}

interface Pending {
	report: HandedReport;
	userAgent: string;
	queued: number;
	attempts: number;
	done: () => void;
}

/** what an upload goes through: the transport and the cookie jar */
export interface Uploader {
	bare: BareCompatibleClient;
	/** the Cookie header of a request of `url`'s own origin */
	cookie(url: URL): Promise<string>;
}

interface Group {
	endpoint: URL;
	origin: string;
	/** the client id of the document the reports are of ('' when unknown) */
	source: string;
	reports: Pending[];
}

/** the reports waiting, by endpoint, origin and document */
const waiting = new Map<string, Group>();
let lastUpload = -Infinity;
let timer: ReturnType<typeof setTimeout> | null = null;
let polling = false;

const groupKey = (endpoint: URL, origin: string, source: string) =>
	`${endpoint.href} ${origin} ${source}`;

/** the group `key` names, made when there is none */
function groupOf(endpoint: URL, origin: string, source: string): Group {
	const key = groupKey(endpoint, origin, source);
	let group = waiting.get(key);
	if (!group) {
		if (waiting.size >= MAX_GROUPS) {
			const oldest = waiting.entries().next();
			if (!oldest.done) {
				const [oldestKey, evicted] = oldest.value;
				waiting.delete(oldestKey);
				for (const pending of evicted.reports) pending.done();
			}
		}
		waiting.set(key, (group = { endpoint, origin, source, reports: [] }));
	}
	return group;
}

function enqueuePending(group: Group, pending: Pending) {
	if (group.reports.length >= MAX_GROUP_REPORTS) {
		const dropped = group.reports.shift();
		if (dropped) dropped.done();
	}
	group.reports.push(pending);
}

/** an endpoint Chrome takes: a potentially trustworthy URL */
const trustworthy = (url: URL) =>
	url.protocol === 'https:' ||
	(url.protocol === 'http:' && isLoopbackHost(url.hostname));

/** a value with the members of its objects in alphabetical order, as Chrome writes a report */
function sorted(value: unknown, depth = 0): unknown {
	if (depth >= MAX_SORT_DEPTH) return value;
	if (Array.isArray(value)) {
		const out = new Array(value.length);
		for (let i = 0; i < value.length; i++) out[i] = sorted(value[i], depth + 1);
		return out;
	}
	if (typeof value !== 'object' || value === null) return value;
	const out: Record<string, unknown> = Object.create(null);
	const keys = Object.keys(value);
	if (keys.length > 1) {
		let isSorted = true;
		for (let i = 1; i < keys.length; i++) {
			if (keys[i] < keys[i - 1]) {
				isSorted = false;
				break;
			}
		}
		if (!isSorted) keys.sort();
	}
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i];
		out[key] = sorted((value as Record<string, unknown>)[key], depth + 1);
	}
	return out;
}

/** whether `value` is a report the inject could have handed over */
function isReport(value: unknown): value is HandedReport {
	const report = value as HandedReport;
	return (
		typeof report === 'object' &&
		report !== null &&
		typeof report.type === 'string' &&
		typeof report.url === 'string' &&
		typeof report.body === 'object' &&
		report.body !== null &&
		!Array.isArray(report.body)
	);
}

/**
 * Queue the report `text` (a HandedReport's JSON) for `endpoint`, from the
 * document whose client id is `source`; settles once it was delivered or
 * given up
 */
export function queueReport(
	uploader: Uploader,
	endpoint: URL,
	text: string,
	source = '',
): Promise<void> {
	if (!trustworthy(endpoint)) return RESOLVED;
	let report: unknown;
	try {
		report = JSON.parse(text);
	} catch (error) {
		return RESOLVED;
	}
	if (!isReport(report)) return RESOLVED;
	const fastOrigin = fastCanonicalOrigin(report.url);
	let origin: string;
	if (fastOrigin !== null) {
		origin = fastOrigin;
	} else {
		if (!report.url || report.url.indexOf(':') === -1) return RESOLVED;
		try {
			origin = new URL(report.url).origin;
		} catch (error) {
			return RESOLVED;
		}
	}
	return new Promise((done) => {
		enqueuePending(groupOf(endpoint, origin, source), {
			report,
			userAgent: navigator.userAgent,
			queued: performance.now(),
			attempts: 0,
			done,
		});
		schedule(uploader);
		if (waiting.size) watchSources(uploader);
	});
}

/**
 * While reports wait, look for their documents: a document gone (Chrome's
 * reporting source expiring with it) has its reports delivered at once
 */
function watchSources(uploader: Uploader) {
	if (polling || typeof clients === 'undefined') return;
	polling = true;
	const look = async () => {
		let reschedule = false;
		try {
			if (!waiting.size) return;
			const sources = new Set<string>();
			for (const group of waiting.values())
				if (group.source) sources.add(group.source);
			if (!sources.size) return;
			const sourceList = [...sources];
			const found = await Promise.all(
				sourceList.map((source) => clients.get(source).catch(toUndefined)),
			);
			let gone: Set<string> | null = null;
			for (let i = 0; i < sourceList.length; i++)
				if (!found[i]) {
					if (!gone) gone = new Set();
					gone.add(sourceList[i]);
				}
			if (gone) {
				const expired = gone;
				deliver(uploader, (group) => expired.has(group.source));
			}
			reschedule = waiting.size > 0;
		} finally {
			if (reschedule && waiting.size > 0) setTimeout(look, GONE_POLL_MS);
			else polling = false;
		}
	};
	setTimeout(look, GONE_POLL_MS);
}

/** deliver now when the last upload was long enough ago, else when it will be */
function schedule(uploader: Uploader) {
	if (timer !== null) return;
	const wait = lastUpload + DELIVERY_INTERVAL_MS - performance.now();
	if (wait <= 0) deliver(uploader);
	else
		timer = setTimeout(() => {
			timer = null;
			deliver(uploader);
		}, wait);
}

/**
 * Upload the waiting reports, or those of the groups `only` takes (the
 * documents gone, which leave the delivery's interval as it is)
 */
function deliver(uploader: Uploader, only?: (group: Group) => boolean) {
	if (!only) lastUpload = performance.now();
	const groups: Group[] = [];
	for (const [key, group] of waiting)
		if (!only || only(group)) {
			groups.push(group);
			waiting.delete(key);
		}
	for (const group of groups)
		upload(uploader, group.endpoint, group.origin, group.reports)
			.catch(toFalse)
			.then((sent) => {
				for (const pending of group.reports) {
					pending.attempts++;
					if (sent || pending.attempts >= MAX_ATTEMPTS) {
						pending.done();
						continue;
					}
					// (again with the next upload, its document's or not)
					enqueuePending(groupOf(group.endpoint, group.origin, ''), pending);
				}
				if (waiting.size) schedule(uploader);
			})
			.catch(ignore);
}

/** one upload of `reports` to `endpoint`; whether the endpoint took it */
async function upload(
	uploader: Uploader,
	endpoint: URL,
	origin: string,
	reports: Pending[],
): Promise<boolean> {
	const now = performance.now();
	const body = JSON.stringify(
		reports.map(({ report, userAgent, queued }) =>
			sorted({
				age: Math.max(0, Math.round(now - queued)),
				body: report.body,
				type: report.type,
				url: report.url,
				user_agent: userAgent,
			}),
		),
	);
	const language = acceptLanguage(navigator.languages);
	const sameOrigin = endpoint.origin === origin;
	if (!sameOrigin) {
		const asked: [string, string][] = [
			['origin', origin],
			['access-control-request-method', 'POST'],
			['access-control-request-headers', 'content-type'],
			['user-agent', navigator.userAgent],
		];
		if (language) asked.push(['accept-language', language]);
		const answer = await uploader.bare.fetch(endpoint.href, {
			method: 'OPTIONS',
			redirect: 'manual',
			headers: asked,
		});
		await answer.body?.cancel().catch(ignore);
		if (
			!preflightAllows(
				answer,
				origin,
				endpoint.href,
				false,
				'POST',
				['content-type'],
				PREFLIGHT_PARTITION,
			)
		)
			return false;
	}
	const headers: [string, string][] = [
		['content-type', 'application/reports+json'],
		['origin', origin],
		['user-agent', navigator.userAgent],
	];
	if (language) headers.push(['accept-language', language]);
	const cookie = sameOrigin ? await uploader.cookie(endpoint) : '';
	if (cookie) headers.push(['cookie', cookie]);
	const answer = await uploader.bare.fetch(endpoint.href, {
		method: 'POST',
		redirect: 'manual',
		headers,
		body,
	});
	await answer.body?.cancel().catch(ignore);
	return answer.status >= 200 && answer.status <= 299;
}

/**
 * The endpoints of a document's Reporting-Endpoints header (`value`), by
 * name, as absolute URLs: only for a document of an https URL (`url`), and
 * only endpoints Chrome takes (potentially trustworthy URLs; measured,
 * Chrome 157: an http document's report-to sends nothing, and Report-To
 * groups are not report-to endpoints)
 */
export function reportingEndpoints(
	value: string | null,
	url: URL,
): Record<string, string> | undefined {
	if (!value || url.protocol !== 'https:') return undefined;
	let endpoints: Record<string, string> | undefined;
	// a structured dictionary of strings: name="url", name2="url"
	const len = value.length;
	let i = 0;
	while (i < len) {
		while (i < len && isEpWs(value.charCodeAt(i))) i++;
		if (i >= len || !isEpKeyStart(value.charCodeAt(i))) {
			const nextComma = value.indexOf(',', i);
			if (nextComma === -1) break;
			i = nextComma + 1;
			continue;
		}
		const nameStart = i;
		i++;
		while (i < len && isEpKeyChar(value.charCodeAt(i))) i++;
		const nameEnd = i;
		while (i < len && isEpWs(value.charCodeAt(i))) i++;
		if (i >= len || value.charCodeAt(i) !== 61) {
			const nextComma = value.indexOf(',', i);
			if (nextComma === -1) break;
			i = nextComma + 1;
			continue;
		}
		i++;
		while (i < len && isEpWs(value.charCodeAt(i))) i++;
		if (i >= len || value.charCodeAt(i) !== 34) {
			const nextComma = value.indexOf(',', i);
			if (nextComma === -1) break;
			i = nextComma + 1;
			continue;
		}
		const valStart = ++i;
		let closed = false;
		let hasEscape = false;
		while (i < len) {
			const c = value.charCodeAt(i);
			if (c === 92) {
				if (i + 1 >= len) break;
				const next = value.charCodeAt(i + 1);
				if (next === 10 || next === 13 || next === 0x2028 || next === 0x2029) {
					break;
				}
				hasEscape = true;
				i += 2;
				continue;
			}
			if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) break;
			if (c === 34) {
				closed = true;
				break;
			}
			i++;
		}
		if (!closed) {
			const nextComma = value.indexOf(',', valStart);
			if (nextComma === -1) break;
			i = nextComma + 1;
			continue;
		}
		const valEnd = i;
		i++;
		while (i < len && isEpWs(value.charCodeAt(i))) i++;
		if (i < len && value.charCodeAt(i) === 59) {
			const nextComma = value.indexOf(',', i + 1);
			i = nextComma === -1 ? len : nextComma;
		}
		if (i < len && value.charCodeAt(i) !== 44) {
			const nextComma = value.indexOf(',', valStart);
			if (nextComma === -1) break;
			i = nextComma + 1;
			continue;
		}
		const raw = value.slice(valStart, valEnd);
		let endpoint: URL;
		try {
			endpoint = new URL(hasEscape ? unescapeBackslash(raw) : raw, url);
		} catch (error) {
			if (i < len) i++;
			continue;
		}
		if (trustworthy(endpoint)) {
			// (a name given twice is its last: a structured dictionary's rule)
			endpoints ??= Object.create(null) as Record<string, string>;
			endpoints[value.slice(nameStart, nameEnd)] = endpoint.href;
		}
		if (i < len) i++;
	}
	return endpoints;
}
