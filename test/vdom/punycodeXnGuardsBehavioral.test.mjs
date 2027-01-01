import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadAttrs() {
	const result = await esbuild.build({
		entryPoints: ['src/direct/attrs.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

async function loadFn(filePath, fnName) {
	const src = fs.readFileSync(filePath, 'utf8');
	const marker = `function ${fnName}(`;
	const start = src.indexOf(marker);
	assert.ok(start !== -1, `missing ${fnName} in ${filePath}`);
	let depth = 0;
	let open = false;
	let end = start;
	for (let i = start; i < src.length; i++) {
		const ch = src[i];
		if (ch === '{') {
			depth++;
			open = true;
		} else if (ch === '}') {
			depth--;
			if (open && depth === 0) {
				end = i + 1;
				break;
			}
		}
	}
	const result = await esbuild.build({
		stdin: {
			contents: `export ${src.slice(start, end)}`,
			loader: 'ts',
			resolveDir: process.cwd(),
		},
		bundle: false,
		format: 'esm',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return (await import(url))[fnName];
}

const INVALID_PUNYCODE = [
	'https://xn--99999999/a',
	'https://xn--/a',
	'https://sub.xn--99999999.com/a',
];

test('httpOriginOf rejects invalid xn-- punycode labels via URL fallback', async () => {
	const { httpOriginOf } = await loadAttrs();
	for (const bad of INVALID_PUNYCODE) {
		assert.throws(() => httpOriginOf(bad), TypeError, bad);
	}
	assert.equal(httpOriginOf('https://example.com/a'), 'https://example.com');
	assert.equal(
		httpOriginOf('https://xn--bcher-kva.example/a'),
		'https://xn--bcher-kva.example',
	);
});

test('clientHints fastHttpOrigin rejects invalid xn-- punycode labels', async () => {
	const fastHttpOrigin = await loadFn(
		'src/server/clientHints.ts',
		'fastHttpOrigin',
	);
	for (const bad of INVALID_PUNYCODE) {
		assert.equal(fastHttpOrigin(bad, true), null, bad);
	}
	assert.equal(
		fastHttpOrigin('https://example.com/a', true),
		'https://example.com',
	);
	assert.equal(
		fastHttpOrigin('https://*.example.com/a', true),
		'https://*.example.com',
	);
});

test('ShardedTransport fastUrlHost rejects invalid xn-- punycode labels via URL fallback', async () => {
	const fastUrlHost = await loadFn(
		'src/transport/ShardedTransport.ts',
		'fastUrlHost',
	);
	for (const bad of INVALID_PUNYCODE) {
		assert.throws(() => fastUrlHost(bad), TypeError, bad);
	}
	assert.equal(fastUrlHost('https://example.com/a'), 'example.com');
	assert.equal(fastUrlHost('wss://example.com:8443/ws'), 'example.com:8443');
	assert.equal(
		fastUrlHost('https://xn--bcher-kva.example/a'),
		'xn--bcher-kva.example',
	);
});
