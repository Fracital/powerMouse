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

const tldtsMod = await loadTsModule('src/server/tldtsPart.ts');
const identityMod = await loadTsModule('src/server/identityStates.ts');

test('tldtsPart getDomain and getPublicSuffix match expected domains', () => {
	assert.equal(
		tldtsMod.getDomain('https://a.b.example.com/path'),
		'example.com',
	);
	assert.equal(tldtsMod.getPublicSuffix('a.b.example.com'), 'com');
	assert.equal(tldtsMod.getPublicSuffix('a.b.co.uk'), 'co.uk');
	assert.equal(tldtsMod.getDomain('127.0.0.1'), null);
});

test('identityStates identityState returns empty default state and identityDone resolves cleanly', async () => {
	assert.deepEqual(
		await identityMod.identityState(
			'https://example.com',
			'https://rp.example',
			'https://idp.example',
		),
		{ accounts: [], quiet: false, cooldown: false, testing: undefined },
	);
	await assert.doesNotReject(() =>
		identityMod.identityDone('https://example.com', 'https://rp.example', {
			idp: 'https://idp.example',
			how: 'chosen',
			account: 'alice',
		}),
	);
});
