import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { StompRealm } from '../../dist/realm.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}wave14-google-popup-pos-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/index.ts';
			export { VirtualHTMLElement } from './src/vdom/mdnHtmlElements.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	VirtualDocument,
	VirtualHTMLElement,
	ScopedStyleEngine,
	LayoutGeometryCache,
	bindWorkerDomToRealm,
} = await import(pathToFileURL(bundlePath).href);

const offsetParentGetter = Object.getOwnPropertyDescriptor(
	VirtualHTMLElement.prototype,
	'offsetParent',
)?.get;
const offsetTopGetter = Object.getOwnPropertyDescriptor(
	VirtualHTMLElement.prototype,
	'offsetTop',
)?.get;
const offsetLeftGetter = Object.getOwnPropertyDescriptor(
	VirtualHTMLElement.prototype,
	'offsetLeft',
)?.get;

assert.equal(typeof offsetParentGetter, 'function');
assert.equal(typeof offsetTopGetter, 'function');
assert.equal(typeof offsetLeftGetter, 'function');

function readOffsetParent(el) {
	return offsetParentGetter.call(el);
}
function readOffsetTop(el) {
	return offsetTopGetter.call(el);
}
function readOffsetLeft(el) {
	return offsetLeftGetter.call(el);
}

function createSetup(extraBridgeOpts = {}) {
	const url = 'https://www.google.com/search?q=test';
	const doc = new VirtualDocument({ url });
	const styleEngine = new ScopedStyleEngine('wave14-google-popup-pos');
	const realm = new StompRealm({
		id: 'wave14-google-popup-pos',
		url,
		origin: 'https://www.google.com',
		isolationMode: 'vm',
	});
	const geometryCache = new LayoutGeometryCache();
	const bridge = bindWorkerDomToRealm(realm, {
		doc,
		styleEngine,
		geometryCache,
		url,
		origin: 'https://www.google.com',
		...extraBridgeOpts,
	});
	return { doc, styleEngine, realm, geometryCache, bridge };
}

describe('wave14 Google Settings g-popup positioning math', () => {
	test('offsetParent overrides body/html host offsetParentNodeId with stylesheet-positioned ancestor', () => {
		const extended = new Map();
		const { doc, styleEngine, geometryCache, bridge } = createSetup({
			getExtendedLayout: (nodeId) => extended.get(nodeId),
		});
		try {
			styleEngine.addStylesheet(
				'.Qe0THe.OLKT8d { position: absolute; top: -1000px; left: 0px; width: 0px; height: 0px; overflow: visible; }',
			);
			doc.parseHTML(`<!doctype html>
				<html>
					<body>
						<div class="Qe0THe OLKT8d">
							<div jsname="V68bde"></div>
						</div>
					</body>
				</html>`);
			const portal = doc.querySelector('.Qe0THe.OLKT8d');
			const popup = doc.querySelector('[jsname="V68bde"]');
			assert.ok(portal && popup && doc.body && doc.documentElement);

			geometryCache.writeGeometry(portal.nodeId, {
				x: 0,
				y: -1000,
				width: 0,
				height: 0,
				scrollTop: 0,
				scrollLeft: 0,
			});

			// Host mistakenly reports document.body as offsetParentNodeId.
			geometryCache.writeGeometry(popup.nodeId, {
				x: 1106.41,
				y: 516,
				width: 154,
				height: 190,
				scrollTop: 0,
				scrollLeft: 0,
			});
			extended.set(popup.nodeId, {
				offsetTop: 516,
				offsetLeft: 1106.41,
				offsetParentNodeId: doc.body.nodeId,
			});

			assert.equal(
				doc._readGeometry(popup.nodeId)?.offsetParentNodeId,
				doc.body.nodeId,
			);
			assert.equal(readOffsetParent(popup), portal);
			assert.equal(readOffsetTop(popup), 1516);
			assert.equal(readOffsetLeft(popup), 1106);

			// Host mistakenly reports document.documentElement as offsetParentNodeId.
			doc._layoutMutationVersion += 1;
			extended.set(popup.nodeId, {
				offsetTop: 516,
				offsetLeft: 1106.41,
				offsetParentNodeId: doc.documentElement.nodeId,
			});

			assert.equal(
				doc._readGeometry(popup.nodeId)?.offsetParentNodeId,
				doc.documentElement.nodeId,
			);
			assert.equal(readOffsetParent(popup), portal);
			assert.equal(readOffsetTop(popup), 1516);
			assert.equal(readOffsetLeft(popup), 1106);
		} finally {
			bridge.dispose();
		}
	});

	test('offsetTop/offsetLeft are relative to positioned ancestor when offsetParentNodeId is missing', () => {
		const { doc, styleEngine, geometryCache, bridge } = createSetup();
		try {
			styleEngine.addStylesheet(
				'.Qe0THe.OLKT8d { position: absolute; top: -1000px; left: 20px; }',
			);
			doc.parseHTML(`<!doctype html>
				<html>
					<body>
						<div class="Qe0THe OLKT8d">
							<div jsname="V68bde"></div>
						</div>
					</body>
				</html>`);
			const portal = doc.querySelector('.Qe0THe.OLKT8d');
			const popup = doc.querySelector('[jsname="V68bde"]');
			assert.ok(portal && popup);

			geometryCache.writeGeometry(portal.nodeId, {
				x: 20,
				y: -1000,
				width: 0,
				height: 0,
				scrollTop: 0,
				scrollLeft: 0,
			});
			geometryCache.writeGeometry(popup.nodeId, {
				x: 1106.41,
				y: 516,
				width: 154,
				height: 190,
				scrollTop: 0,
				scrollLeft: 0,
			});

			assert.equal(readOffsetParent(popup), portal);
			assert.equal(readOffsetTop(popup), 1516);
			assert.equal(readOffsetLeft(popup), 1086);
		} finally {
			bridge.dispose();
		}
	});

	test('offsetParent keeps explicit null and respects matching host offsetParentNodeId', () => {
		const extended = new Map();
		const { doc, styleEngine, geometryCache, bridge } = createSetup({
			getExtendedLayout: (nodeId) => extended.get(nodeId),
		});
		try {
			styleEngine.addStylesheet('.Qe0THe.OLKT8d { position: absolute; }');
			doc.parseHTML(`<!doctype html>
				<html>
					<body>
						<div class="Qe0THe OLKT8d">
							<div jsname="V68bde"></div>
						</div>
					</body>
				</html>`);
			const portal = doc.querySelector('.Qe0THe.OLKT8d');
			const popup = doc.querySelector('[jsname="V68bde"]');
			assert.ok(portal && popup);

			geometryCache.writeGeometry(popup.nodeId, {
				x: 100,
				y: 516,
				width: 154,
				height: 190,
				scrollTop: 0,
				scrollLeft: 0,
			});
			extended.set(popup.nodeId, {
				offsetTop: 1516,
				offsetLeft: 100,
				offsetParentNodeId: portal.nodeId,
			});
			assert.equal(readOffsetParent(popup), portal);
			assert.equal(readOffsetTop(popup), 1516);
			assert.equal(readOffsetLeft(popup), 100);

			doc._layoutMutationVersion += 1;
			extended.set(popup.nodeId, {
				offsetTop: 0,
				offsetLeft: 0,
				offsetParentNodeId: null,
			});
			assert.equal(readOffsetParent(popup), null);
		} finally {
			bridge.dispose();
		}
	});

	test('clearing display:none via style.cssText, setAttribute, or removeAttribute clears _isHiddenInTree and restores offsetWidth/offsetHeight', () => {
		const { doc, geometryCache, bridge } = createSetup();
		try {
			doc.parseHTML(`<!doctype html>
				<html>
					<body>
						<div jsname="V68bde" style="display: none;"></div>
					</body>
				</html>`);
			const popup = doc.querySelector('[jsname="V68bde"]');
			assert.ok(popup);

			geometryCache.writeGeometry(popup.nodeId, {
				x: 1106.41,
				y: 516,
				width: 154,
				height: 190,
				scrollTop: 0,
				scrollLeft: 0,
			});

			// Accessing popup.style initializes _style before clearing.
			assert.equal(popup.style.getPropertyValue('display'), 'none');
			assert.equal(popup._isHiddenInTree(), true);
			assert.equal(popup.offsetWidth, 0);
			assert.equal(popup.offsetHeight, 0);

			// 1. removeAttribute('style')
			popup.removeAttribute('style');
			assert.equal(popup._isHiddenInTree(), false);
			assert.equal(popup.offsetWidth, 154);
			assert.equal(popup.offsetHeight, 190);

			// 2. Re-hide and clear with style.cssText = ''
			popup.setAttribute('style', 'display: none;');
			assert.equal(popup._isHiddenInTree(), true);
			assert.equal(popup.offsetWidth, 0);
			popup.style.cssText = '';
			assert.equal(popup._isHiddenInTree(), false);
			assert.equal(popup.offsetWidth, 154);
			assert.equal(popup.offsetHeight, 190);

			// 3. Re-hide and clear with setAttribute('style', '')
			popup.style.setProperty('display', 'none');
			assert.equal(popup._isHiddenInTree(), true);
			popup.setAttribute('style', '');
			assert.equal(popup._isHiddenInTree(), false);
			assert.equal(popup.offsetWidth, 154);
			assert.equal(popup.offsetHeight, 190);

			// 4. Re-hide and clear with style.setProperty('display', '')
			popup.style.setProperty('display', 'none');
			assert.equal(popup._isHiddenInTree(), true);
			popup.style.setProperty('display', '');
			assert.equal(popup._isHiddenInTree(), false);
			assert.equal(popup.offsetWidth, 154);
			assert.equal(popup.offsetHeight, 190);
		} finally {
			bridge.dispose();
		}
	});
});
