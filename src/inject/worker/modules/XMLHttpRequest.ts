import { routeRefused, routeXHR } from '../../../routeURL';
import StompURL from '../../../StompURL';
import {
	ABORT_HEADER,
	CREDENTIALS_HEADER,
	PREFLIGHT_HEADER,
	TIMEOUT_HEADER,
} from '../../../transport/messages';
import Module from '../../Module';
import {
	adoptTypeMark,
	isStompHeader,
	pageHeaderRecord,
} from '../../modules/Fetch';
import ProxyModule, { classConstant, onEventTarget } from '../../modules/Proxy';
import { unrouteURL } from '../../modules/Unroute';
import { withStack } from '../../nativeErrors';
import { trackUploadListeners } from '../../uploadListeners';
import { checkedHeader, checkedMethod, notOpened } from '../../xhrChecks';
import {
	decodeText,
	finalMime,
	isXMLType,
	overrideMime,
	type MimeType,
} from '../../xhrText';
import { armTimeout, timedOut } from '../../xhrTimer';
import WorkerClient from '../Client';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');
const encodeUtf8 = TextEncoder.prototype.encode;

function isInvalidByteHeaderName(name: string): boolean {
	const len = name.length;
	if (len === 0) return true;
	let valid = true;
	for (let i = 0; i < len; i++) {
		const c = name.charCodeAt(i);
		if (c > 255) return false;
		if (
			valid &&
			!(
				(c >= 97 && c <= 122) ||
				(c >= 65 && c <= 90) ||
				(c >= 48 && c <= 57) ||
				c === 45 ||
				c === 95 ||
				c === 46 ||
				c === 33 ||
				c === 35 ||
				c === 36 ||
				c === 37 ||
				c === 38 ||
				c === 39 ||
				c === 42 ||
				c === 43 ||
				c === 94 ||
				c === 96 ||
				c === 124 ||
				c === 126
			)
		)
			valid = false;
	}
	return !valid;
}

export default class XMLHttpRequestModule extends Module<WorkerClient> {
	apply() {
		const moduleClient = this.client;
		const instances = new WeakSet();
		const real = Symbol();
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const that = this;

		const proxyModule = moduleClient.getModule(ProxyModule)!;

		class XMLHttpRequestEventTargetProxy extends EventTarget {
			constructor(key: symbol) {
				if (key === real) {
					super();
					instances.add(this);
				} else {
					throw new TypeError(`Illegal constructor`);
				}
			}
		}

		class XMLHttpRequestUploadProxy extends XMLHttpRequestEventTargetProxy {}

		// an upload object with listeners sets the CORS-preflight flag
		const uploads = trackUploadListeners(
			that.client.global,
			proxyModule,
			undefined,
			that.client,
		);

		// the realm's JSON.parse, before page code can replace it: a json
		// response is the page realm's value
		const realmJSON = that.client.global.JSON;
		const parseJSON = realmJSON.parse;

		// A worker's synchronous XHR reaches the service worker (Chrome hands a
		// dedicated worker's sync request to its controller, unlike a
		// document's), so the browser's own XHR carries it to the routed URL,
		// its bytes as an ArrayBuffer. Its methods are taken now, before page
		// code runs.
		const NativeXHR = XMLHttpRequest;
		const nativeProto = NativeXHR.prototype;
		const method = (name: string) =>
			Reflect.getOwnPropertyDescriptor(nativeProto, name)!.value;
		const accessor = (name: string) =>
			Reflect.getOwnPropertyDescriptor(nativeProto, name)!;
		const nativeOpen = method('open');
		const nativeSend = method('send');
		const nativeSetHeader = method('setRequestHeader');
		const nativeAllHeaders = method('getAllResponseHeaders');
		const nativeResponseType = accessor('responseType').set!;
		const nativeCredentials = accessor('withCredentials').set!;
		const nativeTimeout = accessor('timeout').set!;
		const nativeStatus = accessor('status').get!;
		const nativeStatusText = accessor('statusText').get!;
		const nativeResponse = accessor('response').get!;
		const nativeResponseURL = accessor('responseURL').get!;
		const syncRequest = (url: string, init: RequestInit, timeout: number) => {
			const xhr = new NativeXHR();
			Reflect.apply(nativeOpen, xhr, [init.method, url, false]);
			Reflect.apply(nativeResponseType, xhr, ['arraybuffer']);
			Reflect.apply(nativeCredentials, xhr, [init.credentials === 'include']);
			// a worker's synchronous request may have a timeout (a document's
			// may not): the browser's own request keeps it, and its send()
			// throws TimeoutError
			if (timeout > 0) Reflect.apply(nativeTimeout, xhr, [timeout]);
			const sent = init.headers as Record<string, string>;
			const hasOwn = Object.prototype.hasOwnProperty;
			for (const name in sent) {
				if (!hasOwn.call(sent, name)) continue;
				const value = sent[name];
				try {
					Reflect.apply(nativeSetHeader, xhr, [name, value]);
				} catch (error) {
					// a header the browser does not let a page set
				}
			}
			Reflect.apply(nativeSend, xhr, [init.body ?? null]);
			const headers = new Headers();
			const rawHeaders = String(Reflect.apply(nativeAllHeaders, xhr, []));
			const rawLen = rawHeaders.length;
			let pos = 0;
			while (pos < rawLen) {
				const next = rawHeaders.indexOf('\r\n', pos);
				const end = next === -1 ? rawLen : next;
				const colon = rawHeaders.indexOf(':', pos);
				if (colon > pos && colon < end) {
					let vs = colon + 1;
					let ve = end;
					while (vs < ve) {
						const c = rawHeaders.charCodeAt(vs);
						if (
							c === 32 ||
							c === 9 ||
							c === 10 ||
							c === 13 ||
							c === 12 ||
							c === 11
						)
							vs++;
						else break;
					}
					while (ve > vs) {
						const c = rawHeaders.charCodeAt(ve - 1);
						if (
							c === 32 ||
							c === 9 ||
							c === 10 ||
							c === 13 ||
							c === 12 ||
							c === 11
						)
							ve--;
						else break;
					}
					const value =
						vs < ve &&
						(rawHeaders.charCodeAt(vs) > 127 ||
							rawHeaders.charCodeAt(ve - 1) > 127)
							? rawHeaders.slice(vs, ve).trim()
							: rawHeaders.slice(vs, ve);
					headers.append(rawHeaders.slice(pos, colon), value);
				}
				if (next === -1) break;
				pos = next + 2;
			}
			const response = {
				status: Reflect.apply(nativeStatus, xhr, []) as number,
				statusText: Reflect.apply(nativeStatusText, xhr, []) as string,
				headers,
			} as Response;
			return {
				response,
				url: Reflect.apply(nativeResponseURL, xhr, []) as string,
				buffer: Reflect.apply(nativeResponse, xhr, []) as ArrayBuffer,
			};
		};

		const XMLHttpRequestResponseType = [
			'',
			'arraybuffer',
			'blob',
			'document',
			'json',
			'text',
			'moz-chunked-arraybuffer',
			'ms-stream',
		];

		const UNSENT = 0;
		const OPENED = 1;
		const HEADERS_RECEIVED = 2;
		const LOADING = 3;
		const DONE = 4;

		class XMLHttpRequestProxy extends XMLHttpRequestEventTargetProxy {
			constructor() {
				super(real);
			}
			#headers = new Headers();
			#responseHeaders = new Headers();
			#override: MimeType | null = null;
			#method = '';
			#url = '';
			#async = true;
			// open()'s user and password (null: the URL's own stand)
			#username: string | null = null;
			#password: string | null = null;
			// the request's URL with its credentials (what responseURL shows for
			// its response, as natively) and without (the route's), fragment
			// dropped, when it has credentials
			#credentialed: { shown: string; plain: string } | null = null;
			// open()'s or the URL's user:password, for the worker's Basic answer
			#urlCredentials: string | null = null;
			#responseType = '';
			#responseText = '';
			#readyState = UNSENT;
			#responseURL = '';
			// the URL send() requested, with its credentials and fragment (a
			// synchronous request's TimeoutError names it)
			#sentURL = '';
			#response: unknown = null;
			// the response's bytes once it is done (json is parsed from them)
			#body: ArrayBuffer | null = null;
			// bumped by open(): a response of an earlier request is dropped
			#generation = 0;
			#status = 0;
			#statusText = '';
			#abort = new AbortController();
			#timeout = 0;
			#timer: ReturnType<typeof setTimeout> | undefined;
			#withCredentials = false;
			#sent = false;
			#bodySize = 0;
			#upload = (() => {
				const upload = new XMLHttpRequestUploadProxy(real);
				uploads.track(upload);
				return upload;
			})();
			get upload() {
				return this.#upload;
			}
			get timeout() {
				return this.#timeout;
			}
			set timeout(value) {
				if (!this.#async && typeof document !== 'undefined')
					throw withStack(
						new DOMException(
							"Failed to set the 'timeout' property on 'XMLHttpRequest': Timeouts cannot be set for synchronous requests made from a document.",
							'InvalidAccessError',
						),
					);
				const n = Number(value);
				this.#timeout = Number.isFinite(n) && n > 0 ? n : 0;
			}
			get withCredentials() {
				return this.#withCredentials;
			}
			set withCredentials(value) {
				if (this.#sent || this.#loadingOrDone)
					throw withStack(
						new DOMException(
							"Failed to set the 'withCredentials' property on 'XMLHttpRequest': The value may only be set if the object's state is UNSENT or OPENED.",
							'InvalidStateError',
						),
					);
				this.#withCredentials = !!value;
			}
			#end(name: 'timeout' | 'error' | 'abort') {
				clearTimeout(this.#timer);
				this.#readyState = DONE;
				this.#status = 0;
				this.#statusText = '';
				this.#body = null;
				// an empty string for a text type, null for the others, as the browser
				this.#response =
					this.responseType === '' || this.responseType === 'text' ? '' : null;
				this.#responseText = '';
				this.#dispatchReadyState();
				if (this.#bodySize) {
					this.#upload.dispatchEvent(new ProgressEvent(name));
					this.#upload.dispatchEvent(new ProgressEvent('loadend'));
				}
				this.dispatchEvent(new ProgressEvent(name));
				this.dispatchEvent(new ProgressEvent('loadend'));
			}
			get status() {
				return this.#status;
			}
			get statusText() {
				return this.#statusText;
			}
			#dispatchReadyState() {
				if (!this.#async && this.#readyState !== DONE) {
					return;
				}

				this.dispatchEvent(new Event('readystatechange'));
			}
			get #loadingOrDone() {
				return this.#readyState === LOADING || this.#readyState === DONE;
			}
			get responseText() {
				if (this.responseType !== '' && this.responseType !== 'text')
					throw withStack(
						new DOMException(
							`Failed to read the 'responseText' property from 'XMLHttpRequest': The value is only accessible if the object's 'responseType' is '' or 'text' (was '${
								this.#responseType
							}').`,
							'InvalidStateError',
						),
					);

				return this.#responseText;
			}
			get responseType() {
				return this.#responseType;
			}
			set responseType(value) {
				// a worker may set any type on a synchronous request; only a
				// document may not
				if (this.#loadingOrDone) {
					throw withStack(
						new DOMException(
							`Failed to set the 'responseType' property on 'XMLHttpRequest': The response type cannot be set if the object's state is LOADING or DONE.`,
							'InvalidStateError',
						),
					);
				}

				if (!XMLHttpRequestResponseType.includes(value)) {
					console.warn(
						`The provided value '${value}' is not a valid enum value of type XMLHttpRequestResponseType.`,
					);
					return;
				}

				// a worker has no documents: the browser ignores 'document' there
				if (value === 'document') return;
				this.#responseType = value;
			}
			get readyState() {
				return this.#readyState;
			}
			get responseURL() {
				return this.#responseURL;
			}
			get response() {
				if (this.responseType === '' || this.responseType === 'text')
					return this.#loadingOrDone ? this.#responseText : '';
				if (this.#readyState !== DONE) return null;
				// Chrome parses a json response again on every read: two reads are
				// two objects
				if (this.responseType === 'json') {
					if (this.#body === null || this.#body.byteLength === 0) return null;
					try {
						return Reflect.apply(parseJSON, realmJSON, [
							utf8Decoder.decode(this.#body),
						]);
					} catch (parseError) {
						return null;
					}
				}
				return this.#response;
			}
			#onHeaders(error: Error): void;
			#onHeaders(error: void, response: Response, url: string): void;
			#onHeaders(
				error: Error | void,
				response: Response | void,
				url: string | void,
			) {
				if (error) {
					console.error(error);
				}

				clearTimeout(this.#timer);
				if (this.#bodySize) {
					this.#upload.dispatchEvent(
						new ProgressEvent('progress', {
							lengthComputable: true,
							loaded: this.#bodySize,
							total: this.#bodySize,
						}),
					);
					this.#upload.dispatchEvent(new ProgressEvent('load'));
					this.#upload.dispatchEvent(new ProgressEvent('loadend'));
				}
				this.#readyState = HEADERS_RECEIVED;
				this.#status = response!.status;
				this.#statusText = response!.statusText;
				// the fetch hook already reads a Response's URL as the page's; a
				// routed one (the sync bridge's) is decoded, a real one kept
				const responseURL = unrouteURL(that.client, url!) ?? url!;
				// the request's own URL shows its credentials, as natively
				this.#responseURL =
					this.#credentialed?.plain === responseURL
						? this.#credentialed.shown
						: responseURL;
				// an emulated service worker's answer: its mark is the proxy's
				adoptTypeMark(response!);
				this.#responseHeaders = response!.headers;
				this.#dispatchReadyState();

				/*
				// chrome doesn't dispatch loadstart
				this.dispatchEvent(new ProgressEvent('loadstart', {
					total: response.headers.get('content-length') || 1000
				}));
				*/
			}
			#onDone(error: unknown): void;
			#onDone(error: void, response: Response, buffer: ArrayBuffer): void;
			#onDone(
				error: unknown | void,
				response: Response | void,
				buffer: ArrayBuffer | void,
			) {
				if (error !== undefined) {
					if (this.#abort.signal.aborted) {
						return;
					}

					console.error('error', error);
					this.#end('error');
					return;
				}

				clearTimeout(this.#timer);
				this.#body = buffer!;
				this.#response = buffer!;
				const type = finalMime(
					this.#override,
					response!.headers.get('content-type'),
				);
				const mime = type.essence;

				switch (this.responseType) {
					case 'arraybuffer':
						this.#response = buffer!;
						break;
					case 'document':
						this.#response = null;
						break;
					case 'json':
						// parsed on every read (the response getter), always as UTF-8
						this.#response = null;
						break;
					case 'blob':
						this.#response = new that.client.global.Blob([buffer!], {
							type: mime,
						});
						break;
					default:
					case 'text':
						this.#responseText = decodeText(
							buffer!,
							type.charset,
							isXMLType(type.essence) && this.responseType === '',
						);
						this.#response = this.#responseText;
						break;
				}

				if (buffer!.byteLength > 0) {
					this.#readyState = LOADING;
					this.#dispatchReadyState();
					this.dispatchEvent(
						new ProgressEvent('progress', {
							lengthComputable: true,
							loaded: buffer!.byteLength,
							total: buffer!.byteLength,
						}),
					);
				}
				this.#readyState = DONE;
				this.#dispatchReadyState();

				const parsedLen = parseInt(
					response!.headers.get('content-length') || '',
					10,
				);
				const length =
					Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : 1000;

				this.dispatchEvent(
					new ProgressEvent('load', {
						total: length,
					}),
				);

				this.dispatchEvent(
					new ProgressEvent('loadend', {
						total: length,
					}),
				);
			}
			#fetch(url: string | URL, init: RequestInit) {
				// the page's headers as a record the browser reads by its own
				// properties, without the proxy's markers (see Fetch)
				const headers = pageHeaderRecord(init.headers as Headers);
				init.headers = headers;
				// open()'s or the URL's credentials, for the worker (stripped
				// with the page's markers above, so added back here)
				if (this.#urlCredentials !== null)
					headers[CREDENTIALS_HEADER] = this.#urlCredentials;
				// a body with upload listeners: the CORS-preflight flag (never a
				// synchronous request's)
				if (
					this.#async &&
					init.body !== undefined &&
					init.body !== null &&
					uploads.listening(this.#upload)
				)
					headers[PREFLIGHT_HEADER] = '1';
				if (this.#async) {
					const generation = this.#generation;
					init.signal = this.#abort.signal;
					// abort() and a timeout reach the worker under this id; its
					// prefix tells the worker the request is an XMLHttpRequest
					const id = `xhr-${Date.now()}-${Math.random()}`;
					headers[ABORT_HEADER] = id;
					if (this.#timeout > 0)
						headers[TIMEOUT_HEADER] = String(this.#timeout);
					this.#abort.signal.addEventListener(
						'abort',
						() => that.client.abortRequest(id),
						{ once: true },
					);

					fetch(url, init)
						.then(async (response) => {
							if (
								generation !== this.#generation ||
								this.#abort.signal.aborted
							) {
								response.body?.cancel().catch(() => {});
								return;
							}
							// the worker's clock says it is past its timeout
							if (timedOut(response, id)) {
								response.body?.cancel().catch(() => {});
								if (this.#readyState !== DONE) {
									this.#abort.abort();
									this.#end('timeout');
								}
								return;
							}
							this.#onHeaders(undefined, response, response.url);
							if (
								generation !== this.#generation ||
								this.#abort.signal.aborted
							) {
								response.body?.cancel().catch(() => {});
								return;
							}
							const buffer = await response.arrayBuffer();
							if (generation !== this.#generation || this.#abort.signal.aborted)
								return;
							this.#onDone(undefined, response, buffer);
						})
						.catch((error) => {
							if (
								generation === this.#generation &&
								!this.#abort.signal.aborted
							)
								this.#onDone(error);
						});
				} else {
					try {
						const {
							response,
							url: final,
							buffer,
						} = syncRequest(String(url), init, this.#timeout);
						this.#onHeaders(undefined, response, final);
						this.#onDone(undefined, response, buffer);
					} catch (error) {
						// a synchronous request that fails (its timeout, a network
						// error) ends with no event: send() throws, naming the
						// page's URL, as natively
						this.#readyState = DONE;
						this.#status = 0;
						this.#statusText = '';
						this.#body = null;
						this.#response =
							this.#responseType === '' || this.#responseType === 'text'
								? ''
								: null;
						this.#responseText = '';
						throw withStack(
							new that.client.global.DOMException(
								`Failed to execute 'send' on 'XMLHttpRequest': Failed to load '${this.#sentURL}'.`,
								(error as { name?: unknown } | null)?.name === 'TimeoutError'
									? 'TimeoutError'
									: 'NetworkError',
							),
						);
					}
				}
			}
			overrideMimeType(mime: string) {
				if (this.#loadingOrDone)
					throw withStack(
						new DOMException(
							"Failed to execute 'overrideMimeType' on 'XMLHttpRequest': MimeType cannot be overridden when the state is LOADING or DONE.",
							'InvalidStateError',
						),
					);
				this.#override = overrideMime(mime);
			}
			abort() {
				if (!this.#async) {
					return;
				}

				if (this.#readyState === DONE || this.#readyState === UNSENT) return;
				// opened and not sent: nothing to abort, no events, and send()
				// may still follow
				if (this.#readyState === OPENED && !this.#sent) return;
				this.#abort.abort();
				this.#end('abort');
			}
			open(
				method: string,
				url: string,
				async = true,
				username: string | void,
				password: string | void,
			) {
				// a method the browser refuses changes nothing of the request
				const checked = checkedMethod(that.client.global, method);
				// the URL is parsed now, against the worker's own URL, and one
				// that does not parse is the browser's SyntaxError
				let parsed: URL;
				try {
					parsed = new URL(String(url), that.client.url.toString());
				} catch (error) {
					throw withStack(
						new DOMException(
							"Failed to execute 'open' on 'XMLHttpRequest': Invalid URL",
							'SyntaxError',
						),
					);
				}
				// a request in flight is dropped without events, and everything of
				// the last response is gone: status 0, no headers, no body
				this.#generation++;
				clearTimeout(this.#timer);
				if (
					this.#sent &&
					this.#readyState !== DONE &&
					!this.#abort.signal.aborted
				)
					this.#abort.abort();
				this.#abort = new AbortController();
				this.#sent = false;
				this.#bodySize = 0;
				this.#headers = new Headers();
				this.#responseHeaders = new Headers();
				this.#status = 0;
				this.#statusText = '';
				this.#responseURL = '';
				this.#response = null;
				this.#body = null;
				this.#responseText = '';
				this.#method = checked;

				this.#url = parsed.href;

				if (async) {
					this.#async = true;
				} else {
					this.#async = false;
				}

				// set, they replace the URL's own user and password
				this.#username =
					username === undefined || username === null ? null : String(username);
				this.#password =
					password === undefined || password === null ? null : String(password);
				this.#credentialed = null;
				this.#urlCredentials = null;

				// readystatechange, even for a synchronous request, unless it
				// was opened already
				if (this.#readyState !== OPENED) {
					this.#readyState = OPENED;
					this.dispatchEvent(new Event('readystatechange'));
				}
			}
			setRequestHeader(header: string, value: string) {
				[header, value] = checkedHeader(
					that.client.global,
					// eslint-disable-next-line prefer-rest-params
					arguments,
					this.#readyState === OPENED && !this.#sent,
				);
				// the proxy's markers are never the page's to send (see Fetch)
				if (isStompHeader(header)) return;
				// behavior is equal to append
				this.#headers.append(header, value);
			}
			send(body: string) {
				if (this.#readyState !== OPENED || this.#sent)
					throw notOpened(that.client.global, 'send');
				this.#sent = true;

				const options: RequestInit = {
					method: this.#method,
					headers: this.#headers,
					// the worker applies the credentials mode to the jar
					credentials: this.#withCredentials ? 'include' : 'same-origin',
				};

				if (
					body !== undefined &&
					body !== null &&
					this.#method !== 'GET' &&
					this.#method !== 'HEAD'
				) {
					options.body = body;
					this.#bodySize =
						typeof body === 'string'
							? Reflect.apply(encodeUtf8, utf8Encoder, [body]).byteLength
							: ((body as { size?: number; byteLength?: number }).size ??
								(body as { byteLength?: number }).byteLength ??
								0);
				}

				// (a synchronous request fires none, natively)
				if (this.#async) {
					this.dispatchEvent(new ProgressEvent('loadstart'));
					if (this.#bodySize)
						this.#upload.dispatchEvent(new ProgressEvent('loadstart'));
				}
				if (this.#async && this.#timeout > 0)
					armTimeout(
						this.#timeout,
						(timer) => (this.#timer = timer),
						() => {
							if (this.#readyState === DONE) return;
							this.#abort.abort();
							this.#end('timeout');
						},
					);

				// credentials (open()'s or the URL's) go to the worker, which
				// answers the site's challenge with them (they are never sent before
				// one); the route is of the URL without them
				const target = new URL(this.#url, that.client.url.toString());
				if (this.#username !== null) target.username = this.#username;
				if (this.#password !== null) target.password = this.#password;
				this.#sentURL = target.href;
				this.#credentialed = null;
				if (target.username !== '' || target.password !== '') {
					const userinfo = `${target.username}:${target.password}`;
					const shownHref = target.href;
					const shownHash = shownHref.indexOf('#');
					const shown =
						shownHash === -1 ? shownHref : shownHref.slice(0, shownHash);
					target.username = '';
					target.password = '';
					const plainHref = target.href;
					const plainHash = plainHref.indexOf('#');
					const plain =
						plainHash === -1 ? plainHref : plainHref.slice(0, plainHash);
					this.#credentialed = { shown, plain };
					// with the URL they are for: the browser sends the header again
					// on a redirect's next hop, which natively has none
					this.#urlCredentials = `${userinfo} ${plain}`;
				}

				// one the worker's policy refuses fails as the browser fails it
				// (requestVerdict reports it)
				const resource = new StompURL(target, that.client.url);
				this.#fetch(
					that.client.requestVerdict('connect-src', target)
						? routeRefused(resource)
						: routeXHR(resource),
					options,
				);
			}
			getResponseHeader(header: string) {
				const name = `${header}`;
				// a name that is no header name is in no response: the browser
				// answers null where Headers.get throws (a name beyond Latin-1
				// still throws, as the browser's ByteString does)
				if (!isInvalidByteHeaderName(name))
					return this.#responseHeaders.get(name);
				return null;
			}
			getAllResponseHeaders() {
				let result = '';

				for (const [header, value] of this.#responseHeaders) {
					result += `${header}: ${value}\r\n`;
				}

				return result;
			}
		}

		const globalProxy = proxyModule.standInClass(
			XMLHttpRequestProxy,
			that.client.global.XMLHttpRequest,
		);
		const globalTargetProxy = proxyModule.standInClass(
			XMLHttpRequestEventTargetProxy,
			that.client.global.XMLHttpRequestEventTarget,
			true,
		);

		onEventTarget(globalTargetProxy.prototype, 'abort');
		onEventTarget(globalTargetProxy.prototype, 'error');
		onEventTarget(globalTargetProxy.prototype, 'load');
		onEventTarget(globalTargetProxy.prototype, 'loadend');
		onEventTarget(globalTargetProxy.prototype, 'loadstart');
		onEventTarget(globalTargetProxy.prototype, 'progress');
		onEventTarget(globalTargetProxy.prototype, 'timeout');

		onEventTarget(globalProxy.prototype, 'readystatechange');
		const nativeUpload = (
			that.client.global as { XMLHttpRequestUpload?: unknown }
		).XMLHttpRequestUpload;
		if (typeof nativeUpload === 'function') {
			const globalUploadProxy = proxyModule.standInClass(
				XMLHttpRequestUploadProxy,
				nativeUpload,
				true,
			);
			proxyModule.mirrorClass(nativeUpload, globalUploadProxy, instances);
			(that.client.global as any).XMLHttpRequestUpload = globalUploadProxy;
		}
		classConstant(globalProxy, 'UNSENT', UNSENT);
		classConstant(globalProxy, 'OPENED', OPENED);
		classConstant(globalProxy, 'HEADERS_RECEIVED', HEADERS_RECEIVED);
		classConstant(globalProxy, 'LOADING', LOADING);
		classConstant(globalProxy, 'DONE', DONE);

		// (the realm's own interfaces, which are not the bundle's in a frame
		// its parent's bundle hooks: a refusal is an error of the page's realm)
		proxyModule.mirrorClass(
			that.client.global.XMLHttpRequest,
			globalProxy,
			instances,
		);
		proxyModule.mirrorClass(
			that.client.global.XMLHttpRequestEventTarget,
			globalTargetProxy,
			instances,
		);

		(moduleClient.global as any).XMLHttpRequest = globalProxy;
		(moduleClient.global as any).XMLHttpRequestEventTarget = globalTargetProxy;
	}
}
