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
	const dir = mkdtempSync(join(tmpdir(), 'stomp-badports-rules-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`
export * from ${JSON.stringify(join(rootDir, 'src/server/badPorts.ts'))};
export * from ${JSON.stringify(join(rootDir, 'src/server/rules.ts'))};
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

test('badPort blocks WHATWG bad ports and allows default and safe ports', async () => {
	const { badPort } = await loadModules();

	for (const port of [0, 22, 25, 53, 6000, 6667, 10080]) {
		assert.equal(badPort(new URL(`https://example.com:${port}/`)), true);
	}
	for (const url of [
		'https://example.com/',
		'http://example.com:80/',
		'https://example.com:443/',
		'http://example.com:8080/',
		'https://example.com:8443/',
		'http://localhost:3000/',
	]) {
		assert.equal(badPort(new URL(url)), false);
	}
});

test('compileRules matches case-insensitively and skips uncompilable URLPattern rules', async () => {
	const { compileRules } = await loadModules();
	const prevPattern = globalThis.URLPattern;
	const prevWarn = console.warn;
	const warnings = [];
	console.warn = (...args) => warnings.push(args.join(' '));
	globalThis.URLPattern = class FakeURLPattern {
		constructor(input) {
			if (input === '[invalid') throw new TypeError('bad pattern');
			this.prefix = input;
		}
		test(href) {
			return href.startsWith(this.prefix);
		}
	};
	try {
		const compiled = compileRules([
			{
				match: { url: '[invalid' },
				action: 'block',
			},
			{
				match: {
					method: ['post'],
					destination: ['fetch'],
					site: ['Cross-Site'],
					url: 'https://api.example/',
				},
				action: { requestHeaders: { 'x-added': '1' } },
			},
		]);
		assert.equal(warnings.length, 1);
		assert.equal(compiled.length, 1);
		assert.equal(compiled[0].index, 1);

		const rule = compiled[0];
		assert.equal(
			rule.matches(
				new URL('https://api.example/v1'),
				'POST',
				'fetch',
				'cross-site',
			),
			true,
		);
		assert.equal(
			rule.matches(
				new URL('https://api.example/v1'),
				'post',
				'fetch',
				'CROSS-SITE',
			),
			true,
		);
		assert.equal(
			rule.matches(
				new URL('https://api.example/v1'),
				'GET',
				'fetch',
				'cross-site',
			),
			false,
		);
		assert.equal(
			rule.matches(
				new URL('https://api.example/v1'),
				'POST',
				'document',
				'cross-site',
			),
			false,
		);
		assert.equal(
			rule.matches(
				new URL('https://other.example/v1'),
				'POST',
				'fetch',
				'cross-site',
			),
			false,
		);
	} finally {
		globalThis.URLPattern = prevPattern;
		console.warn = prevWarn;
	}
});

test('applyHeaderRule sets, deletes, and ignores invalid header changes', async () => {
	const { applyHeaderRule } = await loadModules();

	const headers = new Headers({ 'x-keep': 'yes', 'x-drop': 'gone' });
	applyHeaderRule(headers, undefined);
	applyHeaderRule(headers, {
		'x-added': '42',
		'x-drop': null,
		'bad header name': 'ignored',
		'x-crlf': 'a\r\nb',
	});
	assert.equal(headers.get('x-keep'), 'yes');
	assert.equal(headers.get('x-added'), '42');
	assert.equal(headers.get('x-drop'), null);
	assert.equal(headers.get('x-crlf'), null);
});
