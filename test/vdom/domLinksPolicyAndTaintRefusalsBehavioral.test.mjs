import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [repoRoot + '/' + relEntry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('taintRefusals formats texture, VideoFrame, and OffscreenCanvas messages', async () => {
	const mod = await bundleAndImport('src/inject/dom/taintRefusals.ts');

	assert.equal(
		mod.textureRefusal('texImage2D', 'WebGLRenderingContext', 'image'),
		"Failed to execute 'texImage2D' on 'WebGLRenderingContext': The image element contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		mod.textureRefusal('texImage2D', 'WebGL2RenderingContext', 'svgImage'),
		"Failed to execute 'texImage2D' on 'WebGL2RenderingContext': The image element contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		mod.textureRefusal('texImage2D', 'WebGL2RenderingContext', 'video'),
		"Failed to execute 'texImage2D' on 'WebGL2RenderingContext': The video element contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		mod.textureRefusal('texImage2D', 'WebGL2RenderingContext', 'canvas'),
		"Failed to execute 'texImage2D' on 'WebGL2RenderingContext': The canvas element contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		mod.textureRefusal('texImage2D', 'WebGL2RenderingContext', 'other'),
		"Failed to execute 'texImage2D' on 'WebGL2RenderingContext': The source image contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		mod.videoFrameRefusal(),
		"Failed to construct 'VideoFrame': VideoFrames can't be created from tainted sources.",
	);

	class FakeOffscreenCanvas {}
	const oldMsg = await mod.exportRefusal(
		{ OffscreenCanvas: FakeOffscreenCanvas },
		() => Promise.reject(new Error('No "OffscreenCanvas" context')),
	);
	assert.equal(
		oldMsg,
		"Failed to execute 'convertToBlob' on 'OffscreenCanvas': Tainted \"OffscreenCanvas\" may not be exported.",
	);
	const newMsg = await mod.exportRefusal(
		{ OffscreenCanvas: FakeOffscreenCanvas },
		() => Promise.reject(new Error('No OffscreenCanvas context')),
	);
	assert.equal(
		newMsg,
		"Failed to execute 'convertToBlob' on 'OffscreenCanvas': A tainted OffscreenCanvas may not be exported.",
	);
});

test('clickedLink, baseTarget, and SAME_FRAME resolve links and memoize capture phase', async () => {
	const mod = await bundleAndImport('src/inject/dom/links.ts');
	assert.deepEqual(mod.SAME_FRAME, [
		'',
		'_self',
		'_top',
		'_parent',
		'_unfencedtop',
	]);

	class FakeEl {
		constructor(nodeName, attrs = {}) {
			this.nodeName = nodeName;
			this.attrs = attrs;
		}
		hasAttribute(name) {
			return Object.hasOwn(this.attrs, name);
		}
	}
	const span = new FakeEl('SPAN');
	const aNoHref = new FakeEl('A');
	const area = new FakeEl('AREA', { href: '/x', download: '' });
	const aPlain = new FakeEl('A', { href: '/y' });

	let pathCalls = 0;
	const event1 = {
		eventPhase: 1,
		composedPath: () => {
			pathCalls += 1;
			return [span, aNoHref, area, aPlain];
		},
	};
	const g = { Element: FakeEl };

	assert.equal(mod.clickedLink(g, event1), area);
	assert.equal(pathCalls, 1);
	// Cached hit in capture phase avoids calling composedPath again.
	assert.equal(mod.clickedLink(g, event1, 'download'), area);
	assert.equal(pathCalls, 1);

	const eventNoMatch = {
		eventPhase: 1,
		composedPath: () => [span, aNoHref],
	};
	assert.equal(mod.clickedLink(g, eventNoMatch), undefined);

	assert.equal(
		mod.baseTarget({
			querySelector: () => ({ getAttribute: () => '_blank' }),
		}),
		'_blank',
	);
	assert.equal(mod.baseTarget({ querySelector: () => null }), '');
});

test('sourcePolicy honors rel=noreferrer, form submitter owners, and valid referrerpolicy values', async () => {
	const mod = await bundleAndImport('src/inject/dom/sourcePolicy.ts');
	const el = (nodeName, attrs = {}, extra = {}) => ({
		nodeName,
		getAttribute: (k) => (Object.hasOwn(attrs, k) ? attrs[k] : null),
		...extra,
	});

	assert.equal(mod.sourcePolicy(null), '');
	assert.equal(
		mod.sourcePolicy(el('A', { rel: 'noopener NoReferrer' })),
		'no-referrer',
	);
	assert.equal(mod.sourcePolicy(el('A', { rel: 'notnoreferrer' })), '');
	assert.equal(
		mod.sourcePolicy(el('A', { referrerpolicy: 'Origin' })),
		'origin',
	);
	assert.equal(mod.sourcePolicy(el('A', { referrerpolicy: 'toString' })), '');
	assert.equal(mod.sourcePolicy(el('A', { referrerpolicy: 'bogus' })), '');

	const form = el('FORM', { rel: 'noreferrer' });
	const button = el('BUTTON', {}, { form });
	assert.equal(mod.sourcePolicy(button), 'no-referrer');
	// Non-link elements do not apply referrerpolicy.
	assert.equal(
		mod.sourcePolicy(el('FORM', { referrerpolicy: 'no-referrer' })),
		'',
	);
});
