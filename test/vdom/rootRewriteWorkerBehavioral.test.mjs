import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadRewriteWorker() {
	const outDir = join(
		tmpdir(),
		`stomp-rewrite-worker-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outWorker = join(outDir, 'rewriteWorker.mjs');
	const outMsgs = join(outDir, 'messages.mjs');
	const outRwMsgs = join(outDir, 'rewriteMessages.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/rewriteWorker.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
			outfile: outWorker,
		}),
		esbuild.build({
			entryPoints: ['src/transport/messages.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outMsgs,
		}),
		esbuild.build({
			entryPoints: ['src/rewriteMessages.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outRwMsgs,
		}),
	]);
	const [msgs, rwMsgs] = await Promise.all([
		import(pathToFileURL(outMsgs).href),
		import(pathToFileURL(outRwMsgs).href),
	]);
	return {
		outWorker,
		msgs,
		rwMsgs,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('root rewriteWorker serves REWRITE_PORT handshake, rewriteCSS, and rewrite JS RPC', async () => {
	const { outWorker, msgs, rwMsgs, cleanup } = await loadRewriteWorker();
	const prevSelf = globalThis.self;
	const ch = new MessageChannel();
	try {
		const selfListeners = new Map();
		const selfPosted = [];
		globalThis.self = {
			addEventListener: (type, fn) => selfListeners.set(type, fn),
			postMessage: (data) => selfPosted.push(data),
		};

		await import(pathToFileURL(outWorker).href);
		const onSelfMessage = selfListeners.get('message');
		assert.equal(typeof onSelfMessage, 'function');

		// Hand over port via REWRITE_PORT and await REWRITE_READY
		const readyPromise = new Promise((resolve) => {
			ch.port1.addEventListener('message', (ev) => {
				if (ev.data?.[rwMsgs.REWRITE_READY]) resolve(ev.data);
			});
			ch.port1.start();
		});
		onSelfMessage({ data: { [msgs.REWRITE_PORT]: true }, ports: [ch.port2] });
		const ready = await readyPromise;
		assert.equal(ready[rwMsgs.REWRITE_READY], true);

		const callRpc = (method, args, token) =>
			new Promise((resolve, reject) => {
				const onMsg = (ev) => {
					const res = ev.data?.[rwMsgs.REWRITE_RPC];
					if (!res || res.$type !== 'response' || res.$token !== token) return;
					ch.port1.removeEventListener('message', onMsg);
					if (res.$error !== undefined) reject(new Error(res.$error));
					else resolve(res.$data);
				};
				ch.port1.addEventListener('message', onMsg);
				ch.port1.postMessage({
					[rwMsgs.REWRITE_RPC]: {
						$type: 'request',
						$token: token,
						$method: method,
						$args: args,
					},
				});
			});

		// rewriteCSS
		const cssAnswer = await callRpc(
			'rewriteCSS',
			{
				url: 'https://example.com/style.css',
				config: {
					codec: 'generic',
					directory: '/stomp/a/',
					scope: '/stomp/',
				},
				codecKey: 'k1',
				directory: '/stomp/a/',
				scopes: ['/stomp/'],
				css: 'body { color: red; }',
			},
			1,
		);
		assert.equal(typeof cssAnswer.output, 'string');
		assert.match(cssAnswer.output, /color:\s*red/);

		// rewrite JS (falls back cleanly when wasm module is not loaded)
		const jsAnswer = await callRpc(
			'rewrite',
			{
				url: 'https://example.com/app.js',
				config: {
					codec: 'generic',
					directory: '/stomp/a/',
					scope: '/stomp/',
				},
				codecKey: 'k1',
				directory: '/stomp/a/',
				scopes: ['/stomp/'],
				type: 'generic',
				script: 'const x = 1;',
			},
			2,
		);
		const jsText = typeof jsAnswer === 'string' ? jsAnswer : jsAnswer.output;
		assert.equal(typeof jsText, 'string');
		assert.ok(jsText.length > 0);
	} finally {
		ch.port1.close();
		ch.port2.close();
		if (prevSelf === undefined) delete globalThis.self;
		else globalThis.self = prevSelf;
		cleanup();
	}
});
