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

const apartMod = await loadTsModule('src/server/apartAgent.ts');
const blinkMod = await loadTsModule('src/server/blinkHeaderMap.ts');
const adShimMod = await loadTsModule('src/server/adSdkShims.ts');

test('apartAgent stores one-time response, validates path regex, and tracks clients', async () => {
	const prevLocation = globalThis.location;
	globalThis.location = { origin: 'https://proxy.example' };
	try {
		const token = 'abcdefghijklmnopqrst';
		assert.equal(apartMod.anyApartClient(), false);
		assert.equal(apartMod.apartClient('c-apart'), false);
		apartMod.rememberApartClient('c-apart');
		assert.equal(apartMod.anyApartClient(), true);
		assert.equal(apartMod.apartClient('c-apart'), true);
		assert.equal(apartMod.apartClient(undefined), false);

		assert.equal(apartMod.apartAgentResponse('missing-token'), null);
		// cross-origin script URL refused
		apartMod.allowApartAgent(token, 'https://evil.example/agent.js');
		assert.equal(apartMod.apartAgentResponse(token), null);

		const scriptUrl = 'https://proxy.example/agent.js?a=1&b="2"';
		apartMod.allowApartAgent(token, scriptUrl);
		const res = apartMod.apartAgentResponse(token);
		assert.ok(res !== null);
		assert.equal(res.status, 200);
		const html = await res.text();
		assert.ok(
			html.includes(
				'src="https://proxy.example/agent.js?a=1&#38;b=&#34;2&#34;"',
			),
		);
		assert.equal(apartMod.apartAgentResponse(token), null);

		assert.ok(apartMod.APART_AGENT_PATH instanceof RegExp);
	} finally {
		if (prevLocation === undefined) delete globalThis.location;
		else globalThis.location = prevLocation;
	}
});

test('blinkHeaderMap computes deterministic unsigned 32-bit hash and preserves all header names', () => {
	const h1 = blinkMod.blinkHeaderHash('accept');
	const h2 = blinkMod.blinkHeaderHash('accept');
	const h3 = blinkMod.blinkHeaderHash('x-custom');
	assert.equal(h1, h2);
	assert.equal(h1 >>> 0, h1);
	assert.notEqual(h1, h3);

	const input = ['accept', 'user-agent', 'origin', 'x-custom'];
	const ordered = blinkMod.blinkHeaderMapOrder(input);
	assert.equal(ordered.length, input.length);
	assert.deepEqual([...ordered].sort(), [...input].sort());
});

test('adSdkShims returns null for unrelated URLs', () => {
	assert.equal(
		adShimMod.matchAdSdkShim(new URL('https://example.com/app.js')),
		null,
	);
});
