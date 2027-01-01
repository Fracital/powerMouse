import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadModule() {
	const res = await esbuild.build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('VirtualNavigation.navigate computes hashChange accurately with hoisted base URL', async () => {
	const { VirtualNavigation } = await loadModule();
	const nav = new VirtualNavigation('https://example.com/app/page?a=1#one');
	const events = [];
	nav.addEventListener('navigate', (ev) => {
		events.push({
			url: ev.destination.url,
			hashChange: ev.hashChange,
			canIntercept: ev.canIntercept,
			sameDocument: ev.destination.sameDocument,
			navigationType: ev.navigationType,
		});
	});

	await nav.navigate('#two').finished;
	assert.equal(events[0].hashChange, true);
	assert.equal(events[0].url, 'https://example.com/app/page?a=1#two');
	assert.equal(events[0].canIntercept, true);
	assert.equal(events[0].sameDocument, true);
	assert.equal(events[0].navigationType, 'push');

	// Navigating to the identical hash is not a hashChange.
	await nav.navigate('#two', { history: 'replace' }).finished;
	assert.equal(events[1].hashChange, false);
	assert.equal(events[1].navigationType, 'replace');

	// Changing query alongside hash is not a hashChange.
	await nav.navigate('/app/page?a=2#three').finished;
	assert.equal(events[2].hashChange, false);

	// Changing path alongside hash is not a hashChange.
	await nav.navigate('/other#four').finished;
	assert.equal(events[3].hashChange, false);

	// Cross-origin navigation sets hashChange=false, canIntercept=false, and rejects.
	await assert.rejects(
		nav.navigate('https://other.example/other#five').committed,
		(err) => err && err.name === 'SecurityError',
	);
	assert.equal(events[4].hashChange, false);
	assert.equal(events[4].canIntercept, false);
	assert.equal(events[4].sameDocument, false);
});
