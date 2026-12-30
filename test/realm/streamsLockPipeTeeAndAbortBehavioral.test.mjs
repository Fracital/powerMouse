import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadSc() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w366-beh-'));
	const out = path.join(dir, 'sc.mjs');
	await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const sc = await import(pathToFileURL(out).href);
	return {
		sc,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualReadableStream lock guard, tee independence, and pipeThrough', async () => {
	const { sc, cleanup } = await loadSc();
	try {
		const rs = new sc.VirtualReadableStream({
			start(c) {
				c.enqueue(1);
				c.enqueue(2);
				c.enqueue(3);
				c.close();
			},
		});

		const [b1, b2] = rs.tee();
		assert.equal(rs.locked, true);
		assert.throws(() => rs.getReader(), TypeError);

		const readAll = async (stream) => {
			const r = stream.getReader();
			const out = [];
			while (true) {
				const { value, done } = await r.read();
				if (done) break;
				out.push(value);
			}
			return out;
		};

		const doubled = b1.pipeThrough(
			new sc.VirtualTransformStream({
				transform(chunk, controller) {
					controller.enqueue(chunk * 2);
				},
			}),
		);

		const [d, raw] = await Promise.all([readAll(doubled), readAll(b2)]);
		assert.deepEqual(d, [2, 4, 6]);
		assert.deepEqual(raw, [1, 2, 3]);
	} finally {
		await cleanup();
	}
});

test('VirtualWritableStream lock guard, write/close, and abort', async () => {
	const { sc, cleanup } = await loadSc();
	try {
		const seen = [];
		const ws = new sc.VirtualWritableStream({
			write(chunk) {
				seen.push(chunk);
			},
		});
		const w = ws.getWriter();
		assert.equal(ws.locked, true);
		assert.throws(() => ws.getWriter(), TypeError);
		await w.write('a');
		await w.write('b');
		await w.close();
		assert.deepEqual(seen, ['a', 'b']);

		const aborted = new sc.VirtualWritableStream({});
		await aborted.abort(new Error('stop'));
		await assert.rejects(() => aborted.getWriter().write('x'), /stop/);
	} finally {
		await cleanup();
	}
});
