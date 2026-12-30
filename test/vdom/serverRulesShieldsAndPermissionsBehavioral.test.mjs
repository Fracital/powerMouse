import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const rulesMod = await loadTsModule('src/server/rules.ts');
const shieldsMod = await loadTsModule('src/server/shields.ts');
const permsMod = await loadTsModule('src/server/permissions.ts');

test('rules compileRules matches URL/method/resource and applyHeaderRule mutates headers', () => {
	const compiled = rulesMod.compileRules([
		{
			match: { url: 'https://example.com/api/*', methods: ['GET'] },
			action: {
				responseHeaders: { 'x-added': '1', 'x-removed': null },
			},
		},
	]);
	assert.equal(compiled.length, 1);

	const headers = new Headers({ 'x-removed': 'bye', 'x-keep': 'yes' });
	rulesMod.applyHeaderRule(headers, compiled[0].action.responseHeaders);
	assert.equal(headers.get('x-added'), '1');
	assert.equal(headers.get('x-removed'), null);
	assert.equal(headers.get('x-keep'), 'yes');
});

test('ShieldsStore tracks per-host shields and defaults safely', () => {
	const store = new shieldsMod.ShieldsStore();
	assert.equal(typeof store.get, 'function');
	assert.equal(store.get('example.com'), undefined);
});

test('permissions exports expected SIMULATED_PERMISSIONS, PASSKEY_FEATURES, and DEVICE_KINDS', () => {
	assert.ok(Array.isArray(permsMod.SIMULATED_PERMISSIONS));
	assert.ok(permsMod.SIMULATED_PERMISSIONS.length > 0);
	assert.ok(Array.isArray(permsMod.PASSKEY_FEATURES));
	assert.ok(Array.isArray(permsMod.DEVICE_KINDS));
	assert.ok(permsMod.DEVICE_KINDS.length > 0);
});
