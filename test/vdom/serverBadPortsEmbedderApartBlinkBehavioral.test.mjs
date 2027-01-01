import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function load(entry) {
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('badPort blocks Fetch spec restricted ports and allows standard/custom ports', async () => {
	const { badPort } = await load('src/server/badPorts.ts');
	for (const blocked of [
		'http://example.com:0/',
		'http://example.com:22/',
		'https://example.com:6667/',
		'http://example.com:10080/',
	]) {
		assert.equal(
			badPort(new URL(blocked)),
			true,
			`expected blocked: ${blocked}`,
		);
	}
	for (const ok of [
		'http://example.com/',
		'https://example.com:443/',
		'http://example.com:80/',
		'http://example.com:8080/',
	]) {
		assert.equal(badPort(new URL(ok)), false, `expected allowed: ${ok}`);
	}
});

test('embedderPolicies strips hash, inherits client policy, clears null, and evicts at 512', async () => {
	const { rememberEmbedderPolicy, embedderPolicyOf } = await load(
		'src/server/embedderPolicies.ts',
	);
	const cred = { policy: 'credentialless' };
	rememberEmbedderPolicy('https://proxy.example/doc#top', undefined, cred);
	assert.deepEqual(
		embedderPolicyOf('c1', 'https://proxy.example/doc#other'),
		cred,
	);
	// Client inherits policy after lookup.
	assert.deepEqual(embedderPolicyOf('c1'), cred);

	// Clearing URL with null forgets it.
	rememberEmbedderPolicy('https://proxy.example/doc', undefined, null);
	assert.equal(embedderPolicyOf(undefined, 'https://proxy.example/doc'), null);

	// Filling past 512 evicts oldest entry.
	rememberEmbedderPolicy('https://proxy.example/old', undefined, cred);
	for (let i = 0; i < 512; i++) {
		rememberEmbedderPolicy(`https://proxy.example/u/${i}`, undefined, cred);
	}
	assert.equal(embedderPolicyOf(undefined, 'https://proxy.example/old'), null);
	assert.deepEqual(
		embedderPolicyOf(undefined, 'https://proxy.example/u/511'),
		cred,
	);
});

test('apartAgent validates origin/token, returns single-use DIP Response, and tracks clients', async (t) => {
	const origLoc = globalThis.location;
	Object.defineProperty(globalThis, 'location', {
		configurable: true,
		value: { origin: 'https://proxy.example' },
	});
	t.after(() => {
		if (origLoc === undefined) delete globalThis.location;
		else
			Object.defineProperty(globalThis, 'location', {
				configurable: true,
				value: origLoc,
			});
	});

	const {
		allowApartAgent,
		apartAgentResponse,
		rememberApartClient,
		anyApartClient,
		apartClient,
	} = await load('src/server/apartAgent.ts');

	const tok = 'abcd1234efgh5678';
	allowApartAgent('short', 'https://proxy.example/a.js');
	assert.equal(apartAgentResponse('short'), null);

	// Cross-origin script is rejected.
	allowApartAgent(tok, 'https://evil.example/a.js');
	assert.equal(apartAgentResponse(tok), null);

	allowApartAgent(tok, 'https://proxy.example/agent.js?x="1"');
	const res = apartAgentResponse(tok);
	assert.ok(res);
	assert.equal(
		res.headers.get('document-isolation-policy'),
		'isolate-and-credentialless',
	);
	const html = await res.text();
	assert.match(html, /agent\.js\?x=&#34;1&#34;/);
	// Single-use token is spent.
	assert.equal(apartAgentResponse(tok), null);

	assert.equal(anyApartClient(), false);
	rememberApartClient('client-a');
	assert.equal(anyApartClient(), true);
	assert.equal(apartClient('client-a'), true);
	assert.equal(apartClient('client-b'), false);
});

test('blinkHeaderHash folds case consistently and blinkHeaderMapOrder matches expected bucket order', async () => {
	const { blinkHeaderHash, blinkHeaderMapOrder } = await load(
		'src/server/blinkHeaderMap.ts',
	);
	assert.equal(
		blinkHeaderHash('Sec-CH-UA-Platform'),
		blinkHeaderHash('sec-ch-ua-platform'),
	);
	assert.equal(blinkHeaderHash('X'), blinkHeaderHash('x'));
	const ord = blinkHeaderMapOrder([
		'sec-ch-ua',
		'User-Agent',
		'sec-ch-ua-mobile',
		'sec-ch-ua-platform',
	]);
	assert.equal(ord[0], 'sec-ch-ua-platform');
	assert.equal(ord.length, 4);
});
