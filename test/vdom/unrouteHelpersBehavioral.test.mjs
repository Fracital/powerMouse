import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					routedPrefix,
					scopePrefix,
					realmOrigin,
					unrouteURL,
					computedURL,
					unrouteText,
					unrouteCSS,
				} from './src/inject/modules/Unroute.ts';
				export { LINK_SEGMENT } from './src/visited.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'unroute-stubs',
				setup(build) {
					const stubs = [
						[/\.\.\/Client$/, 'Client'],
						[/\.\.\/Module$/, 'Module'],
						[/\.\.\/dom\/blobLoads$/, 'blobLoads'],
						[/\.\.\/nativeErrors$/, 'nativeErrors'],
						[/\.\.\/ownCollections$/, 'ownCollections'],
						[/\.\.\/positionParts$/, 'positionParts'],
						[/\.\.\/reportParts$/, 'reportParts'],
						[/\.\/Proxy$/, 'Proxy'],
						[/\.\/ResourceBuffer$/, 'ResourceBuffer'],
						[/\.\.\/\.\.\/routeURL$/, 'routeURL'],
						[/\.\.\/\.\.\/functionSource$/, 'functionSource'],
						[/\.\.\/\.\.\/transport\/messages$/, 'messages'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							blobLoads: `export const blobLoads = new Set();`,
							nativeErrors: `export const skippedFrames = new WeakSet();`,
							ownCollections: `
								export class LazyWeakMap extends WeakMap {}
								export class LazyWeakSet extends WeakSet {}
							`,
							positionParts: `
								export function placeOf() { return null; }
								export const positionParts = {};
							`,
							reportParts: `export const reportParts = {};`,
							Proxy: `export default class ProxyModule {}`,
							ResourceBuffer: `export default class ResourceBufferModule {}`,
							functionSource: `export function originalSource() { return null; }`,
							messages: `export const workerErrorKey = '__wk';`,
							routeURL: `
								export const ROUTE_PROTOCOLS = ['http:', 'https:'];
								export function pageBlobURL(url) {
									return url.startsWith('blob:https://proxy.test/')
										? 'blob:https://example.test/' + url.slice('blob:https://proxy.test/'.length)
										: url;
								}
								export function linkRouteURL(rest, codec) {
									try {
										return new URL(codec.decode(rest));
									} catch {
										return null;
									}
								}
								export function parseRoutedURL(url, codec, prefix) {
									if (!url.startsWith(prefix)) throw new Error('bad prefix');
									const body = url.slice(prefix.length).split('#')[0];
									const slash = body.indexOf('/');
									if (slash === -1) throw new Error('bad route');
									const encoded = body.slice(slash + 1);
									return { url: new URL(codec.decode(encoded)) };
								}
							`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const codec = {
	encode: (s) => encodeURIComponent(s),
	decode: (s) => decodeURIComponent(s),
};

function makeClient(overrides = {}) {
	return {
		isDOM: true,
		directory: '/stomp/tab1/',
		scope: '/stomp/',
		codec,
		url: {
			url: new URL('https://example.test/page'),
			toString: () => 'https://example.test/page',
		},
		baseURI: 'https://proxy.test/stomp/tab1/html/x',
		realOrigin: () => 'https://proxy.test',
		originOf: (u) => new URL(String(u)).origin,
		global: {
			location: {
				origin: 'https://proxy.test',
				href: 'https://proxy.test/stomp/tab1/html/x',
			},
		},
		...overrides,
	};
}

test('Unroute prefixes, unrouteURL, and computedURL decode routes, links, sibling tabs, and fragments', async () => {
	const {
		routedPrefix,
		scopePrefix,
		realmOrigin,
		unrouteURL,
		computedURL,
		LINK_SEGMENT,
	} = await loadModule();

	const client = makeClient();
	assert.equal(routedPrefix(client), 'https://proxy.test/stomp/tab1/');
	assert.equal(scopePrefix(client), 'https://proxy.test/stomp/');
	assert.equal(realmOrigin(client), 'https://proxy.test');

	// Opaque DOM location falls back to baseURI
	const srcdocClient = makeClient({
		global: { location: { origin: 'null', href: 'about:srcdoc' } },
	});
	assert.equal(routedPrefix(srcdocClient), 'https://proxy.test/stomp/tab1/');

	// Non-scope URL passes through unchanged
	assert.equal(
		unrouteURL(client, 'https://other.test/a'),
		'https://other.test/a',
	);

	// Internal asset under scope without controller segment returns null
	assert.equal(
		unrouteURL(client, 'https://proxy.test/stomp/injectDocument.js'),
		null,
	);

	// Same controller route
	const routed = `https://proxy.test/stomp/tab1/js/${codec.encode('https://example.test/app.js')}`;
	assert.equal(unrouteURL(client, routed), 'https://example.test/app.js');

	// Sibling controller route
	const sibling = `https://proxy.test/stomp/tab2/js/${codec.encode('https://example.test/sib.js')}`;
	assert.equal(unrouteURL(client, sibling), 'https://example.test/sib.js');

	// Link route
	const link = `https://proxy.test/stomp/${LINK_SEGMENT}/${codec.encode('https://example.test/nav')}`;
	assert.equal(unrouteURL(client, link), 'https://example.test/nav');

	// CSS #url(...) fragment preserved
	const withFrag = `https://proxy.test/stomp/tab1/binary/${codec.encode('https://example.test/img.svg')}#url(/img.svg#icon)`;
	assert.equal(
		unrouteURL(client, withFrag),
		'https://example.test/img.svg#icon',
	);

	// computedURL resolves non-routed #url(...) against client.url
	assert.equal(
		computedURL(client, 'blob:https://proxy.test/1#url(/bg.png)'),
		'https://example.test/bg.png',
	);
	assert.equal(computedURL(client, 'https://plain.test/x.png'), null);
});

test('Unroute unrouteText and unrouteCSS unroute stacks, quotes, blob URLs, and CSS tokens', async () => {
	const { unrouteText, unrouteCSS } = await loadModule();
	const client = makeClient();

	const target = 'https://example.test/app.js';
	const routed = `https://proxy.test/stomp/tab1/js/${codec.encode(target)}`;

	// V8 stack frame preserves :line:column
	assert.equal(
		unrouteText(client, `    at run (${routed}:12:34)`),
		`    at run (${target}:12:34)`,
	);

	// Quoted module specifier path unrouted
	assert.equal(
		unrouteText(
			client,
			`The requested module '/stomp/tab1/js/${codec.encode(target)}' failed`,
		),
		`The requested module '${target}' failed`,
	);

	// blob: proxy origin rewritten to real origin
	assert.equal(
		unrouteText(client, 'at blob:https://proxy.test/uuid-1'),
		'at blob:https://example.test/uuid-1',
	);

	// unrouteCSS leaves plain CSS unchanged
	assert.equal(unrouteCSS(client, 'color: red'), 'color: red');

	// unrouteCSS restores raw token and serialized token
	const css = `background: url("${routed}#url('/a.png')");`;
	assert.equal(unrouteCSS(client, css, false), "background: url('/a.png');");
	assert.equal(unrouteCSS(client, css, true), 'background: url("/a.png");');

	// unrouteCSS handles markup-escaped &quot; attribute values
	const markup = `url(&quot;${routed}#url(&quot;/a.png?x=1&amp;y=2&quot;)&quot;)`;
	assert.equal(
		unrouteCSS(client, markup, false),
		'url(&quot;/a.png?x=1&amp;y=2&quot;)',
	);

	// unrouteCSS leaves non-routed target untouched
	const foreign = 'background: url("https://other.test/x#url(/y)");';
	assert.equal(unrouteCSS(client, foreign, false), foreign);
});
