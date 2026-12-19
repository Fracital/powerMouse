import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { StompRealm } from '../../dist/realm.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}wave10-offset-parent-bundle.mjs`;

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
assert.equal(typeof offsetParentGetter, 'function');

function readOffsetParent(el) {
	return offsetParentGetter.call(el);
}

function createSetup(extraBridgeOpts = {}) {
	const url = 'https://www.google.com/search?q=test';
	const doc = new VirtualDocument({ url });
	const styleEngine = new ScopedStyleEngine('wave10-offset-parent');
	const realm = new StompRealm({
		id: 'wave10-offset-parent',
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

describe('wave10 offsetParent and hostExtendedLayout', () => {
	test('setGeometryReader merges getExtendedLayout when syncLayout is unavailable', () => {
		const extended = new Map();
		const { doc, geometryCache, bridge } = createSetup({
			getExtendedLayout: (nodeId) => extended.get(nodeId),
		});
		try {
			doc.parseHTML(
				'<!doctype html><html><body><div class="Qe0THe OLKT8d"><div jsname="V68bde"></div></div></body></html>',
			);
			const portal = doc.querySelector('.Qe0THe.OLKT8d');
			const popup = doc.querySelector('[jsname="V68bde"]');
			assert.ok(portal && popup);

			geometryCache.writeGeometry(popup.nodeId, {
				x: 100,
				y: 516,
				width: 220,
				height: 300,
				scrollTop: 0,
				scrollLeft: 0,
			});
			extended.set(popup.nodeId, {
				offsetTop: 1516,
				offsetLeft: 100,
				offsetParentNodeId: portal.nodeId,
				scrollWidth: 220,
				scrollHeight: 400,
				clientWidth: 220,
				clientHeight: 300,
			});

			const geom = doc._readGeometry(popup.nodeId);
			assert.ok(geom);
			assert.equal(geom.y, 516);
			assert.equal(geom.offsetTop, 1516);
			assert.equal(geom.offsetLeft, 100);
			assert.equal(geom.offsetParentNodeId, portal.nodeId);
			assert.equal(geom.scrollWidth, 220);
			assert.equal(geom.scrollHeight, 400);
			assert.equal(geom.clientWidth, 220);
			assert.equal(geom.clientHeight, 300);

			assert.equal(readOffsetParent(popup), portal);
			assert.equal(popup.offsetTop, 1516);
			assert.equal(popup.offsetLeft, 100);
		} finally {
			bridge.dispose();
		}
	});

	test('setGeometryReader merges getExtendedLayout when syncLayout returns null and respects explicit offsetParentNodeId: null', () => {
		const extended = new Map();
		let syncReturn = null;
		const { doc, geometryCache, bridge } = createSetup({
			syncLayout: () => syncReturn,
			getExtendedLayout: (nodeId) => extended.get(nodeId),
		});
		try {
			doc.parseHTML(
				'<!doctype html><html><body><div class="Qe0THe OLKT8d"><div jsname="V68bde"></div></div></body></html>',
			);
			const portal = doc.querySelector('.Qe0THe.OLKT8d');
			const popup = doc.querySelector('[jsname="V68bde"]');
			assert.ok(portal && popup);

			geometryCache.writeGeometry(popup.nodeId, {
				x: 50,
				y: 516,
				width: 200,
				height: 250,
				scrollTop: 0,
				scrollLeft: 0,
			});
			extended.set(popup.nodeId, {
				offsetTop: 1516,
				offsetLeft: 50,
				offsetParentNodeId: portal.nodeId,
			});

			// First read: syncLayout returns null -> falls back to fromCache merged with extended layout
			const g1 = doc._readGeometry(popup.nodeId);
			assert.equal(g1?.offsetParentNodeId, portal.nodeId);
			assert.equal(g1?.offsetTop, 1516);
			assert.equal(readOffsetParent(popup), portal);

			// Second read: same layoutMutationVersion (hits syncCache) -> still merged
			const g2 = doc._readGeometry(popup.nodeId);
			assert.equal(g2?.offsetParentNodeId, portal.nodeId);
			assert.equal(g2?.offsetTop, 1516);

			// Bump layout version and return explicit offsetParentNodeId: null from syncLayout
			doc._layoutMutationVersion += 1;
			syncReturn = {
				x: 0,
				y: 0,
				width: 200,
				height: 250,
				scrollTop: 0,
				scrollLeft: 0,
				offsetParentNodeId: null,
				offsetTop: 0,
				offsetLeft: 0,
			};
			const g3 = doc._readGeometry(popup.nodeId);
			assert.equal(g3?.offsetParentNodeId, null);
			assert.equal(g3?.offsetTop, 0);
			assert.equal(readOffsetParent(popup), null);
		} finally {
			bridge.dispose();
		}
	});

	test('offsetParent fallback returns stylesheet-positioned ancestor via getComputedStyle instead of document.body', () => {
		const { doc, styleEngine, bridge } = createSetup();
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
			assert.ok(portal && popup);

			// Verify inline style is empty (positioned only by stylesheet)
			assert.equal(portal.style.getPropertyValue('position'), '');
			assert.equal(
				doc._windowObject.getComputedStyle(portal).position,
				'absolute',
			);
			// With no geometry entry at all, offsetParent must resolve .Qe0THe.OLKT8d via getComputedStyle.
			// Note: uses VirtualHTMLElement.prototype.offsetParent directly because WorkerBrowserParityApis.ts:1667
			// currently shadows HTMLElement.prototype.offsetParent with createSafePropAccessorDesc('offsetParent', null).
			assert.equal(readOffsetParent(popup), portal);
			assert.notEqual(readOffsetParent(popup), doc.body);
		} finally {
			bridge.dispose();
		}
	});

	test('offsetParent fallback uses inline style if getComputedStyle throws', () => {
		const { doc, bridge } = createSetup();
		try {
			doc.parseHTML(
				'<!doctype html><html><body><div id="pos" style="position: relative;"><div id="child"></div></div></body></html>',
			);
			const pos = doc.querySelector('#pos');
			const child = doc.querySelector('#child');
			assert.ok(pos && child);
			doc._windowObject = {
				getComputedStyle() {
					throw new Error('boom');
				},
			};
			assert.equal(readOffsetParent(child), pos);
		} finally {
			bridge.dispose();
		}
	});
});
