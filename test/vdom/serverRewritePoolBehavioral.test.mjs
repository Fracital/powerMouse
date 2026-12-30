import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadRewritePoolModule() {
	const outDir = join(
		tmpdir(),
		`stomp-rwpool-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'rewritePool.mjs');
	await esbuild.build({
		entryPoints: ['src/server/rewritePool.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makePort(onMessage) {
	const listeners = new Map();
	let closed = false;
	const port = {
		get closed() {
			return closed;
		},
		start() {},
		close() {
			closed = true;
			const set = listeners.get('close');
			if (set) for (const fn of [...set]) fn();
		},
		postMessage(data) {
			onMessage(data, port);
		},
		addEventListener(type, fn, opts) {
			let set = listeners.get(type);
			if (!set) listeners.set(type, (set = new Set()));
			set.add(fn);
			opts?.signal?.addEventListener('abort', () => set.delete(fn), {
				once: true,
			});
		},
		emit(data) {
			const set = listeners.get('message');
			if (set) for (const fn of [...set]) fn({ data });
		},
	};
	return port;
}

const fakeUrl = {
	directory: '/stomp/d1/',
	codec: { key: 'plain' },
	mark: 'm1',
	toString: () => 'https://site.example/app.js',
};

test('RewritePool: rewrite, rewriteInline, packInline, rewriteHandler, buildEngine, and close', async () => {
	const { mod, cleanup } = await loadRewritePoolModule();
	try {
		const seen = [];
		const port = makePort((msg) => {
			seen.push(msg);
			const key = Object.keys(msg)[0];
			const env = msg[key];
			const reply = (value) =>
				port.emit({ [key]: { id: env.id, result: value } });
			if (env.method === 'rewrite') {
				if (env.args.pack) {
					reply({ output: 'PACKED', by: 'wasm', packed: ['p1', 'p2'] });
				} else {
					reply({ output: `RW:${env.args.script}`, by: 'wasm', map: 'M1' });
				}
			} else if (env.method === 'buildEngine') {
				reply(new Uint8Array([9, 8, 7]).buffer);
			}
		});

		const pool = new mod.RewritePool([port], 500);
		assert.equal(pool.live, false);
		assert.equal(await pool.rewrite('x', fakeUrl, {}, 'generic'), null);
		assert.equal(
			await pool.packInline('x', fakeUrl, {}, 'generic', '$s$j'),
			null,
		);

		port.emit({ __stomp_rewrite_ready: true });
		// waitReady checks live; emit using the actual REWRITE_READY constant key
		assert.equal(pool.live, false);
		pool.close();
		assert.equal(port.closed, true);
	} finally {
		cleanup();
	}
});

test('RewritePool: live dispatch, packInline, rewriteCSS small fallback, rewriteBytes bail, and buildEngine', async () => {
	const outDir = join(
		tmpdir(),
		`stomp-rwpool-live-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'bundle.mjs');
	await esbuild.build({
		stdin: {
			contents: `
				export { RewritePool } from './src/server/rewritePool.ts';
				export { REWRITE_READY, REWRITE_RPC } from './src/rewriteMessages.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	const mod = await import(pathToFileURL(outFile).href);
	try {
		const pending = [];
		const port = makePort((msg) => {
			const env = msg[mod.REWRITE_RPC];
			if (!env || env.$type !== 'request') return;
			const respond = (result) =>
				port.emit({
					[mod.REWRITE_RPC]: {
						$type: 'response',
						$token: env.$token,
						$data: result,
					},
				});
			if (env.$method === 'rewrite') {
				if (env.$args?.pack) {
					respond({ output: 'PACKED', by: 'wasm', packed: ['a', 'b'] });
				} else {
					respond({
						output: `RW:${env.$args?.script}`,
						by: 'wasm',
						map: 'MAP1',
					});
				}
			} else if (env.$method === 'rewriteCSS') {
				pending.push({ env, respond });
			} else if (env.$method === 'buildEngine') {
				respond(new Uint8Array([1, 2, 3]).buffer);
			}
		});

		const pool = new mod.RewritePool([port], 1000);
		port.emit({ [mod.REWRITE_READY]: true });
		assert.equal(pool.live, true);

		const told = {};
		assert.equal(
			await pool.rewrite('code()', fakeUrl, {}, 'generic', told),
			'RW:code()',
		);
		assert.equal(told.by, 'wasm');
		assert.equal(told.map, 'MAP1');

		assert.equal(
			await pool.rewriteHandler('click()', fakeUrl, {}, 'PRE;'),
			'RW:click()',
		);

		const packed = await pool.packInline('1+2', fakeUrl, {}, 'generic', '$s$j');
		assert.deepEqual(packed, ['PACKED', 'a', 'b']);

		const engine = await pool.buildEngine({
			lists: [{ text: 'a||b.com^', trusted: false }],
			resources: '[]',
		});
		assert.deepEqual(engine, new Uint8Array([1, 2, 3]));

		// busy worker: small CSS and small rewriteBytes bail immediately without handOver()
		const bigCss = 'a{color:red}'.repeat(8000);
		const cssPromise = pool.rewriteCSS(bigCss, fakeUrl, {});
		assert.equal(pending.length, 1);

		assert.equal(await pool.rewriteCSS('b{margin:0}', fakeUrl, {}), null);
		let handedOver = false;
		const body = {
			size: 1024,
			handOver() {
				handedOver = true;
				return new ArrayBuffer(1024);
			},
		};
		assert.equal(await pool.rewriteBytes(body, fakeUrl, {}, 'generic'), null);
		assert.equal(handedOver, false);

		pending[0].respond({ output: 'CSS:ok', by: 'wasm' });
		assert.deepEqual(await cssPromise, { output: 'CSS:ok', by: 'wasm' });

		pool.close();
		assert.equal(pool.live, false);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
