import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const {
	MUTATION_OP,
	VdomWorkerRuntime,
	ViewportHost,
	WIRE_OP,
	buildHostResetCSS,
	decodeMutationBatch,
	decodeWireFrame,
	remapRootSelector,
	scopeCSS,
} = await import('../../dist/vdom.mjs');

function createMockHostEnvironment() {
	const createEl = (tag) => {
		const attrs = new Map();
		const styleMap = new Map();
		const el = {
			nodeType: 1,
			tagName: tag.toUpperCase(),
			className: '',
			textContent: '',
			parentNode: null,
			children: [],
			style: {
				setProperty(name, value) {
					styleMap.set(name, String(value));
				},
				removeProperty(name) {
					styleMap.delete(name);
				},
				getPropertyValue(name) {
					return styleMap.get(name) ?? '';
				},
			},
			setAttribute(name, value) {
				attrs.set(name, String(value));
			},
			removeAttribute(name) {
				attrs.delete(name);
			},
			getAttribute(name) {
				return attrs.get(name) ?? null;
			},
			hasAttribute(name) {
				return attrs.has(name);
			},
			appendChild(child) {
				if (child.parentNode && child.parentNode.removeChild) {
					child.parentNode.removeChild(child);
				}
				child.parentNode = el;
				el.children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (child.parentNode && child.parentNode.removeChild) {
					child.parentNode.removeChild(child);
				}
				child.parentNode = el;
				const idx = ref ? el.children.indexOf(ref) : -1;
				if (idx >= 0) el.children.splice(idx, 0, child);
				else el.children.push(child);
				return child;
			},
			removeChild(child) {
				const idx = el.children.indexOf(child);
				if (idx >= 0) el.children.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
		};
		return el;
	};

	const head = createEl('head');
	const hostDoc = {
		head,
		createElement: createEl,
		createTextNode(data) {
			return { nodeType: 3, textContent: String(data), parentNode: null };
		},
	};
	const shadowRoot = {
		mode: 'closed',
		firstChild: null,
		children: [],
		appendChild(child) {
			child.parentNode = shadowRoot;
			shadowRoot.children.push(child);
			shadowRoot.firstChild = shadowRoot.children[0] ?? null;
			return child;
		},
		removeChild(child) {
			const idx = shadowRoot.children.indexOf(child);
			if (idx >= 0) shadowRoot.children.splice(idx, 1);
			child.parentNode = null;
			shadowRoot.firstChild = shadowRoot.children[0] ?? null;
			return child;
		},
		addEventListener() {},
		removeEventListener() {},
	};
	const hostEl = {
		ownerDocument: hostDoc,
		attachShadow() {
			return shadowRoot;
		},
	};
	return { hostDoc, head, hostEl, shadowRoot };
}

describe('ScopedCSS @layer, CSS nesting, root selectors, @property hoisting, and font custom props', () => {
	test('scopes @layer declarations, named layers, and anonymous layers without dropping rules', () => {
		const css = [
			'@layer base, components, utilities;',
			'@layer base { html.theme-dark { --bg: #1e1f22; } body.theme-dark { background: var(--bg); } }',
			'@layer { .btn { color: white; } }',
		].join('\n');
		const res = scopeCSS(css, {
			instanceId: 'vp-layer',
			namespaceCustomProps: true,
		});
		assert.ok(res.css.includes('@layer base, components, utilities;'));
		assert.ok(
			res.css.includes(
				'.stomp-html.theme-dark { --stomp-vp-layer-bg: #1e1f22; }',
			),
		);
		assert.ok(
			res.css.includes(
				'.stomp-body.theme-dark { background: var(--stomp-vp-layer-bg); }',
			),
		);
		assert.ok(res.css.includes('@layer { .btn { color: white; } }'));
	});

	test('buildHostResetCSS puts .stomp-html and .stomp-body inside @layer stomp-reset so guest @layer rules win', () => {
		const reset = buildHostResetCSS();
		assert.ok(reset.includes('@layer stomp-reset {'));
		assert.ok(
			reset.includes(
				'.stomp-html { display: block; width: 100%; height: 100%; min-height: 100%; }',
			),
		);
		assert.ok(
			reset.includes(
				'.stomp-body { display: block; width: 100%; min-height: 100%; }',
			),
		);
	});

	test('preserves CSS nesting (&.class, &:hover, &:focus, & .child, and nested @media)', () => {
		const css = `
			.button_F7qvhY {
				display: flex;
				background: var(--btn-bg);
				&.primary_F7qvhY {
					background: var(--blurple-50);
					&:hover { opacity: 0.9; }
					&:focus { outline: 2px solid white; }
				}
				& .label { font-weight: 600; }
				@media (min-width: 768px) {
					padding: 12px;
					&:hover { transform: scale(1.02); }
				}
			}
		`;
		const res = scopeCSS(css, {
			instanceId: 'vp-nest',
			namespaceCustomProps: true,
		});
		assert.ok(res.css.includes('.button_F7qvhY {'));
		assert.ok(res.css.includes('background: var(--stomp-vp-nest-btn-bg);'));
		assert.ok(res.css.includes('&.primary_F7qvhY {'));
		assert.ok(res.css.includes('background: var(--stomp-vp-nest-blurple-50);'));
		assert.ok(res.css.includes('&:hover { opacity: 0.9; }'));
		assert.ok(res.css.includes('&:focus { outline: 2px solid white; }'));
		assert.ok(res.css.includes('& .label { font-weight: 600; }'));
		assert.ok(res.css.includes('@media (min-width: 768px) {'));
		assert.ok(res.css.includes('padding: 12px;'));
		assert.ok(res.css.includes('&:hover { transform: scale(1.02); }'));
	});

	test('remaps :where(), :is(), :not(), :has(), and left/right compounded :root selectors', () => {
		assert.equal(
			remapRootSelector(':where(html.theme-dark) .card'),
			':where(.stomp-html.theme-dark) .card',
		);
		assert.equal(
			remapRootSelector(':is(:root, body.theme-dark) [class*="theme-"]'),
			':is(.stomp-html, .stomp-body.theme-dark) [class*="theme-"]',
		);
		assert.equal(
			remapRootSelector('html:has(body.modal-open):not(.reduced)'),
			'.stomp-html:has(.stomp-body.modal-open):not(.reduced)',
		);
		assert.equal(
			remapRootSelector('.theme-dark:root'),
			'.theme-dark.stomp-html',
		);
		assert.equal(
			remapRootSelector('[data-mui-color-scheme="dark"]:root'),
			'[data-mui-color-scheme="dark"].stomp-html',
		);
	});

	test('rewrites registered @font-face families inside --font-* custom properties', () => {
		const css = `
			@font-face { font-family: "gg sans"; src: url("https://discord.com/assets/gg.woff2") format("woff2"); }
			.theme-dark { --font-primary: "gg sans", "Noto Sans", sans-serif; }
			body { font-family: var(--font-primary); }
		`;
		const res = scopeCSS(css, {
			instanceId: 'vp-discord',
			namespaceCustomProps: true,
			hoistFontFaces: true,
		});
		assert.ok(
			res.fontFacesCss.includes('font-family: "stomp-vp-discord-gg sans";'),
		);
		assert.ok(
			res.css.includes(
				'--stomp-vp-discord-font-primary: "stomp-vp-discord-gg sans", "Noto Sans", sans-serif;',
			),
		);
	});

	test('hoists @property rules with namespaced names to hostDoc.head and cleans up on reset/dispose', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-tw4',
			baseUrl: 'https://www.speedtest.net/',
			hostDocument: env.hostDoc,
			scheduleFrame: (cb) => {
				cb();
				return 1;
			},
			cancelFrame: () => {},
		});

		const twCss = [
			'@property --tw-translate-x { syntax: "*"; inherits: false; initial-value: 0; }',
			'@property --tw-translate-y { syntax: "*"; inherits: false; initial-value: 0; }',
			'.-translate-x-1\\/2 { --tw-translate-x: -50%; translate: var(--tw-translate-x) var(--tw-translate-y); }',
		].join('\n');

		host.applyCommand({
			op: MUTATION_OP.SET_SHEET,
			sheetId: 1,
			cssText: twCss,
		});
		host.flush();

		const propStyle = env.head.children.find(
			(el) => el.getAttribute('data-stomp-properties') === 'vp-tw4',
		);
		assert.ok(
			propStyle,
			'expected <style data-stomp-properties="vp-tw4"> in head',
		);
		assert.ok(
			propStyle.textContent.includes('@property --stomp-vp-tw4-tw-translate-x'),
		);
		assert.ok(
			propStyle.textContent.includes('@property --stomp-vp-tw4-tw-translate-y'),
		);

		host.resetForNavigation('https://fast.com/');
		const afterReset = env.head.children.find(
			(el) => el.getAttribute('data-stomp-properties') === 'vp-tw4',
		);
		assert.equal(afterReset, undefined);

		host.dispose();
	});
});

describe('VdomWorkerRuntime matchMedia, adoptedStyleSheets sync, and link.relList.supports', () => {
	function decodePosted(msg) {
		if (msg instanceof ArrayBuffer || ArrayBuffer.isView(msg)) {
			try {
				return decodeWireFrame(msg);
			} catch {
				return null;
			}
		}
		return msg;
	}

	test('matchMedia returns false for forced-colors:active and reduced-motion:reduce, and honors host colorScheme', () => {
		const results = [];
		const rt = new VdomWorkerRuntime((msg) => {
			const frame = decodePosted(msg);
			if (frame && frame.opcode === WIRE_OP.EVAL_RESULT) {
				results.push(frame.payload?.value);
			} else if (frame && frame.type === 'EVAL_RESULT') {
				results.push(frame.value ?? frame.result);
			}
		});
		rt.handleMessage({
			type: 'INIT',
			tabId: 'tab-mm',
			url: 'https://discord.com/login',
			origin: 'https://discord.com',
			colorScheme: 'dark',
			reducedMotion: 'no-preference',
			forcedColors: 'none',
		});
		rt.handleMessage({
			type: 'LOAD_HTML',
			url: 'https://discord.com/login',
			html: '<!doctype html><html><head></head><body></body></html>',
		});
		rt.handleMessage({
			type: 'EVAL',
			requestId: 1,
			code: 'JSON.stringify({ dark: matchMedia("(prefers-color-scheme: dark)").matches, light: matchMedia("(prefers-color-scheme: light)").matches, forced: matchMedia("(forced-colors: active)").matches, reduced: matchMedia("(prefers-reduced-motion: reduce)").matches, coarse: matchMedia("(pointer: coarse)").matches, hoverNone: matchMedia("(hover: none)").matches, rangeOk: matchMedia("(width >= 768px)").matches, unknown: matchMedia("(monochrome: 1)").matches })',
		});

		const parsed = JSON.parse(results[0]);
		assert.equal(parsed.dark, true);
		assert.equal(parsed.light, false);
		assert.equal(parsed.forced, false);
		assert.equal(parsed.reduced, false);
		assert.equal(parsed.coarse, false);
		assert.equal(parsed.hoverNone, false);
		assert.equal(parsed.rangeOk, true);
		assert.equal(parsed.unknown, false);

		rt.dispose();
	});

	test('syncs document.adoptedStyleSheets with CSSStyleSheet.replaceSync() and insertRule() to MutationRing', async () => {
		const sheetUpdates = [];
		const rt = new VdomWorkerRuntime((msg) => {
			const frame = decodePosted(msg);
			const buf =
				frame && frame.opcode === WIRE_OP.MUTATIONS
					? frame.payload
					: frame && frame.type === 'MUTATION_BATCH'
						? frame.buffer
						: null;
			if (buf instanceof ArrayBuffer || ArrayBuffer.isView(buf)) {
				const ab =
					buf instanceof ArrayBuffer
						? buf
						: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
				const cmds = decodeMutationBatch(ab);
				for (const c of cmds) {
					if (c.op === MUTATION_OP.SET_SHEET) {
						sheetUpdates.push({ sheetId: c.sheetId, cssText: c.cssText });
					}
				}
			}
		});

		rt.handleMessage({
			type: 'INIT',
			tabId: 'tab-adopted',
			url: 'https://discord.com/login',
			origin: 'https://discord.com',
		});
		rt.handleMessage({
			type: 'LOAD_HTML',
			url: 'https://discord.com/login',
			html: '<!doctype html><html><head></head><body><button class="login">Log In</button></body></html>',
		});
		rt.handleMessage({
			type: 'EVAL',
			requestId: 1,
			code: `
				window.__sheet = new CSSStyleSheet();
				window.__sheet.replaceSync('.login { background: #5865f2; color: white; }');
				document.adoptedStyleSheets = [window.__sheet];
			`,
		});
		await new Promise((r) => setTimeout(r, 10));
		rt.handleMessage({
			type: 'EVAL',
			requestId: 2,
			code: `window.__sheet.insertRule('.login:hover { opacity: 0.9; }', 1);`,
		});
		await new Promise((r) => setTimeout(r, 10));
		rt.handleMessage({
			type: 'EVAL',
			requestId: 3,
			code: `document.adoptedStyleSheets = [];`,
		});
		await new Promise((r) => setTimeout(r, 10));

		assert.ok(
			sheetUpdates.some((u) => u.cssText.includes('#5865f2')),
			'expected replaceSync rule to be emitted via SET_SHEET',
		);
		assert.ok(
			sheetUpdates.some((u) => u.cssText.includes('.login:hover')),
			'expected insertRule update to be emitted via SET_SHEET',
		);
		assert.equal(
			sheetUpdates[sheetUpdates.length - 1].cssText,
			'',
			'expected clearing adoptedStyleSheets to remove the sheet',
		);

		rt.dispose();
	});

	test('HTMLLinkElement.relList.supports("modulepreload") returns true without throwing (Vite compatibility)', () => {
		const results = [];
		const rt = new VdomWorkerRuntime((msg) => {
			const frame = decodePosted(msg);
			if (frame && frame.opcode === WIRE_OP.EVAL_RESULT) {
				results.push(frame.payload?.value);
			} else if (frame && frame.type === 'EVAL_RESULT') {
				results.push(frame.value ?? frame.result);
			}
		});
		rt.handleMessage({
			type: 'INIT',
			tabId: 'tab-rel',
			url: 'https://www.speedtest.net/',
			origin: 'https://www.speedtest.net',
		});
		rt.handleMessage({
			type: 'LOAD_HTML',
			url: 'https://www.speedtest.net/',
			html: '<!doctype html><html><head></head><body></body></html>',
		});
		rt.handleMessage({
			type: 'EVAL',
			requestId: 1,
			code: `
				const relList = document.createElement('link').relList;
				JSON.stringify({
					modulepreload: relList.supports('modulepreload'),
					stylesheet: relList.supports('stylesheet'),
					preload: relList.supports('preload'),
					bogus: relList.supports('not-a-real-rel-token'),
				});
			`,
		});

		const parsed = JSON.parse(results[0]);
		assert.equal(parsed.modulepreload, true);
		assert.equal(parsed.stylesheet, true);
		assert.equal(parsed.preload, true);
		assert.equal(parsed.bogus, false);

		rt.dispose();
	});
});
