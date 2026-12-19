import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { StompRealm } from '../../dist/realm.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}wave13-gimages-bridge-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/index.ts';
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
	ScopedStyleEngine,
	LayoutGeometryCache,
	bindWorkerDomToRealm,
} = await import(pathToFileURL(bundlePath).href);

function createSetup(extraBridgeOpts = {}) {
	const url = 'https://www.google.com/search?tbm=isch&q=cats';
	const doc = new VirtualDocument({ url });
	const styleEngine = new ScopedStyleEngine('wave13-gimages-bridge');
	const realm = new StompRealm({
		id: 'wave13-gimages-bridge',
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

describe('wave13 google images bridge fixes', () => {
	test('setGeometryReader preserves valid SAB cache hits across tracked layout mutations on other nodes', () => {
		const syncedNodeIds = [];
		const { doc, geometryCache, bridge } = createSetup({
			syncLayout: (nodeId) => {
				syncedNodeIds.push(nodeId);
				return {
					x: 10,
					y: 20,
					width: 300,
					height: 400,
					scrollTop: 0,
					scrollLeft: 0,
				};
			},
		});
		try {
			doc.parseHTML(
				'<!doctype html><html><body><div id="tile1"></div><div id="tile2"></div><div id="panel"></div></body></html>',
			);
			// Mirror vdomWorker tracking mutation versions emitted during parseHTML.
			bridge.markLayoutCleanVersion();
			const tile1 = doc.querySelector('#tile1');
			const tile2 = doc.querySelector('#tile2');
			const panel = doc.querySelector('#panel');
			assert.ok(tile1 && tile2 && panel);

			geometryCache.writeGeometry(tile1.nodeId, {
				x: 0,
				y: 0,
				width: 180,
				height: 120,
				scrollTop: 0,
				scrollLeft: 0,
			});
			geometryCache.writeGeometry(tile2.nodeId, {
				x: 190,
				y: 0,
				width: 180,
				height: 120,
				scrollTop: 0,
				scrollLeft: 0,
			});
			geometryCache.writeGeometry(panel.nodeId, {
				x: 400,
				y: 0,
				width: 500,
				height: 700,
				scrollTop: 0,
				scrollLeft: 0,
			});

			// Initial reads hit SAB cache with zero syncLayout calls.
			assert.equal(doc._readGeometry(tile1.nodeId)?.width, 180);
			assert.equal(doc._readGeometry(tile2.nodeId)?.x, 190);
			assert.equal(syncedNodeIds.length, 0);

			// Mutate panel and mark only panel dirty (mirrors vdomWorker onDocumentMutation).
			doc._layoutMutationVersion += 1;
			bridge.markLayoutDirty(panel.nodeId);

			// Unrelated tiles still hit SAB cache without synchronous syncLayout.
			assert.equal(doc._readGeometry(tile1.nodeId)?.width, 180);
			assert.equal(doc._readGeometry(tile2.nodeId)?.width, 180);
			assert.deepEqual(syncedNodeIds, []);

			// Explicitly dirtied panel DOES re-sync via syncLayout.
			const panelGeom = doc._readGeometry(panel.nodeId);
			assert.equal(panelGeom?.width, 300);
			assert.deepEqual(syncedNodeIds, [panel.nodeId]);

			// Tiles remain valid even after panel's _onHostLayoutSync bumped version.
			assert.equal(doc._readGeometry(tile1.nodeId)?.width, 180);
			assert.equal(doc._readGeometry(tile2.nodeId)?.width, 180);
			assert.deepEqual(syncedNodeIds, [panel.nodeId]);

			// A tracked non-layout version bump does not trigger syncLayout either.
			doc._layoutMutationVersion += 1;
			bridge.markLayoutCleanVersion();
			assert.equal(doc._readGeometry(tile1.nodeId)?.width, 180);
			assert.deepEqual(syncedNodeIds, [panel.nodeId]);
		} finally {
			bridge.dispose();
		}
	});

	test('setGeometryReader calls syncLayout for nodes missing from SAB cache', () => {
		const syncedNodeIds = [];
		const { doc, bridge } = createSetup({
			syncLayout: (nodeId) => {
				syncedNodeIds.push(nodeId);
				return {
					x: 5,
					y: 6,
					width: 200,
					height: 150,
					scrollTop: 0,
					scrollLeft: 0,
				};
			},
		});
		try {
			doc.parseHTML(
				'<!doctype html><html><body><div id="fresh"></div></body></html>',
			);
			const fresh = doc.querySelector('#fresh');
			assert.ok(fresh);

			const g = doc._readGeometry(fresh.nodeId);
			assert.equal(g?.width, 200);
			assert.equal(g?.height, 150);
			assert.deepEqual(syncedNodeIds, [fresh.nodeId]);
		} finally {
			bridge.dispose();
		}
	});

	test('syncHostImageState applies host dimensions matching current src attr over stale in-flight decode', async () => {
		let resolveOldFetch;
		const oldFetchPromise = new Promise((resolve) => {
			resolveOldFetch = resolve;
		});
		let fetchCount = 0;

		const { doc, bridge } = createSetup({
			binaryFetchFn: async (url) => {
				fetchCount++;
				if (url.includes('thumb-old.png')) {
					await oldFetchPromise;
					return {
						status: 200,
						statusText: 'OK',
						url,
						headers: { 'content-type': 'image/png' },
						body: new Uint8Array(0),
					};
				}
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: { 'content-type': 'image/png' },
					body: new Uint8Array(0),
				};
			},
		});
		try {
			doc.parseHTML('<!doctype html><html><body><img id="pic"></body></html>');
			const img = doc.querySelector('#pic');
			assert.ok(img);

			const loads = [];
			img.addEventListener('load', () => {
				loads.push({
					w: img.naturalWidth,
					h: img.naturalHeight,
					src: img.currentSrc,
				});
			});

			// Trigger worker decode for an older src that stays pending.
			img.src = 'https://www.google.com/thumb-old.png';
			// Swap src attribute directly to the new image (as happens during fast swaps).
			img.setAttribute('src', 'https://www.google.com/preview-new.png');

			// Host finishes loading the current src attribute while worker decode is still pending.
			bridge.syncHostImageState(img.nodeId, {
				loaded: true,
				naturalWidth: 1200,
				naturalHeight: 800,
				src: 'https://www.google.com/preview-new.png',
			});

			assert.equal(img.naturalWidth, 1200);
			assert.equal(img.naturalHeight, 800);
			assert.equal(img.complete, true);
			assert.equal(loads.length, 1);
			assert.equal(loads[0].w, 1200);
			assert.equal(loads[0].h, 800);

			// Resolving the stale old fetch must not overwrite host dimensions.
			resolveOldFetch();
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(img.naturalWidth, 1200);
			assert.equal(img.naturalHeight, 800);
			assert.ok(fetchCount >= 1);
		} finally {
			bridge.dispose();
		}
	});

	test('vdomWorker syncLayout skips flushMutations when no pending mutations exist', () => {
		const src = readFileSync(`${root}src/vdom/vdomWorker.ts`, 'utf8');
		const match = src.match(
			/const syncLayout = canAtomicsWait\(\)[\s\S]{0,600}?SYNC_LAYOUT_IDX_LEN/,
		);
		assert.ok(match, 'syncLayout definition should exist');
		assert.match(
			match[0],
			/if\s*\(\s*this\.mutationRing\s*&&\s*this\.pendingMutationCount\s*>\s*0\s*\)\s*\{\s*this\.flushMutations\(\);/,
		);
	});
});
