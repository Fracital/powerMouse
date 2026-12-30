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

const grantsMod = await loadTsModule('src/server/loadGrants.ts');
const hopsMod = await loadTsModule('src/server/visitedHops.ts');
const insecureMod = await loadTsModule('src/server/insecureRequests.ts');

test('loadGrants exports expected TTL/capacity bounds and returns stats', () => {
	assert.equal(grantsMod.GRANT_TTL_MS, 30_000);
	assert.equal(grantsMod.GRANT_WAIT_MS, 1_000);
	assert.equal(grantsMod.GRANTS_KEPT, 2048);
	assert.equal(grantsMod.GRANTS_PER_CLIENT, 512);
	assert.equal(grantsMod.CHANNELS_KEPT, 512);

	const stats = grantsMod.loadGrantStats();
	assert.equal(typeof stats, 'object');
	assert.ok(stats !== null);
	assert.equal(grantsMod.tellLoadClient('unknown-client', { ok: true }), false);
});

test('visitedHops remembers, takes once, and returns null when missing', () => {
	const url = 'https://example.com/start#frag';
	assert.equal(hopsMod.takeVisitedHop('https://example.com/missing'), null);

	hopsMod.rememberVisitedHop(url, {
		origin: 'https://example.com',
		url: 'https://example.com/start',
	});
	const first = hopsMod.takeVisitedHop('https://example.com/start');
	assert.ok(first !== null);
	assert.equal(first.url, 'https://example.com/start');
	assert.equal(hopsMod.takeVisitedHop('https://example.com/start'), null);
});

test('insecureRequests remembers and checks upgrade-insecure-requests by url and clientId', () => {
	const url = 'https://example.com/page#hash';
	assert.equal(insecureMod.upgradesInsecure('c-missing', url), false);

	insecureMod.rememberUpgradeInsecure(url, 'c-1');
	assert.equal(
		insecureMod.upgradesInsecure(undefined, 'https://example.com/page'),
		true,
	);
	assert.equal(
		insecureMod.upgradesInsecure('c-1', 'https://other.example/page'),
		true,
	);
	assert.equal(
		insecureMod.upgradesInsecure('c-2', 'https://other.example/page'),
		false,
	);
});
