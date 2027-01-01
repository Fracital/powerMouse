import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('contentPolicies track reload overwrites, Integrity-Policy destinations, and head meta CSP', async () => {
	const {
		rememberPolicies,
		knowsPoliciesOf,
		policiesGovern,
		integrityPolicyDestinations,
		metaPolicies,
	} = await loadModule('src/server/contentPolicies.ts');
	const { parsePolicies } = await loadModule('src/csp.ts');

	const url = new URL('https://example.com/page');
	const routed = 'https://proxy.test/p/page#frag';
	assert.equal(knowsPoliciesOf('c-reload'), false);

	const first = parsePolicies("img-src 'self'", 'enforce', 'header');
	rememberPolicies(routed, 'c-reload', url, first);
	assert.equal(knowsPoliciesOf('c-reload'), true);
	assert.equal(policiesGovern('c-reload', null, ['img-src']), true);
	assert.equal(policiesGovern('c-reload', null, ['script-src']), false);

	// Reloading the same client and URL overwrites the earlier policy set.
	const second = parsePolicies("script-src 'none'", 'report', 'header');
	rememberPolicies('https://proxy.test/p/page#other', 'c-reload', url, second);
	assert.equal(policiesGovern('c-reload', null, ['img-src']), false);
	assert.equal(policiesGovern('c-reload', null, ['script-src']), true);

	assert.deepEqual(
		integrityPolicyDestinations('blocked-destinations=(script)'),
		['script'],
	);
	assert.deepEqual(
		integrityPolicyDestinations('blocked-destinations=(script image), x=1'),
		['script'],
	);
	assert.deepEqual(
		integrityPolicyDestinations('blocked-destinations=(scripts)'),
		[],
	);
	assert.deepEqual(
		integrityPolicyDestinations('BLOCKED-DESTINATIONS=(script)'),
		[],
	);
	assert.deepEqual(integrityPolicyDestinations(null), []);

	const html = [
		'<html><head>',
		'<title><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"></title>',
		'<script><meta http-equiv="Content-Security-Policy" content="img-src \'none\'"></script>',
		'<!-- <meta http-equiv="Content-Security-Policy" content="font-src \'none\'"> -->',
		'<meta http-equiv="Content-Security-Policy" content="default-src &#x27;self&#x27;; img-src &apos;none&apos;">',
		'</head><body>',
		'<meta http-equiv="Content-Security-Policy" content="connect-src \'none\'">',
		'</body></html>',
	].join('');
	const metas = metaPolicies(html);
	assert.equal(metas.length, 1);
	assert.deepEqual(metas[0].directives.get('default-src'), ["'self'"]);
	assert.deepEqual(metas[0].directives.get('img-src'), ["'none'"]);
});

test('blinkHeaderMap hashes case-insensitively and reproduces Chrome bucket order', async () => {
	const { blinkHeaderHash, blinkHeaderMapOrder } = await loadModule(
		'src/server/blinkHeaderMap.ts',
	);

	assert.equal(blinkHeaderHash('User-Agent'), blinkHeaderHash('user-agent'));
	assert.equal(blinkHeaderHash('SEC-CH-UA'), blinkHeaderHash('sec-ch-ua'));
	assert.ok(blinkHeaderHash('a') > 0);
	assert.equal(blinkHeaderHash('A'), blinkHeaderHash('a'));

	const defaults = [
		'sec-ch-ua',
		'sec-ch-ua-mobile',
		'User-Agent',
		'sec-ch-ua-platform',
	];
	assert.deepEqual(blinkHeaderMapOrder(defaults), [
		'sec-ch-ua-platform',
		'User-Agent',
		'sec-ch-ua',
		'sec-ch-ua-mobile',
	]);

	// Inserting past 4 entries triggers table doubling and preserves all names.
	const expanded = [...defaults, 'Accept', 'Accept-Language', 'Referer'];
	const ordered = blinkHeaderMapOrder(expanded);
	assert.equal(ordered.length, expanded.length);
	assert.deepEqual([...ordered].sort(), [...expanded].sort());
	assert.deepEqual(blinkHeaderMapOrder(expanded), ordered);
});
