import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadDecodeBase64() {
	const entry = path.join(ROOT, 'src/base64.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { decodeBase64 } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('WorkerDomBridge and vdomWorker reuse decodeBase64 with whitespace guard and validation', async () => {
	const bridgeSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/WorkerDomBridge.ts'),
		'utf8',
	);
	const workerSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/vdomWorker.ts'),
		'utf8',
	);
	assert.equal(bridgeSrc.includes('bytes: decodeBase64(clean)'), true);
	assert.equal(workerSrc.includes('bytes: decodeBase64(clean)'), true);
	assert.equal(bridgeSrc.includes('/\\s/.test(payload)'), true);
	assert.equal(workerSrc.includes('/\\s/.test(payload)'), true);

	const { decodeBase64 } = await loadDecodeBase64();
	const decodeDataUrlB64 = (payload) => {
		const clean = /\s/.test(payload) ? payload.replace(/\s+/g, '') : payload;
		if (clean.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
			return null;
		}
		return decodeBase64(clean);
	};

	assert.deepEqual(
		decodeDataUrlB64('SGVsbG8='),
		new TextEncoder().encode('Hello'),
	);
	assert.deepEqual(
		decodeDataUrlB64('SGVs\n bG\t8='),
		new TextEncoder().encode('Hello'),
	);
	assert.deepEqual(decodeDataUrlB64(''), new Uint8Array(0));
	assert.equal(decodeDataUrlB64('abcde'), null);
	assert.equal(decodeDataUrlB64('***='), null);
});
