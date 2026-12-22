import dns from 'node:dns';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { WebSocketServer } from 'ws';
import {
	attachRemoteWorkerServer,
	initVdomCoreWasm,
} from '../dist/remote-worker-server.mjs';

const hairpinIps = new Set(
	String(process.env.STOMP_REMOTE_HAIRPIN_IP || '')
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean),
);
if (hairpinIps.size > 0) {
	const origLookup = dns.lookup.bind(dns);
	dns.lookup = function patchedLookup(hostname, options, callback) {
		const cb = typeof options === 'function' ? options : callback;
		const opts = typeof options === 'function' ? {} : options;
		return origLookup(hostname, opts, (err, address, family) => {
			if (!err) {
				if (typeof address === 'string' && hairpinIps.has(address)) {
					return cb(null, '127.0.0.1', 4);
				}
				if (Array.isArray(address)) {
					const mapped = address.map((entry) =>
						entry && typeof entry === 'object' && hairpinIps.has(entry.address)
							? { ...entry, address: '127.0.0.1', family: 4 }
							: entry,
					);
					return cb(null, mapped);
				}
			}
			return cb(err, address, family);
		});
	};
}

try {
	const coreWasmBytes = readFileSync(
		new URL('../dist/vdomCore.wasm', import.meta.url),
	);
	const coreModule = new WebAssembly.Module(coreWasmBytes);
	initVdomCoreWasm(coreModule);
} catch (err) {
	console.warn(
		'[remote-worker] vdomCore.wasm LZ4 init skipped:',
		err instanceof Error ? err.message : String(err),
	);
}

process.on('uncaughtException', (err) => {
	console.error('[remote-worker] uncaughtException:', err);
});
process.on('unhandledRejection', (err) => {
	console.error('[remote-worker] unhandledRejection:', err);
});

const port = Number(
	process.env.PORT || process.env.STOMP_REMOTE_WORKER_PORT || 8091,
);
const host = process.env.HOST || '127.0.0.1';
const maxConnections = Number(process.env.STOMP_RW_MAX_CONNECTIONS || 48);
const softRssMb = Number(process.env.STOMP_RW_SOFT_RSS_MB || 1536);
const hardRssMb = Number(process.env.STOMP_RW_HARD_RSS_MB || 2048);
const loopLagLimitMs = Number(process.env.STOMP_RW_LOOP_LAG_MS || 4000);

const elDelay = monitorEventLoopDelay({ resolution: 20 });
elDelay.enable();

const server = createServer((req, res) => {
	const url = req.url || '/';
	if (url === '/health' || url === '/_rw/health') {
		const mem = process.memoryUsage();
		const rssMb = Math.round(mem.rss / (1024 * 1024));
		const heapUsedMb = Math.round(mem.heapUsed / (1024 * 1024));
		const eventLoopLagMs = Math.round(elDelay.percentile(99) / 1e6);
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(
			JSON.stringify({
				ok: true,
				sessions: store.size,
				activeConnections: wss.clients.size,
				rssMb,
				heapUsedMb,
				eventLoopLagMs,
				uptimeSec: Math.round(process.uptime()),
			}),
		);
		return;
	}
	res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
	res.end('not found');
});

const wss = new WebSocketServer({ noServer: true });
const store = attachRemoteWorkerServer(wss, { maxConnections });

let consecutiveLagHits = 0;
const watchdogTimer = setInterval(() => {
	const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
	const lagMs = Math.round(elDelay.max / 1e6);
	elDelay.reset();
	if (rssMb >= softRssMb) {
		const closedSockets =
			typeof store.closeIdleSockets === 'function'
				? store.closeIdleSockets(30_000)
				: 0;
		const evicted =
			typeof store.evictIdle === 'function' ? store.evictIdle(120_000) : 0;
		if (typeof globalThis.gc === 'function') {
			globalThis.gc();
		}
		if (closedSockets > 0 || evicted > 0) {
			console.warn(
				`[remote-worker-watchdog] soft RSS ${rssMb}MB >= ${softRssMb}MB; closed ${closedSockets} idle socket(s), evicted ${evicted} idle session(s)`,
			);
		}
	}
	if (rssMb >= hardRssMb) {
		console.error(
			`[remote-worker-watchdog] hard RSS ${rssMb}MB >= ${hardRssMb}MB; exiting for systemd restart`,
		);
		process.exit(1);
	}
	if (lagMs >= loopLagLimitMs) {
		consecutiveLagHits += 1;
		console.warn(
			`[remote-worker-watchdog] event loop lag ${lagMs}ms (${consecutiveLagHits}/3)`,
		);
		if (consecutiveLagHits >= 3) {
			console.error(
				`[remote-worker-watchdog] sustained event loop stall; exiting for systemd restart`,
			);
			process.exit(1);
		}
	} else {
		consecutiveLagHits = 0;
	}
}, 5_000);
watchdogTimer.unref();

server.on('upgrade', (req, socket, head) => {
	const url = req.url || '';
	if (url.startsWith('/_rw')) {
		if (wss.clients.size >= maxConnections) {
			socket.write(
				'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nConnection: close\r\n\r\n',
			);
			socket.destroy();
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			wss.emit('connection', ws, req);
		});
		return;
	}
	socket.destroy();
});

server.listen(port, host, () => {
	const addr = server.address();
	const actualPort = typeof addr === 'object' && addr ? addr.port : port;
	console.log(
		`stomp remote worker listening on http://${host}:${actualPort}/_rw`,
	);
});
