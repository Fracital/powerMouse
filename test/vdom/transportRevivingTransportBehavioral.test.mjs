import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadRevivingTransport() {
	const outDir = join(
		tmpdir(),
		`stomp-reviving-transport-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'RevivingTransport.mjs');
	await esbuild.build({
		entryPoints: ['src/transport/RevivingTransport.ts'],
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

function makeFakeTransport(requestImpl, initImpl = async () => {}) {
	return {
		ready: true,
		init: initImpl,
		connect: () => [() => {}, () => {}],
		request: requestImpl,
	};
}

test('RevivingTransport wispGone matches dead-carrier errors and rejects unrelated ones', async () => {
	const { mod, cleanup } = await loadRevivingTransport();
	try {
		const { wispGone } = mod;
		assert.equal(wispGone(new Error('MuxTaskEnded')), true);
		assert.equal(wispGone(new Error('Multiplexor task ended')), true);
		assert.equal(wispGone(new Error('WsImplSocketClosed')), true);
		assert.equal(wispGone(new Error('MuxMessageFailedToSend')), true);
		assert.equal(wispGone(new Error('MuxMessageFailedToRecv')), true);
		assert.equal(wispGone('WebTransportCarrierLost'), true);

		assert.equal(wispGone(new Error('Error(Connect, refused)')), false);
		assert.equal(wispGone(new TypeError('Failed to fetch')), false);
		assert.equal(wispGone('timeout'), false);
		assert.equal(wispGone(''), false);
	} finally {
		cleanup();
	}
});

test('RevivingTransport does not retry POST with ReadableStream body on Error(Connect, ...)', async () => {
	const { mod, cleanup } = await loadRevivingTransport();
	try {
		const RevivingTransport = mod.default;
		let calls = 0;
		const transport = new RevivingTransport(() =>
			makeFakeTransport(async () => {
				calls++;
				throw new Error('Error(Connect, connection refused)');
			}),
		);
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2, 3]));
				controller.close();
			},
		});
		await assert.rejects(
			() =>
				transport.request(
					new URL('https://example.com/upload'),
					'POST',
					stream,
					{},
					undefined,
				),
			/Error\(Connect, connection refused\)/,
		);
		assert.equal(calls, 1);
	} finally {
		cleanup();
	}
});

test('RevivingTransport revive(0) supersedes hanging GET, replays on gen 1, and cancels late gen 0 body', async () => {
	const { mod, cleanup } = await loadRevivingTransport();
	try {
		const RevivingTransport = mod.default;
		let gen = 0;
		let resolveGen0;
		let gen0Cancelled = false;
		let gen0Calls = 0;
		let gen1Calls = 0;

		const transport = new RevivingTransport(() => {
			const myGen = gen++;
			return makeFakeTransport(async () => {
				if (myGen === 0) {
					gen0Calls++;
					return new Promise((resolve) => {
						resolveGen0 = resolve;
					});
				}
				gen1Calls++;
				return {
					status: 200,
					statusText: 'OK',
					headers: {},
					body: 'from-gen-1',
				};
			});
		});

		const pending = transport.request(
			new URL('https://example.com/data'),
			'GET',
			null,
			{},
			undefined,
		);

		assert.equal(gen0Calls, 1);
		const revived = await transport.revive(0);
		assert.equal(revived, true);

		const response = await pending;
		assert.equal(response.body, 'from-gen-1');
		assert.equal(gen1Calls, 1);

		// Late response from generation 0 must have its ReadableStream body cancelled
		const lateBody = new ReadableStream({
			cancel() {
				gen0Cancelled = true;
			},
		});
		resolveGen0({
			status: 200,
			statusText: 'OK',
			headers: {},
			body: lateBody,
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(gen0Cancelled, true);
	} finally {
		cleanup();
	}
});

test('RevivingTransport revive(0) keeps generation when init fails and succeeds on retry', async () => {
	const { mod, cleanup } = await loadRevivingTransport();
	try {
		const RevivingTransport = mod.default;
		let attempts = 0;
		const transport = new RevivingTransport(() => {
			const current = attempts++;
			return makeFakeTransport(
				async () => ({
					status: 200,
					statusText: 'OK',
					headers: {},
					body: `gen-${current}`,
				}),
				async () => {
					if (current === 1) throw new Error('init boom');
				},
			);
		});

		assert.equal(await transport.revive(0), false);
		assert.equal(await transport.revive(0), true);
		// Already superseded past generation 0
		assert.equal(await transport.revive(0), true);
		assert.equal(attempts, 3);
	} finally {
		cleanup();
	}
});
