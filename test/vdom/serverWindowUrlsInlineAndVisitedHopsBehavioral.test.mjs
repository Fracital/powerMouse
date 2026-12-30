import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-windowurls-inline-visited-entry.mjs`;
const bundle = `${outDir}server-windowurls-inline-visited.mjs`;

writeFileSync(
	entry,
	`export { addWindowRoutes, windowURL } from ${JSON.stringify(`${root}src/server/windowURLs.ts`)};
export { INLINE_MAX, INLINE_TOKEN, isInlineToken, putInline, takeInline } from ${JSON.stringify(`${root}src/server/inline.ts`)};
export { rememberVisitedHop, visitedArrived, takeVisitedHop } from ${JSON.stringify(`${root}src/server/visitedHops.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	addWindowRoutes,
	windowURL,
	INLINE_MAX,
	INLINE_TOKEN,
	isInlineToken,
	putInline,
	takeInline,
	rememberVisitedHop,
	visitedArrived,
	takeVisitedHop,
} = await import(pathToFileURL(bundle).href);

test('windowURLs resolves registered routes, skips about/blob, and caches results', () => {
	assert.equal(windowURL('https://host.example/stomp/a'), null);
	assert.equal(windowURL('about:blank'), null);
	assert.equal(windowURL('blob:https://host.example/123'), null);

	let calls = 0;
	addWindowRoutes('/stomp/1/', (url) => {
		calls++;
		if (url.startsWith('https://host.example/stomp/1/html/'))
			return 'https://target.example/page';
		if (url.startsWith('https://host.example/stomp/1/bad/')) return 'not-a-url';
		return undefined;
	});

	const first = windowURL('https://host.example/stomp/1/html/abc');
	assert.equal(first?.href, 'https://target.example/page');
	const second = windowURL('https://host.example/stomp/1/html/abc');
	assert.equal(second?.href, 'https://target.example/page');
	assert.equal(calls, 1);

	assert.equal(windowURL('https://host.example/stomp/1/bad/x'), null);
	assert.equal(windowURL('https://host.example/other/'), null);
});

test('inline validates tokens, serves once per directory, and resolves racing takeInline', async () => {
	assert.ok(INLINE_MAX > 0);
	const goodToken = 'AbCdEfGhIjKlMnOpQrSt_-';
	assert.equal(INLINE_TOKEN.test(goodToken), true);
	assert.equal(isInlineToken(goodToken), true);
	assert.equal(isInlineToken('short'), false);
	assert.equal(isInlineToken('AbCdEfGhIjKlMnOpQrSt+='), false);

	// Put before take: matching directory succeeds once
	putInline(goodToken, {
		directory: '/stomp/d1/',
		markup: '<p>hi</p>',
		url: 'https://example.com/',
	});
	const taken = await takeInline(goodToken, '/stomp/d1/');
	assert.equal(taken?.markup, '<p>hi</p>');

	// Foreign directory consumes and returns null
	putInline(goodToken, {
		directory: '/stomp/d1/',
		markup: '<p>secret</p>',
		url: 'https://example.com/',
	});
	assert.equal(await takeInline(goodToken, '/stomp/other/'), null);

	// Take before put: resolves when putInline arrives
	const raceToken = '1234567890123456789012';
	const pending = takeInline(raceToken, '/stomp/d2/');
	putInline(raceToken, {
		directory: '/stomp/d2/',
		markup: '<p>race</p>',
		url: 'https://example.com/r',
	});
	assert.equal((await pending)?.markup, '<p>race</p>');
});

test('visitedHops strips fragments, enforces single-use take, and validates visitedArrived', () => {
	const hop = {
		context: { frame: 'https://a.example/', top: 'https://top.example/' },
		directory: '/stomp/1/',
		nested: false,
		hops: 2,
		crossed: true,
	};
	rememberVisitedHop('https://host.example/route#frag', hop);
	assert.equal(takeVisitedHop('https://host.example/route')?.hops, 2);
	assert.equal(takeVisitedHop('https://host.example/route'), null);

	// Invalid shapes ignored
	visitedArrived('https://host.example/invalid', { hop: { hops: -1 } });
	visitedArrived('https://host.example/invalid', {
		hop: { context: { frame: 'a', top: 'b' }, hops: 1.5 },
	});
	assert.equal(takeVisitedHop('https://host.example/invalid'), null);

	// Valid arrival stored and retrieved
	visitedArrived('https://host.example/ok#h', { hop });
	const arrived = takeVisitedHop('https://host.example/ok');
	assert.equal(arrived?.directory, '/stomp/1/');
	assert.equal(arrived?.nested, false);
	assert.equal(arrived?.crossed, true);
});
