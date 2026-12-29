import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const {
	MUTATION_OP,
	ShadowFrame,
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
				'div:where(.vdom-html).theme-dark { --vdom-vp-layer-bg: #1e1f22; }',
			),
		);
		assert.ok(
			res.css.includes(
				'div:where(.vdom-body).theme-dark { background: var(--vdom-vp-layer-bg); }',
			),
		);
		assert.ok(res.css.includes('@layer { .btn { color: white; } }'));
	});

	test('buildHostResetCSS puts .vdom-html and .vdom-body inside @layer stomp-reset so guest @layer rules win', () => {
		const reset = buildHostResetCSS();
		assert.ok(reset.includes('@layer stomp-reset {'));
		assert.ok(
			reset.includes(
				'.vdom-html { display: flow-root; box-sizing: border-box; width: 100%; min-height: 100%; margin: 0; padding: 0; color: CanvasText; }',
			),
		);
		assert.ok(
			reset.includes(
				'.vdom-body { display: block; box-sizing: border-box; width: auto; height: auto; }',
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
		assert.ok(res.css.includes('background: var(--vdom-vp-nest-btn-bg);'));
		assert.ok(res.css.includes('&.primary_F7qvhY {'));
		assert.ok(res.css.includes('background: var(--vdom-vp-nest-blurple-50);'));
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
			':where(div:where(.vdom-html).theme-dark) .card',
		);
		assert.equal(
			remapRootSelector(':is(:root, body.theme-dark) [class*="theme-"]'),
			':is(.vdom-html, div:where(.vdom-body).theme-dark) [class*="theme-"]',
		);
		assert.equal(
			remapRootSelector('html:has(body.modal-open):not(.reduced)'),
			'div:where(.vdom-html):has(div:where(.vdom-body).modal-open):not(.reduced)',
		);
		assert.equal(
			remapRootSelector('.theme-dark:root'),
			'.theme-dark.vdom-html',
		);
		assert.equal(
			remapRootSelector('[data-mui-color-scheme="dark"]:root'),
			'[data-mui-color-scheme="dark"].vdom-html',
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
			res.fontFacesCss.includes('font-family: "vdom-vp-discord-gg sans";'),
		);
		assert.ok(
			res.css.includes(
				'--vdom-vp-discord-font-primary: "vdom-vp-discord-gg sans", "Noto Sans", sans-serif;',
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
			propStyle.textContent.includes('@property --vdom-vp-tw4-tw-translate-x'),
		);
		assert.ok(
			propStyle.textContent.includes('@property --vdom-vp-tw4-tw-translate-y'),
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

describe('Krunk WASD PointerLock keyboard forwarding, @font-face hoisting, and progressive parallel CSS/icon loading', () => {
	function createInteractiveMockHost() {
		const docListeners = new Map();
		const shadowListeners = new Map();
		const focusedEls = [];

		const createEl = (tag) => {
			const attrs = new Map();
			const styleMap = new Map();
			const el = {
				nodeType: 1,
				tagName: tag.toUpperCase(),
				localName: tag.toLowerCase(),
				className: '',
				textContent: '',
				parentNode: null,
				children: [],
				tabIndex: -1,
				focus() {
					focusedEls.push(el);
				},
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
		const body = createEl('body');
		const hostDoc = {
			head,
			body,
			activeElement: body,
			pointerLockElement: null,
			createElement: createEl,
			createTextNode(data) {
				return { nodeType: 3, textContent: String(data), parentNode: null };
			},
			addEventListener(type, fn) {
				if (!docListeners.has(type)) docListeners.set(type, new Set());
				docListeners.get(type).add(fn);
			},
			removeEventListener(type, fn) {
				docListeners.get(type)?.delete(fn);
			},
			dispatchDocEvent(type, ev) {
				for (const fn of docListeners.get(type) ?? []) {
					fn(ev);
				}
			},
		};
		const shadowRoot = {
			mode: 'closed',
			firstChild: null,
			children: [],
			pointerLockElement: null,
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
			addEventListener(type, fn) {
				if (!shadowListeners.has(type)) shadowListeners.set(type, new Set());
				shadowListeners.get(type).add(fn);
			},
			removeEventListener(type, fn) {
				shadowListeners.get(type)?.delete(fn);
			},
			dispatchShadowEvent(type, ev) {
				for (const fn of shadowListeners.get(type) ?? []) {
					fn(ev);
				}
			},
		};
		const hostEl = {
			isConnected: true,
			hidden: false,
			style: {},
			ownerDocument: hostDoc,
			attachShadow() {
				return shadowRoot;
			},
		};
		return {
			hostDoc,
			head,
			body,
			hostEl,
			shadowRoot,
			docListeners,
			shadowListeners,
			focusedEls,
		};
	}

	test('forwards PointerLock and active-canvas WASD keydown/keyup from hostDoc with code/key/keyCode/location to canvas, document, and window', () => {
		const env = createInteractiveMockHost();
		const forwarded = [];
		const vp = new ViewportHost(env.hostEl, {
			instanceId: 'vp-krunk-wasd',
			hostDocument: env.hostDoc,
			baseUrl: 'https://krunk.io/',
			onEvent: (ev) => forwarded.push(ev),
		});

		vp.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'canvas' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
		]);
		vp.flush();

		const containerEl = env.shadowRoot.children.find(
			(el) => el.tagName === 'DIV',
		);
		const rootEl = containerEl?.children[0];
		const canvasEl = rootEl?.children[0];
		assert.equal(canvasEl?.tagName, 'CANVAS');

		// Clicking canvas makes it focusable (tabIndex = 0) and activates viewport.
		env.shadowRoot.dispatchShadowEvent('pointerdown', {
			target: canvasEl,
			bubbles: true,
			cancelable: true,
		});
		assert.equal(canvasEl.getAttribute('tabindex'), '0');
		assert.ok(env.focusedEls.includes(canvasEl));

		// Simulate PointerLock on canvas; keyboard events in Chromium/Firefox fire on host document.
		env.shadowRoot.pointerLockElement = canvasEl;
		env.hostDoc.dispatchDocEvent('keydown', {
			target: env.body,
			key: 'w',
			code: 'KeyW',
			keyCode: 87,
			which: 87,
			location: 0,
			repeat: false,
			ctrlKey: false,
			shiftKey: false,
			altKey: false,
			metaKey: false,
			bubbles: true,
			cancelable: true,
		});
		env.hostDoc.dispatchDocEvent('keyup', {
			target: env.body,
			key: 'w',
			code: 'KeyW',
			keyCode: 87,
			which: 87,
			location: 0,
			bubbles: true,
			cancelable: true,
		});

		const keyEvents = forwarded.filter(
			(e) => e.type === 'keydown' || e.type === 'keyup',
		);
		assert.equal(keyEvents.length, 2);
		assert.equal(keyEvents[0].nodeId, 1);
		assert.equal(keyEvents[0].key, 'w');
		assert.equal(keyEvents[0].code, 'KeyW');
		assert.equal(keyEvents[0].keyCode, 87);
		assert.equal(keyEvents[0].which, 87);
		assert.equal(keyEvents[0].location, 0);
		assert.equal(keyEvents[1].type, 'keyup');
		assert.equal(keyEvents[1].code, 'KeyW');

		// Clicking a host <input> outside PointerLock must NOT forward host typing into viewport.
		env.shadowRoot.pointerLockElement = null;
		const hostInput = env.hostDoc.createElement('input');
		env.hostDoc.activeElement = hostInput;
		env.hostDoc.dispatchDocEvent('pointerdown', { target: hostInput });
		env.hostDoc.dispatchDocEvent('keydown', {
			target: hostInput,
			key: 'a',
			code: 'KeyA',
			keyCode: 65,
		});
		assert.equal(
			forwarded.filter((e) => e.type === 'keydown' && e.code === 'KeyA').length,
			0,
		);

		// Verify VdomWorkerRuntime dispatches forwarded WASD to canvas, document, and window.
		const evalResults = [];
		let canvasNodeId = 0;
		const rt = new VdomWorkerRuntime((msg) => {
			const frame =
				msg instanceof ArrayBuffer || ArrayBuffer.isView(msg)
					? decodeWireFrame(msg)
					: msg;
			if (frame && frame.opcode === WIRE_OP.MUTATIONS) {
				const cmds = decodeMutationBatch(frame.payload);
				for (const cmd of cmds) {
					if (cmd.op === MUTATION_OP.CREATE_EL && cmd.tagName === 'canvas') {
						canvasNodeId = cmd.nodeId;
					}
				}
			} else if (frame && frame.opcode === WIRE_OP.EVAL_RESULT) {
				evalResults.push(frame.payload?.value);
			} else if (frame && frame.type === 'EVAL_RESULT') {
				evalResults.push(frame.value ?? frame.result);
			}
		});
		rt.handleMessage({
			type: 'INIT',
			tabId: 'tab-krunk-keys',
			url: 'https://krunk.io/',
			origin: 'https://krunk.io',
		});
		rt.handleMessage({
			type: 'LOAD_HTML',
			url: 'https://krunk.io/',
			html: '<!doctype html><html><body><canvas id="game"></canvas></body></html>',
		});
		assert.ok(canvasNodeId > 0, 'expected canvas nodeId from mutation batch');
		rt.handleMessage({
			type: 'EVAL',
			requestId: 1,
			code: `
				window.__hits = [];
				const c = document.getElementById('game');
				c.addEventListener('keydown', (e) => window.__hits.push('canvas:' + e.code + ':' + e.keyCode));
				document.addEventListener('keydown', (e) => window.__hits.push('doc:' + e.code + ':' + e.keyCode));
				window.addEventListener('keydown', (e) => window.__hits.push('win:' + e.code + ':' + e.keyCode));
			`,
		});
		rt.handleMessage({
			type: 'EVENT',
			event: {
				...keyEvents[0],
				nodeId: canvasNodeId,
			},
		});
		rt.handleMessage({
			type: 'EVAL',
			requestId: 2,
			code: `JSON.stringify(window.__hits);`,
		});
		const hits = JSON.parse(evalResults[1]);
		assert.deepEqual(hits, ['canvas:KeyW:87', 'doc:KeyW:87', 'win:KeyW:87']);

		rt.dispose();
		vp.dispose();
		// Disposing ViewportHost removes all document-level key listeners cleanly.
		assert.equal(env.docListeners.get('keydown')?.size ?? 0, 0);
	});

	test('hoists @font-face to hostDoc.head with blob: URLs, rescopes earlier sheets referencing late @font-face, and cleans up on dispose', async () => {
		const env = createInteractiveMockHost();
		const requestedUrls = [];
		const vp = new ViewportHost(env.hostEl, {
			instanceId: 'vp-krunk-fonts',
			hostDocument: env.hostDoc,
			baseUrl: 'https://krunk.io/',
			loadAssetBlobUrl: async (absUrl, highPriority) => {
				requestedUrls.push({ absUrl, highPriority: Boolean(highPriority) });
				return `blob:https://host.test/${encodeURIComponent(absUrl)}`;
			},
		});

		// Sheet 1 references 'GameFont' BEFORE Sheet 2 defines @font-face!
		vp.enqueue([
			{
				op: MUTATION_OP.SET_SHEET,
				sheetId: 1,
				cssText: '.hud { font-family: "GameFont", sans-serif; }',
			},
			{
				op: MUTATION_OP.SET_SHEET,
				sheetId: 2,
				cssText:
					'@font-face { font-family: "GameFont"; src: url("/fonts/font2.ttf") format("truetype"); }',
			},
		]);
		vp.flush();
		await new Promise((r) => setTimeout(r, 20));
		vp.flush();

		assert.equal(requestedUrls.length, 1);
		assert.equal(requestedUrls[0].absUrl, 'https://krunk.io/fonts/font2.ttf');
		assert.equal(requestedUrls[0].highPriority, true);

		// Hoisted <style data-stomp-fonts> must be in hostDoc.head with rewritten blob: URL.
		const fontStyleEl = env.head.children.find(
			(el) => el.getAttribute('data-stomp-fonts') === 'vp-krunk-fonts',
		);
		assert.ok(
			fontStyleEl,
			'expected hoisted @font-face <style> in hostDoc.head',
		);
		assert.ok(fontStyleEl.textContent.includes('@font-face'));
		assert.ok(fontStyleEl.textContent.includes('blob:https://host.test/'));
		assert.ok(fontStyleEl.textContent.includes('vdom-vp-krunk-fonts-GameFont'));

		// Sheet 1 must have been rescoped to reference the namespaced font family!
		const shadowStyle1 = env.shadowRoot.children.find(
			(el) => el.tagName === 'STYLE' && el.textContent.includes('.hud'),
		);
		assert.ok(
			shadowStyle1?.textContent.includes('vdom-vp-krunk-fonts-GameFont'),
			'expected earlier stylesheet to be rescoped after late @font-face discovery',
		);

		vp.dispose();
		assert.equal(
			env.head.children.some(
				(el) => el.getAttribute('data-stomp-fonts') === 'vp-krunk-fonts',
			),
			false,
			'expected hoisted @font-face <style> to be removed on dispose',
		);
	});

	test('paints resolved CSS icons progressively in parallel without waiting for slow/stalled URLs in the same stylesheet', async () => {
		const env = createInteractiveMockHost();
		let resolveSlow;
		const slowPromise = new Promise((r) => {
			resolveSlow = r;
		});
		const startedUrls = [];
		const vp = new ViewportHost(env.hostEl, {
			instanceId: 'vp-krunk-icons',
			hostDocument: env.hostDoc,
			baseUrl: 'https://krunk.io/',
			loadAssetBlobUrl: (absUrl) => {
				startedUrls.push(absUrl);
				if (absUrl.includes('fast-icon.svg')) {
					return Promise.resolve('blob:https://host.test/fast-icon');
				}
				return slowPromise;
			},
		});

		vp.enqueue([
			{
				op: MUTATION_OP.SET_SHEET,
				sheetId: 1,
				cssText:
					'.fast { background-image: url("/img/fast-icon.svg"); } .slow { background-image: url("/img/slow-icon.png"); }',
			},
		]);
		vp.flush();

		// Both fetches must start immediately in parallel.
		assert.equal(startedUrls.length, 2);

		// Wait a tick for fast-icon.svg to resolve while slow-icon.png is STILL pending.
		await new Promise((r) => setTimeout(r, 20));
		vp.flush();

		const sheetEl = env.shadowRoot.children.find(
			(el) => el.tagName === 'STYLE' && el.textContent.includes('.fast'),
		);
		assert.ok(
			sheetEl?.textContent.includes('blob:https://host.test/fast-icon'),
			'expected fast icon to paint progressively before slow icon completes',
		);

		// Now resolve the slow icon and confirm it also paints.
		resolveSlow('blob:https://host.test/slow-icon');
		await new Promise((r) => setTimeout(r, 20));
		vp.flush();
		assert.ok(
			sheetEl?.textContent.includes('blob:https://host.test/slow-icon'),
		);

		vp.dispose();
	});

	test('ShadowFrame infers proper font/icon MIME types on Blobs when upstream sends octet-stream', async () => {
		const env = createInteractiveMockHost();
		const createdBlobs = [];
		const origCreateObjectURL = URL.createObjectURL;
		const origRevokeObjectURL = URL.revokeObjectURL;
		URL.createObjectURL = (blob) => {
			createdBlobs.push(blob);
			return `blob:https://host.test/mime-${createdBlobs.length}`;
		};
		URL.revokeObjectURL = () => {};
		try {
			const frame = new ShadowFrame(env.hostEl, {
				hostDocument: env.hostDoc,
				url: 'https://krunk.io/',
				fetchBinaryResource: async (url) => ({
					status: 200,
					statusText: 'OK',
					url,
					headers: { 'content-type': 'application/octet-stream' },
					body: new Uint8Array([0x77, 0x4f, 0x46, 0x32]),
				}),
			});
			frame.viewport.enqueue([
				{
					op: MUTATION_OP.SET_SHEET,
					sheetId: 1,
					cssText:
						'@font-face { font-family: "KrunkFont"; src: url("https://krunk.io/fonts/f.woff2") format("woff2"); } .ico { background-image: url("https://krunk.io/img/icon.svg"); }',
				},
			]);
			frame.viewport.flush();
			await new Promise((r) => setTimeout(r, 30));
			const types = createdBlobs.map((b) => b.type).sort();
			assert.deepEqual(types, ['font/woff2', 'image/svg+xml']);
			frame.dispose();
		} finally {
			URL.createObjectURL = origCreateObjectURL;
			URL.revokeObjectURL = origRevokeObjectURL;
		}
	});
});
