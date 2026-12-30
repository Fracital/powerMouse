import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadStreams() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-stream-cancel-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualReadableStream.from handles cancel while async iterator.next is pending', async () => {
	const { mod, cleanup } = await loadStreams();
	try {
		let resolveNext;
		let nextStarted;
		const started = new Promise((r) => {
			nextStarted = r;
		});
		const asyncIter = {
			[Symbol.asyncIterator]() {
				return {
					next() {
						nextStarted();
						return new Promise((resolve) => {
							resolveNext = resolve;
						});
					},
					return() {
						return Promise.resolve({ done: true, value: undefined });
					},
				};
			},
		};
		const stream = mod.VirtualReadableStream.from(asyncIter);
		const reader = stream.getReader();
		const readPromise = reader.read();
		await started;
		await reader.cancel('done');
		resolveNext({ done: false, value: 42 });
		const result = await readPromise;
		assert.equal(result.done, true);
	} finally {
		await cleanup();
	}
});
