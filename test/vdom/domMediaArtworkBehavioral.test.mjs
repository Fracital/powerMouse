import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleMediaArtwork() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/mediaArtwork.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-artwork-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/routeURL$/ }, () => ({
						path: 'stub-route',
						namespace: 'stub-route',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-route' }, () => ({
						contents: `export function routeBinary(u) { return 'https://proxy.test/stomp/binary/' + encodeURIComponent(u.href); }`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\.\/\.\.\/StompURL$/ }, () => ({
						path: 'stub-stompurl',
						namespace: 'stub-stompurl',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-stompurl' }, () => ({
						contents: `export default { from(u) { return u; } };`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\.\/modules\/Unroute$/ }, () => ({
						path: 'stub-unroute',
						namespace: 'stub-unroute',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-unroute' }, () => ({
						contents: `
							export function unrouteURL(_c, href) {
								const p = 'https://proxy.test/stomp/binary/';
								return href.startsWith(p) ? decodeURIComponent(href.slice(p.length)) : null;
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('routedArtwork routes http(s) URLs and passes through non-iterables, primitives, and non-http schemes', async () => {
	const { routedArtwork } = await bundleMediaArtwork();
	const client = {
		baseHref: 'https://media.test/album/index.html',
		url: {},
	};

	assert.equal(routedArtwork(client, null), null);
	assert.equal(routedArtwork(client, 'bad'), 'bad');
	const nonIterable = { a: 1 };
	assert.equal(routedArtwork(client, nonIterable), nonIterable);

	const input = [
		null,
		{ src: 'cover.png', sizes: '512x512', type: 'image/png' },
		{ src: 'data:image/png;base64,AA==' },
		{ src: 'http://[' },
	];
	const out = routedArtwork(client, input);
	assert.equal(out[0], null);
	assert.deepEqual(out[1], {
		src:
			'https://proxy.test/stomp/binary/' +
			encodeURIComponent('https://media.test/album/cover.png'),
		sizes: '512x512',
		type: 'image/png',
	});
	assert.equal(out[2], input[2]);
	assert.equal(out[3], input[3]);
});

test('artworkView unroutes strings and returns deeply frozen array entries', async () => {
	const { artworkView } = await bundleMediaArtwork();
	const client = {};
	const list = [
		{
			src:
				'https://proxy.test/stomp/binary/' +
				encodeURIComponent('https://media.test/cover.jpg'),
			sizes: '96x96',
		},
		{ src: 'https://direct.test/icon.png', type: 'image/png' },
		{ src: 123 },
	];

	const view = artworkView(client, list);
	assert.equal(Object.isFrozen(view), true);
	assert.equal(Object.isFrozen(view[0]), true);
	assert.equal(view[0].src, 'https://media.test/cover.jpg');
	assert.equal(view[0].sizes, '96x96');
	assert.equal(view[1].src, 'https://direct.test/icon.png');
	assert.equal(view[2].src, 123);
});
