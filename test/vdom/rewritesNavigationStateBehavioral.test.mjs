import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRewrites() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/rewrites.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('rewrites navigation helpers ignore non-string inputs and handle early stop lifecycle', async () => {
	const {
		abortRequest,
		stopNavigation,
		navigationSent,
		setNavigationStayed,
		hardLoadEnded,
		bundleRequested,
		imagesSeen,
	} = await loadRewrites();

	// Non-string and unknown inputs are safe no-ops.
	assert.doesNotThrow(() => abortRequest(null));
	assert.doesNotThrow(() => abortRequest('unknown-id'));
	assert.doesNotThrow(() => stopNavigation(123, true));
	assert.doesNotThrow(() => navigationSent(undefined));
	assert.doesNotThrow(() => hardLoadEnded('missing-client'));
	assert.doesNotThrow(() => bundleRequested('missing-client'));
	assert.doesNotThrow(() => imagesSeen(null));
	assert.doesNotThrow(() => imagesSeen(['https://a.example/i.png', 42]));

	// Early stop and navigationSent accept fragment-bearing URLs without throwing.
	stopNavigation('https://proxy.example/stomp/html/a#section1', true);
	navigationSent('https://proxy.example/stomp/html/a#section2');

	// Early stop table stays bounded past EARLY_STOPS_KEPT (256).
	for (let i = 0; i < 270; i++) {
		stopNavigation(`https://proxy.example/stomp/html/p${i}`, true);
	}
	assert.doesNotThrow(() =>
		navigationSent('https://proxy.example/stomp/html/p269'),
	);

	// Listener registration succeeds cleanly.
	assert.doesNotThrow(() => setNavigationStayed(() => {}));
});

test('siteArrived handles missing/invalid hop first URL and initiator without throwing', async () => {
	const { siteArrived } = await loadRewrites();

	const req = new Request('https://slot2.example/stomp/html/page');
	assert.doesNotThrow(() =>
		siteArrived(req, 'https://dest.example/page', {
			referrer: '/stomp/html/from',
			policy: 'strict-origin-when-cross-origin',
			hop: {
				first: 'not-a-valid-url',
				count: 1,
				sameOrigin: false,
			},
			initiator: {
				referrer: '/stomp/html/init',
				policy: 'no-referrer',
				origin: 'https://from.example',
				activated: true,
			},
			chain: {
				start: 'https://from.example/start',
				policies: [],
			},
		}),
	);
	assert.doesNotThrow(() =>
		siteArrived(req, 'https://dest.example/page', {
			referrer: '',
			policy: '',
			initiator: {
				referrer: 'https://absolute.example/x',
				policy: 'no-referrer',
				origin: 'https://from.example',
			},
		}),
	);
});
