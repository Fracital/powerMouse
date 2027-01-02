// Import a transport module and construct it, wrapped so that it comes back
// after its wisp connection is lost (RevivingTransport), and in
// Http3Transport when the descriptor asks for HTTP/3. The transport worker,
// the controller page (`host: 'page'` and the worker fallback) and the
// controller frame all construct descriptors through here, so the options
// mean the same wherever the transport runs.
import type { ProxyTransport } from '@mercuryworkshop/proxy-transports';
import { withEchCache } from './echCache';
import Http3Transport, { type Http3Options } from './http3/Http3Transport';
import {
	createHttpsProxyWispPipe,
	createWireGuardWispPipe,
	parseProxyConfig,
	type RawByteStream,
	type TcpProxyConfig,
	type UpstreamProxyConfig,
} from './proxyTunnel';
import RevivingTransport from './RevivingTransport';
import {
	shardCount,
	shardedTransport,
	type ShardsOption,
} from './ShardedTransport';
import { settledSends } from './socketSends';
import TransparentHttpTransport from './transparentHttp';
import { useWebTransportModule } from './webTransportHost';
import {
	CarrierTransport,
	type WispWebTransportOptions,
} from './wispWebTransport';

/** `http3` in a descriptor: a function (`udp`) cannot be cloned into a worker */
export type Http3DescriptorOptions = Omit<Http3Options, 'udp'>;

export interface ConstructibleTransport {
	/** module URL, already resolved */
	module: string;
	options?: unknown[];
	http3?: boolean | Http3DescriptorOptions;
	webTransport?: boolean | WispWebTransportOptions;
	/** TransportDescriptor.shards */
	shards?: ShardsOption;
	/** TransportDescriptor.transparentDomains */
	transparentDomains?: string[];
	/** TransportDescriptor.proxy */
	proxy?: string | UpstreamProxyConfig;
	/** TransportDescriptor.fallbackModule */
	fallbackModule?: string;
	/** TransportDescriptor.fallbackOptions */
	fallbackOptions?: unknown[];
}

/** the descriptor with `http3.module` resolved against `base` too */
export function resolveHttp3<T extends ConstructibleTransport>(
	descriptor: T,
	base: string,
): T {
	const http3 = descriptor.http3;
	if (!http3 || http3 === true || !http3.module) return descriptor;
	return {
		...descriptor,
		http3: { ...http3, module: new URL(http3.module, base).href },
	};
}

/** directories a package keeps its build in, which name no transport */
const isBuildDirectory = (name: string): boolean =>
	name === 'dist' ||
	name === 'lib' ||
	name === 'build' ||
	name === 'esm' ||
	name === 'cjs' ||
	name === 'out';
const EXT_RE = /\.[cm]?js$/;
const TRANSPORT_SUFFIX_RE = /-transport$/;
const EMPTY_META = {};
const ignore = () => {};

/**
 * A transport module as the host's console names it: its file, or for an
 * index its package's directory, without `-transport`
 * (`/epoxy/index.mjs` and `@mercuryworkshop/epoxy-transport/dist/index.mjs`
 * are `epoxy`)
 */
function fastPathnameOf(url: string): string | null {
	let start: number;
	if (url.startsWith('https://')) start = 8;
	else if (url.startsWith('http://')) start = 7;
	else return null;
	const len = url.length;
	let i = start;
	for (; i < len; i++) {
		const c = url.charCodeAt(i);
		if (c === 47) break;
		if (c === 63 || c === 35) return '/';
		if (c === 92 || c <= 32 || c >= 127) return null;
	}
	if (i === start) return null;
	if (i === len) return '/';
	let end = i;
	for (; end < len; end++) {
		const c = url.charCodeAt(end);
		if (c === 63 || c === 35) break;
		if (
			c <= 32 ||
			c >= 127 ||
			c === 34 ||
			c === 37 ||
			c === 60 ||
			c === 62 ||
			c === 92 ||
			c === 96 ||
			c === 123 ||
			c === 125
		)
			return null;
	}
	const path = url.slice(i, end);
	if (path.includes('/.')) return null;
	return path;
}

export function transportName(module: string): string {
	let pathname = module;
	if (module.includes('://')) {
		const fast = fastPathnameOf(module);
		if (fast !== null) {
			pathname = fast;
		} else {
			try {
				pathname = new URL(module).pathname;
			} catch {
				pathname = module;
			}
		}
	}
	const parts = pathname.split('/');
	let i = parts.length - 1;
	while (i >= 0 && !parts[i]) i--;
	let name = (i >= 0 ? parts[i]! : '').replace(EXT_RE, '');
	i--;
	while ((name === 'index' || isBuildDirectory(name)) && i >= 0) {
		while (i >= 0 && !parts[i]) i--;
		if (i < 0) break;
		name = parts[i--]!;
	}
	return name.replace(TRANSPORT_SUFFIX_RE, '') || 'transport';
}

/**
 * Whether the transport `Transport` constructed with `args` can run in
 * shards (ShardedTransport.ts): our epoxy build (it says which HTTP version
 * each response came over, which the transport worker's socket pool needs
 * from each shard as from one transport), options that can cross into a
 * worker (the wisp URL and the ECH store aside: each shard is given its
 * own), and workers to start in this realm
 */
function shardable(
	Transport: new (...args: unknown[]) => ProxyTransport,
	args: unknown[],
): boolean {
	if (typeof Worker !== 'function') return false;
	try {
		const [first, ...rest] = args as [Record<string, unknown>];
		const given = { ...first };
		delete given.wisp;
		delete given.ech_cache;
		delete given.fallback;
		structuredClone([given, ...rest]);
		const probe = new Transport(...args) as {
			fieldSupport?: { httpVersion?: unknown };
		};
		return probe.fieldSupport?.httpVersion === true;
	} catch {
		return false;
	}
}

/**
 * `h3Worker`: the transport worker's script, which stomp-h3 runs in a
 * worker of its own from (http3/h3Thread.ts); without it stomp-h3 runs in
 * this realm. The same script runs the transport's shards
 * (ShardedTransport.ts): without it the transport runs alone.
 */
export async function constructTransport(
	{
		module,
		options,
		http3,
		webTransport,
		shards,
		transparentDomains,
		proxy,
		fallbackModule,
		fallbackOptions,
	}: ConstructibleTransport,
	h3Worker?: string,
): Promise<ProxyTransport> {
	const parsedProxy = proxy ? parseProxyConfig(proxy) : null;
	// WireGuard with a Wisp bridge URL rides the bridge directly as its Wisp URL
	let baseOptions: unknown[];
	if (parsedProxy?.type === 'wireguard' && parsedProxy.bridge) {
		const opts = options ?? [];
		const first = opts[0] as Record<string, unknown> | undefined;
		baseOptions = new Array<unknown>(opts.length || 1);
		baseOptions[0] = first
			? { ...first, wisp: parsedProxy.bridge }
			: { wisp: parsedProxy.bridge };
		for (let i = 1; i < opts.length; i++) baseOptions[i] = opts[i];
	} else {
		baseOptions = options || [];
	}
	// Lazily load and initialize `fallbackModule` (e.g. Epoxy for E2E `wss://`
	// or hosts where `0xE5` is declined) only on the first delegated call so
	// pure-JS holyWisp sessions never fetch or instantiate WASM unnecessarily.
	const lazyFallback: ProxyTransport | null = fallbackModule
		? (() => {
				let loading: Promise<ProxyTransport> | null = null;
				const load = () => {
					if (!loading) {
						const pending: Promise<ProxyTransport> = constructTransport(
							{
								module: fallbackModule,
								options: fallbackOptions ?? baseOptions,
								http3: false,
								webTransport,
								shards: 1,
								proxy,
							},
							h3Worker,
						)
							.then(async (t) => {
								if (!t.ready) await t.init();
								return t;
							})
							.catch((err) => {
								if (loading === pending) loading = null;
								throw err;
							});
						loading = pending;
					}
					return loading;
				};
				return {
					ready: true,
					async init() {},
					meta() {
						return EMPTY_META;
					},
					async request(remote, method, body, headers, signal) {
						const t = await load();
						return t.request(remote, method, body, headers, signal);
					},
					connect(
						url,
						protocols,
						requestHeaders,
						onopen,
						onmessage,
						onclose,
						onerror,
					) {
						let realSend: ((data: Blob | ArrayBuffer | string) => void) | null =
							null;
						let realClose: ((code: number, reason: string) => void) | null =
							null;
						const queued: (Blob | ArrayBuffer | string)[] = [];
						let closedEarly: [number, string] | null = null;
						let closed = false;
						load()
							.then((t) => {
								if (closedEarly) {
									queued.length = 0;
									onclose(closedEarly[0], closedEarly[1]);
									return;
								}
								const [send, close] = t.connect(
									url,
									protocols,
									requestHeaders,
									(protocol, extensions) => {
										if (closed) return;
										for (let i = 0; i < queued.length; i++) send(queued[i]);
										queued.length = 0;
										realSend = send;
										onopen(protocol, extensions);
									},
									onmessage,
									(code, reason) => {
										closed = true;
										realSend = null;
										queued.length = 0;
										onclose(code, reason);
									},
									onerror,
								);
								realClose = close;
								if (closedEarly) {
									closed = true;
									realSend = null;
									queued.length = 0;
									close(closedEarly[0], closedEarly[1]);
								}
							})
							.catch((err) => {
								closed = true;
								realSend = null;
								queued.length = 0;
								onerror(String(err));
								onclose(1006, 'fallback transport failed');
							});
						return [
							(data) => {
								if (closed) return;
								if (realSend) realSend(data);
								else if (!closedEarly) queued.push(data);
							},
							(code, reason) => {
								closed = true;
								realSend = null;
								queued.length = 0;
								if (realClose) realClose(code, reason);
								else closedEarly = [code, reason];
							},
						];
					},
				};
			})()
		: null;
	let rawOptions: unknown[];
	if (lazyFallback) {
		const first = baseOptions[0] as Record<string, unknown> | undefined;
		rawOptions = new Array<unknown>(baseOptions.length || 1);
		rawOptions[0] = first
			? { ...first, fallback: lazyFallback }
			: { fallback: lazyFallback };
		for (let i = 1; i < baseOptions.length; i++) rawOptions[i] = baseOptions[i];
	} else {
		rawOptions = baseOptions;
	}
	const importing = (
		import(/* @vite-ignore */ module) as Promise<{
			default: new (...args: unknown[]) => ProxyTransport;
		}>
	).then(({ default: Transport }) => {
		if (typeof Transport !== 'function')
			throw new TypeError(`${module} has no default export to construct`);
		// a socket's sends settle when epoxy's do (socketSends.ts)
		return settledSends(Transport);
	});
	// epoxy's `ech_dns` answers are kept across reloads (echCache.ts)
	const args = withEchCache(rawOptions);
	const wispProxy: TcpProxyConfig | null =
		parsedProxy &&
		parsedProxy.type !== 'https' &&
		parsedProxy.type !== 'wireguard'
			? parsedProxy
			: null;
	const needsOuterTransport =
		parsedProxy?.type === 'https' ||
		(parsedProxy?.type === 'wireguard' && !parsedProxy.bridge);
	// Disable HTTP/3 UDP when tunneling through a TCP-only upstream proxy so
	// QUIC never bypasses the configured proxy
	const effectiveHttp3 =
		parsedProxy && parsedProxy.type !== 'wireguard' ? false : http3;
	const carried =
		typeof (args[0] as { wisp?: unknown } | undefined)?.wisp === 'string';
	const label = { transport: transportName(module), http3: !!effectiveHttp3 };
	const carrierOptions = !webTransport
		? null
		: webTransport === true
			? {}
			: webTransport;
	// its TLS on several threads, over the one wisp connection (disabled when tunneling)
	const { max, start } =
		parsedProxy || lazyFallback ? { max: 1, start: 0 } : shardCount(shards);
	const carriedClass = carried
		? importing.then((Transport) =>
				h3Worker && max > 1 && shardable(Transport, args)
					? shardedTransport(Transport, {
							module,
							count: max,
							start,
							script: h3Worker,
						})
					: Transport,
			)
		: importing;
	if (carried) carriedClass.catch(ignore);
	// with `webTransport`, the first transport's carrier is chosen while the
	// module loads: the session's handshake does not wait for its fetch
	let early =
		carried && carrierOptions && !needsOuterTransport
			? new CarrierTransport(
					carriedClass,
					args,
					carrierOptions,
					label,
					wispProxy,
				)
			: null;
	early?.loaded.catch(ignore);
	const Transport = await importing;
	const Carried = await carriedClass;
	await early?.loaded;
	const transport = new RevivingTransport(() => {
		const first = early;
		early = null;
		if (first) return first;
		if (needsOuterTransport && carried && parsedProxy) {
			const outer = new CarrierTransport(
				Transport,
				args,
				carrierOptions,
				label,
			);
			const [firstOpt, ...restOpts] = args;
			// Single-flight outer.init() so parallel streams at boot never race
			let outerInit: Promise<void> | null = null;
			const openRaw = async (
				kind: 'tls' | 'udp',
				host: string,
				port: number,
			) => {
				if (!outer.ready) {
					if (!outerInit) {
						const pending: Promise<void> = outer.init().finally(() => {
							if (outerInit === pending) outerInit = null;
						});
						outerInit = pending;
					}
					await outerInit;
				}
				const client = (
					outer as {
						client?: {
							connect_tls?: (u: string) => Promise<RawByteStream>;
							connect_udp?: (u: string) => Promise<RawByteStream>;
						};
					}
				).client;
				const fn = kind === 'tls' ? client?.connect_tls : client?.connect_udp;
				if (typeof fn !== 'function')
					throw new Error(
						`transport has no connect_${kind} for ${parsedProxy.type} proxy`,
					);
				const bracket =
					host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
				return Reflect.apply(fn, client, [`${kind}://${bracket}:${port}`]);
			};
			const pipeFactory =
				parsedProxy.type === 'https'
					? async () =>
							createHttpsProxyWispPipe(
								(h, p) => openRaw('tls', h, p),
								parsedProxy,
							)
					: parsedProxy.type === 'wireguard'
						? async () =>
								createWireGuardWispPipe(parsedProxy, (h, p) =>
									openRaw('udp', h, p),
								)
						: undefined;
			return new Transport(
				{
					...(firstOpt as Record<string, unknown>),
					wisp: pipeFactory,
					wisp_v2: false,
				},
				...restOpts,
			);
		}
		return carried
			? new CarrierTransport(Carried, args, carrierOptions, label, wispProxy)
			: new Transport(...args);
	});
	// stomp-h3 ships in epoxy-transport's dist/h3/ (deploy/epoxy/h3); a
	// page's WebTransport sessions use it whether or not HTTP/3 is on
	// (src/transport/webTransportHost.ts)
	// HTTP/3 asks for HTTPS records where epoxy does (its `ech_dns`), unless
	// `http3.dns` says otherwise (an empty string: never)
	const named = effectiveHttp3 && effectiveHttp3 !== true ? effectiveHttp3 : {};
	const resolver = (args[0] as { ech_dns?: unknown } | undefined)?.ech_dns;
	const sharedDns =
		named.dns === undefined && typeof resolver === 'string' && resolver !== '';
	const h3: Http3DescriptorOptions = {
		// Fail over stalled QUIC handshakes in 3 s by default instead of 10 s
		// unless the caller specified a timeout explicitly.
		timeout: 3000,
		...named,
	};
	if (sharedDns) h3.dns = resolver;
	const h3Module = new URL('h3/stomp_h3.js', module).href;
	useWebTransportModule(transport, h3.module ?? h3Module, h3.pem);
	let built: ProxyTransport = effectiveHttp3
		? new Http3Transport(
				transport,
				h3,
				h3Module,
				h3Worker,
				// epoxy's resolver is asked for the records when it can answer them
				sharedDns,
			)
		: transport;
	const wispUrl = (args[0] as { wisp?: unknown } | undefined)?.wisp;
	if (
		Array.isArray(transparentDomains) &&
		transparentDomains.length > 0 &&
		typeof wispUrl === 'string' &&
		wispUrl
	) {
		built = new TransparentHttpTransport(built, {
			wisp: wispUrl,
			domains: transparentDomains,
		});
	}
	return built;
}
