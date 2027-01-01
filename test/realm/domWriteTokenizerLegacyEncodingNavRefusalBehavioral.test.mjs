import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadModule(entryPoint) {
	const res = await esbuild.build({
		entryPoints: [entryPoint],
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

test('writeTokenizer completeLength holds back split tags, attributes, scripts, comments, CDATA, and plaintext', async () => {
	const { completeLength } = await loadModule(
		'src/inject/dom/writeTokenizer.ts',
	);

	assert.equal(completeLength('hello world'), 11);
	assert.equal(completeLength('<p>ok</p>'), 9);
	assert.equal(completeLength('abc<scr'), 3);
	assert.equal(completeLength('abc<div class="x'), 3);
	assert.equal(completeLength('ok<script>var a = 1;'), 2);
	assert.equal(
		completeLength('<script>var a = "</scriptx";</script>'),
		'<script>var a = "</scriptx";</script>'.length,
	);
	assert.equal(completeLength('ok<!-- open comment'), 2);
	assert.equal(completeLength('ok<!-->'), 7);
	assert.equal(completeLength('ok<!--->'), 8);
	// Script data double-escape state holds back until closing script tag.
	assert.equal(completeLength('a<script><!--<script></script>'), 1);
	assert.equal(
		completeLength('<script><!--<script></script>--></script>'),
		'<script><!--<script></script>--></script>'.length,
	);
	assert.equal(completeLength('x<![CDATA[unfinished'), 1);
	assert.equal(completeLength('x<plaintext>forever'), 1);
});

test('legacyEncoding handles unicode, Shift_JIS, and formEncoding normalization', async () => {
	const { legacyQuery, formEncoding, legacyFormQuery } = await loadModule(
		'src/inject/dom/legacyEncoding.ts',
	);

	const sjis = {
		encoding: 'Shift_JIS',
		encode(text, fragment) {
			return `${fragment ? 'F:' : 'N:'}${encodeURIComponent(text)}`;
		},
	};

	assert.equal(formEncoding(null, null), 'utf-8');
	assert.equal(formEncoding('utf-8', sjis), 'utf-8');
	assert.equal(formEncoding('windows-1252', null), 'other');
	assert.equal(formEncoding('not-an-encoding', sjis), 'document');
	assert.equal(formEncoding('', sjis), 'document');

	// Pure ASCII query bypasses encoder and returns null.
	assert.equal(legacyQuery('https://example.com/?a=1&b=2', sjis), null);
	// Non-ASCII query delegates to the legacy encoder (fragment=true when # present).
	assert.equal(
		legacyQuery('https://example.com/?q=日本', sjis),
		'https://example.com/?N:q%3D%E6%97%A5%E6%9C%AC',
	);
	assert.equal(
		legacyQuery('https://example.com/?q=日本#top', sjis),
		'https://example.com/?F:q%3D%E6%97%A5%E6%9C%AC#top',
	);

	assert.equal(legacyFormQuery([['q', 'a b']], sjis), 'q=a+b');
});

test('navigationRefusal and precommitRedirect enforce Chrome-compatible SecurityError wording and routing', async () => {
	const { navigationRefusal, precommitRedirect } = await loadModule(
		'src/inject/dom/navigationRefusal.ts',
	);

	const client = {
		opaqueRequests: false,
		baseHref: 'https://example.com/app/',
		url: { url: new URL('https://example.com/app/page') },
		global: { DOMException },
	};

	const interceptErr = navigationRefusal(
		client,
		false,
		'https://other.example/x',
	);
	assert.equal(interceptErr.name, 'SecurityError');
	assert.match(interceptErr.message, /intercept.*NavigateEvent/);
	assert.match(interceptErr.message, /origin 'https:\/\/example\.com'/);

	const redirectErr = navigationRefusal(
		{ ...client, opaqueRequests: true },
		true,
		'https://other.example/y',
	);
	assert.equal(redirectErr.name, 'SecurityError');
	assert.match(redirectErr.message, /redirect.*NavigationPrecommitController/);
	assert.match(redirectErr.message, /origin 'null'/);

	// Rewritable relative URL is resolved against baseHref and routed via plain().
	let received = null;
	const out = precommitRedirect(
		client,
		[
			function (...args) {
				received = args;
				return 'ok';
			},
			null,
			['next?a=1', { history: 'push' }],
		],
		() => true,
		(u) => `routed:${u.href}`,
	);
	assert.equal(out, 'ok');
	assert.deepEqual(received, [
		'routed:https://example.com/app/next?a=1',
		{ history: 'push' },
	]);

	// Non-rewritable URL probes target with 'http://[' (SyntaxError) then throws SecurityError.
	const probed = [];
	assert.throws(
		() =>
			precommitRedirect(
				client,
				[
					(u) => {
						probed.push(u);
						const err = new Error('Invalid URL');
						err.name = 'SyntaxError';
						throw err;
					},
					null,
					['https://evil.example/'],
				],
				() => false,
				(u) => u.href,
			),
		(err) => err && err.name === 'SecurityError',
	);
	assert.deepEqual(probed, ['http://[']);
});
