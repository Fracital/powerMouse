import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('rules: compileRules normalizes case, applies URLPattern when available, and applyHeaderRule mutates safely', async () => {
	const { compileRules, applyHeaderRule } = await loadBundle(
		`export * from './src/server/rules.ts';`,
	);

	const compiled = compileRules([
		{
			match: {
				method: ['post', 'PUT'],
				destination: ['fetch'],
				site: ['CROSS-SITE'],
			},
			action: 'block',
		},
		{
			match: { url: ':::definitely-invalid-pattern(((' },
			action: 'block',
		},
	]);

	assert.equal(compiled.length, 1);
	assert.equal(compiled[0].index, 0);
	assert.equal(
		compiled[0].matches(
			new URL('https://api.example/x'),
			'POST',
			'fetch',
			'cross-site',
		),
		true,
	);
	assert.equal(
		compiled[0].matches(
			new URL('https://api.example/x'),
			'GET',
			'fetch',
			'cross-site',
		),
		false,
	);
	assert.equal(
		compiled[0].matches(
			new URL('https://api.example/x'),
			'put',
			'fetch',
			'CROSS-SITE',
		),
		true,
	);

	const headers = new Headers({ 'x-keep': '1', 'x-del': '2' });
	applyHeaderRule(headers, {
		'x-del': null,
		'x-add': 'ok',
		'bad header name': 'ignored',
	});
	assert.equal(headers.get('x-keep'), '1');
	assert.equal(headers.get('x-del'), null);
	assert.equal(headers.get('x-add'), 'ok');
});

test('shields: default wildcard, per-host overrides, onion HTTPS exemption, allowHttp, and fingerprint flags', async () => {
	const { ShieldsStore } = await loadBundle(
		`export * from './src/server/shields.ts';`,
	);

	const store = new ShieldsStore();
	// neutral host before any push
	assert.equal(store.down('example.com'), false);
	assert.equal(store.blocks('example.com'), true);
	assert.equal(store.httpsUpgrade('example.com'), false);
	assert.equal(store.cookies('example.com'), 'allow');
	assert.equal(store.blockScripts('example.com'), false);
	assert.equal(store.fingerprintConfig('example.com'), undefined);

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
				host: 'OFF.EXAMPLE.COM',
				enabled: false,
				mode: 'aggressive',
				httpsUpgrade: 'strict',
				cookies: 'all',
				blockScripts: true,
			},
			{
				host: 'strict.example.com',
				enabled: true,
				mode: 'aggressive',
				httpsUpgrade: 'strict',
				cookies: 'all',
				blockScripts: true,
				blockFingerprinting: false,
			},
		],
		0x12345678,
	);

	assert.equal(store.seed, 0x12345678);
	// wildcard default applies to unknown hosts
	assert.equal(store.standard('unknown.example'), true);
	assert.equal(store.httpsUpgrade('unknown.example'), true);
	assert.equal(store.httpsOnly('unknown.example'), true);
	assert.equal(store.cookies('unknown.example'), 'third-party');

	// .onion skips forced HTTPS upgrade and strict mode
	assert.equal(store.httpsUpgrade('abc123.onion.'), false);
	assert.equal(store.httpsOnly('abc123.ONION'), false);

	// allowHttp persists across shield pushes
	store.allowHttp('PLAIN.EXAMPLE.COM');
	assert.equal(store.httpsUpgrade('plain.example.com'), false);
	assert.equal(store.httpsOnly('plain.example.com'), false);

	// master toggle down disables every layer
	assert.equal(store.down('off.example.com'), true);
	assert.equal(store.blocks('off.example.com'), false);
	assert.equal(store.httpsUpgrade('off.example.com'), false);
	assert.equal(store.cookies('off.example.com'), 'allow');
	assert.equal(store.blockScripts('off.example.com'), false);
	assert.deepEqual(store.fingerprintOn('off.example.com'), []);

	// per-host override with blockFingerprinting=false
	assert.equal(store.blocks('strict.example.com'), true);
	assert.equal(store.standard('strict.example.com'), false);
	assert.equal(store.blockScripts('strict.example.com'), true);
	assert.equal(store.fingerprint('strict.example.com'), false);
	assert.deepEqual(store.fingerprintConfig('strict.example.com'), []);
});
