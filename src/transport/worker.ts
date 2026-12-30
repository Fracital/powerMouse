// The transport worker (dist/transportWorker.js): a dedicated Worker the
// controller starts when it was given a TransportDescriptor. It imports the
// transport module, constructs it and serves it to every RemoteTransport
// whose port the controller sends over (the service worker's, each page's,
// the host's own). Off the host page's thread, a proxied frame that spins
// its main thread on a synchronous XHR no longer blocks the transport that
// has to answer it. The WebSocket handshake cookies stay the controller's:
// the worker asks for them over its control channel.
import type { ProxyTransport } from '@mercuryworkshop/proxy-transports';
import { instantiateWithOomRecovery } from '../wasm/oom';
import { CARRIER_HOST_NAME, useCarrierHost } from './carrierClient';
import { serveCarriers } from './carrierHost';
import { constructTransport, resolveHttp3 } from './construct';
import { H3_WORKER_NAME, serveH3 } from './http3/h3Thread';
import { jarChanged, serveJar } from './jarServer';
import {
	KEEPALIVE_MS,
	TRANSPORT_GONE,
	TRANSPORT_WORKER_RPC,
	TransportModule,
	WorkerBound,
	WorkerToController,
} from './messages';
import { connectionLost } from './RevivingTransport';
import { RpcHelper } from './rpc';
import serveTransport, { goodbyeAll, warmTransport } from './serveTransport';
import { SHARD_WORKER_NAME } from './shards';
import { serveShard } from './shardWorker';
import { transportLog, watchTransportNotes } from './transportLog';
import { watchCarrier } from './wispWebTransport';

declare const self: DedicatedWorkerGlobalScope;

function construct(descriptor: TransportModule): Promise<ProxyTransport> {
	let moduleUrl: string;
	try {
		moduleUrl = new URL(descriptor.module, location.href).href;
	} catch (error) {
		return Promise.reject(error);
	}
	return constructTransport(
		resolveHttp3(
			{
				...descriptor,
				module: moduleUrl,
			},
			location.href,
		),
		// stomp-h3 runs in a worker of its own, started from this script
		location.href,
	);
}

/** epoxy's DNS-over-HTTPS endpoint for ECH configs (`ech_dns`), when the descriptor names one */
function resolverOf(descriptor: TransportModule): string | undefined {
	const options = descriptor.options?.[0] as { ech_dns?: unknown } | undefined;
	return typeof options?.ech_dns === 'string' ? options.ech_dns : undefined;
}

// the transport worker starts itself again for stomp-h3 (http3/h3Thread.ts)
// and for each shard of its transport (ShardedTransport.ts), and the host
// page starts it as the carrier host (carrierHost.ts), a SharedWorker
if (self.name === H3_WORKER_NAME) serveH3(self);
else if (self.name.startsWith(`${SHARD_WORKER_NAME} `)) serveShard(self);
else if (self.name === CARRIER_HOST_NAME)
	serveCarriers(self as unknown as SharedWorkerGlobalScope);
else transportWorker();

const ignore = () => {};

/** Best-effort teardown of a replaced transport's WASM/worker resources. */
function disposeTransport(previous: ProxyTransport | undefined): void {
	if (!previous) return;
	const closable = previous as ProxyTransport & {
		close?: () => void | Promise<void>;
		dispose?: () => void | Promise<void>;
		terminate?: () => void | Promise<void>;
		free?: () => void;
	};
	try {
		const res =
			typeof closable.dispose === 'function'
				? closable.dispose()
				: typeof closable.close === 'function'
					? closable.close()
					: typeof closable.terminate === 'function'
						? closable.terminate()
						: typeof closable.free === 'function'
							? closable.free()
							: undefined;
		if (res && typeof (res as Promise<void>).catch === 'function')
			(res as Promise<void>).catch(ignore);
	} catch {
		// Ignore teardown errors when replacing a transport.
	}
}

function transportWorker() {
	let transport: ProxyTransport | undefined;
	const decorateCleanups = new Set<() => void>();
	/** settles once the first transport exists; serve() waits for it */
	let first!: () => void;
	const ready = new Promise<void>((resolve) => (first = resolve));

	const rpc = new RpcHelper<WorkerBound, WorkerToController>(
		{
			debugTransport: async (on) => {
				transportLog.on = on;
			},
			init: async (descriptor) => {
				const previous = transport;
				transport = await instantiateWithOomRecovery(
					() => construct(descriptor),
					{
						label: 'transport:init',
						onOom: () => {
							if (previous) {
								disposeTransport(previous);
								if (transport === previous) transport = undefined;
							}
						},
					},
				);
				if (previous && previous !== transport) disposeTransport(previous);
				warmTransport(transport, resolverOf(descriptor));
				first();
			},
			setTransport: async (descriptor) => {
				const previous = transport;
				transport = await instantiateWithOomRecovery(
					() => construct(descriptor),
					{
						label: 'transport:setTransport',
						onOom: () => {
							if (previous) {
								disposeTransport(previous);
								if (transport === previous) transport = undefined;
							}
						},
					},
				);
				if (previous && previous !== transport) disposeTransport(previous);
				warmTransport(transport, resolverOf(descriptor));
			},
			serve: async (port) => {
				await ready;
				serveTransport(
					port,
					() => transport!,
					async (url, headers) =>
						rpc.call('decorate', { url: url.href, headers }),
					async (url, origin) => rpc.call('admit', { url: url.href, origin }),
				);
			},
			serveDecorated: async ({ port, decorate }) => {
				// the handshake headers are asked of whoever sent the port (a
				// slot's controller)
				const asked = new RpcHelper<Record<never, never>, WorkerToController>(
					{},
					TRANSPORT_WORKER_RPC,
					(data, transfer) => decorate.postMessage(data, transfer),
				);
				let closed = false;
				const onDecorateMessage = (event: MessageEvent) =>
					asked.receive(event.data);
				const onPortMessage = (event: MessageEvent) => {
					if (
						typeof event.data === 'object' &&
						event.data !== null &&
						TRANSPORT_GONE in event.data
					) {
						cleanup();
					}
				};
				const cleanup = () => {
					if (closed) return;
					closed = true;
					decorateCleanups.delete(cleanup);
					decorate.removeEventListener('message', onDecorateMessage);
					decorate.removeEventListener('close', cleanup);
					port.removeEventListener('close', cleanup);
					port.removeEventListener('message', onPortMessage);
					try {
						asked.abort('Decorate port closed');
					} catch {
						// already aborted
					}
					try {
						decorate.close();
					} catch {
						// already closed
					}
				};
				decorateCleanups.add(cleanup);
				decorate.addEventListener('message', onDecorateMessage);
				decorate.addEventListener('close', cleanup);
				port.addEventListener('close', cleanup);
				port.addEventListener('message', onPortMessage);
				decorate.start();
				try {
					await ready;
				} catch (error) {
					cleanup();
					throw error;
				}
				if (closed) return;
				serveTransport(
					port,
					() => transport!,
					async (url, headers) =>
						asked.call('decorate', { url: url.href, headers }),
					async (url, origin) => asked.call('admit', { url: url.href, origin }),
				);
			},
			serveJar: async (port) => serveJar(port),
			jarChanged: async (domain) => jarChanged(domain),
			connectionLost: async () => connectionLost(transport),
			carrierHost: async (port) => useCarrierHost(port),
			goodbye: async () => {
				clearInterval(keepalive);
				unwatchCarrier();
				unwatchNotes();
				for (const cleanup of decorateCleanups) {
					try {
						cleanup();
					} catch {
						// ignore cleanup error during goodbye
					}
				}
				goodbyeAll();
				if (transport) {
					disposeTransport(transport);
					transport = undefined;
				}
			},
		},
		TRANSPORT_WORKER_RPC,
		(data, transfer) => self.postMessage(data, transfer),
	);

	self.addEventListener('message', (event) => rpc.receive(event.data));

	// the controller shows what the wisp connection rides
	const unwatchCarrier = watchCarrier((info) =>
		rpc.call('carrier', info).catch(ignore),
	);
	// and prints what the transport tells its console (this worker's is not the host's)
	const unwatchNotes = watchTransportNotes((note) =>
		rpc.call('transportNote', note).catch(ignore),
	);

	// the controller's clock for keeping the service worker running: a timer
	// here is not held back when the tab is hidden, the page's own is
	const keepalive = setInterval(() => {
		rpc.call('tick', undefined).catch(ignore);
	}, KEEPALIVE_MS);
}
