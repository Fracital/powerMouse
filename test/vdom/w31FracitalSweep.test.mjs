import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}w31-fracital-sweep-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/index.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { MUTATION_OP, ScopedStyleEngine, ViewportHost, parseHTMLDocument } =
	await import(pathToFileURL(bundlePath).href);

function createMockHostEnv() {
	const makeStyle = () => {
		const map = new Map();
		return {
			setProperty(k, v) {
				map.set(k, String(v));
			},
			removeProperty(k) {
				map.delete(k);
			},
			getPropertyValue(k) {
				return map.get(k) ?? '';
			},
			get cssText() {
				return Array.from(map.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				map.clear();
				for (const part of String(val).split(';')) {
					const idx = part.indexOf(':');
					if (idx > 0) {
						map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
					}
				}
			},
		};
	};

	let rectCalls = 0;
	const measuredTags = [];

	const makeNode = (nodeType, tagName = '') => {
		const node = {
			nodeType,
			tagName: tagName.toUpperCase(),
			localName: tagName.toLowerCase(),
			parentNode: null,
			childNodes: [],
			attrs: new Map(),
			style: makeStyle(),
			textContent: '',
			className: '',
			get isConnected() {
				let cur = node;
				while (cur) {
					if (cur === shadowRoot) return true;
					cur = cur.parentNode;
				}
				return false;
			},
			appendChild(child) {
				if (child.nodeType === 11) {
					for (const c of child.childNodes.slice()) {
						this.appendChild(c);
					}
					child.childNodes.length = 0;
					return child;
				}
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = this;
				this.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return this.appendChild(child);
				if (child.parentNode) child.parentNode.removeChild(child);
				const idx = this.childNodes.indexOf(ref);
				child.parentNode = this;
				if (idx < 0) this.childNodes.push(child);
				else this.childNodes.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = this.childNodes.indexOf(child);
				if (idx >= 0) this.childNodes.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			setAttribute(name, value) {
				this.attrs.set(name, String(value));
				if (name === 'class') this.className = String(value);
			},
			removeAttribute(name) {
				this.attrs.delete(name);
				if (name === 'class') this.className = '';
			},
			getAttribute(name) {
				return this.attrs.has(name) ? this.attrs.get(name) : null;
			},
			hasAttribute(name) {
				return this.attrs.has(name);
			},
			getBoundingClientRect() {
				rectCalls++;
				measuredTags.push(this.localName);
				if (!this.isConnected) {
					return {
						x: 0,
						y: 0,
						width: 0,
						height: 0,
						top: 0,
						left: 0,
						right: 0,
						bottom: 0,
					};
				}
				return {
					x: 10,
					y: 20,
					width: 925,
					height: 400,
					top: 20,
					left: 10,
					right: 935,
					bottom: 420,
				};
			},
		};
		return node;
	};

	const shadowRoot = {
		mode: 'closed',
		childNodes: [],
		get firstChild() {
			return this.childNodes[0] ?? null;
		},
		appendChild(child) {
			if (child.parentNode) child.parentNode.removeChild(child);
			child.parentNode = this;
			this.childNodes.push(child);
			return child;
		},
		removeChild(child) {
			const idx = this.childNodes.indexOf(child);
			if (idx >= 0) this.childNodes.splice(idx, 1);
			child.parentNode = null;
			return child;
		},
		addEventListener() {},
		removeEventListener() {},
	};

	const hostDoc = {
		createElement(tag) {
			return makeNode(1, tag);
		},
		createTextNode(text) {
			const n = makeNode(3, '#text');
			n.textContent = String(text);
			return n;
		},
		createDocumentFragment() {
			return makeNode(11, '#fragment');
		},
	};

	const hostEl = {
		ownerDocument: hostDoc,
		attachShadow() {
			return shadowRoot;
		},
	};

	return {
		hostEl,
		hostDoc,
		shadowRoot,
		getRectCalls: () => rectCalls,
		resetRectCalls: () => {
			rectCalls = 0;
			measuredTags.length = 0;
		},
		getMeasuredTags: () => measuredTags.slice(),
	};
}

describe('Wave 31: ScopedCSS computed width/height (itch.io grid collapse fix)', () => {
	test('returns "auto" (not "") when width/height are unset and no layout geometry is synced', () => {
		const doc = parseHTMLDocument(
			'<!doctype html><html><body><div class="featured_game_grid_widget"></div></body></html>',
			'https://itch.io/',
		);
		const engine = new ScopedStyleEngine('w31-itch-1');
		engine.addStylesheet(
			'.featured_game_grid_widget { display: grid; gap: 20px 10px; }',
		);
		const grid = doc.querySelector('.featured_game_grid_widget');
		assert.ok(grid);
		const cs = engine.getComputedStyle(grid);
		assert.equal(cs.getPropertyValue('width'), 'auto');
		assert.equal(cs.getPropertyValue('height'), 'auto');
		assert.equal(cs.getPropertyValue('min-width'), 'auto');
		assert.equal(cs.getPropertyValue('min-height'), 'auto');
		assert.equal(cs.getPropertyValue('max-width'), 'none');
		assert.equal(cs.getPropertyValue('max-height'), 'none');
	});

	test('resolves used px width/height from synced host geometry for block/grid elements (content-box and border-box)', () => {
		const doc = parseHTMLDocument(
			'<!doctype html><html><body><div class="main_column"><div class="featured_game_grid_widget"></div><div class="bordered_box"></div></div></body></html>',
			'https://itch.io/',
		);
		const engine = new ScopedStyleEngine('w31-itch-2');
		engine.addStylesheet(`
			.featured_game_grid_widget { display: grid; padding: 10px 20px; border-left: 5px solid #000; border-right: 5px solid #000; }
			.bordered_box { display: block; box-sizing: border-box; padding: 10px 20px; border: 5px solid #000; }
			`);
		const grid = doc.querySelector('.featured_game_grid_widget');
		const boxed = doc.querySelector('.bordered_box');
		assert.ok(grid);
		assert.ok(boxed);

		doc.setGeometryReader((nodeId) => {
			if (nodeId === grid.nodeId) {
				return { x: 300, y: 598, width: 925, height: 1390 };
			}
			if (nodeId === boxed.nodeId) {
				return { x: 0, y: 0, width: 500, height: 200 };
			}
			return null;
		});

		const gridCs = engine.getComputedStyle(grid);
		// content-box: 925 - (20 + 20 + 5 + 5) = 875px; height: 1390 - (10 + 10) = 1370px
		assert.equal(gridCs.getPropertyValue('width'), '875px');
		assert.equal(gridCs.getPropertyValue('height'), '1370px');

		const boxedCs = engine.getComputedStyle(boxed);
		// border-box: full 500px x 200px
		assert.equal(boxedCs.getPropertyValue('width'), '500px');
		assert.equal(boxedCs.getPropertyValue('height'), '200px');
	});

	test('preserves explicit non-auto CSS width/height and returns "auto" for display:none, inline, or detached nodes', () => {
		const doc = parseHTMLDocument(
			'<!doctype html><html><body><div class="explicit"></div><div class="hidden"></div><span class="inline_el">hi</span></body></html>',
			'https://itch.io/',
		);
		const engine = new ScopedStyleEngine('w31-itch-3');
		engine.addStylesheet(`
			.explicit { display: block; width: 100vw; height: 100%; }
			.hidden { display: none; }
			.inline_el { display: inline; }
			`);
		const explicitEl = doc.querySelector('.explicit');
		const hiddenEl = doc.querySelector('.hidden');
		const inlineEl = doc.querySelector('.inline_el');
		const detachedEl = doc.createElement('div');
		doc.setGeometryReader(() => ({ x: 0, y: 0, width: 925, height: 400 }));

		assert.equal(
			engine.getComputedStyle(explicitEl).getPropertyValue('width'),
			'100vw',
		);
		assert.equal(
			engine.getComputedStyle(explicitEl).getPropertyValue('height'),
			'100%',
		);
		assert.equal(
			engine.getComputedStyle(hiddenEl).getPropertyValue('width'),
			'auto',
		);
		assert.equal(
			engine.getComputedStyle(inlineEl).getPropertyValue('width'),
			'auto',
		);
		assert.equal(
			engine.getComputedStyle(detachedEl).getPropertyValue('width'),
			'auto',
		);
	});
});

describe('Wave 31: ViewportHost layout sync budget and measureNodeLayout freshness', () => {
	test('syncDirtyLayouts skips text and non-layout head/SVG-defs nodes without burning the 64-node budget', () => {
		const env = createMockHostEnv();
		const syncedIds = [];
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'w31-budget',
			hostDocument: env.hostDoc,
			onLayoutSync: (entries) => {
				for (const e of entries) syncedIds.push(e.nodeId);
			},
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});

		const cmds = [
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'head' },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'body' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: 3 },
		];

		// Queue 80 <meta>/<link>/<script> nodes in <head> + 80 text nodes in <body>
		// before appending the real `.featured_game_grid_widget` container!
		let nextId = 10;
		for (let i = 0; i < 40; i++) {
			const metaId = nextId++;
			cmds.push(
				{ op: MUTATION_OP.CREATE_EL, nodeId: metaId, tagName: 'meta' },
				{ op: MUTATION_OP.APPEND, parentId: 2, childId: metaId },
			);
			const linkId = nextId++;
			cmds.push(
				{ op: MUTATION_OP.CREATE_EL, nodeId: linkId, tagName: 'link' },
				{ op: MUTATION_OP.APPEND, parentId: 2, childId: linkId },
			);
		}
		for (let i = 0; i < 80; i++) {
			const textId = nextId++;
			cmds.push(
				{ op: MUTATION_OP.CREATE_TEXT, nodeId: textId, text: `txt-${i}` },
				{ op: MUTATION_OP.APPEND, parentId: 3, childId: textId },
			);
		}

		const gridId = nextId;
		cmds.push(
			{ op: MUTATION_OP.CREATE_EL, nodeId: gridId, tagName: 'div' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: gridId,
				name: 'class',
				value: 'featured_game_grid_widget',
			},
			{ op: MUTATION_OP.APPEND, parentId: 3, childId: gridId },
		);

		host.enqueue(cmds);
		env.resetRectCalls();
		host.flush();

		assert.ok(
			syncedIds.includes(gridId),
			`Expected gridId (${gridId}) to be measured on the very first frame, synced: ${JSON.stringify(syncedIds)}`,
		);
		const measuredTags = env.getMeasuredTags();
		assert.equal(
			measuredTags.includes('meta'),
			false,
			'Should not measure <meta> nodes',
		);
		assert.equal(
			measuredTags.includes('link'),
			false,
			'Should not measure <link> nodes',
		);
		assert.equal(
			measuredTags.includes('head'),
			false,
			'Should not measure <head> node',
		);
		assert.ok(
			env.getRectCalls() <= 64,
			`Expected <= 64 getBoundingClientRect calls, got ${env.getRectCalls()}`,
		);

		host.dispose();
	});

	test('measureNodeLayout flushes pending appends even when node already exists in host map', () => {
		const env = createMockHostEnv();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'w31-measure-flush',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});

		// Create root and target div in first batch, but do NOT append target yet.
		host.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'body' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'div' },
		]);
		host.flush();

		// Queue append of node 2 without flushing yet.
		host.enqueue([{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 }]);

		// measureNodeLayout(2) must flush pending append first so node 2 is connected (width: 925, not 0).
		const layout = host.measureNodeLayout(2);
		assert.ok(layout);
		assert.equal(layout.width, 925);
		assert.equal(layout.height, 400);

		host.dispose();
	});
});
