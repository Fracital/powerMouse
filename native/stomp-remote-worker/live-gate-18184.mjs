import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
	decodeWireFrame,
	encodeWireFrame,
	WIRE_OP,
} from '/home/dev/src/powerMouse/dist/vdom.mjs';

const repo = '/home/dev/src/powerMouse';
const bin = resolve(repo, 'native/stomp-remote-worker/stomp-remote-worker');
const nativeDir =
	process.env.STOMP_RW_NATIVE_DIR ||
	resolve(repo, 'native/stomp-remote-worker');
const distDir = process.env.STOMP_RW_DIST_DIR || resolve(repo, 'dist');
const port = Number(process.env.GATE_PORT || 18345);
const targetUrl = process.argv[2] || 'https://example.com/';
const waitMs = Number(process.env.GATE_WAIT_MS || 20000);

const OP_NAMES = Object.fromEntries(
	Object.entries(WIRE_OP).map(([k, v]) => [v, k]),
);

for (const f of [
	resolve(nativeDir, 'rw_bootstrap.js'),
	resolve(nativeDir, 'rw_polyfills.js'),
	resolve(distDir, 'vdomWorker.js'),
	bin,
]) {
	const st = statSync(f);
	console.log(`[bundle] ${f} size=${st.size} mtime=${st.mtime.toISOString()}`);
}

const env = { ...process.env };
delete env.STOMP_RW_ENGINE;
env.HOST = '127.0.0.1';
env.PORT = String(port);
env.STOMP_RW_NATIVE_DIR = nativeDir;
env.STOMP_RW_DIST_DIR = distDir;

const child = spawn(bin, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const serverLogs = [];
let warmDoneResolve;
const warmDone = new Promise((r) => {
	warmDoneResolve = r;
});
child.stdout.on('data', (chunk) => {
	const s = chunk.toString('utf8');
	serverLogs.push(s);
	process.stdout.write(`[rw:out] ${s}`);
});
child.stderr.on('data', (chunk) => {
	const s = chunk.toString('utf8');
	serverLogs.push(s);
	process.stdout.write(`[rw:err] ${s}`);
	if (/module cache warm: \d+\/\d+ bundles/.test(s)) warmDoneResolve();
});

async function waitForHealth(timeoutMs = 10000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/health`);
			if (res.ok) {
				const j = await res.json();
				console.log(`[health] ${JSON.stringify(j)}`);
				return j;
			}
		} catch {
			// not ready yet
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error(`timeout waiting for /health on port ${port}`);
}

let ws;
const counts = {
	rxCount: 0,
	byOp: {},
	byCustomKind: {},
	sawUrlChange: false,
	loadStateFalse: 0,
	paintFramesAfterUrlChange: 0,
	errors: [],
};

try {
	await waitForHealth();
	console.log('[gate] waiting for module cache warm (up to 120s)...');
	await Promise.race([
		warmDone,
		new Promise((_, rej) =>
			setTimeout(() => rej(new Error('warm timeout')), 120000),
		),
	]);
	const wsUrl = `ws://127.0.0.1:${port}/_rw?session=live-gate-${port}`;
	ws = new WebSocket(wsUrl);
	ws.binaryType = 'arraybuffer';

	await new Promise((res, rej) => {
		const t = setTimeout(() => rej(new Error('WS open timeout')), 15000);
		ws.addEventListener('open', () => {
			clearTimeout(t);
			console.log(`[ws] open ${wsUrl}`);
			res();
		});
		ws.addEventListener('error', (ev) => {
			clearTimeout(t);
			rej(new Error(`WS error: ${ev?.message || ev}`));
		});
	});

	ws.addEventListener('message', (ev) => {
		counts.rxCount += 1;
		const buf = new Uint8Array(ev.data);
		let decoded = null;
		try {
			decoded = decodeWireFrame(buf);
		} catch (e) {
			console.log(
				`[rx #${counts.rxCount}] raw ${buf.byteLength}B hex=${Buffer.from(buf).toString('hex')} decodeErr=${e}`,
			);
			return;
		}
		const opName =
			OP_NAMES[decoded.opcode] || `0x${decoded.opcode.toString(16)}`;
		counts.byOp[opName] = (counts.byOp[opName] || 0) + 1;
		const p = decoded.payload;
		const kind = p && typeof p === 'object' ? p.kind || p.type : undefined;
		if (kind) {
			counts.byCustomKind[kind] = (counts.byCustomKind[kind] || 0) + 1;
		}
		if (kind === 'URL_CHANGE') {
			counts.sawUrlChange = true;
		}
		if (kind === 'LOAD_STATE' && p && p.loading === false) {
			counts.loadStateFalse += 1;
		}
		if (kind === 'PAINT_FRAME' && counts.sawUrlChange) {
			counts.paintFramesAfterUrlChange += 1;
		}
		if (decoded.opcode === WIRE_OP.ERROR || kind === 'ERROR') {
			counts.errors.push(p);
		}
		let preview = '';
		if (p && typeof p === 'object') {
			try {
				preview = JSON.stringify(p).slice(0, 260);
			} catch {
				preview = `[object keys=${Object.keys(p).join(',')}]`;
			}
		} else if (p instanceof Uint8Array) {
			preview = `Uint8Array(${p.byteLength})`;
		} else {
			preview = String(p).slice(0, 200);
		}
		console.log(
			`[rx #${counts.rxCount}] op=${opName} seq=${decoded.seq} bytes=${buf.byteLength} kind=${kind || '-'} payload=${preview}`,
		);
	});

	const initPayload = {
		tabId: 'gate-tab-1',
		url: targetUrl,
		width: 1280,
		height: 800,
		paintFrames: true,
		viewportWidth: 1280,
		viewportHeight: 800,
		hostEnv: {
			userAgent:
				'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
		},
	};
	const initBytes = encodeWireFrame(WIRE_OP.INIT, initPayload, 1);
	ws.send(initBytes);
	console.log(`[tx] INIT ${initBytes.byteLength}B url=${targetUrl}`);

	await new Promise((r) => setTimeout(r, 1500));

	const navPayload = {
		kind: 'REMOTE_NAVIGATE',
		tabId: 'gate-tab-1',
		url: targetUrl,
	};
	const navBytes = encodeWireFrame(WIRE_OP.CUSTOM, navPayload, 2);
	ws.send(navBytes);
	console.log(`[tx] REMOTE_NAVIGATE ${navBytes.byteLength}B url=${targetUrl}`);

	await new Promise((r) => setTimeout(r, waitMs));

	const pingBytes = encodeWireFrame(WIRE_OP.PING, { t: Date.now() }, 3);
	ws.send(pingBytes);
	console.log(`[tx] PING ${pingBytes.byteLength}B`);
	await new Promise((r) => setTimeout(r, 1500));
} finally {
	try {
		ws?.close();
	} catch {}
	child.kill('SIGTERM');
	await new Promise((r) => {
		const t = setTimeout(() => {
			child.kill('SIGKILL');
			r();
		}, 3000);
		child.once('exit', () => {
			clearTimeout(t);
			r();
		});
	});
}

const mutations =
	(counts.byOp.MUTATIONS || 0) + (counts.byCustomKind.MUTATIONS || 0);
const paintFrames = counts.byCustomKind.PAINT_FRAME || 0;
const failures = [];
if (mutations <= 0) failures.push('mutations === 0');
if (counts.loadStateFalse <= 0)
	failures.push('missing LOAD_STATE loading=false');
if (counts.paintFramesAfterUrlChange <= 0)
	failures.push('missing PAINT_FRAME after URL_CHANGE');
if (counts.errors.length > 0)
	failures.push(`errorCount=${counts.errors.length}`);

console.log('\n=== SUMMARY ===');
console.log(
	JSON.stringify(
		{
			pass: failures.length === 0,
			failures,
			rxCount: counts.rxCount,
			byOp: counts.byOp,
			byCustomKind: counts.byCustomKind,
			mutations,
			mutationsOp: counts.byOp.MUTATIONS || 0,
			mutationsCustom: counts.byCustomKind.MUTATIONS || 0,
			paintFrames,
			paintFramesAfterUrlChange: counts.paintFramesAfterUrlChange,
			loadStateFalse: counts.loadStateFalse,
			sawUrlChange: counts.sawUrlChange,
			errorCount: counts.errors.length,
			errors: counts.errors,
		},
		null,
		2,
	),
);
process.exit(failures.length === 0 ? 0 : 1);
