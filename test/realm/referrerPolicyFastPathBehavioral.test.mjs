import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-ref-policy-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						DEFAULT_REFERRER_POLICY,
						refererFor,
					} from './src/referrerPolicy.ts';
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

test('refererFor preserves exact semantics across all policies, credentials, and downgrades', async () => {
	const { mod, dir } = await loadModule();
	try {
		assert.equal(
			mod.DEFAULT_REFERRER_POLICY,
			'strict-origin-when-cross-origin',
		);

		const srcHttps = new URL('https://user:pass@app.example/path?a=1#frag');
		const srcHttp = new URL('http://app.example/path?a=1#frag');
		const dstSameHttps = new URL('https://app.example/api');
		const dstCrossHttps = new URL('https://cdn.other.example/x.js');
		const dstCrossHttp = new URL('http://plain.other.example/x.js');
		const fullStripped = 'https://app.example/path?a=1';

		assert.equal(mod.refererFor(srcHttps, dstSameHttps, 'no-referrer'), null);
		assert.equal(
			mod.refererFor(new URL('about:blank'), dstSameHttps, 'unsafe-url'),
			null,
		);
		assert.equal(
			mod.refererFor(
				new URL('data:text/html,hi'),
				dstSameHttps,
				'strict-origin-when-cross-origin',
			),
			null,
		);

		assert.equal(
			mod.refererFor(srcHttps, dstCrossHttp, 'unsafe-url'),
			fullStripped,
		);
		assert.equal(
			mod.refererFor(srcHttps, dstCrossHttp, 'origin'),
			'https://app.example/',
		);
		assert.equal(
			mod.refererFor(srcHttps, dstSameHttps, 'same-origin'),
			fullStripped,
		);
		assert.equal(mod.refererFor(srcHttps, dstCrossHttps, 'same-origin'), null);
		assert.equal(
			mod.refererFor(srcHttps, dstCrossHttps, 'strict-origin'),
			'https://app.example/',
		);
		assert.equal(mod.refererFor(srcHttps, dstCrossHttp, 'strict-origin'), null);
		assert.equal(
			mod.refererFor(srcHttps, dstCrossHttps, 'no-referrer-when-downgrade'),
			fullStripped,
		);
		assert.equal(
			mod.refererFor(srcHttps, dstCrossHttp, 'no-referrer-when-downgrade'),
			null,
		);
		assert.equal(
			mod.refererFor(srcHttps, dstSameHttps, 'origin-when-cross-origin'),
			fullStripped,
		);
		assert.equal(
			mod.refererFor(srcHttps, dstCrossHttp, 'origin-when-cross-origin'),
			'https://app.example/',
		);
		assert.equal(
			mod.refererFor(srcHttps, dstSameHttps, 'strict-origin-when-cross-origin'),
			fullStripped,
		);
		assert.equal(
			mod.refererFor(
				srcHttps,
				dstCrossHttps,
				'strict-origin-when-cross-origin',
			),
			'https://app.example/',
		);
		assert.equal(
			mod.refererFor(srcHttps, dstCrossHttp, 'strict-origin-when-cross-origin'),
			null,
		);
		assert.equal(
			mod.refererFor(srcHttp, dstCrossHttp, 'strict-origin-when-cross-origin'),
			'http://app.example/',
		);
		assert.equal(
			mod.refererFor(srcHttp, dstCrossHttps, 'strict-origin-when-cross-origin'),
			'http://app.example/',
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
