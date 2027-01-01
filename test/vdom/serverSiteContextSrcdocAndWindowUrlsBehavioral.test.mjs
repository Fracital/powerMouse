import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { contextDeparture, contextArrived } from './src/server/siteContext.ts';
				export { rememberUpgradeInsecure, upgradesInsecure } from './src/server/insecureRequests.ts';
				export { vouch, claim, bindCalled, boundClient } from './src/server/srcdocVouches.ts';
				export { addWindowRoutes, windowURL } from './src/server/windowURLs.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('siteContext departure and arrival preserve upgradeInsecure and ignore invalid input', async () => {
	const mod = await loadBundle();
	const dir = '/stomp/sctx1/';
	const ref = 'https://proxy.example/stomp/sctx1/html/https://a.example/page';

	// Empty state produces undefined departure
	assert.equal(await mod.contextDeparture(null, null, dir), undefined);
	assert.equal(await mod.contextDeparture(ref, null, dir), undefined);

	// Invalid context values are ignored cleanly
	mod.contextArrived(undefined, ref, dir, false);
	mod.contextArrived(null, ref, dir, false);
	mod.contextArrived('bad', ref, dir, false);
	mod.contextArrived({ upgradeInsecure: true }, null, dir, false);
	mod.contextArrived({ upgradeInsecure: false }, ref, dir, false);
	assert.equal(mod.upgradesInsecure(undefined, ref), false);

	// upgradeInsecure roundtrips through contextArrived -> contextDeparture
	mod.contextArrived({ upgradeInsecure: true }, ref, dir, false);
	assert.equal(mod.upgradesInsecure(undefined, ref), true);
	const departed = await mod.contextDeparture(ref, null, dir);
	assert.deepEqual(departed, { upgradeInsecure: true });

	// Direct rememberUpgradeInsecure also feeds contextDeparture
	const ref2 = 'https://proxy.example/stomp/sctx1/html/https://b.example/';
	mod.rememberUpgradeInsecure(ref2 + '#frag');
	assert.deepEqual(await mod.contextDeparture(ref2, null, dir), {
		upgradeInsecure: true,
	});
});

test('srcdocVouches pairs vouch/claim in both orders, handles bindCalled, and times out unbound waits', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const mod = await loadBundle();

	// vouch before claim
	mod.vouch('tok-vc', {
		origin: 'https://a.example',
		top: 'https://top.example',
	});
	mod.claim('tok-vc', 'c-vc');
	const resVC = await mod.boundClient('c-vc', false);
	assert.equal(resVC?.client.href, 'https://a.example/');
	assert.equal(resVC?.top, 'https://top.example');
	assert.equal(resVC?.url, undefined);

	// claim before vouch while a waiter is active
	mod.claim('tok-cv', 'c-cv');
	assert.equal(await mod.boundClient('c-cv', false), null);
	const pendingCV = mod.boundClient('c-cv', true);
	await new Promise((r) => setImmediate(r));
	mod.vouch('tok-cv', { origin: 'https://b.example', top: null });
	const resCV = await pendingCV;
	assert.equal(resCV?.client.href, 'https://b.example/');
	assert.equal(resCV?.top, null);

	// bindCalled binds first-party with optional full URL
	mod.bindCalled('c-call', 'https://c.example', 'https://c.example/app?x=1');
	const resCall = await mod.boundClient('c-call', false);
	assert.equal(resCall?.client.href, 'https://c.example/');
	assert.equal(resCall?.top, null);
	assert.equal(resCall?.url, 'https://c.example/app?x=1');

	// empty token marks client unbound so wait returns null immediately
	mod.claim('', 'c-empty');
	assert.equal(await mod.boundClient('c-empty', true), null);

	// timeout marks client unbound after CLAIM_WAIT_MS (1500 ms)
	const pendingTimeout = mod.boundClient('c-timeout', true);
	await new Promise((r) => setImmediate(r));
	t.mock.timers.tick(1500);
	assert.equal(await pendingTimeout, null);
	// subsequent wait returns null immediately without ticking timers
	assert.equal(await mod.boundClient('c-timeout', true), null);

	// invalid origin URL resolves to null
	const pendingBad = mod.boundClient('c-bad-origin', true);
	await new Promise((r) => setImmediate(r));
	mod.vouch('tok-bad', { origin: 'not a url', top: null });
	mod.claim('tok-bad', 'c-bad-origin');
	assert.equal(await pendingBad, null);
});

test('windowURLs short-circuits on null, ignores special schemes, and clears cache on reader swap', async () => {
	const mod = await loadBundle();

	assert.equal(mod.windowURL(''), null);
	assert.equal(mod.windowURL('about:srcdoc'), null);
	assert.equal(mod.windowURL('blob:https://example.com/123'), null);
	assert.equal(mod.windowURL('https://proxy.example/r/1'), null);

	let callsA = 0;
	let callsB = 0;
	const readerA = (url) => {
		callsA++;
		if (url.includes('/a/')) return 'https://a.example/doc';
		if (url.includes('/bad/')) return '://invalid';
		if (url.includes('/stop/')) return null;
		return undefined;
	};
	const readerB = (url) => {
		callsB++;
		if (url.includes('/stop/')) return 'https://b.example/should-not-hit';
		if (url.includes('/b/')) return 'https://b.example/doc';
		return undefined;
	};

	mod.addWindowRoutes('/a/', readerA);
	mod.addWindowRoutes('/b/', readerB);

	const aUrl = 'https://proxy.example/a/1';
	assert.equal(mod.windowURL(aUrl)?.href, 'https://a.example/doc');
	const countAfterFirst = callsA;
	// Cached hit does not call reader again
	assert.equal(mod.windowURL(aUrl)?.href, 'https://a.example/doc');
	assert.equal(callsA, countAfterFirst);

	// Re-registering same function reference keeps cache
	mod.addWindowRoutes('/a/', readerA);
	assert.equal(mod.windowURL(aUrl)?.href, 'https://a.example/doc');
	assert.equal(callsA, countAfterFirst);

	// Invalid URL string becomes null
	assert.equal(mod.windowURL('https://proxy.example/bad/1'), null);

	// null from readerA stops iteration and does not fall through to readerB
	assert.equal(mod.windowURL('https://proxy.example/stop/1'), null);
	assert.equal(callsB, 0);

	// undefined from readerA falls through to readerB
	assert.equal(
		mod.windowURL('https://proxy.example/b/1')?.href,
		'https://b.example/doc',
	);
	assert.equal(callsB, 1);

	// Replacing readerA clears the seen cache
	mod.addWindowRoutes('/a/', (url) =>
		url.includes('/a/') ? 'https://a2.example/new' : undefined,
	);
	assert.equal(mod.windowURL(aUrl)?.href, 'https://a2.example/new');
});
