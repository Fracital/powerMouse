import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRouter() {
	const entry = path.resolve('src/server/Router.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('Router match preserves insertion order with fallback regexes and strips query/hash/marks', async () => {
	const { default: Router } = await loadRouter();
	const router = new Router('/stomp/');
	const make = (label) => async () => new Response(label);

	// Fallback regex registered before literal-prefix bucket route must still win first
	const fallbackFirst = /^\/js\/special/;
	const literalJs = /^\/js\//;
	const caseInsensitive = /^\/css\//i;
	router.routes.set(fallbackFirst, make('fallback-first'));
	router.routes.set(literalJs, make('literal-js'));
	router.routes.set(caseInsensitive, make('ci-css'));

	const m1 = router.match(
		'https://proxy.test/stomp/js/special/a.js?v=1#frag?ignored',
	);
	assert.ok(m1 !== null);
	assert.equal(m1.url, '/js/special/a.js');
	assert.equal(await (await m1.handler()).text(), 'fallback-first');

	// ;m= and ;sri= marks stripped before matching route kind
	const m2 = router.match(
		'https://proxy.test/stomp/js;m=abc123;sri=sha256-xyz/app.js#top?x=2',
	);
	assert.ok(m2 !== null);
	assert.equal(m2.url, '/js/app.js');
	assert.equal(await (await m2.handler()).text(), 'literal-js');

	// Flagged regex goes to fallback list and still matches
	const m3 = router.match('https://proxy.test/stomp/CSS/main.css');
	assert.ok(m3 !== null);
	assert.equal(await (await m3.handler()).text(), 'ci-css');

	// URL with no path slash after origin
	assert.equal(router.match('https://proxy.test'), null);
	assert.equal(router.willRoute('https://proxy.test/stomp/unknown/x'), false);

	// Adding a new route after initial index build triggers rebuild
	router.routes.set(/^\/html\//, make('html'));
	assert.equal(router.willRoute('https://proxy.test/stomp/html/index'), true);
});

test('Router tryRoute returns handler response or throws NotFound', async () => {
	const { default: Router } = await loadRouter();
	const router = new Router('/stomp/');
	router.routes.set(/^\/ping$/, async (_req, url) => new Response(`ok:${url}`));

	const res = await router.tryRoute(
		new Request('https://proxy.test/stomp/ping?t=1'),
	);
	assert.equal(await res.text(), 'ok:/ping');

	await assert.rejects(
		() => router.tryRoute(new Request('https://proxy.test/stomp/nope')),
		/shouldn't have been routed/,
	);
});
