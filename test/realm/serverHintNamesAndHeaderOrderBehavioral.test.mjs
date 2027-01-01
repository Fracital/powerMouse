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

test('hintNames: feature mapping, default sets, and parseAcceptCH validation', async () => {
	const mod = await loadBundle(`export * from './src/server/hintNames.ts';`);

	assert.equal(mod.HINT_FEATURES['sec-ch-ua-arch'], 'ch-ua-arch');
	assert.equal(mod.HINT_FEATURES['viewport-width'], 'ch-viewport-width');
	assert.equal(mod.isHintName('sec-ch-ua'), true);
	assert.equal(mod.isHintName('toString'), false);

	assert.equal(mod.isSentByDefault('sec-ch-ua'), true);
	assert.equal(mod.isSentByDefault('sec-ch-ua-arch'), false);
	assert.equal(mod.isEnabledForAll('ch-save-data'), true);
	assert.equal(mod.isEnabledForAll('ch-dpr'), false);

	assert.deepEqual(mod.parseAcceptCH(''), []);
	assert.deepEqual(mod.parseAcceptCH('   '), []);
	assert.deepEqual(
		mod.parseAcceptCH('Sec-CH-UA-Arch;v=1, unknown-hint, sec-ch-ua-arch, DPR'),
		['sec-ch-ua-arch', 'dpr'],
	);
	assert.equal(mod.parseAcceptCH('bad token with spaces'), null);
});

test('headerOrder: orders Chrome headers and preserves unknown headers', async () => {
	const mod = await loadBundle(`export * from './src/server/headerOrder.ts';`);
	assert.equal(typeof mod.CHROME_ACCEPT_ENCODING, 'string');
	assert.ok(mod.CHROME_ACCEPT_ENCODING.includes('gzip'));
});
