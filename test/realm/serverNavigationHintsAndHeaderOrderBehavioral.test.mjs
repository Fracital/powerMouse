import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-nav-hdr-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						awaitNavigationHintPeek,
						peekNavigationHint,
						recordNavigationHint,
					} from './src/server/navigationHints.ts';
					export {
						CHROME_ACCEPT_ENCODING,
						chromePriority,
						queueUrgency,
					} from './src/server/headerOrder.ts';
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

test('navigationHints records, strips hash, peeks, and wakes awaiting callers', async () => {
	const { mod, dir } = await loadModules();
	try {
		const url = 'https://app.example/next';
		assert.equal(mod.peekNavigationHint(url), null);
		assert.equal(await mod.awaitNavigationHintPeek(url, 0), null);

		const hint = {
			origin: 'https://ref.example',
			activated: true,
			directory: '/stomp/id/',
			nested: false,
			own: true,
		};
		const waiter = mod.awaitNavigationHintPeek(`${url}#frag`, 500);
		mod.recordNavigationHint(`${url}#other`, hint);
		const woke = await waiter;
		assert.equal(woke.origin, 'https://ref.example');
		assert.equal(woke.activated, true);

		const peeked = mod.peekNavigationHint(url);
		assert.equal(peeked.origin, 'https://ref.example');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('headerOrder chromePriority and queueUrgency match documented RFC 9218 values', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.CHROME_ACCEPT_ENCODING, 'gzip, deflate, br, zstd');
		const shape = (destination, navigation = false) => ({
			navigation,
			destination,
			mode: 'cors',
			method: 'GET',
		});
		assert.equal(mod.chromePriority(shape('document', true)), 'u=0, i');
		assert.equal(mod.chromePriority(shape('style')), 'u=0');
		assert.equal(mod.chromePriority(shape('font')), 'u=0');
		assert.equal(mod.chromePriority(shape('script')), null);
		assert.equal(mod.chromePriority(shape('serviceworker')), null);
		assert.equal(mod.chromePriority(shape('image')), 'i');
		assert.equal(mod.chromePriority(shape('worker')), 'u=4, i');
		assert.equal(mod.chromePriority(shape('empty')), 'u=1, i');

		assert.equal(mod.queueUrgency(shape('document', true)), 0);
		assert.equal(mod.queueUrgency(shape('script')), 2);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
