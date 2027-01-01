import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export {
			locationURL,
			filterNativeRequestHeaders,
			REDIRECT_STATUSES,
			filterResponseHeaders,
			browserBytes,
		} from './src/server/filterHeaders.ts';
		export {
			useDialers,
			allowCallToken,
			isCallPagePath,
			isCallPage,
			callPageResponse,
			isCall,
			callable,
			calledClient,
			callingClient,
		} from './src/server/called.ts';
		export { CALL_HEADER, CALL_TOKEN_DIGITS, BYTES_MARKER } from './src/transport/messages.ts';
	`;
	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-filter-called.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('filterHeaders: stripped binding headers, redirect Location rewrite, singleContentType, locationURL, browserBytes', async () => {
	const {
		locationURL,
		filterNativeRequestHeaders,
		REDIRECT_STATUSES,
		filterResponseHeaders,
		browserBytes,
		BYTES_MARKER,
	} = await loadModules();

	assert.deepEqual(REDIRECT_STATUSES, [301, 302, 303, 307, 308]);

	const base = new URL('https://site.example/dir/page');
	assert.equal(locationURL('/next', base)?.href, 'https://site.example/next');
	// High byte escaped as %FF rather than UTF-8
	assert.equal(
		locationURL('/p/\xff', base)?.href,
		'https://site.example/p/%FF',
	);
	assert.equal(locationURL('http://[::1', base), null);

	const stompUrl = { url: base };
	const respHeaders = new Headers({
		'content-security-policy': "default-src 'self'",
		'strict-transport-security': 'max-age=3600',
		'set-cookie': 'a=1',
		'cross-origin-embedder-policy': 'require-corp',
		'x-content-type-options': 'nosniff',
		'reporting-endpoints': 'csp="https://r.example"',
		'content-type': 'application/octet-stream; charset=utf-8, text/javascript',
		location: '/redirected',
		'x-keep': 'yes',
	});

	// On 302, Location is rewritten and binding headers are stripped; last valid Content-Type wins
	const filtered302 = filterResponseHeaders(
		respHeaders,
		302,
		stompUrl,
		(target) => `/routed/${target.url.href}`,
	);
	assert.equal(filtered302.get('content-security-policy'), null);
	assert.equal(filtered302.get('strict-transport-security'), null);
	assert.equal(filtered302.get('set-cookie'), null);
	assert.equal(filtered302.get('cross-origin-embedder-policy'), null);
	assert.equal(filtered302.get('x-content-type-options'), null);
	assert.equal(filtered302.get('reporting-endpoints'), null);
	assert.equal(
		filtered302.get('location'),
		'/routed/https://site.example/redirected',
	);
	assert.equal(filtered302.get('content-type'), 'text/javascript');
	assert.equal(filtered302.get('x-keep'), 'yes');

	// On 200, Location is left untouched
	const filtered200 = filterResponseHeaders(
		new Headers({
			location: '/raw',
			'content-type': 'text/html; charset=iso-8859-1, text/html',
		}),
		200,
		stompUrl,
		() => assert.fail('must not rewrite Location on 200'),
	);
	assert.equal(filtered200.get('location'), '/raw');
	assert.equal(filtered200.get('content-type'), 'text/html;charset=iso-8859-1');

	// filterNativeRequestHeaders calls additionalFilter
	let sawExtra = false;
	const nativeReq = filterNativeRequestHeaders(
		new Headers({ accept: '*/*' }),
		stompUrl,
		(_src, dst) => {
			sawExtra = true;
			dst.set('x-added', '1');
		},
	);
	assert.equal(sawExtra, true);
	assert.equal(nativeReq.get('x-added'), '1');

	// browserBytes rewrites non-ASCII Content-Disposition to filename* and appends BYTES_MARKER
	const dispHeaders = new Headers({
		'content-disposition': 'attachment; filename="caf\xc3\xa9.txt"',
		'x-note': 'hi\xff',
		'server-timing': 'site;dur=1',
	});
	browserBytes(dispHeaders, base, false);
	const cd = dispHeaders.get('content-disposition');
	assert.ok(cd?.includes("filename*=UTF-8''caf%C3%A9.txt"));
	const st = dispHeaders.get('server-timing') ?? '';
	assert.ok(st.includes(BYTES_MARKER));
	assert.ok(st.includes('content-disposition:'));
	assert.ok(st.includes('x-note:'));
});

test('called: dialers, allowCallToken, isCallPage, isCall, callable, and callPageResponse', async () => {
	const {
		useDialers,
		allowCallToken,
		isCallPagePath,
		isCallPage,
		callPageResponse,
		isCall,
		callable,
		calledClient,
		callingClient,
		CALL_HEADER,
		CALL_TOKEN_DIGITS,
	} = await loadModules();

	const prevSelf = globalThis.self;
	globalThis.self = {
		location: { origin: 'https://proxy.example', protocol: 'https:' },
	};

	try {
		useDialers(() => [
			{
				directory: '/stomp/d1/',
				config: {
					scope: '/stomp/',
					directory: '/stomp/d1/',
					dialing: true,
					assets: { callPage: 'call.html' },
				},
			},
			{
				directory: '/stomp/off/',
				config: {
					scope: '/stomp/',
					directory: '/stomp/off/',
					dialing: false,
				},
			},
		]);

		assert.equal(isCallPagePath('/stomp/call.html'), true);
		assert.equal(isCallPagePath('/stomp/other.html'), false);
		assert.equal(isCallPage('https://proxy.example/stomp/call.html'), true);
		assert.equal(isCallPage('https://proxy.example/stomp/call.html?2'), true);
		assert.equal(
			isCallPage('https://proxy.example/stomp/call.html?abc'),
			false,
		);
		assert.equal(isCallPage('https://other.example/stomp/call.html'), false);

		const pageRes = callPageResponse('/stomp/call.html');
		assert.ok(pageRes);
		assert.equal(pageRes.headers.get('cache-control'), 'no-store');
		assert.equal(pageRes.headers.get('origin-agent-cluster'), '?1');
		assert.equal(callPageResponse('/stomp/missing.html'), null);

		const goodTok = 'a'.repeat(CALL_TOKEN_DIGITS);
		assert.equal(
			allowCallToken('short', 'https://proxy.example/stomp/d1/x', '/stomp/d1/'),
			false,
		);
		assert.equal(allowCallToken(goodTok, 'not-a-url', '/stomp/d1/'), false);
		assert.equal(
			allowCallToken(
				goodTok,
				'https://proxy.example/stomp/d1/x#h',
				'/stomp/d1/',
			),
			true,
		);
		// Duplicate token rejected
		assert.equal(
			allowCallToken(goodTok, 'https://proxy.example/stomp/d1/x', '/stomp/d1/'),
			false,
		);

		assert.equal(
			isCall(
				new Request('https://proxy.example/x', {
					headers: { [CALL_HEADER]: 'navigate' },
				}),
			),
			true,
		);
		assert.equal(isCall(new Request('https://proxy.example/x')), false);

		const lookup = (pathname) =>
			pathname.startsWith('/stomp/d1/')
				? { directory: '/stomp/d1/', config: { dialing: true } }
				: undefined;
		assert.equal(
			callable('https://proxy.example/stomp/d1/page?q=1', lookup),
			true,
		);
		assert.equal(
			callable('https://proxy.example/stomp/off/page', lookup),
			false,
		);
		assert.equal(callable('not-a-url', lookup), false);

		assert.equal(calledClient('unknown'), false);
		assert.equal(callingClient('unknown'), false);
	} finally {
		globalThis.self = prevSelf;
	}
});
