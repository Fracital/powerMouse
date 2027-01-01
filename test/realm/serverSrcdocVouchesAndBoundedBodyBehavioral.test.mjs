import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-srcdoc-bounded-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						vouch,
						claim,
						bindCalled,
						boundClient,
					} from './src/server/srcdocVouches.ts';
					export { HOLD_MAX, boundedBody } from './src/transport/boundedBody.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

function makeStream(chunks) {
	let idx = 0;
	let cancelled = false;
	const stream = new ReadableStream({
		pull(controller) {
			if (idx >= chunks.length) {
				controller.close();
				return;
			}
			controller.enqueue(chunks[idx++]);
		},
		cancel() {
			cancelled = true;
		},
	});
	return { stream, wasCancelled: () => cancelled };
}

test('srcdocVouches pairs vouch-before-claim, claim-before-vouch, empty claim, and bindCalled', async () => {
	const { mod, dir } = await loadModules();
	try {
		// Vouch before claim.
		mod.vouch('tok-1', {
			origin: 'https://parent.example',
			top: 'https://top.example',
		});
		mod.claim('tok-1', 'c-1');
		const b1 = await mod.boundClient('c-1', false);
		assert.equal(b1?.client.origin, 'https://parent.example');
		assert.equal(b1?.top, 'https://top.example');
		assert.equal(b1?.url, undefined);

		// Claim before vouch wakes a waiting boundClient.
		mod.claim('tok-2', 'c-2');
		const waitPromise = mod.boundClient('c-2', true);
		queueMicrotask(() => {
			mod.vouch('tok-2', { origin: 'https://late.example', top: null });
		});
		const b2 = await waitPromise;
		assert.equal(b2?.client.origin, 'https://late.example');
		assert.equal(b2?.top, null);

		// Empty claim marks client unbound immediately.
		mod.claim('', 'c-empty');
		const bEmpty = await mod.boundClient('c-empty', true);
		assert.equal(bEmpty, null);

		// bindCalled sets first-party origin and preserves full URL.
		mod.bindCalled('c-call', 'https://dial.example', 'https://dial.example/p');
		const bCall = await mod.boundClient('c-call', false);
		assert.equal(bCall?.client.origin, 'https://dial.example');
		assert.equal(bCall?.top, null);
		assert.equal(bCall?.url, 'https://dial.example/p');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('boundedBody skips h2/h3/short bodies, preserves chunks, and resets past HOLD_MAX', async () => {
	const { mod, dir } = await loadModules();
	try {
		const { stream: s1 } = makeStream([new Uint8Array([1, 2])]);
		const { stream: other } = makeStream([new Uint8Array([3])]);
		// Different stream object is passed through unchanged.
		assert.equal(
			mod.boundedBody(
				{ body: s1, headers: [], httpVersion: 'HTTP/1.1' },
				other,
			),
			other,
		);
		// h2, h3, missing httpVersion, and content-length <= HOLD_MAX pass through.
		assert.equal(
			mod.boundedBody({ body: s1, headers: [], httpVersion: 'HTTP/2' }, s1),
			s1,
		);
		assert.equal(
			mod.boundedBody({ body: s1, headers: [], httpVersion: 'HTTP/3' }, s1),
			s1,
		);
		assert.equal(mod.boundedBody({ body: s1, headers: [] }, s1), s1);
		assert.equal(
			mod.boundedBody(
				{
					body: s1,
					headers: [['Content-Length', String(mod.HOLD_MAX)]],
					httpVersion: 'HTTP/1.1',
				},
				s1,
			),
			s1,
		);

		// Chunked HTTP/1.1 body is wrapped and preserves order + bytes.
		const a = new Uint8Array([10, 20]);
		const b = new Uint8Array([30, 40, 50]);
		const { stream: s2 } = makeStream([a, b]);
		const wrapped = mod.boundedBody(
			{ body: s2, headers: [], httpVersion: 'HTTP/1.1' },
			s2,
		);
		assert.notEqual(wrapped, s2);
		const reader = wrapped.getReader();
		const r1 = await reader.read();
		const r2 = await reader.read();
		const r3 = await reader.read();
		assert.deepEqual([...r1.value], [10, 20]);
		assert.deepEqual([...r2.value], [30, 40, 50]);
		assert.equal(r3.done, true);

		// Exceeding HOLD_MAX cancels the source stream and errors the wrapped stream.
		const big = new Uint8Array(mod.HOLD_MAX);
		const { stream: sBig, wasCancelled } = makeStream([big]);
		const wrappedBig = mod.boundedBody(
			{
				body: sBig,
				headers: [['content-length', String(mod.HOLD_MAX + 1)]],
				httpVersion: 'HTTP/1.1',
			},
			sBig,
		);
		await assert.rejects(
			() => wrappedBig.getReader().read(),
			(err) =>
				err instanceof TypeError && err.message.includes('network error'),
		);
		assert.equal(wasCancelled(), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
