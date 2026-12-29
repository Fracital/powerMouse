import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

let tmpDir;
let ViewportHost;
let MUTATION_OP;
let ScopedStyleEngine;
let VirtualDocument;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w30-bbc-canvas-'));
	const outFile = path.join(tmpDir, 'vdom.mjs');
	await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/vdom/index.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: outFile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outFile).href);
	ViewportHost = mod.ViewportHost;
	MUTATION_OP = mod.MUTATION_OP;
	ScopedStyleEngine = mod.ScopedStyleEngine;
	VirtualDocument = mod.VirtualDocument;
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

function createMockHostEnvironment() {
	class MockStyle {
		constructor() {
			this.map = new Map();
		}
		setProperty(k, v) {
			this.map.set(k.toLowerCase(), String(v));
		}
		getPropertyValue(k) {
			return this.map.get(k.toLowerCase()) ?? '';
		}
		removeProperty(k) {
			this.map.delete(k.toLowerCase());
		}
		get cssText() {
			return Array.from(this.map.entries())
				.map(([k, v]) => `${k}: ${v}`)
				.join('; ');
		}
	}

	class MockNode {
		constructor(nodeType, tagName = '') {
			this.nodeType = nodeType;
			this.tagName = tagName ? tagName.toUpperCase() : '';
			this.localName = tagName ? tagName.toLowerCase() : '';
			this.parentNode = null;
			this.childNodes = [];
			this.attrs = new Map();
			this.style = new MockStyle();
			this.textContent = '';
			this.ownerDocument = null;
			this.shadowRoot = null;
		}
		get firstChild() {
			return this.childNodes[0] ?? null;
		}
		get children() {
			return this.childNodes.filter((n) => n.nodeType === 1);
		}
		appendChild(child) {
			if (child.parentNode) child.parentNode.removeChild(child);
			if (child.nodeType === 11) {
				const items = Array.from(child.childNodes);
				child.childNodes.length = 0;
				for (const item of items) this.appendChild(item);
				return child;
			}
			child.parentNode = this;
			this.childNodes.push(child);
			return child;
		}
		insertBefore(child, ref) {
			if (!ref) return this.appendChild(child);
			if (child.parentNode) child.parentNode.removeChild(child);
			const idx = this.childNodes.indexOf(ref);
			if (idx < 0) return this.appendChild(child);
			child.parentNode = this;
			this.childNodes.splice(idx, 0, child);
			return child;
		}
		removeChild(child) {
			const idx = this.childNodes.indexOf(child);
			if (idx >= 0) {
				this.childNodes.splice(idx, 1);
				child.parentNode = null;
			}
			return child;
		}
		setAttribute(k, v) {
			this.attrs.set(k.toLowerCase(), String(v));
		}
		getAttribute(k) {
			const v = this.attrs.get(k.toLowerCase());
			return v === undefined ? null : v;
		}
		removeAttribute(k) {
			this.attrs.delete(k.toLowerCase());
		}
		hasAttribute(k) {
			return this.attrs.has(k.toLowerCase());
		}
		get className() {
			return this.getAttribute('class') ?? '';
		}
		set className(v) {
			this.setAttribute('class', v);
		}
		addEventListener() {}
		removeEventListener() {}
		getBoundingClientRect() {
			return {
				left: 0,
				top: 0,
				right: 1280,
				bottom: 720,
				width: 1280,
				height: 720,
				x: 0,
				y: 0,
			};
		}
		attachShadow() {
			const sr = new MockNode(11, '#shadow-root');
			sr.adoptedStyleSheets = [];
			this.shadowRoot = sr;
			return sr;
		}
	}

	const head = new MockNode(1, 'head');
	const hostDoc = {
		head,
		body: new MockNode(1, 'body'),
		createElement(tag) {
			const el = new MockNode(1, tag);
			el.ownerDocument = hostDoc;
			return el;
		},
		createElementNS(_ns, tag) {
			const el = new MockNode(1, tag);
			el.ownerDocument = hostDoc;
			return el;
		},
		createTextNode(text) {
			const n = new MockNode(3, '');
			n.textContent = String(text ?? '');
			n.ownerDocument = hostDoc;
			return n;
		},
		createComment(text) {
			const n = new MockNode(8, '');
			n.textContent = String(text ?? '');
			n.ownerDocument = hostDoc;
			return n;
		},
		createDocumentFragment() {
			const n = new MockNode(11, '');
			n.ownerDocument = hostDoc;
			return n;
		},
	};
	const hostEl = hostDoc.createElement('div');
	return { hostEl, hostDoc };
}

describe('Wave 30: BBC News light-canvas default in ViewportHost', () => {
	test('defaults guest root to light scheme and #ffffff canvas when pageColorScheme is unset on a dark host', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-bbc-light',
			hostDocument: env.hostDoc,
			colorScheme: 'dark',
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			const resetCss = host.appliedStyleSheetTexts[0];
			// Preserves :host color-scheme in @layer stomp-reset.
			assert.ok(
				resetCss.includes(
					'@layer stomp-reset {\n:host { color-scheme: dark; }',
				),
			);
			// Paints opaque light canvas on guest root so dark-on-dark headlines
			// (e.g. BBC News with transparent html/body and no <meta color-scheme>)
			// render on #ffffff instead of bleeding the dark host frame Canvas.
			assert.ok(
				resetCss.includes(
					'.stomp-root { color-scheme: light; background-color: #ffffff; color: CanvasText; }',
				),
			);
		} finally {
			host.dispose();
		}
	});

	test('keeps light canvas for light / only light / normal / dual-on-light, and switches to dark Canvas when page opts into dark', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-scheme-matrix',
			hostDocument: env.hostDoc,
			colorScheme: 'dark',
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			for (const lightScheme of ['light', 'only light', 'normal']) {
				host.setPageColorScheme(lightScheme);
				const css = host.appliedStyleSheetTexts[0];
				assert.ok(
					css.includes(
						'.stomp-root { color-scheme: light; background-color: #ffffff; color: CanvasText; }',
					),
					`expected light canvas for pageColorScheme="${lightScheme}"`,
				);
			}

			for (const darkScheme of [
				'dark',
				'only dark',
				'light dark',
				'only light dark',
			]) {
				host.setPageColorScheme(darkScheme);
				const css = host.appliedStyleSheetTexts[0];
				assert.equal(
					css.includes('background-color: #ffffff;'),
					false,
					`did not expect #ffffff for pageColorScheme="${darkScheme}" on dark host`,
				);
				assert.ok(
					css.includes('.stomp-root { background-color: Canvas; }'),
					`expected Canvas background for pageColorScheme="${darkScheme}"`,
				);
			}

			// Switching host to light while page declares "light dark" resolves to light canvas.
			host.setPageColorScheme('light dark');
			host.setMediaPreferences({ colorScheme: 'light' });
			assert.ok(
				host.appliedStyleSheetTexts[0].includes(
					'.stomp-root { color-scheme: light; background-color: #ffffff; color: CanvasText; }',
				),
			);

			// Explicit "dark" stays dark even on a light host.
			host.setPageColorScheme('dark');
			assert.equal(
				host.appliedStyleSheetTexts[0].includes('background-color: #ffffff;'),
				false,
			);
			assert.ok(
				host.appliedStyleSheetTexts[0].includes(
					'.stomp-root { background-color: Canvas; }',
				),
			);

			// resetForNavigation clears pageColorScheme back to light canvas.
			host.resetForNavigation('https://www.bbc.com/news');
			assert.ok(
				host.appliedStyleSheetTexts[0].includes(
					'.stomp-root { color-scheme: light; background-color: #ffffff; color: CanvasText; }',
				),
			);
		} finally {
			host.dispose();
		}
	});

	test('explicit dark html/body background overrides light canvas default via syncRootBackground inline propagation', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-dark-bg-override',
			hostDocument: env.hostDoc,
			colorScheme: 'dark',
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			const rootEl = env.hostEl.shadowRoot.childNodes[0].childNodes[0];
			// Simulate dark site (e.g. Twitch/Discord) with no <meta color-scheme>
			// but an explicit dark body background.
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'body' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'background-color',
					value: 'rgb(14, 14, 16)',
				},
			]);
			host.flush();
			// Inline background-color on .stomp-root overrides @layer stomp-reset #ffffff.
			assert.equal(
				rootEl.style.getPropertyValue('background-color'),
				'rgb(14, 14, 16)',
			);
			assert.equal(
				host.getNode(2).hasAttribute('data-vdom-bg-propagated'),
				true,
			);
		} finally {
			host.dispose();
		}
	});
});

describe('Wave 30: ScopedStyleEngine :has() caching optimization', () => {
	test('overlays :has() matches without re-running non-:has() rule matching on miss or hit, and reacts cleanly when :has() toggles', () => {
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);
		const card = doc.createElement('div');
		card.setAttribute('class', 'card');
		const child = doc.createElement('span');
		card.appendChild(child);
		body.appendChild(card);

		const engine = new ScopedStyleEngine('w30-has-cache');
		engine.addStylesheet(`
			.card { color: rgb(32, 34, 36); padding: 8px; }
			.card:not(:has(.badge)) { background-color: rgb(255, 255, 0); font-style: italic; }
		`);

		let matchRulesCalls = 0;
		const origMatch = engine.matchRulesInternal.bind(engine);
		engine.matchRulesInternal = (el, includeRelational) => {
			if (el === card) matchRulesCalls++;
			return origMatch(el, includeRelational);
		};

		let allowHasMatch = true;
		const origMatchHas = engine.matchHasRulesOnly.bind(engine);
		engine.matchHasRulesOnly = (el) => {
			if (el === card && !allowHasMatch) return null;
			return origMatchHas(el);
		};

		// First call (cache miss): should match non-:has() rules ONCE, never twice.
		const cs1 = engine.getComputedStyle(card);
		assert.equal(cs1.getPropertyValue('color'), 'rgb(32, 34, 36)');
		assert.equal(cs1.getPropertyValue('padding'), '8px');
		assert.equal(cs1.getPropertyValue('background-color'), 'rgb(255, 255, 0)');
		assert.equal(
			engine.getComputedStyle(child).getPropertyValue('font-style'),
			'italic',
		);
		assert.equal(matchRulesCalls, 1);

		// Second call (cache hit): should NOT call matchRulesInternal at all.
		const cs2 = engine.getComputedStyle(card);
		assert.equal(cs2.getPropertyValue('color'), 'rgb(32, 34, 36)');
		assert.equal(cs2.getPropertyValue('background-color'), 'rgb(255, 255, 0)');
		assert.equal(matchRulesCalls, 1);

		// When :has() stops matching (e.g. descendant mutation), cached base own
		// map must be untouched, child inheritance clears, and matchRulesInternal
		// is still not re-called.
		allowHasMatch = false;
		const cs3 = engine.getComputedStyle(card);
		assert.equal(cs3.getPropertyValue('color'), 'rgb(32, 34, 36)');
		assert.equal(cs3.getPropertyValue('padding'), '8px');
		assert.equal(cs3.getPropertyValue('background-color'), '');
		assert.equal(
			engine.getComputedStyle(child).getPropertyValue('font-style'),
			'',
		);
		assert.equal(matchRulesCalls, 1);

		// Re-activating :has() immediately reapplies overlay without re-matching base rules.
		allowHasMatch = true;
		const cs4 = engine.getComputedStyle(card);
		assert.equal(cs4.getPropertyValue('background-color'), 'rgb(255, 255, 0)');
		assert.equal(
			engine.getComputedStyle(child).getPropertyValue('font-style'),
			'italic',
		);
		assert.equal(matchRulesCalls, 1);
	});

	test('preserves exact CSS Cascade 5 priority (specificity, @layer, inline, !important) and inheritance with :has() overlay', () => {
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);
		const card = doc.createElement('div');
		card.setAttribute('class', 'card primary');
		card.setAttribute(
			'style',
			'margin-top: 4px; border-color: purple !important;',
		);
		const child = doc.createElement('span');
		card.appendChild(child);
		body.appendChild(card);

		const engine = new ScopedStyleEngine('w30-has-cascade');
		engine.addStylesheet(`
			@layer base, theme;
			@layer base {
				.card:not(:has(.flag)) {
					color: red;
					outline-color: orange !important;
					letter-spacing: 2px;
				}
			}
			@layer theme {
				.card {
					color: blue;
					outline-color: teal !important;
				}
			}
			div:not(:has(.flag)) {
				padding: 1px;
				margin-top: 99px;
				border-color: black !important;
				font-style: italic;
			}
			.card.primary {
				padding: 12px;
				outline-color: gray !important;
			}
		`);

		let matchRulesCalls = 0;
		const origMatch = engine.matchRulesInternal.bind(engine);
		engine.matchRulesInternal = (el, includeRelational) => {
			if (el === card) matchRulesCalls++;
			return origMatch(el, includeRelational);
		};

		const cs = engine.getComputedStyle(card);
		// @layer theme (.card) beats @layer base (.card:not(:has(.flag))).
		assert.equal(cs.getPropertyValue('color'), 'blue');
		// Higher-specificity .card.primary (0,2,0) beats div:not(:has(.flag)) (0,1,1).
		assert.equal(cs.getPropertyValue('padding'), '12px');
		// Normal inline style beats normal :has() rule.
		assert.equal(cs.getPropertyValue('margin-top'), '4px');
		// !important inline style beats !important :has() rule.
		assert.equal(cs.getPropertyValue('border-color'), 'purple');
		// Earlier @layer base !important beats later @layer theme !important and unlayered !important.
		assert.equal(cs.getPropertyValue('outline-color'), 'orange');
		// Non-conflicting :has() property applies and inherits to descendants.
		assert.equal(cs.getPropertyValue('font-style'), 'italic');
		assert.equal(
			engine.getComputedStyle(child).getPropertyValue('font-style'),
			'italic',
		);
		assert.equal(matchRulesCalls, 1);

		// Second call hits cache and still merges exact cascade without re-matching base rules.
		const cs2 = engine.getComputedStyle(card);
		assert.equal(cs2.getPropertyValue('outline-color'), 'orange');
		assert.equal(cs2.getPropertyValue('padding'), '12px');
		assert.equal(matchRulesCalls, 1);
	});
});
