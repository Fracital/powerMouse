// Built-in Epoxy-compatible holyWisp client transport for @sysce/stomp.
// Pure TypeScript + lazy WASM E2E TLS 1.3/1.2, zero SharedArrayBuffer, zero
// COOP/COEP: works on iOS/macOS Safari, Android, Chrome, Firefox, and
// restricted WebViews with automatic WebTransport -> WebSocket fallback,
// Wisp v2 0xE5 pooled HTTP/3 + HTTP/2 + HTTP/1.1, HTTP/1.1 keep-alive pooling,
// zero-alloc TX slab, and dedicated 0-overhead raw UDP sockets.
//
// Self-contained public types: emitted `.d.ts` files carry zero external
// `holywisp/*` imports so consumers of `@sysce/stomp` never need `holywisp`
// installed to type-check.
import type {
	ProxyTransport,
	RawHeaders,
	TransferrableResponse,
	WebSocketDataType,
} from '@mercuryworkshop/proxy-transports';
import {
	CLOSE_BAD_VERSION as HW_CLOSE_BAD_VERSION,
	CLOSE_BLOCKED as HW_CLOSE_BLOCKED,
	CLOSE_NET_ERR as HW_CLOSE_NET_ERR,
	CLOSE_UNKNOWN as HW_CLOSE_UNKNOWN,
	CLOSE_VOLUNTARY as HW_CLOSE_VOLUNTARY,
	EXT_LANES as HW_EXT_LANES,
	EXT_MOTD as HW_EXT_MOTD,
	EXT_PASSWORD as HW_EXT_PASSWORD,
	EXT_STREAM_CONFIRM as HW_EXT_STREAM_CONFIRM,
	EXT_STREAM_CREDIT as HW_EXT_STREAM_CREDIT,
	EXT_STREAM_LIMIT as HW_EXT_STREAM_LIMIT,
	EXT_TRANSPARENT_HTTP as HW_EXT_TRANSPARENT_HTTP,
	EXT_UDP as HW_EXT_UDP,
	EXT_UPLOAD_CREDIT as HW_EXT_UPLOAD_CREDIT,
	STREAM_HTTP as HW_STREAM_HTTP,
	STREAM_TCP as HW_STREAM_TCP,
	STREAM_UDP as HW_STREAM_UDP,
	WISP_CLOSE as HW_WISP_CLOSE,
	WISP_CONNECT as HW_WISP_CONNECT,
	WISP_CONTINUE as HW_WISP_CONTINUE,
	WISP_CREDIT as HW_WISP_CREDIT,
	WISP_DATA as HW_WISP_DATA,
	WISP_INFO as HW_WISP_INFO,
	WispClient as BaseWispClient,
} from 'holywisp/client';
import {
	compileDomainMatcher as baseCompileDomainMatcher,
	HolyWispTransport as BaseHolyWispTransport,
	openDedicatedUdp as baseOpenDedicatedUdp,
} from 'holywisp/transport';

export const WISP_CONNECT: number = HW_WISP_CONNECT;
export const WISP_DATA: number = HW_WISP_DATA;
export const WISP_CONTINUE: number = HW_WISP_CONTINUE;
export const WISP_CLOSE: number = HW_WISP_CLOSE;
export const WISP_INFO: number = HW_WISP_INFO;
export const WISP_CREDIT: number = HW_WISP_CREDIT;
export const STREAM_TCP: number = HW_STREAM_TCP;
export const STREAM_UDP: number = HW_STREAM_UDP;
export const STREAM_HTTP: number = HW_STREAM_HTTP;
export const CLOSE_UNKNOWN: number = HW_CLOSE_UNKNOWN;
export const CLOSE_VOLUNTARY: number = HW_CLOSE_VOLUNTARY;
export const CLOSE_NET_ERR: number = HW_CLOSE_NET_ERR;
export const CLOSE_BAD_VERSION: number = HW_CLOSE_BAD_VERSION;
export const CLOSE_BLOCKED: number = HW_CLOSE_BLOCKED;
export const EXT_UDP: number = HW_EXT_UDP;
export const EXT_PASSWORD: number = HW_EXT_PASSWORD;
export const EXT_MOTD: number = HW_EXT_MOTD;
export const EXT_STREAM_CONFIRM: number = HW_EXT_STREAM_CONFIRM;
export const EXT_LANES: number = HW_EXT_LANES;
export const EXT_STREAM_CREDIT: number = HW_EXT_STREAM_CREDIT;
export const EXT_STREAM_LIMIT: number = HW_EXT_STREAM_LIMIT;
export const EXT_UPLOAD_CREDIT: number = HW_EXT_UPLOAD_CREDIT;
export const EXT_TRANSPARENT_HTTP: number = HW_EXT_TRANSPARENT_HTTP;

export interface WispPipe {
	read: ReadableStream<ArrayBuffer | Uint8Array>;
	write: WritableStream<Uint8Array>;
	more?: () => Promise<unknown>;
}

export type WispCarrierFactory = () => WispPipe | Promise<WispPipe>;

export interface WispWebTransportConfig {
	url?: string;
	timeoutMs?: number;
	serverCertificateHashes?: Array<{
		algorithm: string;
		value: ArrayBuffer | Uint8Array;
	}>;
}

export interface WispClientOptions {
	wisp: string | WispCarrierFactory;
	wispV2?: boolean;
	webTransport?: boolean | WispWebTransportConfig;
	transparentHttp?: boolean;
	streamCreditWindow?: number;
	handshakeTimeoutMs?: number;
}

export interface WispCapabilities {
	v2: boolean;
	udp: boolean;
	streamConfirm: boolean;
	streamCredit: boolean;
	uploadCredit: boolean;
	uploadCreditWindow: number;
	transparentHttp: boolean;
	carrier: 'webtransport' | 'websocket' | 'pipe';
}

export interface WispStreamHandlers {
	onData: (chunk: Uint8Array) => void;
	onClose: (reason: number) => void;
	onOpen?: (() => void) | undefined;
}

export interface HolyWispTransportOptions {
	wisp: string | WispCarrierFactory;
	wisp_v2?: boolean;
	webTransport?: boolean | WispWebTransportConfig;
	transparentDomains?: string[];
	fallback?: ProxyTransport;
	handshakeTimeoutMs?: number;
	streamCreditWindow?: number;
	partition?: string;
	ech_dns?: string;
	ech_cache?: {
		load(): Promise<
			Array<{
				key: string;
				ech: Uint8Array | null;
				until: number;
				answer?: ArrayBuffer | null;
			}>
		>;
		put(entry: {
			key: string;
			ech: Uint8Array | null;
			until: number;
			answer?: ArrayBuffer | null;
		}): void;
	};
	wasmUrl?: string;
	wasmSimdUrl?: string;
	wasmBytes?: Uint8Array | ArrayBuffer;
}

export interface DedicatedUdpSocket {
	readonly carrier: 'webtransport' | 'websocket';
	send: (datagram: Uint8Array) => void;
	switchPort: (port: number) => void;
	close: () => void;
}

export interface WispClientLike {
	readonly ready: boolean;
	readonly capabilities: WispCapabilities;
	connect(): Promise<void>;
	openStream(
		type: number,
		host: string,
		port: number,
		handlers: WispStreamHandlers,
	): number;
	sendStreamData(streamId: number, data: Uint8Array): Promise<void>;
	setStreamHandlers(streamId: number, handlers: WispStreamHandlers): boolean;
	closeStream(streamId: number, reason?: number): void;
	close(): void;
}

export const WispClient = BaseWispClient as unknown as new (
	opts: WispClientOptions,
) => WispClientLike;

export function compileDomainMatcher(
	patterns: readonly string[],
): (hostname: string) => boolean {
	return baseCompileDomainMatcher(patterns);
}

export function openDedicatedUdp(
	endpointUrl: string,
	port: number,
	handlers: {
		onDatagram: (pkt: Uint8Array) => void;
		onClose?: (reason: string) => void;
	},
	opts?: { timeoutMs?: number; webTransport?: boolean },
): Promise<DedicatedUdpSocket> {
	return baseOpenDedicatedUdp(endpointUrl, port, handlers, opts);
}

export class HolyWispTransport implements ProxyTransport {
	readonly #inner: BaseHolyWispTransport;
	readonly fieldSupport: {
		httpVersion: boolean;
		partition?: boolean;
		httpsAnswer?: boolean;
	};
	readonly client: unknown;

	constructor(options: HolyWispTransportOptions) {
		const base =
			typeof import.meta !== 'undefined' && import.meta.url
				? import.meta.url
				: undefined;
		const init: Record<string, unknown> = { streamCreditWindow: 2 * 1024 * 1024 };
		if (base) {
			if (!options.wasmUrl)
				init.wasmUrl = new URL('./holywisp_tls.wasm', base).href;
			if (!options.wasmSimdUrl)
				init.wasmSimdUrl = new URL('./holywisp_tls.simd.wasm', base).href;
		}
		Object.assign(init, options);
		this.#inner = new BaseHolyWispTransport(
			init as unknown as ConstructorParameters<typeof BaseHolyWispTransport>[0],
		);
		this.fieldSupport = this.#inner.fieldSupport;
		this.client = (this.#inner as unknown as { client?: unknown }).client;
	}

	get ready(): boolean {
		return this.#inner.ready;
	}

	get capabilities(): WispCapabilities {
		return this.#inner.capabilities;
	}

	meta(): Record<string, unknown> {
		return this.#inner.meta();
	}

	init(): Promise<void> {
		return this.#inner.init();
	}

	request(
		remote: URL,
		method: string,
		body: BodyInit | null,
		headers: RawHeaders,
		signal: AbortSignal | undefined,
	): Promise<TransferrableResponse> {
		return this.#inner.request(remote, method, body, headers, signal);
	}

	connect(
		url: URL,
		protocols: string[],
		requestHeaders: RawHeaders,
		onopen: (protocol: string, extensions: string) => void,
		onmessage: (data: WebSocketDataType) => void,
		onclose: (code: number, reason: string) => void,
		onerror: (error: string) => void,
	): [
		(data: WebSocketDataType) => void,
		(code: number, reason: string) => void,
	] {
		return this.#inner.connect(
			url,
			protocols,
			requestHeaders,
			onopen,
			onmessage,
			onclose,
			onerror,
		);
	}

	/** Underlying WispClient instance for sharing raw TCP/UDP streams on the same session. */
	getClient(): WispClientLike {
		return (this.#inner as unknown as { client: WispClientLike }).client;
	}

	/** Open a raw Wisp stream (`STREAM_TCP`, `STREAM_UDP`, or `STREAM_HTTP`) on this transport's session. */
	openStream(
		type: number,
		host: string,
		port: number,
		handlers: WispStreamHandlers,
	): number {
		return this.getClient().openStream(type, host, port, handlers);
	}

	/** Open a raw Wisp TCP stream (`0x01`) on this transport's session. */
	openTcpStream(
		host: string,
		port: number,
		handlers: WispStreamHandlers,
	): number {
		return this.getClient().openStream(STREAM_TCP, host, port, handlers);
	}

	/** Open a raw Wisp UDP stream (`0x02`) for HTTP/3 or WebRTC-over-Wisp. */
	openUdpStream(
		host: string,
		port: number,
		handlers: WispStreamHandlers,
	): number {
		return this.#inner.openUdpStream(host, port, handlers);
	}

	sendStreamData(streamId: number, data: Uint8Array): Promise<void> {
		return this.#inner.sendStreamData(streamId, data);
	}

	closeStream(streamId: number, reason?: number): void {
		this.#inner.closeStream(streamId, reason);
	}

	close(): void {
		this.#inner.close();
	}
}

export default HolyWispTransport;
