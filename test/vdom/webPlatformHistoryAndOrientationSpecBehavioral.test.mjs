import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualHistory, VirtualScreenOrientation } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualHistory supports scrollRestoration, go, forward, and branching pushState (E180)', async () => {
	const { VirtualHistory } = await loadModules();
	const pops = [];
	const hist = new VirtualHistory({
		url: 'https://example.com/start',
		onPopState: (state, url) => pops.push({ state, url }),
	});

	assert.equal(hist.scrollRestoration, 'auto');
	hist.scrollRestoration = 'manual';
	assert.equal(hist.scrollRestoration, 'manual');
	hist.scrollRestoration = 'invalid';
	assert.equal(hist.scrollRestoration, 'manual');

	hist.pushState({ step: 1 }, '', '/one');
	hist.pushState({ step: 2 }, '', '/two');
	assert.equal(hist.length, 3);
	assert.equal(hist.currentUrl, 'https://example.com/two');

	hist.go(-2);
	assert.equal(hist.currentUrl, 'https://example.com/start');
	assert.equal(hist.state, null);

	hist.forward();
	assert.equal(hist.currentUrl, 'https://example.com/one');
	assert.deepEqual(hist.state, { step: 1 });

	// Branching pushState truncates forward entries.
	hist.pushState({ step: 3 }, '', '/branch');
	assert.equal(hist.length, 3);
	assert.equal(hist.currentUrl, 'https://example.com/branch');
	assert.deepEqual(hist.state, { step: 3 });

	hist.forward();
	assert.equal(hist.currentUrl, 'https://example.com/branch');
	assert.equal(pops.length, 2);
});

test('VirtualScreenOrientation tracks type, angle, lock, change event, and unlock (E179)', async () => {
	const { VirtualScreenOrientation } = await loadModules();
	const orientation = new VirtualScreenOrientation('landscape-primary', 0);
	assert.equal(orientation.type, 'landscape-primary');
	assert.equal(orientation.angle, 0);

	const changes = [];
	orientation.addEventListener('change', () => {
		changes.push(`${orientation.type}:${orientation.angle}`);
	});

	await orientation.lock('portrait-primary');
	assert.equal(orientation.type, 'portrait-primary');
	assert.equal(orientation.angle, 90);
	assert.deepEqual(changes, ['portrait-primary:90']);

	await orientation.lock('landscape-secondary');
	assert.equal(orientation.type, 'landscape-secondary');
	assert.equal(orientation.angle, 180);

	await orientation.lock('portrait-secondary');
	assert.equal(orientation.type, 'portrait-secondary');
	assert.equal(orientation.angle, 270);

	await assert.rejects(() => orientation.lock('bogus-orientation'));
	assert.doesNotThrow(() => orientation.unlock());
});
