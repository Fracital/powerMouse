import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { linkRoute, parseLinkRoute, contextText, opaqueContext, isLinkRoute } from './src/visited.ts';
				export { XORCodec } from './src/Codecs.ts';
			`,
			loader: 'ts',
			resolveDir: process.cwd(),
		},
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

test('visited linkRoute and parseLinkRoute roundtrip XOR routes, strip userinfo, and preserve contexts', async () => {
	const {
		linkRoute,
		parseLinkRoute,
		contextText,
		opaqueContext,
		isLinkRoute,
		XORCodec,
	} = await loadModules();

	const codec = new XORCodec('0123456789abcdef');
	const scope = '/stomp/';
	const publicSuffix = (host) => {
		const parts = host.split('.');
		return parts.length <= 2 ? host : parts.slice(-1).join('.');
	};

	// Same-site context strips userinfo and preserves query + fragment.
	const target = new URL('https://user:pw@sub.example.com/page?a=1#section');
	const sameCtx = contextText(
		{ frame: 'https://sub.example.com', top: 'https://example.com' },
		publicSuffix,
	);
	assert.equal(sameCtx, 'https://sub.example.com');
	const route = linkRoute(scope, codec, sameCtx, target);
	assert.equal(isLinkRoute(route, scope), true);
	const parsed = parseLinkRoute(route, codec, scope, publicSuffix);
	assert.ok(parsed);
	assert.deepEqual(parsed.context, {
		frame: 'https://sub.example.com',
		top: 'https://example.com',
	});
	assert.equal(parsed.url.href, 'https://sub.example.com/page?a=1#section');
	assert.equal(parsed.url.username, '');
	assert.equal(parsed.url.password, '');

	// Cross-site context preserves ^<top>.
	const crossCtx = contextText(
		{ frame: 'https://frame.other.test', top: 'https://top.example.com' },
		publicSuffix,
	);
	assert.equal(crossCtx, 'https://frame.other.test^https://top.example.com');
	const crossRoute = linkRoute(
		scope,
		codec,
		crossCtx,
		new URL('https://dest.example.org/doc'),
	);
	const crossParsed = parseLinkRoute(crossRoute, codec, scope, publicSuffix);
	assert.deepEqual(crossParsed?.context, {
		frame: 'https://frame.other.test',
		top: 'https://top.example.com',
	});
	assert.equal(crossParsed?.url.href, 'https://dest.example.org/doc');

	// Opaque context roundtrips as null:<nonce>.
	const opaque = opaqueContext('abc123');
	assert.equal(opaque, 'null:abc123');
	const opaqueRoute = linkRoute(
		scope,
		codec,
		opaque,
		new URL('https://example.com/'),
	);
	const opaqueParsed = parseLinkRoute(opaqueRoute, codec, scope, publicSuffix);
	assert.deepEqual(opaqueParsed?.context, {
		frame: 'null',
		top: 'null:abc123',
	});
	assert.equal(opaqueParsed?.url.href, 'https://example.com/');

	// Non-link routes return null.
	assert.equal(
		parseLinkRoute('/stomp/abc/html/foo', codec, scope, publicSuffix),
		null,
	);
});
