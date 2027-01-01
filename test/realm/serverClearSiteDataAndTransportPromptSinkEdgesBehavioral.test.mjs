import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-csd-prompt-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						clearSiteData,
						legacyFileSystemCleared,
						siteDataTypes,
					} from './src/server/clearSiteData.ts';
					export { promptSink } from './src/transport/promptSink.ts';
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

test('clearSiteData siteDataTypes parses quoted tokens and rejects unquoted or malformed items', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.deepEqual([...mod.siteDataTypes(null)], []);
		assert.deepEqual([...mod.siteDataTypes('')], []);
		assert.deepEqual(
			[...mod.siteDataTypes('cookies, "storage" , "a"b", "cache", "" , "*"')],
			['storage', 'cache', '', '*'],
		);

		let cookiesCleared = 0;
		const cookies = {
			async clearSite() {
				cookiesCleared++;
			},
		};
		await mod.clearSiteData(
			mod.siteDataTypes('"cookies"'),
			new URL('https://app.example/logout'),
			'',
			undefined,
			cookies,
			undefined,
			() => 'example',
		);
		assert.equal(cookiesCleared, 1);

		await mod.clearSiteData(
			mod.siteDataTypes('"*"'),
			new URL('https://app.example/logout'),
			'',
			undefined,
			cookies,
			undefined,
			() => 'example',
		);
		assert.equal(cookiesCleared, 2);

		mod.legacyFileSystemCleared(null);
		mod.legacyFileSystemCleared('unknown-id');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('promptSink copies views, runs Settled synchronously after ready, and latches failures', async () => {
	const { mod, dir } = await loadModules();
	try {
		const received = [];
		let failNext = false;
		const boom = new Error('sink dead');
		const inner = new WritableStream({
			write(chunk) {
				if (failNext) return Promise.reject(boom);
				received.push(new Uint8Array(chunk));
			},
		});
		const sink = mod.promptSink(inner);
		const writer = sink.getWriter();
		assert.equal(sink.locked, false);

		// Before ready is read, write() returns a standard Promise.
		const backing = new Uint8Array([10, 20, 30, 40]);
		const sub = backing.subarray(1, 3);
		const p = writer.write(sub);
		backing[1] = 99;
		assert.equal(p instanceof Promise, true);
		await p;
		assert.deepEqual([...received[0]], [20, 30]);

		// Reading ready switches write() to synchronous Settled thenable.
		let readySync = false;
		writer.ready.then(() => {
			readySync = true;
		});
		assert.equal(readySync, true);

		let writeSync = false;
		writer.write(new Uint8Array([7])).then(() => {
			writeSync = true;
		});
		assert.equal(writeSync, true);
		await new Promise((r) => queueMicrotask(r));
		assert.deepEqual([...received[1]], [7]);

		// Rejection latches onto subsequent ready and write calls.
		failNext = true;
		writer.write(new Uint8Array([8]));
		await new Promise((r) => setImmediate(r));
		let caught = null;
		writer.ready.then(undefined, (err) => {
			caught = err;
		});
		assert.equal(caught, boom);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
