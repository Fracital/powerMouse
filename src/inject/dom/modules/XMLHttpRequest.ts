import { routeXHR } from '../../../routeURL';
import StompURL from '../../../StompURL';
import {
	ABORT_HEADER,
	CREDENTIALS_HEADER,
	OPAQUE_HEADER,
	PREFLIGHT_HEADER,
	TIMEOUT_HEADER,
} from '../../../transport/messages';
import Module from '../../Module';
import {
	adoptTypeMark,
	isStompHeader,
	jarChanges,
	pageHeaderRecord,
	reportOnly,
} from '../../modules/Fetch';
import MixedContentModule from '../../modules/MixedContent';
import ProxyModule, { classConstant, onEventTarget } from '../../modules/Proxy';
import UnrouteModule, { unrouteURL } from '../../modules/Unroute';
import { withStack } from '../../nativeErrors';
import { LazyWeakSet } from '../../ownCollections';
import { trackUploadListeners } from '../../uploadListeners';
import {
	decodeText,
	finalMime,
	isXMLType,
	overrideMime,
	type MimeType,
} from '../../xhrText';
import { armTimeout, timedOut } from '../../xhrTimer';
import DocumentClient from '../Client';
import { deferred } from '../deferred';
import { responseURLs } from '../responseDocuments';
import type { XhrMessage } from '../xhrMessages';
import type { ResponseParser } from '../xhrParse';
import BlobDocumentsModule from './BlobDocuments';
import SyncModule from './Sync';

const XHR_ID_NONCE = Math.random().toString(36).slice(2, 8);
let xhrIdSeq = 0;

function stripHash(href: string): string {
	const at = href.indexOf('#');
	return at === -1 ? href : href.slice(0, at);
}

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

const utf8Encoder = new TextEncoder();
const encodeUtf8 = TextEncoder.prototype.encode;
const utf8Decoder = new TextDecoder('utf-8');
const decodeUtf8 = TextDecoder.prototype.decode;

function isResponseType(value: string): boolean {
	switch (value) {
		case '':
		case 'arraybuffer':
		case 'blob':
		case 'document':
		case 'json':
		case 'text':
		case 'moz-chunked-arraybuffer':
		case 'ms-stream':
			return true;
		default:
			return false;
	}
}

export default class XMLHttpRequestModule extends Module<DocumentClient> {
	/** the realm's listener count (src/inject/uploadListeners.ts), which the Visited module keeps for `navigation` too */
	listeners?: ReturnType<typeof trackUploadListeners>;
	apply() {
		const moduleClient = this.client;
		const instances = new LazyWeakSet();
		const real = Symbol();
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const that = this;

		const proxyModule = moduleClient.getModule(ProxyModule)!;
		const syncModule = that.client.getModule(SyncModule)!;
		// a blob response is the bytes the site sent, in the realm's own Blob
		const NativeBlob =
			that.client.getModule(BlobDocumentsModule)?.nativeBlob ??
			that.client.global.Blob;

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
			() => that.client.getModule(UnrouteModule)?.noteReportSite(),
			that.client,
		);

		this.listeners = uploads;

		// the browser's messages for a page's misuse of the API, a deferred
		// part (../xhrMessages.ts): the exception is made here, in the
		// hook's own frame
		const message = (key: XhrMessage, detail?: string) =>
			deferred('xhrMessage')(key, detail);

		// whether the document's permissions policy lets the guest make a
		// synchronous request (Chrome's `sync-xhr`). The served
		// Permissions-Policy no longer disables the feature, so the browser's
		// enforced header (document.featurePolicy) would always say yes:
		// STomp's own inject must be able to make a synchronous XHR (the WebRTC
		// rtcStack loader, WebRTC.ts, with captured native XHR, which never
		// reaches this check). The worker's recorded real state decides it for
		// the guest instead (src/server/clientHints.ts syncXHRBlocked)
		const syncAllowed = (): boolean => !that.client.syncXHRBlocked;

		// A response's document is made by the browser itself: the realm's own
		// XMLHttpRequest (taken before this module replaces it) reads the
		// response's bytes from a data: URL of its final type, so the document
		// is the one Chrome makes (its charset from a meta or an XML
		// declaration, any XML type, null for XML that does not parse, an HTML
		// one left 'interactive'), in the page's realm. Its URL is read back
		// as the response's (responseDocuments).
		const RealmXHR = that.client.global.XMLHttpRequest;
		const realmAccessor = (name: string) =>
			Reflect.getOwnPropertyDescriptor(RealmXHR.prototype, name)!;
		const realmOpen = realmAccessor('open').value;
		const realmSend = realmAccessor('send').value;
		const realmSetType = realmAccessor('responseType').set!;
		const realmResponse = realmAccessor('response').get!;
		const realmResponseXML = realmAccessor('responseXML').get!;
		const realmListen =
			that.client.global.EventTarget.prototype.addEventListener;
		const realmBtoa = that.client.global.btoa;
		const toBase64 = (
			Uint8Array.prototype as { toBase64?: (this: Uint8Array) => string }
		).toBase64;
		const RealmDOMParser = that.client.global.DOMParser;
		const realmParse = RealmDOMParser.prototype.parseFromString;
		const realmQuery = that.client.global.Document.prototype.querySelector;
		// the parse itself is a deferred part (../xhrParse.ts): most pages
		// never read an XML response as a document
		let parser: ResponseParser | undefined;
		const parseResponse: ResponseParser = (...args) =>
			(parser ??= deferred('responseParser')({
				client: that.client,
				RealmXHR,
				realmOpen,
				realmSend,
				realmSetType,
				realmResponse,
				realmResponseXML,
				realmListen,
				realmBtoa,
				toBase64,
				RealmDOMParser,
				realmParse,
				realmQuery,
			}))(...args);
		// the realm's JSON.parse, before page code can replace it: a json
		// response is the page realm's value
		const realmJSON = that.client.global.JSON;
		const parseJSON = realmJSON.parse;
		// the document's own timer: its tasks go with the document
		const realmSetTimeout = that.client.global.setTimeout;

		const UNSENT = 0;
		const OPENED = 1;
		const HEADERS_RECEIVED = 2;
		const LOADING = 3;
		const DONE = 4;

		class XMLHttpRequestProxy extends XMLHttpRequestEventTargetProxy {
			constructor() {
				super(real);
			}
			#headers = new Headers({
				'sec-fetch-dest': 'empty',
			});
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
			// the URL send() requested, as the page named it (a synchronous
			// request's NetworkError names it)
			#sentURL = '';
			#responseType = '';
			#responseText = '';
			#readyState = UNSENT;
			#responseURL = '';
			#responseXML: Document | null = null;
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
						new DOMException(message('timeout'), 'InvalidAccessError'),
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
						new DOMException(message('withCredentials'), 'InvalidStateError'),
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
					this.#responseType === '' || this.#responseType === 'text'
						? ''
						: null;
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
				if (this.#responseType !== '' && this.#responseType !== 'text')
					throw withStack(
						new DOMException(
							message('responseText', this.#responseType),
							'InvalidStateError',
						),
					);

				return this.#responseText;
			}
			get responseXML() {
				if (this.#responseType !== '' && this.#responseType !== 'document')
					throw withStack(
						new DOMException(
							message('responseXML', this.#responseType),
							'InvalidStateError',
						),
					);
				return this.#responseXML;
			}
			get responseType() {
				return this.#responseType;
			}
			set responseType(value) {
				if (this.#loadingOrDone) {
					throw withStack(
						new DOMException(message('responseTypeLate'), 'InvalidStateError'),
					);
				} else if (!this.#async) {
					throw withStack(
						new DOMException(message('responseTypeSync'), 'InvalidAccessError'),
					);
				}

				if (!isResponseType(value)) {
					console.warn(message('responseTypeValue', `${value}`));
					return;
				}

				this.#responseType = value;
			}
			get readyState() {
				return this.#readyState;
			}
			get responseURL() {
				return this.#responseURL;
			}
			get response() {
				if (this.#responseType === '' || this.#responseType === 'text')
					return this.#loadingOrDone ? this.#responseText : '';
				if (this.#readyState !== DONE) return null;
				// Chrome parses a json response again on every read: two reads are
				// two objects
				if (this.#responseType === 'json') {
					if (this.#body === null || this.#body.byteLength === 0) return null;
					try {
						return Reflect.apply(parseJSON, realmJSON, [
							Reflect.apply(decodeUtf8, utf8Decoder, [this.#body]),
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
				that.client.notifyResponse(jarChanges(response!));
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
			#onDone(
				error: void,
				response: Response,
				buffer: ArrayBuffer,
				reported?: number,
			): void;
			#onDone(
				error: unknown | void,
				response: Response | void,
				buffer: ArrayBuffer | void,
				reported = -1,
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
				const isXML = isXMLType(mime);
				// the bytes as the browser decodes them (JSON is always UTF-8)
				const text = () =>
					decodeText(buffer!, type.charset, isXML && this.#responseType === '');
				// a document to make of the body (the document type's response, or
				// the default type's responseXML)
				let parse = false;

				switch (this.#responseType) {
					case 'arraybuffer':
						this.#response = buffer!;
						break;
					case 'document':
						// an HTML document for text/html, an XML document for an XML
						// type, null for anything else (as the browser does)
						this.#response = null;
						if (mime === 'text/html' || isXML) parse = true;
						break;
					case 'json':
						// parsed on every read (the response getter), always as UTF-8
						this.#response = null;
						break;
					case 'blob':
						this.#response = new NativeBlob([buffer!], {
							type: mime,
						});
						break;
					default:
					// console.log(this.#responseType, 'DEFAULT');
					// fall through
					case 'text':
						this.#responseText = text();
						this.#response = this.#responseText;
						// the default type gives an XML document for an XML response
						if (this.#responseType === '' && isXML) parse = true;
						break;
				}

				if (!parse) return this.#finish(response!, buffer!, reported);
				// an abort, a timeout or open() while the browser parses wins
				const generation = this.#generation;
				const signal = this.#abort.signal;
				parseResponse(
					buffer!,
					mime,
					type.charset,
					this.#responseType === 'document',
					!this.#async,
					(document) => {
						if (generation !== this.#generation || signal.aborted) return;
						if (document) responseURLs.set(document, this.#responseURL);
						this.#responseXML = document;
						if (this.#responseType === 'document') this.#response = document;
						this.#finish(response!, buffer!, reported);
					},
				);
			}
			/** LOADING with the body, then DONE, load and loadend */
			#finish(response: Response, buffer: ArrayBuffer, reported = -1) {
				if (buffer.byteLength > 0) {
					if (reported < 0) {
						this.#readyState = LOADING;
						this.#dispatchReadyState();
					}
					if (reported !== buffer.byteLength) {
						this.dispatchEvent(
							new ProgressEvent('progress', {
								lengthComputable: true,
								loaded: buffer.byteLength,
								total: buffer.byteLength,
							}),
						);
					}
				}
				this.#readyState = DONE;
				this.#dispatchReadyState();

				const parsedLen = parseInt(
					response.headers.get('content-length') || '',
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
			/** a synchronous request's network error: done, no event, send() throws */
			#syncFailed(url: string): never {
				this.#readyState = DONE;
				this.#status = 0;
				this.#statusText = '';
				this.#response =
					this.#responseType === '' || this.#responseType === 'text'
						? ''
						: null;
				this.#responseText = '';
				throw withStack(
					new that.client.global.DOMException(
						`Failed to execute 'send' on 'XMLHttpRequest': Failed to load '${url}'.`,
						'NetworkError',
					),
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
				// a request of an opaque origin goes as one (OPAQUE_HEADER)
				if (that.client.opaqueRequests) headers[OPAQUE_HEADER] = '1';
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
					const id = `xhr-${XHR_ID_NONCE}${(++xhrIdSeq).toString(36)}`;
					headers[ABORT_HEADER] = id;
					if (this.#timeout > 0)
						headers[TIMEOUT_HEADER] = String(this.#timeout);
					this.#abort.signal.addEventListener(
						'abort',
						() => that.client.abortRequest(id),
						{ once: true },
					);

					// through a controlled realm (this one, or an ancestor when this
					// document is one no service worker controls: an <object>'s)
					that.client
						.routedFetch(url, init)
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
							let buffer: ArrayBuffer;
							let reported = -1;
							if (response.body) {
								const parsedLen = parseInt(
									response.headers.get('content-length') || '',
									10,
								);
								const total =
									Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : 0;
								const reader = response.body.getReader();
								const chunks: Uint8Array[] = [];
								let loaded = 0;
								let lastProgress = 0;
								try {
									for (;;) {
										const { done, value } = await reader.read();
										if (
											generation !== this.#generation ||
											this.#abort.signal.aborted
										) {
											reader.cancel().catch(() => {});
											return;
										}
										if (done) break;
										if (!value || value.byteLength === 0) continue;
										chunks.push(value);
										loaded += value.byteLength;
										const now = Date.now();
										if (reported < 0 || now - lastProgress >= 50) {
											if (reported < 0) {
												this.#readyState = LOADING;
												this.#dispatchReadyState();
											}
											reported = loaded;
											lastProgress = now;
											const computable = total > 0 && loaded <= total;
											this.dispatchEvent(
												new ProgressEvent('progress', {
													lengthComputable: computable,
													loaded,
													total: computable ? total : 0,
												}),
											);
											if (
												generation !== this.#generation ||
												this.#abort.signal.aborted
											) {
												reader.cancel().catch(() => {});
												return;
											}
										}
									}
								} finally {
									try {
										reader.releaseLock();
									} catch {
										// Pending cancel owns lock or already released.
									}
								}
								if (
									chunks.length === 1 &&
									chunks[0].byteOffset === 0 &&
									chunks[0].byteLength === chunks[0].buffer.byteLength
								) {
									buffer = chunks[0].buffer as ArrayBuffer;
								} else {
									const joined = new Uint8Array(loaded);
									let offset = 0;
									for (let i = 0; i < chunks.length; i++) {
										joined.set(chunks[i], offset);
										offset += chunks[i].byteLength;
									}
									buffer = joined.buffer;
								}
							} else {
								buffer = await response.arrayBuffer();
								if (
									generation !== this.#generation ||
									this.#abort.signal.aborted
								)
									return;
							}
							this.#onDone(undefined, response, buffer, reported);
						})
						.catch((error) => {
							if (generation !== this.#generation) return;
							// The browser cancels a document's loads when the document
							// is left, and the fetch's rejection reaches the first
							// script that runs after (a pagehide listener's, STomp's
							// own included): natively the request goes with the
							// document and fires nothing. So the error is told in a
							// task of the document's, which never runs once it is gone.
							Reflect.apply(realmSetTimeout, that.client.global, [
								() => {
									if (generation === this.#generation) this.#onDone(error);
								},
							]);
						});
				} else {
					try {
						// the controlled client's own bridge (it may be of another
						// bundle): this document's reaches no worker when none controls it
						const bridge =
							(that.client.controlledClient() as DocumentClient | null)
								?.syncBridge ?? syncModule;
						const response = bridge.fetch(url, init);
						this.#onHeaders(undefined, response, response.rawUrl);
						this.#onDone(undefined, response, response.rawArrayBuffer);
					} catch (error) {
						// a network error (the site unreachable, the request refused
						// by CORS) ends a synchronous request with no event: send()
						// throws, as natively
						if (error instanceof TypeError) this.#syncFailed(this.#sentURL);
						this.#onDone(error);
					}
				}
			}
			overrideMimeType(mime: string) {
				if (this.#loadingOrDone)
					throw withStack(
						new DOMException(message('overrideMimeType'), 'InvalidStateError'),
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
				// a method the browser refuses changes nothing of the request. One
				// it sends as written, upper case, is checkedMethod's own answer
				// without the part: a frame's first GET or POST makes none
				const checked =
					method === 'GET' ||
					method === 'POST' ||
					method === 'HEAD' ||
					method === 'PUT' ||
					method === 'DELETE' ||
					method === 'OPTIONS' ||
					method === 'PATCH'
						? method
						: deferred('checkedMethod')(that.client.global, method);
				// the URL is parsed now, against the base the document has now
				// (one inserted later changes nothing), and one that does not
				// parse is the browser's SyntaxError, before anything changes
				let parsed: URL;
				try {
					parsed = that.client.encodingParse(String(url), that.client.baseHref);
				} catch (error) {
					throw withStack(new DOMException(message('url'), 'SyntaxError'));
				}
				// a document may not make a synchronous request with a response
				// type or a timeout set beforehand
				if (!async && (this.#timeout !== 0 || this.#responseType !== ''))
					throw withStack(
						new DOMException(message('open'), 'InvalidAccessError'),
					);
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
				this.#headers = new Headers({ 'sec-fetch-dest': 'empty' });
				this.#responseHeaders = new Headers();
				this.#status = 0;
				this.#statusText = '';
				this.#responseURL = '';
				this.#response = null;
				this.#body = null;
				this.#responseText = '';
				this.#responseXML = null;
				this.#method = checked;

				this.#url = parsed.href;

				if (async) {
					this.#async = true;
				} else {
					this.#async = false;
					// the browser deprecates a synchronous request on a document's
					// main thread and reports it where it is opened, once a page:
					// this one goes through the bridge, so the browser is given one
					// to open (never sent) and makes its own report of it, which
					// shows the page's call (Unroute's noteSynchronousRequest)
					if (
						typeof document !== 'undefined' &&
						that.client.getModule(UnrouteModule)?.noteSynchronousRequest()
					)
						try {
							Reflect.apply(realmOpen, new RealmXHR(), [
								'GET',
								'data:,',
								false,
							]);
						} catch (error) {
							// a document that may open none: no report natively either
						}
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
				[header, value] = deferred('checkedHeader')(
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
					throw deferred('notOpened')(that.client.global, 'send');
				this.#sent = true;

				// a document whose permissions policy turns `sync-xhr` off (the
				// browser's, which the service worker gives it) fails a
				// synchronous request before it starts, as Chrome's does
				// (and one its connect-src refuses, which no worker sees: the bridge
				// carries it, so the browser is made to refuse and report it,
				// src/csp.ts)
				if (
					!this.#async &&
					(!syncAllowed() ||
						that.client.connectRefusal(
							that.client.encodingParse(this.#url, that.client.baseHref),
						))
				) {
					const failed = that.client.encodingParse(
						this.#url,
						that.client.baseHref,
					);
					failed.hash = '';
					failed.username = '';
					failed.password = '';
					this.#syncFailed(failed.href);
				}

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

				this.dispatchEvent(new ProgressEvent('loadstart'));
				if (this.#bodySize)
					this.#upload.dispatchEvent(new ProgressEvent('loadstart'));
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
				const target = that.client.encodingParse(
					this.#url,
					that.client.baseHref,
				);
				if (this.#username !== null) target.username = this.#username;
				if (this.#password !== null) target.password = this.#password;
				this.#credentialed = null;
				if (target.username !== '' || target.password !== '') {
					const userinfo = `${target.username}:${target.password}`;
					const shown = stripHash(target.href);
					target.username = '';
					target.password = '';
					const plain = stripHash(target.href);
					this.#credentialed = { shown, plain };
					// with the URL they are for: the browser sends the header again
					// on a redirect's next hop, which natively has none
					this.#urlCredentials = `${userinfo} ${plain}`;
				}

				// mixed content: a synchronous request reaches the worker without
				// its page (the bridge's), so the page's URL decides here, as for
				// an asynchronous one the worker does
				let sent = target;
				if (!this.#async) {
					const mixed = that.client
						.getModule(MixedContentModule)
						?.verdict(target, 'empty', 'XMLHttpRequest endpoint');
					if (mixed?.action === 'block') {
						that.client.getModule(MixedContentModule)!.report(mixed.notices);
						this.#end('error');
						throw withStack(
							new that.client.global.DOMException(
								`Failed to execute 'send' on 'XMLHttpRequest': Failed to load '${target.href}'.`,
								'NetworkError',
							),
						);
					}
					if (mixed?.action === 'upgrade') sent = mixed.url;
				}

				this.#sentURL = stripHash(sent.href);
				reportOnly(that.client, sent, 1);
				this.#fetch(routeXHR(new StompURL(sent, that.client.url)), options);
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

		const globalProxy = proxyModule.standInClass(XMLHttpRequestProxy, RealmXHR);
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
		proxyModule.mirrorClass(RealmXHR, globalProxy, instances);
		proxyModule.mirrorClass(
			that.client.global.XMLHttpRequestEventTarget,
			globalTargetProxy,
			instances,
		);

		(moduleClient.global as any).XMLHttpRequest = globalProxy;
		(moduleClient.global as any).XMLHttpRequestEventTarget = globalTargetProxy;
	}
}
