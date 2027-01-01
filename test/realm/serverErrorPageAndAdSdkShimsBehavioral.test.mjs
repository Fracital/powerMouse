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

test('errorPage validates destinations, rejects cross-origin error pages, escapes scripts, and returns 502', async () => {
	const { isDocumentDestination, hostErrorPage } = await loadModule(
		'src/server/errorPage.ts',
	);

	assert.equal(isDocumentDestination('document'), true);
	assert.equal(isDocumentDestination('iframe'), true);
	assert.equal(isDocumentDestination('frame'), true);
	assert.equal(isDocumentDestination('script'), false);
	assert.equal(isDocumentDestination('image'), false);
	assert.equal(isDocumentDestination(''), false);

	const prevLocation = globalThis.location;
	const prevFetch = globalThis.fetch;
	let fetchCalls = 0;
	let responseHtml =
		'<html><head><title>Err</title></head><body>ok</body></html>';
	let responseOk = true;
	let cancelled = false;

	globalThis.location = { origin: 'https://proxy.test' };
	globalThis.fetch = async (href, init) => {
		fetchCalls++;
		assert.equal(href, 'https://proxy.test/error.html');
		assert.equal(init?.cache, 'no-store');
		return {
			ok: responseOk,
			body: {
				cancel: async () => {
					cancelled = true;
				},
			},
			text: async () => responseHtml,
		};
	};

	try {
		const info = {
			url: 'https://example.com/</script><script>alert(1)&x',
			status: 502,
			error: 'boom <tag>',
			kind: 'transport',
		};

		assert.equal(await hostErrorPage({}, info), null);
		assert.equal(
			await hostErrorPage({ errorPage: 'https://evil.test/err.html' }, info),
			null,
		);
		assert.equal(fetchCalls, 0);

		const res = await hostErrorPage({ errorPage: '/error.html' }, info, {
			client: 'cid-1',
		});
		assert.ok(res);
		assert.equal(res.status, 502);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		const text = await res.text();
		assert.equal(text.includes('</script><script>alert(1)'), false);
		assert.ok(text.includes('\\u003c/script\\u003e'));
		assert.ok(text.includes('cid-1'));
		assert.ok(text.indexOf('<head>') < text.indexOf('stompError'));

		// Missing <head> prepends the script cleanly.
		responseHtml = '<body>fallback</body>';
		const noHead = await hostErrorPage({ errorPage: '/error.html' }, info);
		assert.ok((await noHead.text()).startsWith('<script>'));

		// Non-OK fetch returns null and cancels the body.
		responseOk = false;
		assert.equal(await hostErrorPage({ errorPage: '/error.html' }, info), null);
		assert.equal(cancelled, true);
	} finally {
		globalThis.location = prevLocation;
		globalThis.fetch = prevFetch;
	}
});

test('matchAdSdkShim returns valid JS shims for known SDKs and null otherwise', async () => {
	const { matchAdSdkShim } = await loadModule('src/server/adSdkShims.ts');
	const decoder = new TextDecoder();

	const matches = [
		'https://securepubads.g.doubleclick.net/tag/js/gpt.js',
		'https://www.googletagservices.com/tag/js/gpt.js',
		'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
		'https://c.amazon-adsystem.com/aax2/apstag.js',
		'https://cdn.prebid.org/prebid.js',
	];
	for (const href of matches) {
		const bytes = matchAdSdkShim(new URL(href));
		assert.ok(bytes instanceof Uint8Array && bytes.length > 0, href);
		const source = decoder.decode(bytes);
		assert.doesNotThrow(() => new Function(source), href);
	}

	assert.equal(
		matchAdSdkShim(new URL('https://example.com/tag/js/gpt.js')),
		null,
	);
	assert.equal(
		matchAdSdkShim(new URL('https://securepubads.g.doubleclick.net/other.js')),
		null,
	);
});
