import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { StompRealm } from '../../dist/realm.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}w18-settings-shorts-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { VirtualHTMLElement } from './src/vdom/mdnHtmlElements.ts';
			export { VdomWorkerRuntime } from './src/vdom/vdomWorker.ts';
			export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';
			export { LayoutGeometryCache, bindWorkerDomToRealm } from './src/vdom/index.ts';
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
	VdomWorkerRuntime,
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

function readOffsetParent(el) {
	return offsetParentGetter.call(el);
}
function readOffsetTop(el) {
	return offsetTopGetter.call(el);
}
function readOffsetLeft(el) {
	return offsetLeftGetter.call(el);
}

function createBoundSetup(extraBridgeOpts = {}) {
	const url = 'https://www.google.com/';
	const doc = new VirtualDocument({ url });
	const styleEngine = new ScopedStyleEngine('w18-settings-shorts');
	const realm = new StompRealm({
		id: 'w18-settings-shorts',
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

describe('w18 Google Settings g-popup and YouTube Shorts SPA fixes', () => {
	test('offsetParent falls through to CSSOM ancestor walk when cached offsetParentNodeId is null after clearing display:none', () => {
		const extended = new Map();
		const { doc, styleEngine, geometryCache, bridge } = createBoundSetup({
			getExtendedLayout: (nodeId) => extended.get(nodeId),
		});
		try {
			styleEngine.addStylesheet(`
				.Qe0THe.OLKT8d { position: absolute; top: -1000px; left: 0px; width: 0px; height: 0px; }
				[jsname="V68bde"] { position: absolute; }
			`);
			doc.parseHTML(`<!doctype html>
				<html>
					<body>
						<div class="Qe0THe OLKT8d" style="position: absolute; top: -1000px; left: 0px; width: 0px; height: 0px;">
							<div jsname="V68bde" style="display: none;"></div>
						</div>
					</body>
				</html>`);

			const wrap = doc.querySelector('.Qe0THe.OLKT8d');
			const menu = doc.querySelector('[jsname="V68bde"]');
			assert.ok(wrap && menu);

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
				y: 419,
				width: 154.47,
				height: 238,
				scrollTop: 0,
				scrollLeft: 0,
			});
			// While menu was display:none, host cached offsetParentNodeId: null.
			extended.set(menu.nodeId, {
				offsetTop: 0,
				offsetLeft: 0,
				offsetParentNodeId: null,
			});

			// Still hidden: returns null.
			assert.equal(readOffsetParent(menu), null);

			// Clearing display:none synchronously before the next host layout sync
			// must fall through to the CSSOM ancestor walk and resolve to wrap.
			menu.style.display = '';
			assert.equal(readOffsetParent(menu), wrap);
			assert.equal(readOffsetTop(menu), 1419);
			assert.equal(readOffsetLeft(menu), 1106);

			// Once host sync completes, cached offsetParentNodeId governs again.
			doc._onHostLayoutSync(menu.nodeId, true);
			assert.equal(readOffsetParent(menu), null);
		} finally {
			bridge.dispose();
		}
	});

	test('offsetParent stays null for position:fixed element when clearing display:none', () => {
		const extended = new Map();
		const { doc, geometryCache, bridge } = createBoundSetup({
			getExtendedLayout: (nodeId) => extended.get(nodeId),
		});
		try {
			doc.parseHTML(`<!doctype html>
				<html>
					<body>
						<div class="wrap" style="position: absolute; top: -1000px; left: 0px;">
							<div class="fixed-menu" style="position: fixed; display: none;"></div>
						</div>
					</body>
				</html>`);
			const menu = doc.querySelector('.fixed-menu');
			assert.ok(menu);
			geometryCache.writeGeometry(menu.nodeId, {
				x: 1106,
				y: 419,
				width: 154,
				height: 238,
				scrollTop: 0,
				scrollLeft: 0,
			});
			extended.set(menu.nodeId, {
				offsetTop: 0,
				offsetLeft: 0,
				offsetParentNodeId: null,
			});

			menu.style.display = '';
			assert.equal(readOffsetParent(menu), null);
		} finally {
			bridge.dispose();
		}
	});

	test('VdomWorkerRuntime.onDocumentMutation marks descendant popup menu dirty on parent style/class/aria-hidden changes', () => {
		const doc = new VirtualDocument({ url: 'https://www.google.com/' });
		doc.parseHTML(`<!doctype html>
			<html>
				<body>
					<g-popup aria-hidden="true">
						<div class="menu-shell">
							<div jsname="V68bde"></div>
						</div>
					</g-popup>
				</body>
			</html>`);
		const popup = doc.querySelector('g-popup');
		const shell = doc.querySelector('.menu-shell');
		const menu = doc.querySelector('[jsname="V68bde"]');
		assert.ok(popup && shell && menu);

		const dirty = [];
		const cleanBumps = [];
		const runtime = Object.create(VdomWorkerRuntime.prototype);
		runtime.doc = doc;
		runtime.isParsingHtml = false;
		runtime.ssrMutationCount = 0;
		runtime.mutationRing = null;
		runtime.iframeNodes = new Map();
		runtime.emittedShadowRoots = new Set();
		runtime.domBridge = {
			markLayoutDirty: (nodeId) => dirty.push(nodeId),
			markLayoutCleanVersion: () => cleanBumps.push(1),
		};

		// aria-hidden toggle must mark popup AND its descendants dirty (not swallow via markLayoutCleanVersion).
		runtime.onDocumentMutation({
			kind: 'removeAttribute',
			nodeId: popup.nodeId,
			name: 'aria-hidden',
		});
		assert.equal(cleanBumps.length, 0);
		assert.ok(dirty.includes(popup.nodeId), 'expected popup nodeId dirty');
		assert.ok(dirty.includes(shell.nodeId), 'expected shell nodeId dirty');
		assert.ok(dirty.includes(menu.nodeId), 'expected menu nodeId dirty');

		// class/style change on parent also invalidates menu descendant.
		dirty.length = 0;
		runtime.onDocumentMutation({
			kind: 'setAttribute',
			nodeId: popup.nodeId,
			name: 'class',
			value: 'open',
		});
		assert.ok(dirty.includes(popup.nodeId));
		assert.ok(dirty.includes(menu.nodeId));
	});

	test('VdomWorkerRuntime.onDocumentMutation marks #shorts-player, .html5-video-container, and <video> dirty when renderer becomes active', () => {
		const doc = new VirtualDocument({
			url: 'https://www.youtube.com/shorts/abc',
		});
		doc.parseHTML(`<!doctype html>
			<html>
				<body>
					<ytd-reel-video-renderer>
						<div id="shorts-player">
							<div class="html5-video-container">
								<video class="video-stream html5-main-video"></video>
							</div>
						</div>
					</ytd-reel-video-renderer>
				</body>
			</html>`);
		const renderer = doc.querySelector('ytd-reel-video-renderer');
		const player = doc.querySelector('#shorts-player');
		const container = doc.querySelector('.html5-video-container');
		const video = doc.querySelector('video');
		assert.ok(renderer && player && container && video);

		const dirty = [];
		const runtime = Object.create(VdomWorkerRuntime.prototype);
		runtime.doc = doc;
		runtime.isParsingHtml = false;
		runtime.ssrMutationCount = 0;
		runtime.mutationRing = null;
		runtime.iframeNodes = new Map();
		runtime.emittedShadowRoots = new Set();
		runtime.domBridge = {
			markLayoutDirty: (nodeId) => dirty.push(nodeId),
			markLayoutCleanVersion: () => {},
		};

		runtime.onDocumentMutation({
			kind: 'setAttribute',
			nodeId: renderer.nodeId,
			name: 'is-active',
			value: '',
		});
		assert.ok(dirty.includes(renderer.nodeId), 'expected renderer dirty');
		assert.ok(dirty.includes(player.nodeId), 'expected #shorts-player dirty');
		assert.ok(
			dirty.includes(container.nodeId),
			'expected .html5-video-container dirty',
		);
		assert.ok(dirty.includes(video.nodeId), 'expected <video> dirty');

		dirty.length = 0;
		runtime.onDocumentMutation({
			kind: 'append',
			parentId: doc.body.nodeId,
			childId: renderer.nodeId,
		});
		assert.ok(dirty.includes(doc.body.nodeId), 'expected parent dirty');
		assert.ok(dirty.includes(renderer.nodeId), 'expected moved renderer dirty');
		assert.ok(
			dirty.includes(player.nodeId),
			'expected moved #shorts-player dirty',
		);
		assert.ok(dirty.includes(video.nodeId), 'expected moved <video> dirty');
	});
});
