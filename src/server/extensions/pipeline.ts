// What the request path (rewrites.ts) asks of the extensions, in one place:
// each step is a synchronous "no" while no extension has rules or listeners,
// so a scope without extensions pays a property read per request.
import type { RawHeaders } from '@mercuryworkshop/proxy-transports';
import {
	displayExtensionOrigin,
	extensionOfURL,
} from '../../extensions/origin';
import type {
	WebRequestDetails,
	WebRequestListener,
	WebRequestVerdict,
} from '../../extensions/types';
import type { RequestInfo } from '../../transport/messages';
import type { ExtensionRegistry } from './registry';
import { webRequests, webRequestType } from './webRequest';

/** a request as the extensions see it */
export interface ExtensionRequest {
	requestId: string;
	url: string;
	method: string;
	/** the webRequest / DNR resource type */
	type: string;
	initiator: string | null;
	site: 'same-origin' | 'same-site' | 'cross-site' | 'none';
	client: string;
	/** what the blocking listeners changed of the headers sent, for onSendHeaders */
	sent?: boolean;
}

/** what the extensions make of a request before it goes out */
export type BeforeVerdict =
	| { cancel: true; by: string }
	| { redirect: string; by: string }
	| { upgrade: true; by: string }
	| null;

const ignore = () => {};

function toList(headers: RawHeaders): { name: string; value: string }[] {
	const list: { name: string; value: string }[] = new Array(headers.length);
	for (let i = 0; i < headers.length; i++) {
		const header = headers[i];
		list[i] = { name: header[0], value: header[1] };
	}
	return list;
}

function lowerHeader(name: string): string {
	switch (name) {
		case 'Accept':
		case 'accept':
			return 'accept';
		case 'Accept-Encoding':
		case 'accept-encoding':
			return 'accept-encoding';
		case 'Accept-Language':
		case 'accept-language':
			return 'accept-language';
		case 'Authorization':
		case 'authorization':
			return 'authorization';
		case 'Cache-Control':
		case 'cache-control':
			return 'cache-control';
		case 'Content-Length':
		case 'content-length':
			return 'content-length';
		case 'Content-Type':
		case 'content-type':
			return 'content-type';
		case 'Cookie':
		case 'cookie':
			return 'cookie';
		case 'Host':
		case 'host':
			return 'host';
		case 'Origin':
		case 'origin':
			return 'origin';
		case 'Referer':
		case 'referer':
			return 'referer';
		case 'User-Agent':
		case 'user-agent':
			return 'user-agent';
		case 'X-Requested-With':
		case 'x-requested-with':
			return 'x-requested-with';
		default:
			return name.toLowerCase();
	}
}

function valuesOf(headers: RawHeaders): Map<string, [string, string]> {
	const values = new Map<string, [string, string]>();
	for (let i = 0; i < headers.length; i++) {
		const header = headers[i];
		const key = lowerHeader(header[0]);
		if (!values.has(key)) values.set(key, header);
	}
	return values;
}

/**
 * The fields as they were before DNR changed them (`dnr`: each changed
 * name's value then, null for one a rule added): what onBeforeSendHeaders
 * shows, as Chrome dispatches it before it applies DNR's header actions
 * (MergeOnBeforeSendHeadersResponses)
 */
function beforeDnr(
	visible: RawHeaders,
	dnr: ReadonlyMap<string, string | null>,
): RawHeaders {
	if (dnr.size === 0) return visible;
	const shown: RawHeaders = [];
	const done = new Set<string>();
	for (let i = 0; i < visible.length; i++) {
		const header = visible[i];
		const name = header[0];
		const key = lowerHeader(name);
		if (!dnr.has(key)) shown.push([name, header[1]]);
		else if (!done.has(key)) {
			done.add(key);
			const original = dnr.get(key);
			if (original !== null && original !== undefined)
				shown.push([name, original]);
		}
	}
	for (const [key, original] of dnr)
		if (original !== null && !done.has(key)) shown.push([key, original]);
	return shown;
}

/**
 * A listener's fields, merged as Chrome merges them with DNR's: the
 * listener's change against what it was shown is dropped whole when it sets
 * a field a rule removed or set to another value, or removes one a rule set
 */
function mergedWithDnr(
	visible: RawHeaders,
	shown: RawHeaders,
	answered: RawHeaders,
	dnr: ReadonlyMap<string, string | null>,
): RawHeaders {
	if (shown.length === answered.length) {
		let same = true;
		for (let i = 0; i < shown.length; i++) {
			if (shown[i][0] !== answered[i][0] || shown[i][1] !== answered[i][1]) {
				same = false;
				break;
			}
		}
		if (same) return visible;
	}
	const before = valuesOf(shown);
	const after = valuesOf(answered);
	const now = valuesOf(visible);
	const values = new Map<string, [string, string]>();
	for (const [key, entry] of after) {
		if (before.get(key)?.[1] === entry[1]) continue;
		if (dnr.has(key) && now.get(key)?.[1] !== entry[1]) return visible;
		values.set(key, entry);
	}
	const gone = new Set<string>();
	for (const key of before.keys()) {
		if (after.has(key)) continue;
		if (dnr.has(key) && now.has(key)) return visible;
		gone.add(key);
	}
	if (!values.size && !gone.size) return visible;
	const merged: RawHeaders = [];
	const placed = new Set<string>();
	for (let i = 0; i < visible.length; i++) {
		const header = visible[i];
		const name = header[0];
		const key = lowerHeader(name);
		if (gone.has(key) || placed.has(key)) continue;
		const changed = values.get(key);
		if (changed) placed.add(key);
		merged.push(changed ? [name, changed[1]] : header);
	}
	for (const [key, entry] of values)
		if (!placed.has(key)) merged.push([entry[0], entry[1]]);
	return merged;
}

function fromList(list: { name: string; value?: string }[]): RawHeaders {
	const headers: RawHeaders = [];
	for (let i = 0; i < list.length; i++) {
		const header = list[i];
		if (typeof header?.name === 'string')
			headers.push([header.name, String(header.value ?? '')]);
	}
	return headers;
}

let requestIds = 0;

export class ExtensionPipeline {
	#registry: ExtensionRegistry;
	#channel: string;
	/** the requestId of a URL's last request per client, so the log's events carry it */
	#ids = new Map<string, string>();

	constructor(registry: ExtensionRegistry, channel: string) {
		this.#registry = registry;
		this.#channel = channel;
		webRequests.load().catch(ignore);
	}

	/** whether any step has something to do (no extension rules, no listeners: nothing) */
	get active(): boolean {
		return webRequests.any;
	}

	/** whether the request log should be built for the extensions */
	get logs(): boolean {
		return webRequests.completes;
	}

	request(init: {
		url: string;
		method: string;
		destination: string;
		navigation: boolean;
		top: boolean;
		initiator: string | null;
		site: ExtensionRequest['site'];
		client?: string;
	}): ExtensionRequest | null {
		if (!this.active) return null;
		// an extension's own files are nobody's to block
		if (extensionOfURL(init.url)) return null;
		const requestId = String(++requestIds);
		const client = init.client ?? '';
		const key = `${client}|${init.url}`;
		this.#ids.delete(key);
		this.#ids.set(key, requestId);
		if (this.#ids.size > 512) {
			let removed = 0;
			for (const oldest of this.#ids.keys()) {
				this.#ids.delete(oldest);
				if (++removed >= 64) break;
			}
		}
		return {
			requestId,
			url: init.url,
			method: init.method,
			type: webRequestType(init.destination, init.navigation, init.top),
			// an extension's page asks from chrome-extension://, as in Chrome
			initiator: init.initiator && displayExtensionOrigin(init.initiator),
			site: init.site,
			client,
		};
	}

	#details(
		request: ExtensionRequest,
		more?: Partial<WebRequestDetails>,
	): WebRequestDetails {
		const details: WebRequestDetails = {
			requestId: request.requestId,
			url: request.url,
			method: request.method,
			type: request.type,
			tabId: -1,
			frameId: request.type === 'main_frame' ? 0 : -1,
			parentFrameId: -1,
			timeStamp: Date.now(),
			client: request.client,
		};
		if (request.initiator && request.initiator !== 'null')
			details.initiator = request.initiator;
		if (more) Object.assign(details, more);
		return details;
	}

	// (an extension whose site access withholds the host hears none of its requests)
	#enabled = (id: string, url: string, tabId: number) => {
		const loaded = this.#registry.get(id);
		return (
			!!loaded?.record.enabled && this.#registry.siteGranted(loaded, url, tabId)
		);
	};

	#dispatch(event: WebRequestListener['event'], details: WebRequestDetails) {
		return webRequests.dispatch(this.#channel, event, details, this.#enabled);
	}

	/** onBeforeRequest (blocking where permitted), told before the worker's DnrHost matches the request */
	async before(request: ExtensionRequest): Promise<BeforeVerdict> {
		const answer = await this.#dispatch(
			'onBeforeRequest',
			this.#details(request),
		);
		if (answer?.cancel) return { cancel: true, by: 'webRequest' };
		if (answer?.redirectUrl && answer.redirectUrl !== request.url)
			return { redirect: answer.redirectUrl, by: 'webRequest' };
		return null;
	}

	/**
	 * The headers as they go out (DnrHost changed them already; `dnr` holds
	 * the value before of each name it changed, null for one it added):
	 * onBeforeSendHeaders sees them as they were before DNR's changes and
	 * may cancel (null), then onSendHeaders is told what goes out. `internal`
	 * fields of the proxy's own stay as they were, unseen.
	 */
	async send(
		request: ExtensionRequest,
		headers: RawHeaders,
		internal: (name: string) => boolean,
		dnr?: ReadonlyMap<string, string | null>,
	): Promise<RawHeaders | null> {
		if (!webRequests.any) return headers;
		const own: RawHeaders = [];
		let visible: RawHeaders = [];
		for (let i = 0; i < headers.length; i++) {
			const header = headers[i];
			if (internal(header[0])) own.push(header);
			else visible.push(header);
		}
		const shown = dnr?.size ? beforeDnr(visible, dnr) : visible;
		const answer = await this.#dispatch(
			'onBeforeSendHeaders',
			this.#details(request, { requestHeaders: toList(shown) }),
		);
		if (answer?.cancel) return null;
		if (Array.isArray(answer?.requestHeaders))
			visible = dnr?.size
				? mergedWithDnr(visible, shown, fromList(answer.requestHeaders), dnr)
				: fromList(answer.requestHeaders);
		this.#dispatch(
			'onSendHeaders',
			this.#details(request, { requestHeaders: toList(visible) }),
		).catch(ignore);
		if (!own.length) return visible;
		const vLen = visible.length;
		const oLen = own.length;
		const out = new Array<typeof visible[number]>(vLen + oLen);
		for (let i = 0; i < vLen; i++) out[i] = visible[i];
		for (let i = 0; i < oLen; i++) out[vLen + i] = own[i];
		return out;
	}

	/** the response's head (after DnrHost's changes): onHeadersReceived (cancel, redirect, new headers) */
	async received(
		request: ExtensionRequest,
		status: number,
		statusText: string,
		headers: RawHeaders,
	): Promise<{
		cancel?: true;
		redirect?: string;
		headers?: RawHeaders;
	} | null> {
		if (!webRequests.any) return null;
		const answer: WebRequestVerdict | null = await this.#dispatch(
			'onHeadersReceived',
			this.#details(request, {
				statusCode: status,
				statusLine: `HTTP/1.1 ${status} ${statusText}`.trim(),
				responseHeaders: toList(headers),
			}),
		);
		if (answer?.cancel) return { cancel: true };
		if (answer?.redirectUrl) return { redirect: answer.redirectUrl };
		if (Array.isArray(answer?.responseHeaders))
			return { headers: fromList(answer.responseHeaders) };
		return null;
	}

	/** a request the log reports: onCompleted, or onErrorOccurred */
	logged(info: RequestInfo) {
		if (!webRequests.completes) return;
		if (!info.url || extensionOfURL(info.url)) return;
		const client = info.client ?? '';
		const requestId =
			this.#ids.get(`${client}|${info.url}`) ?? `log${++requestIds}`;
		const request: ExtensionRequest = {
			requestId,
			url: info.url,
			method: info.method,
			type: webRequestType(info.destination, false, false),
			initiator: null,
			site: 'none',
			client,
		};
		const failed = info.error !== undefined && info.status === 0;
		this.#dispatch(
			failed ? 'onErrorOccurred' : 'onCompleted',
			this.#details(
				request,
				failed
					? {
							error:
								info.kind === 'blocked'
									? 'net::ERR_BLOCKED_BY_CLIENT'
									: 'net::ERR_FAILED',
						}
					: { statusCode: info.status, fromCache: info.cached },
			),
		).catch(ignore);
	}
}
