import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWp() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w359-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const wp = await import(pathToFileURL(out).href);
	return {
		wp,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('virtualStructuredClone handles cycles, built-ins, typed arrays, and __proto__', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		const buf = new Uint8Array([1, 2, 3, 4]);
		const src = {
			date: new Date(123456),
			re: /abc/gi,
			map: new Map([['k', { v: 1 }]]),
			set: new Set([10, 20]),
			arr: buf,
		};
		Object.defineProperty(src, '__proto__', {
			value: { safe: true },
			enumerable: true,
			configurable: true,
			writable: true,
		});
		src.self = src;

		const copy = wp.virtualStructuredClone(src);
		assert.notEqual(copy, src);
		assert.equal(copy.self, copy);
		assert.equal(copy.date.getTime(), 123456);
		assert.notEqual(copy.date, src.date);
		assert.equal(copy.re.source, 'abc');
		assert.equal(copy.re.flags, 'gi');
		assert.equal(copy.map.get('k').v, 1);
		assert.notEqual(copy.map.get('k'), src.map.get('k'));
		assert.deepEqual(Array.from(copy.set), [10, 20]);

		buf[0] = 99;
		assert.equal(copy.arr[0], 1);

		const protoDesc = Object.getOwnPropertyDescriptor(copy, '__proto__');
		assert.deepEqual(protoDesc?.value, { safe: true });
	} finally {
		await cleanup();
	}
});

test('virtualStructuredClone rejects functions and symbols with DataCloneError', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		assert.throws(
			() => wp.virtualStructuredClone(() => 1),
			(err) => err.name === 'DataCloneError',
		);
		assert.throws(
			() => wp.virtualStructuredClone(Symbol('x')),
			(err) => err.name === 'DataCloneError',
		);
	} finally {
		await cleanup();
	}
});
