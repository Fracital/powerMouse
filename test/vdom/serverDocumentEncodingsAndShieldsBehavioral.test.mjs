import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadModules() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-docenc-shields-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`
export * from ${JSON.stringify(join(rootDir, 'src/server/documentEncodings.ts'))};
export * from ${JSON.stringify(join(rootDir, 'src/server/shields.ts'))};
`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
		});
		return await import(pathToFileURL(out).href);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('documentEncodings stores legacy encodings, skips utf-8/utf-16, and caps at 512', async () => {
	const { rememberDocumentEncoding, documentEncodingOf } = await loadModules();

	assert.equal(documentEncodingOf(undefined), 'utf-8');
	assert.equal(documentEncodingOf('missing'), 'utf-8');

	rememberDocumentEncoding(undefined, 'shift_jis');
	rememberDocumentEncoding('c1', 'windows-1252');
	assert.equal(documentEncodingOf('c1'), 'windows-1252');

	// utf-8 and utf-16 clear any previously recorded legacy encoding
	rememberDocumentEncoding('c1', 'utf-8');
	assert.equal(documentEncodingOf('c1'), 'utf-8');
	rememberDocumentEncoding('c2', 'shift_jis');
	rememberDocumentEncoding('c2', 'utf-16le');
	assert.equal(documentEncodingOf('c2'), 'utf-8');

	for (let i = 0; i < 513; i++) {
		rememberDocumentEncoding(`k${i}`, 'iso-8859-2');
	}
	assert.equal(documentEncodingOf('k0'), 'utf-8');
	assert.equal(documentEncodingOf('k512'), 'iso-8859-2');
});

test('ShieldsStore enforces seed bounds, wildcard defaults, onion bypass, and allowHttp', async () => {
	const { ShieldsStore } = await loadModules();
	const store = new ShieldsStore();

	// neutral host before any rules
	assert.equal(store.blocks('example.com'), true);
	assert.equal(store.standard('example.com'), false);
	assert.equal(store.httpsUpgrade('example.com'), false);
	assert.equal(store.httpsOnly('example.com'), false);
	assert.equal(store.cookies('example.com'), 'allow');
	assert.equal(store.blockScripts('example.com'), false);

	const initialSeed = store.seed;
	store.set(
		[
			{
				host: '*',
				enabled: true,
				mode: 'standard',
				httpsUpgrade: 'strict',
				cookies: 'third-party',
			},
			{
				host: 'OFF.Example',
				enabled: false,
				mode: 'aggressive',
				httpsUpgrade: 'strict',
				cookies: 'all',
				blockScripts: true,
			},
		],
		0x12345678,
	);
	assert.equal(store.seed, 0x12345678);
	assert.notEqual(initialSeed, -1);

	// invalid seeds do not overwrite valid seed
	store.set([], -5);
	assert.equal(store.seed, 0x12345678);
	store.set([], 1.5);
	assert.equal(store.seed, 0x12345678);
	store.set([], 0x1_0000_0000);
	assert.equal(store.seed, 0x12345678);

	// re-apply rules with valid seed
	store.set(
		[
			{
				host: '*',
				enabled: true,
				mode: 'standard',
				httpsUpgrade: 'strict',
				cookies: 'third-party',
			},
			{
				host: 'OFF.Example',
				enabled: false,
				mode: 'aggressive',
				httpsUpgrade: 'strict',
				cookies: 'all',
				blockScripts: true,
			},
		],
		0x12345678,
	);

	// wildcard default applies to normal hosts
	assert.equal(store.blocks('news.example'), true);
	assert.equal(store.standard('news.example'), true);
	assert.equal(store.httpsUpgrade('news.example'), true);
	assert.equal(store.httpsOnly('news.example'), true);
	assert.equal(store.cookies('news.example'), 'third-party');

	// .onion hosts never get upgraded to https
	assert.equal(store.httpsUpgrade('abc123.onion'), false);
	assert.equal(store.httpsOnly('abc123.onion'), false);
	assert.equal(store.httpsUpgrade('abc123.ONION.'), false);

	// allowHttp persists case-insensitively
	store.allowHttp('News.Example');
	assert.equal(store.httpsUpgrade('news.example'), false);
	assert.equal(store.httpsOnly('news.example'), false);

	// shields down disables all layers case-insensitively
	assert.equal(store.down('off.example'), true);
	assert.equal(store.blocks('off.example'), false);
	assert.equal(store.httpsUpgrade('off.example'), false);
	assert.equal(store.cookies('off.example'), 'allow');
	assert.equal(store.blockScripts('off.example'), false);
});
