import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('dom/mediaArtwork: routes http(s) artwork and unroutes frozen artworkView', async () => {
	const { routedArtwork, artworkView } = await bundleAndImport(
		'src/inject/dom/mediaArtwork.ts',
	);
	const { Base64Codec } = await bundleAndImport('src/Codecs.ts');
	const StompURL = (await bundleAndImport('src/StompURL.ts')).default;
	const codec = new Base64Codec('');
	const clientUrl = new StompURL(
		'https://media.test/player/',
		codec,
		'/stomp/k1/',
	);
	const client = {
		url: clientUrl,
		baseHref: 'https://media.test/player/',
		directory: '/stomp/k1/',
		scope: '/stomp/',
		codec,
		isDOM: true,
		global: { location: { origin: 'https://proxy.test' } },
	};

	assert.equal(routedArtwork(client, null), null);
	const nonIterable = {};
	assert.equal(routedArtwork(client, nonIterable), nonIterable);

	const routed = routedArtwork(client, [
		null,
		{ src: 'cover.png', sizes: '512x512', type: 'image/png' },
		{ src: 'data:image/png;base64,AAAA' },
		{ src: 'http://[::1' },
	]);
	assert.equal(routed.length, 4);
	assert.equal(routed[0], null);
	assert.match(routed[1].src, /^\/stomp\/k1\/binary\//);
	assert.equal(routed[1].sizes, '512x512');
	assert.equal(routed[1].type, 'image/png');
	assert.equal(routed[2].src, 'data:image/png;base64,AAAA');
	assert.equal(routed[3].src, 'http://[::1');

	const view = artworkView(client, [
		{ src: `https://proxy.test${routed[1].src}`, sizes: '512x512' },
		{ src: 'data:image/png;base64,BBBB' },
	]);
	assert.equal(Object.isFrozen(view), true);
	assert.equal(Object.isFrozen(view[0]), true);
	assert.equal(view[0].src, 'https://media.test/player/cover.png');
	assert.equal(view[0].sizes, '512x512');
	assert.equal(view[1].src, 'data:image/png;base64,BBBB');
});

test('dom/links: SAME_FRAME, baseTarget, and clickedLink capture caching', async () => {
	const { SAME_FRAME, baseTarget, clickedLink } = await bundleAndImport(
		'src/inject/dom/links.ts',
	);
	assert.deepEqual(SAME_FRAME, [
		'',
		'_self',
		'_top',
		'_parent',
		'_unfencedtop',
	]);

	assert.equal(
		baseTarget({
			querySelector: (sel) =>
				sel === 'base[target]' ? { getAttribute: () => '_blank' } : null,
		}),
		'_blank',
	);
	assert.equal(baseTarget({ querySelector: () => null }), '');

	class FakeElement {
		constructor(nodeName, attrs = {}) {
			this.nodeName = nodeName;
			this._attrs = attrs;
		}
		hasAttribute(name) {
			return name in this._attrs;
		}
	}
	const fakeGlobal = { Element: FakeElement };
	const span = new FakeElement('SPAN');
	const area = new FakeElement('AREA', { href: '/x' });
	const anchor = new FakeElement('A', { href: '/y', download: 'f.txt' });
	let composedCalls = 0;
	const event = {
		eventPhase: 1,
		composedPath() {
			composedCalls++;
			return [span, area, anchor];
		},
	};

	assert.equal(clickedLink(fakeGlobal, event), area);
	assert.equal(composedCalls, 1);
	// Cached hit during capture phase without re-calling composedPath.
	assert.equal(clickedLink(fakeGlobal, event), area);
	assert.equal(composedCalls, 1);
	// Asking for `also='download'` skips `area` and finds `anchor`.
	assert.equal(clickedLink(fakeGlobal, event, 'download'), anchor);
	assert.equal(composedCalls, 2);
});
