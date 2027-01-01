import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					recordNavigationChain,
					navigationChain,
					recordNavigationInitiator,
					takeNavigationInitiator,
				} from './src/server/navigationHints.ts';
				export {
					recordNavigationHint,
					awaitNavigationHintPeek,
				} from './src/server/navigationHints.ts';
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

test('recordNavigationChain merges distinct directives and replaces duplicates without consuming', async () => {
	const { recordNavigationChain, navigationChain } = await loadModules();
	const url = 'https://example.com/flow#step1';

	recordNavigationChain(
		url,
		[['form-action', ['https://a.example']]],
		['https://top.example'],
		'c-form',
		false,
		"script-src 'none'",
	);
	recordNavigationChain(
		'https://example.com/flow#step2',
		[['frame-src', ['https://b.example']]],
		undefined,
		'c-parent',
		true,
	);

	const chain = navigationChain('https://example.com/flow');
	assert.ok(chain);
	assert.equal(chain.policies.length, 2);
	assert.deepEqual(chain.ancestors, ['https://top.example']);
	assert.equal(chain.required, "script-src 'none'");

	// Second read still sees the chain (never taken)
	assert.equal(
		navigationChain('https://example.com/flow#other')?.policies.length,
		2,
	);

	// Updating same directive replaces only that directive
	recordNavigationChain(
		url,
		[['form-action', ['https://c.example']]],
		undefined,
		'c-form2',
		false,
	);
	const updated = navigationChain('https://example.com/flow');
	assert.equal(updated.policies.length, 2);
	assert.deepEqual(
		updated.policies.find((p) => p.policy[0] === 'form-action')?.policy[1],
		['https://c.example'],
	);
	assert.equal(
		updated.policies.find((p) => p.policy[0] === 'frame-src')?.client,
		'c-parent',
	);
});

test('navigationInitiator is single-use and awaitNavigationHintPeek wakes without consuming', async () => {
	const {
		recordNavigationInitiator,
		takeNavigationInitiator,
		recordNavigationHint,
		awaitNavigationHintPeek,
	} = await loadModules();

	const target = 'https://dest.example/page#frag';
	recordNavigationInitiator(target, {
		referrer: 'https://proxy.example/doc',
		policy: 'strict-origin',
		origin: 'https://init.example',
		activated: true,
	});
	const took = takeNavigationInitiator('https://dest.example/page');
	assert.equal(took?.referrer, 'https://proxy.example/doc');
	assert.equal(took?.policy, 'strict-origin');
	assert.equal(took?.origin, 'https://init.example');
	assert.equal(took?.activated, true);
	assert.equal(takeNavigationInitiator(target), null);

	const hintUrl = 'https://dest.example/peek';
	const pending = awaitNavigationHintPeek(hintUrl, 500);
	recordNavigationHint(`${hintUrl}#h`, {
		origin: 'https://init.example',
		activated: false,
		directory: '/stomp/id/',
		nested: false,
		own: true,
	});
	const peeked = await pending;
	assert.equal(peeked?.origin, 'https://init.example');
	// Peek leaves the hint available
	const second = await awaitNavigationHintPeek(hintUrl, 0);
	assert.equal(second?.origin, 'https://init.example');
});
