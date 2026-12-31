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

test('siteDeparture slices same-origin referrers, strips policy/hint cleanly, and consumes siteArrived return state', async () => {
	const { siteArrived, siteDeparture } = await loadRewrites();

	// Plain request with no referrer or return state.
	const req1 = new Request('https://proxy.example/stomp/html/target');
	const out1 = await siteDeparture(req1, 'https://dest.example/target', 0);
	assert.deepEqual(out1, {});

	// siteArrived stores return state that the matching siteDeparture consumes once.
	const req2 = new Request('https://slot2.example/stomp/html/dest');
	siteArrived(req2, 'https://dest.example/page', {
		referrer: '/stomp/html/from',
		policy: 'strict-origin',
	});
	const first = await siteDeparture(req2, 'https://dest.example/page', 0);
	assert.equal(first.referrer, '/stomp/html/from');
	assert.equal(first.policy, 'strict-origin');

	// Consumed once: a second departure sees no return referrer or policy.
	const second = await siteDeparture(req2, 'https://dest.example/page', 0);
	assert.equal(second.referrer, undefined);
	assert.equal(second.policy, undefined);
});

test('noteRequest and imagesSeen handle request timing notes and fragment-bearing URLs safely', async () => {
	const { noteRequest, imagesSeen } = await loadRewrites();

	assert.doesNotThrow(() =>
		noteRequest(new Request('https://proxy.example/stomp/xhr/a'), 'client-1'),
	);
	assert.doesNotThrow(() =>
		imagesSeen([
			'https://proxy.example/stomp/binary/img1.png#frag',
			'https://proxy.example/stomp/binary/img2.png',
			null,
			123,
		]),
	);
	assert.doesNotThrow(() => imagesSeen('not-an-array'));
});
