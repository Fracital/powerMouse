import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { StompRealm } from '../../dist/realm.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}w16-google-settings-popup-bundle.mjs`;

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
const offsetWidthGetter = Object.getOwnPropertyDescriptor(
	VirtualHTMLElement.prototype,
	'offsetWidth',
)?.get;
const offsetHeightGetter = Object.getOwnPropertyDescriptor(
	VirtualHTMLElement.prototype,
	'offsetHeight',
)?.get;

function readOffsetParent(el) {
	return offsetParentGetter.call(el);
}
function readOffsetTop(el) {
	return offsetTopGetter.call(el);
}
function readOffsetLeft(el) {
	return offsetLeftGetter.call(el);
}
function readOffsetWidth(el) {
	return offsetWidthGetter.call(el);
}
function readOffsetHeight(el) {
	return offsetHeightGetter.call(el);
}

function createSetup(extraBridgeOpts = {}) {
	const url = 'https://www.google.com/';
	const doc = new VirtualDocument({ url });
	const styleEngine = new ScopedStyleEngine('w16-google-settings-popup');
	const realm = new StompRealm({
		id: 'w16-google-settings-popup',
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

describe('w16 Google Settings g-popup off-screen positioning', () => {
	test('offsetParent detects closer positioned wrapper after reparenting even when stale offsetParentNodeId is a non-body ancestor', () => {
		const extended = new Map();
		const { doc, styleEngine, geometryCache, bridge } = createSetup({
			getExtendedLayout: (nodeId) => extended.get(nodeId),
		});
		try {
			styleEngine.addStylesheet(`
				.outer { position: relative; top: 0px; left: 0px; }
				.Qe0THe.OLKT8d { position: absolute; top: -1000px; left: 0px; width: 0px; height: 0px; }
			`);
			doc.parseHTML(`<!doctype html>
				<html>
					<body>
						<div class="outer">
							<div jsname="V68bde"></div>
							<div class="Qe0THe OLKT8d"></div>
						</div>
					</body>
				</html>`);
			const outer = doc.querySelector('.outer');
			const wrap = doc.querySelector('.Qe0THe.OLKT8d');
			const menu = doc.querySelector('[jsname="V68bde"]');
			assert.ok(outer && wrap && menu);

			geometryCache.writeGeometry(outer.nodeId, {
				x: 0,
				y: 0,
				width: 1280,
				height: 800,
				scrollTop: 0,
				scrollLeft: 0,
			});
			geometryCache.writeGeometry(wrap.nodeId, {
				x: 0,
				y: -1000,
				width: 0,
				height: 0,
				scrollTop: 0,
				scrollLeft: 0,
			});
			geometryCache.writeGeometry(menu.nodeId, {
				x: 1106,
				y: 657,
				width: 154.47,
				height: 238,
				scrollTop: 0,
				scrollLeft: 0,
			});
			// Host cached outer as offsetParentNodeId before reparenting.
			extended.set(menu.nodeId, {
				offsetTop: 657,
				offsetLeft: 1106,
				offsetParentNodeId: outer.nodeId,
			});

			assert.equal(readOffsetParent(menu), outer);

			// Reparent menu into .Qe0THe.OLKT8d without a host layout sync.
			wrap.appendChild(menu);

			assert.equal(readOffsetParent(menu), wrap);
			assert.equal(readOffsetTop(menu), 1657);
			assert.equal(readOffsetLeft(menu), 1106);
		} finally {
			bridge.dispose();
		}
	});

	test('offsetParent rejects stale non-ancestor offsetParentNodeId after reparenting to sibling wrapper or body', () => {
		const extended = new Map();
		const { doc, styleEngine, geometryCache, bridge } = createSetup({
			getExtendedLayout: (nodeId) => extended.get(nodeId),
		});
		try {
			styleEngine.addStylesheet(`
				.old-wrap { position: absolute; top: 100px; left: 50px; }
				.Qe0THe.OLKT8d { position: absolute; top: -1000px; left: 0px; width: 0px; height: 0px; }
			`);
			doc.parseHTML(`<!doctype html>
				<html>
					<body>
						<div class="old-wrap">
							<div jsname="V68bde"></div>
						</div>
						<div class="Qe0THe OLKT8d"></div>
					</body>
				</html>`);
			const oldWrap = doc.querySelector('.old-wrap');
			const newWrap = doc.querySelector('.Qe0THe.OLKT8d');
			const menu = doc.querySelector('[jsname="V68bde"]');
			assert.ok(oldWrap && newWrap && menu && doc.body);

			geometryCache.writeGeometry(doc.body.nodeId, {
				x: 0,
				y: 0,
				width: 1280,
				height: 800,
				scrollTop: 0,
				scrollLeft: 0,
			});
			geometryCache.writeGeometry(oldWrap.nodeId, {
				x: 50,
				y: 100,
				width: 0,
				height: 0,
				scrollTop: 0,
				scrollLeft: 0,
			});
			geometryCache.writeGeometry(newWrap.nodeId, {
				x: 0,
				y: -1000,
				width: 0,
				height: 0,
				scrollTop: 0,
				scrollLeft: 0,
			});
			geometryCache.writeGeometry(menu.nodeId, {
				x: 1106,
				y: 657,
				width: 154.47,
				height: 238,
				scrollTop: 0,
				scrollLeft: 0,
			});
			extended.set(menu.nodeId, {
				offsetTop: 557,
				offsetLeft: 1056,
				offsetParentNodeId: oldWrap.nodeId,
			});

			assert.equal(readOffsetParent(menu), oldWrap);

			// Move menu into newWrap (oldWrap is no longer an ancestor).
			newWrap.appendChild(menu);
			assert.equal(readOffsetParent(menu), newWrap);
			assert.equal(readOffsetTop(menu), 1657);
			assert.equal(readOffsetLeft(menu), 1106);

			// Move menu directly under body (oldWrap is still cached as stale offsetParentNodeId).
			doc.body.appendChild(menu);
			assert.equal(readOffsetParent(menu), doc.body);
			assert.equal(readOffsetTop(menu), 657);
			assert.equal(readOffsetLeft(menu), 1106);
		} finally {
			bridge.dispose();
		}
	});

	test('clearing display:none restores last known non-zero size synchronously even when host synced 0x0 while hidden', () => {
		const { doc, geometryCache, bridge } = createSetup();
		try {
			doc.parseHTML(`<!doctype html>
				<html>
					<body>
						<div class="Qe0THe OLKT8d" style="position: absolute; left: 0px; top: -1000px; width: 0px; height: 0px;">
							<div jsname="V68bde"></div>
						</div>
					</body>
				</html>`);
			const wrap = doc.querySelector('.Qe0THe.OLKT8d');
			const menu = doc.querySelector('[jsname="V68bde"]');
			assert.ok(wrap && menu);

			// Host previously measured menu while visible.
			geometryCache.writeGeometry(menu.nodeId, {
				x: 1106,
				y: 419,
				width: 154.47,
				height: 238,
				scrollTop: 0,
				scrollLeft: 0,
			});
			assert.equal(readOffsetWidth(menu), 154);
			assert.equal(readOffsetHeight(menu), 238);

			// Menu is hidden with display: none, and host syncs 0x0.
			menu.style.display = 'none';
			geometryCache.writeGeometry(menu.nodeId, {
				x: 0,
				y: 0,
				width: 0,
				height: 0,
				scrollTop: 0,
				scrollLeft: 0,
			});
			doc._onHostLayoutSync(menu.nodeId, true);
			assert.equal(readOffsetWidth(menu), 0);
			assert.equal(readOffsetHeight(menu), 0);

			// User clicks Settings: display: none is cleared and measured synchronously
			// before the host performs its next layout sync.
			menu.style.display = '';
			assert.equal(readOffsetWidth(menu), 154);
			assert.equal(readOffsetHeight(menu), 238);
			const rect = menu.getBoundingClientRect();
			assert.equal(rect.width, 154.47);
			assert.equal(rect.height, 238);

			// Google DPreE placement math using live repro anchor coordinates:
			const anchorRight = 1260.40625;
			const anchorTop = 657;
			const wrapRect = wrap.getBoundingClientRect();
			const left = anchorRight - readOffsetWidth(menu);
			const top = anchorTop - readOffsetHeight(menu) - wrapRect.top;
			assert.equal(left, 1106.40625);
			assert.equal(top, 1419);

			// Once host sync completes, pendingDisplayShow clears and host geometry wins.
			doc._onHostLayoutSync(menu.nodeId, true);
			assert.equal(readOffsetWidth(menu), 0);
			assert.equal(readOffsetHeight(menu), 0);
		} finally {
			bridge.dispose();
		}
	});

	test('clearing display:none reapplies inline width/height when pending flags were cleared while hidden', () => {
		const { doc, geometryCache, bridge } = createSetup();
		try {
			doc.parseHTML(`<!doctype html>
				<html>
					<body>
						<div jsname="V68bde" style="display: none; width: 154px; height: 238px;"></div>
					</body>
				</html>`);
			const menu = doc.querySelector('[jsname="V68bde"]');
			assert.ok(menu);

			geometryCache.writeGeometry(menu.nodeId, {
				x: 0,
				y: 0,
				width: 0,
				height: 0,
				scrollTop: 0,
				scrollLeft: 0,
			});
			doc._onHostLayoutSync(menu.nodeId, true);
			assert.equal(readOffsetWidth(menu), 0);
			assert.equal(readOffsetHeight(menu), 0);

			menu.style.removeProperty('display');
			assert.equal(readOffsetWidth(menu), 154);
			assert.equal(readOffsetHeight(menu), 238);
			const rect = menu.getBoundingClientRect();
			assert.equal(rect.width, 154);
			assert.equal(rect.height, 238);
		} finally {
			bridge.dispose();
		}
	});

	test('clearing display:none on an ancestor restores child last known non-zero size synchronously', () => {
		const { doc, geometryCache, bridge } = createSetup();
		try {
			doc.parseHTML(`<!doctype html>
				<html>
					<body>
						<div class="wrap">
							<div jsname="V68bde"></div>
						</div>
					</body>
				</html>`);
			const wrap = doc.querySelector('.wrap');
			const menu = doc.querySelector('[jsname="V68bde"]');
			assert.ok(wrap && menu);

			geometryCache.writeGeometry(menu.nodeId, {
				x: 1106,
				y: 419,
				width: 154.47,
				height: 238,
				scrollTop: 0,
				scrollLeft: 0,
			});
			assert.equal(readOffsetWidth(menu), 154);
			assert.equal(readOffsetHeight(menu), 238);

			wrap.style.display = 'none';
			geometryCache.writeGeometry(menu.nodeId, {
				x: 0,
				y: 0,
				width: 0,
				height: 0,
				scrollTop: 0,
				scrollLeft: 0,
			});
			doc._onHostLayoutSync(menu.nodeId, true);
			assert.equal(readOffsetWidth(menu), 0);
			assert.equal(readOffsetHeight(menu), 0);

			wrap.style.display = '';
			assert.equal(readOffsetWidth(menu), 154);
			assert.equal(readOffsetHeight(menu), 238);
		} finally {
			bridge.dispose();
		}
	});
});
