import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('coop evaluates trustworthiness, openerPolicy, switchesGroup, and realPolicy', async () => {
	const { openerPolicy, trustworthy, switchesGroup, realPolicy } =
		await loadModule('src/coop.ts');

	assert.equal(trustworthy('https://example.com'), true);
	assert.equal(trustworthy('http://localhost:8080'), true);
	assert.equal(trustworthy('http://127.0.0.1:3000'), true);
	assert.equal(trustworthy('http://[::1]:3000'), true);
	assert.equal(trustworthy('http://example.com'), false);
	assert.equal(trustworthy('not-a-url'), false);

	assert.equal(
		openerPolicy('same-origin; report-to="x"', 'https://a.ex'),
		'same-origin',
	);
	assert.equal(openerPolicy('same-origin', 'http://a.ex'), '');
	assert.equal(openerPolicy('unknown', 'https://a.ex'), '');
	assert.equal(openerPolicy(null, 'https://a.ex'), '');

	assert.equal(
		switchesGroup([false, '', 'https://a.ex', ''], '', 'https://b.ex'),
		false,
	);
	assert.equal(
		switchesGroup(
			[true, 'same-origin-allow-popups', 'https://a.ex', ''],
			'',
			'https://b.ex',
		),
		false,
	);
	assert.equal(
		switchesGroup(
			[false, 'same-origin', 'https://a.ex', ''],
			'same-origin',
			'https://a.ex',
		),
		false,
	);
	assert.equal(
		switchesGroup(
			[false, 'same-origin', 'https://a.ex', ''],
			'same-origin',
			'https://b.ex',
		),
		true,
	);
	assert.equal(
		switchesGroup(
			[false, '', 'https://a.ex', ''],
			'noopener-allow-popups',
			'https://a.ex',
		),
		true,
	);

	assert.equal(realPolicy('', false), '');
	assert.equal(realPolicy('', true), 'same-origin');
	assert.equal(realPolicy('same-origin', true), '');
});

test('cspSources matches self, wildcards, schemes, paths, redirects, and extension resources', async () => {
	const { sourceMatches, sourcesMatch, ancestorAllowed, hopRefusals } =
		await loadModule('src/cspSources.ts');

	const self = new URL('https://app.example/dir/page.html');
	assert.equal(
		sourceMatches("'self'", new URL('https://app.example/other'), self),
		true,
	);
	assert.equal(
		sourceMatches("'self'", new URL('https://evil.example/'), self),
		false,
	);
	assert.equal(
		sourceMatches("'self'", new URL('wss://app.example/ws'), self),
		true,
	);
	assert.equal(
		sourceMatches('*.example', new URL('https://cdn.example/a'), self),
		true,
	);
	assert.equal(
		sourceMatches('https:', new URL('https://any.example/'), self),
		true,
	);
	assert.equal(
		sourceMatches(
			'https://cdn.example/assets/',
			new URL('https://cdn.example/assets/a.js'),
			self,
		),
		true,
	);
	assert.equal(
		sourceMatches(
			'https://cdn.example/assets/',
			new URL('https://cdn.example/other/a.js'),
			self,
		),
		false,
	);
	// Path ignored after redirect
	assert.equal(
		sourceMatches(
			'https://cdn.example/assets/',
			new URL('https://cdn.example/other/a.js'),
			self,
			true,
		),
		true,
	);
	// Extension resources bypass CSP
	const extUrl = new URL(`https://${'a'.repeat(32)}.invalid/script.js`);
	assert.equal(sourcesMatch(["'none'"], extUrl, self), true);

	assert.equal(ancestorAllowed(["'self'"], 'null', self), false);
	assert.equal(ancestorAllowed(["'self'"], 'https://app.example', self), true);
	assert.equal(
		hopRefusals(
			[['img-src', ["'self'"], true, self.href]],
			'img-src',
			new URL('https://evil.example/i.png'),
		).length,
		1,
	);
});

test('encodeCookie round-trips ASCII, %uXXXX Unicode, and splitAnswer/joinAnswer chunks', async () => {
	const {
		validCookie,
		encodeCookie,
		decodeCookie,
		SYNC_CHUNK,
		splitAnswer,
		joinAnswer,
	} = await loadModule('src/encodeCookie.ts');

	assert.equal(validCookie('abd-123'), true);
	assert.equal(validCookie('a b'), false);
	assert.equal(validCookie('a;b'), false);

	const sample = 'k=v; caf\u00e9 \u2603 100%';
	const encoded = encodeCookie(sample);
	assert.equal(decodeCookie(encoded), sample);

	// Small single-cookie answer
	const small = splitAnswer('s1', 'hello');
	assert.deepEqual(small, [['s1', '0,hello']]);
	assert.deepEqual(joinAnswer('s1=0,hello', 's1'), {
		value: 'hello',
		names: ['s1'],
	});

	// Multi-chunk answer spanning past SYNC_CHUNK
	const longVal = 'x'.repeat(SYNC_CHUNK * 2 + 5);
	const parts = splitAnswer('m1', longVal);
	assert.equal(parts.length, 3);
	const cookieLine = parts.map(([k, v]) => `${k}=${v}`).join('; ');
	const joined = joinAnswer(cookieLine, 'm1');
	assert.equal(joined?.value, longVal);
	assert.equal(joined?.names.length, 3);

	// Missing chunk returns null
	const incomplete = parts
		.slice(1)
		.map(([k, v]) => `${k}=${v}`)
		.join('; ');
	assert.equal(joinAnswer(incomplete, 'm1'), null);
	// Non-numeric chunk count returns null
	assert.equal(joinAnswer('m1=abc,hi', 'm1'), null);
});

test('headers capitalizes standard headers and rewrites Link headers stripping integrity on rewritten links', async () => {
	const { capitalizeHeader, isStandardHeader, rewriteLinkHeader } =
		await loadModule('src/headers.ts');

	assert.equal(capitalizeHeader('content-type'), 'Content-Type');
	assert.equal(capitalizeHeader('x-custom'), 'x-custom');
	assert.equal(isStandardHeader('Content-Security-Policy'), true);
	assert.equal(isStandardHeader('X-Unknown-Test'), false);

	const link =
		'<https://cdn.example/a.css>; rel=preload; as=style; integrity="sha256-AAA", <https://cdn.example/b.png>; rel=preload; as=image; integrity="sha256-BBB"';
	const rewritten = rewriteLinkHeader(link, (target, params) => ({
		href: `/proxied/${target}`,
		rewritten: params.as === 'style',
	}));
	assert.ok(rewritten.includes('</proxied/https://cdn.example/a.css>'));
	assert.ok(!rewritten.includes('sha256-AAA'));
	assert.ok(rewritten.includes('sha256-BBB'));
});
