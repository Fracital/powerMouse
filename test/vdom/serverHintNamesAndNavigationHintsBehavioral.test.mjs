import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as hintNames from './src/server/hintNames.ts';
				export * as navHints from './src/server/navigationHints.ts';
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
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('hintNames parses Accept-CH, maps features, and identifies defaults', async () => {
	const { hintNames } = await loadModules();

	assert.deepEqual(hintNames.parseAcceptCH(''), []);
	assert.deepEqual(hintNames.parseAcceptCH('   '), []);
	assert.deepEqual(
		hintNames.parseAcceptCH(
			'Sec-CH-UA-Arch;v=1, unknown-hint, sec-ch-ua-arch, DPR, viewport-width',
		),
		['sec-ch-ua-arch', 'dpr', 'viewport-width'],
	);
	assert.equal(hintNames.parseAcceptCH('sec-ch-ua, bad value'), null);
	assert.equal(hintNames.parseAcceptCH('sec-ch-ua, "quoted"'), null);

	assert.equal(hintNames.isHintName('sec-ch-ua-platform'), true);
	assert.equal(hintNames.isHintName('toString'), false);
	assert.equal(hintNames.HINT_FEATURES['sec-ch-dpr'], 'ch-dpr');
	assert.equal(hintNames.HINT_FEATURES['dpr'], 'ch-dpr');

	assert.equal(hintNames.isSentByDefault('sec-ch-ua'), true);
	assert.equal(hintNames.isSentByDefault('sec-ch-dpr'), false);
	assert.equal(hintNames.isEnabledForAll('ch-save-data'), true);
	assert.equal(hintNames.isEnabledForAll('ch-dpr'), false);
});

test('navigationHints handles record/peek/take, waiter wakeup, host shortcut, chains, and initiators', async () => {
	const { navHints } = await loadModules();

	const url1 = 'https://nav.test/page#section';
	const hint = {
		origin: 'https://ref.test',
		activated: true,
		directory: '/stomp/abc/',
		nested: false,
		own: true,
	};
	navHints.recordNavigationHint(url1, hint);
	const peeked = navHints.peekNavigationHint('https://nav.test/page#other');
	assert.equal(peeked?.origin, 'https://ref.test');
	const taken = navHints.takeNavigationHint('https://nav.test/page');
	assert.equal(taken?.activated, true);
	assert.equal(navHints.takeNavigationHint('https://nav.test/page'), null);

	// awaitNavigationHint wakes immediately when recordNavigationHint arrives.
	const url2 = 'https://nav.test/wait';
	const pending = navHints.awaitNavigationHint(url2, 500);
	navHints.recordNavigationHint(url2, { ...hint, origin: 'https://woke.test' });
	const woke = await pending;
	assert.equal(woke?.origin, 'https://woke.test');

	// noteHostNavigation cancels the wait and returns null.
	const url3 = 'https://nav.test/host';
	const hostWait = navHints.awaitNavigationHint(url3, 500);
	navHints.noteHostNavigation(url3);
	assert.equal(await hostWait, null);

	// recordNavigationChain keeps distinct directives side by side and replaces matching ones.
	const url4 = 'https://nav.test/chain#frag';
	navHints.recordNavigationChain(
		url4,
		[['form-action', ["'self'"]]],
		['https://top.test'],
		'c1',
		false,
		'req-1',
	);
	navHints.recordNavigationChain(
		url4,
		[['frame-src', ['https://a.test']]],
		undefined,
		'c2',
		true,
	);
	const chain = navHints.navigationChain('https://nav.test/chain');
	assert.equal(chain?.policies.length, 2);
	assert.equal(chain?.required, 'req-1');
	assert.deepEqual(chain?.ancestors, ['https://top.test']);

	// Initiator is fragment-stripped and single-take.
	const url5 = 'https://nav.test/init#top';
	navHints.recordNavigationInitiator(url5, {
		referrer: 'https://init.test/from',
		policy: 'strict-origin-when-cross-origin',
		origin: 'https://init.test',
		activated: false,
	});
	const init = navHints.takeNavigationInitiator('https://nav.test/init');
	assert.equal(init?.origin, 'https://init.test');
	assert.equal(navHints.takeNavigationInitiator('https://nav.test/init'), null);
});
