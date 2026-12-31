import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadServe() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-transport-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'serve.mjs');
	await esbuild.build({
		entryPoints: ['src/server/extensions/serve.ts'],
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

test('server extensions serve: extensionTransport forwards queue/ready, rejects extension sockets, and routes https extension requests', async () => {
	const { mod, cleanup } = await loadServe();
	try {
		const id = 'a'.repeat(32);
		const requeued = [];
		let innerConnects = 0;
		let innerRequests = 0;
		const inner = {
			ready: false,
			init: async () => {},
			requeue: (reqId, op) => requeued.push([reqId, op]),
			connect: () => {
				innerConnects++;
				return [() => {}, () => {}];
			},
			request: async () => {
				innerRequests++;
				return { status: 200, statusText: 'OK', headers: [], body: 'ok' };
			},
		};
		const registry = {
			ready: async () => {},
			get: (extId) =>
				extId === id
					? {
							record: {
								id,
								enabled: true,
								manifest: { background: { scripts: ['bg.js'] } },
							},
							theme: false,
						}
					: undefined,
			accessible: () => false,
		};

		const wrapped = mod.extensionTransport(inner, registry);
		assert.equal(wrapped.ready, false);
		wrapped.ready = true;
		assert.equal(inner.ready, true);
		assert.equal(wrapped.ready, true);

		wrapped.requeue('q1', 'raise');
		wrapped.requeue('q2', 'cancel');
		assert.deepEqual(requeued, [
			['q1', 'raise'],
			['q2', 'cancel'],
		]);

		// Extension WebSocket fails asynchronously with onerror + onclose(1006, '')
		const wsResult = await new Promise((resolve) => {
			let errMsg = '';
			wrapped.connect(
				new URL(`wss://${id}.invalid/ws`),
				[],
				[],
				() => {},
				() => {},
				(code, reason) => resolve({ errMsg, code, reason }),
				(msg) => {
					errMsg = msg;
				},
			);
		});
		assert.equal(wsResult.code, 1006);
		assert.equal(wsResult.reason, '');
		assert.equal(wsResult.errMsg.includes('no WebSocket server'), true);
		assert.equal(innerConnects, 0);

		// Cancelling the returned close handle suppresses onerror/onclose
		let fired = false;
		const [, closeExtWs] = wrapped.connect(
			new URL(`wss://${id}.invalid/ws`),
			[],
			[],
			() => {},
			() => {},
			() => {
				fired = true;
			},
			() => {
				fired = true;
			},
		);
		closeExtWs();
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(fired, false);

		// Non-extension WebSocket delegates to inner
		wrapped.connect(
			new URL('wss://example.com/ws'),
			[],
			[],
			() => {},
			() => {},
			() => {},
			() => {},
		);
		assert.equal(innerConnects, 1);

		// https:// extension request is answered locally without hitting inner.request
		const bgRes = await wrapped.request(
			new URL(`https://${id}.invalid/_generated_background_page.html`),
			'GET',
			null,
			[['sec-fetch-site', 'same-origin']],
		);
		assert.equal(bgRes.status, 200);
		assert.equal(String(bgRes.body).includes('/bg.js'), true);
		assert.equal(innerRequests, 0);

		// Non-https extension request rejects
		await assert.rejects(
			() =>
				wrapped.request(
					new URL(`http://${id}.invalid/_generated_background_page.html`),
					'GET',
					null,
					[],
				),
			/https only/,
		);
		assert.equal(innerRequests, 0);
	} finally {
		cleanup();
	}
});
