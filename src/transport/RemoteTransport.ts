import type {
	ProxyTransport,
	RawHeaders,
	TransferrableResponse,
	WebSocketDataType,
} from '@mercuryworkshop/proxy-transports';
import { INLINE_ENCODED, isPortBody, receiveCounted } from './bodyPort';
import {
	HostToTransport,
	postToPort,
	transferablesOf,
	TRANSPORT_GONE,
	TRANSPORT_RPC,
	TransportToHost,
	WebSocketMessage,
} from './messages';
import { closePort, listenOn, onPort, privateChannel } from './ports';
import { RpcHelper } from './rpc';

const ignore = () => {};

/**
 * Chrome closes a document's WebSockets (1001) as it goes: it navigated
 * away, its frame was removed. A worker never hears a document go (Chrome
 * 157 fires no MessagePort close event unless MessagePortCloseEvent is on),
 * so the document's sockets are closed on its pagehide; else each stayed
 * open in the transport, its upstream connection and Wisp stream with it,
 * for as long as the server kept it.
 */
const openSockets = new Set<() => void>();
const openTransports = new Set<() => void>();
let hearsHide = false;
function ensureHideListener() {
	if (hearsHide || typeof document === 'undefined') return;
	hearsHide = true;
	listenOn(globalThis, 'pagehide', (event) => {
		if (!event.isTrusted) return;
		for (const close of openSockets) {
			try {
				close();
			} catch {
				// isolate socket close failure on pagehide
			}
		}
		if (!(event as PageTransitionEvent).persisted)
			for (const close of [...openTransports]) {
				try {
					close();
				} catch {
					// isolate transport close failure on pagehide
				}
			}
	});
}
function closedOnHide(close: () => void) {
	openSockets.add(close);
	ensureHideListener();
}

/**
 * A ProxyTransport whose implementation lives on the other end of a MessagePort.
 * The other end is served by `serveTransport()`.
 */
export default class RemoteTransport implements ProxyTransport {
	/**
	 * hears the worker's name for an image's request that waits for a
	 * connection (REQUEST_QUEUE): the service worker tells its document
	 */
	static waiting: ((id: string) => void) | null = null;
	ready = false;
	private readyPromise: Promise<void>;
	private readyResolve!: () => void;
	protected rpc: RpcHelper<HostToTransport, TransportToHost>;
	private port: Promise<MessagePort>;
	private resolvedPort: MessagePort | null = null;
	private queued = 0;
	/** what ends each socket open over this transport, once its serving side is gone */
	private sockets = new Set<() => void>();
	private onPageHide: (() => void) | null = null;
	constructor(port: MessagePort | Promise<MessagePort>) {
		this.readyPromise = new Promise((resolve) => (this.readyResolve = resolve));

		this.rpc = new RpcHelper<HostToTransport, TransportToHost>(
			{
				ready: async () => {
					this.readyResolve();
				},
				waiting: async (id) => {
					RemoteTransport.waiting?.(id);
				},
			},
			TRANSPORT_RPC,
			(data, transfer) => {
				if (this.resolvedPort && this.queued === 0) {
					postToPort(this.resolvedPort, data, transfer);
				} else {
					this.queued++;
					this.port.then(
						(p) => {
							this.queued--;
							postToPort(p, data, transfer);
						},
						() => {
							this.queued--;
						},
					);
				}
			},
		);

		const attach = (p: MessagePort) => {
			// listened to with the browser's own methods, trusted messages
			// only: in a page's realm, the page may have replaced them by now
			// (src/transport/ports.ts)
			onPort(p, 'message', (data) => {
				if (typeof data === 'object' && data !== null && TRANSPORT_GONE in data)
					this.gone(p);
				else this.rpc.receive(data);
			});
			onPort(p, 'messageerror', () =>
				console.error('RemoteTransport port messageerror'),
			);
			// (a Chrome with MessagePortCloseEvent on says it too)
			onPort(p, 'close', () => this.gone(p));
		};
		if (!(port instanceof Promise)) {
			attach(port);
			this.resolvedPort = port;
			this.port = Promise.resolve(port);
		} else {
			this.port = port.then((p) => {
				attach(p);
				this.resolvedPort = p;
				return p;
			});
		}
		if (typeof document !== 'undefined') {
			const hide = () => {
				openTransports.delete(hide);
				this.onPageHide = null;
				this.rpc.abort('Stomp: navigated');
				if (this.resolvedPort) {
					postToPort(this.resolvedPort, { [TRANSPORT_GONE]: true });
					closePort(this.resolvedPort);
				} else {
					this.port
						.then((p) => {
							postToPort(p, { [TRANSPORT_GONE]: true });
							closePort(p);
						})
						.catch(ignore);
				}
			};
			this.onPageHide = hide;
			openTransports.add(hide);
			ensureHideListener();
		}
	}
	private unhide() {
		if (!this.onPageHide) return;
		openTransports.delete(this.onPageHide);
		this.onPageHide = null;
	}
	/**
	 * The serving side is gone (its tab closed or navigated, its worker
	 * went, it let go of this port; it says so with TRANSPORT_GONE, as
	 * Chrome 157 fires no close event): a request on this port would never
	 * be answered, so every pending and later one fails at once, and each
	 * socket ends as one whose connection dropped (1006)
	 */
	private gone(port: MessagePort) {
		this.unhide();
		this.rpc.abort('Stomp: the transport port closed');
		for (const end of [...this.sockets]) {
			try {
				end();
			} catch {
				// isolate socket teardown failure
			}
		}
		closePort(port);
	}
	/** fail every pending and later call with `reason` and close the port (the host side replaced it) */
	close(reason: string) {
		this.unhide();
		this.rpc.abort(reason);
		if (this.resolvedPort) closePort(this.resolvedPort);
		else this.port.then(closePort).catch(ignore);
	}
	async init() {
		await this.readyPromise;
		this.ready = true;
	}
	/** have the transport served on `port` as well, as on this one (TransportToHost serve) */
	serve(port: MessagePort) {
		this.rpc.call('serve', port, [port]).catch(ignore);
	}
	/** cancel or raise the request named `id` while it waits for a connection (socketPool.ts) */
	requeue(id: string, op: 'cancel' | 'raise') {
		this.rpc.call('requeue', { id, op }).catch(ignore);
	}
	async request(
		remote: URL,
		method: string,
		body: BodyInit | null,
		headers: RawHeaders,
		// AbortSignal can't cross a MessagePort
		_signal: AbortSignal | undefined,
	): Promise<TransferrableResponse> {
		const response = await this.rpc.call(
			'request',
			{ remote: remote.href, method, body, headers },
			transferablesOf(body),
		);
		const raw = response as typeof response & {
			[INLINE_ENCODED]?: number;
			encodedBytes?: () => number | undefined;
		};
		const sent = raw.body;
		const encoded = raw[INLINE_ENCODED];
		if (encoded !== undefined) delete raw[INLINE_ENCODED];
		// (with the transport's count of the bytes it came as: responseFacts.ts)
		if (isPortBody(sent)) {
			const received = receiveCounted(sent);
			raw.body = received.body;
			raw.encodedBytes = received.encodedBytes;
			return raw as TransferrableResponse;
		}
		// a short body that came whole with the headers (bodyPort.ts INLINE_MAX)
		if (typeof encoded === 'number') {
			raw.encodedBytes = () => encoded;
		}
		return raw as TransferrableResponse;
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
		/** settles once the frame has left (bufferedAmount) */
		(data: WebSocketDataType) => Promise<void> | void,
		(code: number, reason: string) => void,
	] {
		const [port, theirs] = privateChannel();
		const closeSocket = (code: number, reason: string) => {
			openSockets.delete(goes);
			postToPort(port, {
				type: 'close',
				code,
				reason,
			} satisfies WebSocketMessage);
		};
		const goes = () => closeSocket(1001, '');
		closedOnHide(goes);
		// frames travel on their own port and can overtake the connect
		// response on the rpc port; hold them until onopen has run
		let opened = false;
		let over = false;
		const pending: WebSocketMessage[] = [];
		const leaving: (() => void)[] = [];
		let leavingHead = 0;
		/** the socket is done with: true the first time only */
		const finish = () => {
			if (over) return false;
			over = true;
			openSockets.delete(goes);
			this.sockets.delete(dropped);
			closePort(port);
			pending.length = 0;
			const stalled = leaving.splice(leavingHead);
			leaving.length = 0;
			leavingHead = 0;
			for (let i = 0; i < stalled.length; i++) stalled[i]?.();
			return true;
		};
		/** the socket's last word to the page: the serving side's close, or that it went */
		const ended = (code: number, reason: string) => {
			if (!finish()) return;
			onclose(code, reason);
		};
		const failed = (error: string) => {
			if (finish()) onerror(error);
		};
		const dropped = () =>
			opened ? ended(1006, '') : failed('Stomp: the transport port closed');
		this.sockets.add(dropped);
		// each frame's send settles once the serving side says it has left
		// (socketSends.ts): the page's bufferedAmount. A serving side that
		// says nothing of it (acks unset) settles each at once
		let acks = false;
		const deliver = (data: WebSocketMessage) => {
			if (over) return;
			if (data.type === 'data') onmessage(data.data);
			else if (data.type === 'sent') {
				if (leavingHead < leaving.length) {
					const resolve = leaving[leavingHead];
					leaving[leavingHead++] = undefined!;
					if (leavingHead === leaving.length) {
						leaving.length = 0;
						leavingHead = 0;
					}
					resolve();
				}
			} else if (data.type === 'close') ended(data.code, data.reason);
		};

		this.rpc
			.call(
				'connect',
				{ url: url.href, protocols, requestHeaders, port: theirs },
				[theirs],
			)
			.then((response) => {
				if (over) return;
				if (response.result === 'success') {
					acks = response.acks === true;
					onopen(response.protocol, response.extensions);
					opened = true;
					if (pending.length) {
						for (let i = 0; i < pending.length; i++) {
							if (over) break;
							deliver(pending[i]);
						}
						pending.length = 0;
					}
				} else failed(response.error);
			})
			.catch((error) => failed(String(error)));

		onPort(port, 'message', (data) => {
			if (opened) deliver(data as WebSocketMessage);
			else pending.push(data as WebSocketMessage);
		});
		onPort(port, 'messageerror', () => {
			if (!over) onerror('Message error in transport port');
		});

		return [
			(data) => {
				postToPort(
					port,
					{ type: 'data', data } satisfies WebSocketMessage,
					transferablesOf(data),
				);
				// (a frame of a socket that ended never leaves)
				if (acks && !over)
					return new Promise<void>((resolve) => leaving.push(resolve));
			},
			closeSocket,
		];
	}
}
