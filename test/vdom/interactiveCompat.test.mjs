import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}interactive-compat-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/index.ts';
			export { sanitizeGuestStackTrace } from './src/vdom/VirtualDOM.ts';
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

const vdom = await import(pathToFileURL(bundlePath).href);
const {
	createShadowFrame,
	encodeWireFrame,
	sanitizeGuestStackTrace,
	VdomWorkerRuntime,
	VirtualDocument,
	WIRE_OP,
} = vdom;

function createFakeHostDocument() {
	let idCounter = 0;

	function makeStyle() {
		const map = new Map();
		return {
			get cssText() {
				return Array.from(map.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				map.clear();
				for (const part of String(val).split(';')) {
					const idx = part.indexOf(':');
					if (idx === -1) continue;
					const k = part.slice(0, idx).trim();
					const v = part.slice(idx + 1).trim();
					if (k) map.set(k, v);
				}
			},
			setProperty(name, value) {
				map.set(name, String(value));
			},
			removeProperty(name) {
				map.delete(name);
			},
			getPropertyValue(name) {
				return map.get(name) ?? '';
			},
		};
	}

	function makeNode(nodeType, tagName = '') {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		const node = {
			_id: ++idCounter,
			nodeType,
			tagName: tagName.toUpperCase(),
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			shadowRoot: null,
			get textContent() {
				if (nodeType === 3 || nodeType === 8) return textVal;
				if (node.childNodes.length === 0) return textVal;
				return node.childNodes.map((c) => c.textContent ?? '').join('');
			},
			set textContent(v) {
				textVal = String(v ?? '');
				node.childNodes = [];
			},
			get className() {
				return attrs.get('class') ?? '';
			},
			set className(v) {
				attrs.set('class', String(v ?? ''));
			},
			setAttribute(name, value) {
				attrs.set(name, String(value));
			},
			getAttribute(name) {
				return attrs.has(name) ? attrs.get(name) : null;
			},
			removeAttribute(name) {
				attrs.delete(name);
			},
			appendChild(child) {
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = node;
				node.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return node.appendChild(child);
				if (child.parentNode) child.parentNode.removeChild(child);
				const idx = node.childNodes.indexOf(ref);
				child.parentNode = node;
				if (idx === -1) node.childNodes.push(child);
				else node.childNodes.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = node.childNodes.indexOf(child);
				if (idx !== -1) node.childNodes.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			replaceChild(next, old) {
				const idx = node.childNodes.indexOf(old);
				if (idx !== -1) {
					if (next.parentNode) next.parentNode.removeChild(next);
					next.parentNode = node;
					old.parentNode = null;
					node.childNodes[idx] = next;
				}
				return old;
			},
			attachShadow({ mode }) {
				const sr = makeNode(11, '#shadow-root');
				sr.mode = mode;
				sr.host = node;
				node._closedShadow = sr;
				if (mode === 'open') node.shadowRoot = sr;
				return sr;
			},
			addEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const key = `${type}:${capture ? 'c' : 'b'}`;
				if (!listeners.has(key)) listeners.set(key, []);
				listeners.get(key).push(fn);
			},
			removeEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const key = `${type}:${capture ? 'c' : 'b'}`;
				const arr = listeners.get(key);
				if (!arr) return;
				const idx = arr.indexOf(fn);
				if (idx !== -1) arr.splice(idx, 1);
			},
			dispatchEvent(event) {
				for (const suffix of ['c', 'b']) {
					const key = `${event.type}:${suffix}`;
					for (const fn of listeners.get(key) ?? []) {
						fn(event);
					}
				}
				return true;
			},
		};
		return node;
	}

	return {
		createElement: (tag) => makeNode(1, tag),
		createTextNode: (text) => {
			const n = makeNode(3);
			n.textContent = text;
			return n;
		},
		createComment: (text) => {
			const n = makeNode(8);
			n.textContent = text;
			return n;
		},
	};
}

test('PowerMouse UI: hover-expanding submenus, diagonal-path grace, CSS highlight, and #workerMode toggle wiring', async () => {
	const indexHtml = readFileSync(`${root}demo/public/index.html`, 'utf8');
	const mainCss = readFileSync(`${root}demo/public/pm/main.css`, 'utf8');
	const mainJs = readFileSync(`${root}demo/public/pm/main.js`, 'utf8');

	// Deliverable 1 CSS check: [aria-expanded='true'] uses theme-aware --pm-panel-fg-rgb highlight.
	assert.match(
		mainCss,
		/\.pmMenuItem\[aria-haspopup='menu'\]\[aria-expanded='true'\]/,
	);
	assert.match(
		mainCss,
		/\.pmMenuItem\[aria-haspopup='menu'\]\[aria-expanded='true'\][^{]*\{[^}]*--pm-panel-fg-rgb/,
	);

	// Deliverable 2 HTML check: #workerMode inside #proxySettings.
	const proxyBlockMatch =
		/<div\s+id="proxySettings"[\s\S]*?<\/div>\s*<\/div>/m.exec(indexHtml);
	assert.ok(proxyBlockMatch);
	assert.match(
		proxyBlockMatch[0],
		/<label\s+class="proxyMenuRow"[\s\S]*?<span>Workers<\/span>[\s\S]*?<input[^>]*id="workerMode"[^>]*type="checkbox"|type="checkbox"[^>]*id="workerMode"/,
	);
	assert.match(proxyBlockMatch[0], /id="workerMode"/);
	assert.match(proxyBlockMatch[0], /class="proxyMenuControl"/);

	// Deliverable 1 & 2 JS wiring checks.
	assert.match(mainJs, /const WORKER_MODE_KEY = 'stomp-demo:worker-mode'/);
	assert.match(mainJs, /UI_STORAGE\.getItem\(WORKER_MODE_KEY\)/);
	assert.match(mainJs, /UI_STORAGE\.setItem\(WORKER_MODE_KEY/);
	assert.match(mainJs, /workerModeToggle\.checked = isShadowEngine\(\)/);
	assert.match(mainJs, /switchWorkerMode\(workerModeToggle\.checked\)/);
	assert.match(mainJs, /SUBMENU_CLOSE_DELAY_MS = 220/);
	assert.match(mainJs, /event\.pointerType === 'touch'/);
	assert.match(mainJs, /attachOpener\(openerFrame, popupId/);

	// Behavioral simulation of submenuItem hover-intent + 220ms grace + touch + click preservation.
	const submenuStart = mainJs.indexOf("const subMenu = element('div'");
	const submenuEnd = mainJs.indexOf('function closeSubmenu()');
	const closeEnd = mainJs.indexOf('\n}', submenuEnd) + 2;
	assert.ok(submenuStart > 0 && closeEnd > submenuStart);
	const submenuCode = mainJs.slice(submenuStart, closeEnd);

	function makeMockEl(tag = 'div', className = '') {
		const attrs = new Map();
		const listeners = new Map();
		const classSet = new Set(className.split(/\s+/).filter(Boolean));
		const children = [];
		const el = {
			tagName: tag.toUpperCase(),
			id: '',
			disabled: false,
			hidden: false,
			inert: false,
			isConnected: true,
			parentElement: null,
			style: {},
			offsetWidth: 180,
			offsetHeight: 140,
			dataset: {},
			classList: {
				add: (...c) => c.forEach((x) => classSet.add(x)),
				remove: (...c) => c.forEach((x) => classSet.delete(x)),
				contains: (c) => classSet.has(c),
			},
			setAttribute: (k, v) => attrs.set(k, String(v)),
			getAttribute: (k) => attrs.get(k) ?? null,
			insertAdjacentHTML: () => {},
			replaceChildren: (...nodes) => {
				children.length = 0;
				for (const n of nodes) {
					n.parentElement = el;
					children.push(n);
				}
			},
			append: (...nodes) => {
				for (const n of nodes) {
					n.parentElement = el;
					children.push(n);
				}
			},
			contains: (target) => {
				let cur = target;
				while (cur) {
					if (cur === el) return true;
					cur = cur.parentElement;
				}
				return false;
			},
			closest: (sel) => {
				if (sel === '.popover') {
					let cur = el;
					while (cur) {
						if (cur.classList.contains('popover')) return cur;
						cur = cur.parentElement;
					}
					return null;
				}
				if (sel === '.pmMenuItem, [role="menuitem"]') {
					let cur = el;
					while (cur) {
						if (
							cur.classList.contains('pmMenuItem') ||
							cur.getAttribute('role') === 'menuitem'
						) {
							return cur;
						}
						cur = cur.parentElement;
					}
				}
				return null;
			},
			querySelectorAll: () => children.filter((c) => !c.hidden && !c.disabled),
			getBoundingClientRect: () => ({
				left: 100,
				right: 300,
				top: 100,
				bottom: 132,
				width: 200,
				height: 32,
			}),
			matches: () => false,
			focus: () => {
				doc.activeElement = el;
			},
			addEventListener: (type, fn) => {
				if (!listeners.has(type)) listeners.set(type, []);
				listeners.get(type).push(fn);
			},
			dispatch: (type, ev = {}) => {
				const event = { target: el, ...ev };
				for (const fn of listeners.get(type) ?? []) {
					fn(event);
				}
			},
		};
		return el;
	}

	const doc = {
		activeElement: null,
		body: makeMockEl('body'),
	};
	const menuPopover = makeMockEl('div', 'popover pmMenu');
	const ownerProxy = makeMockEl('button', 'pmMenuItem');
	ownerProxy.id = 'menuProxy';
	const ownerThemes = makeMockEl('button', 'pmMenuItem');
	ownerThemes.id = 'menuThemes';
	const siblingAbout = makeMockEl('button', 'pmMenuItem');
	siblingAbout.id = 'menuAbout';
	siblingAbout.setAttribute('role', 'menuitem');
	menuPopover.append(ownerProxy, ownerThemes, siblingAbout);

	const proxyStore = makeMockEl('div');
	const proxySettings = makeMockEl('div');
	const themeRow = makeMockEl('button', 'pmMenuItem');
	const scheduledTimers = [];
	const clearedTimers = new Set();
	let nextTid = 1;

	const harness = new Function(
		'document',
		'element',
		'shieldIcon',
		'$',
		'MutationObserver',
		'setTimeout',
		'clearTimeout',
		'innerWidth',
		'innerHeight',
		'addEventListener',
		`${submenuCode}
		return { subMenu, submenuItem, openSubmenu, closeSubmenu, getOwner: () => subMenuOwner, isOpen: () => subMenuOpen() };`,
	);

	const api = harness(
		doc,
		(tag, cls) => makeMockEl(tag, cls),
		() => '<svg></svg>',
		(id) => (id === 'proxySettings' ? proxySettings : proxyStore),
		class {
			observe() {}
			disconnect() {}
		},
		(fn, delay) => {
			const id = nextTid++;
			scheduledTimers.push({ id, fn, delay });
			return id;
		},
		(id) => {
			clearedTimers.add(id);
		},
		1280,
		720,
		() => {},
	);

	api.submenuItem(ownerProxy, () => [proxySettings]);
	api.submenuItem(ownerThemes, () => [themeRow]);

	// Touch pointerenter should NOT auto-open.
	ownerProxy.dispatch('pointerenter', { pointerType: 'touch' });
	assert.equal(api.isOpen(), false);

	// Mouse pointerenter opens immediately without click.
	ownerProxy.dispatch('pointerenter', { pointerType: 'mouse' });
	assert.equal(api.isOpen(), true);
	assert.equal(api.getOwner(), ownerProxy);
	assert.equal(ownerProxy.getAttribute('aria-expanded'), 'true');

	// First click right after hover-open keeps it open (Playwright / desktop click compat).
	ownerProxy.dispatch('click');
	assert.equal(api.isOpen(), true);

	// Second click closes it.
	ownerProxy.dispatch('click');
	assert.equal(api.isOpen(), false);
	assert.equal(ownerProxy.getAttribute('aria-expanded'), 'false');

	// Hover again, then move diagonally onto a non-submenu sibling row -> 220ms grace timer starts.
	ownerProxy.dispatch('pointerenter', { pointerType: 'mouse' });
	assert.equal(api.isOpen(), true);
	menuPopover.dispatch('pointerover', {
		pointerType: 'mouse',
		target: siblingAbout,
	});
	assert.equal(scheduledTimers.length, 1);
	assert.equal(scheduledTimers[0].delay, 220);
	assert.equal(api.isOpen(), true);

	// Moving into subMenu within 220ms cancels the close timer immediately!
	api.subMenu.dispatch('pointerenter', { pointerType: 'mouse' });
	assert.equal(clearedTimers.has(scheduledTimers[0].id), true);
	assert.equal(api.isOpen(), true);

	// Leaving subMenu onto sibling row and letting 220ms timer fire closes submenu.
	api.subMenu.dispatch('pointerleave', { pointerType: 'mouse' });
	const closeTimer = scheduledTimers.at(-1);
	assert.ok(closeTimer && !clearedTimers.has(closeTimer.id));
	closeTimer.fn();
	assert.equal(api.isOpen(), false);

	// Hover switching between submenu items switches cleanly.
	ownerProxy.dispatch('pointerenter', { pointerType: 'mouse' });
	assert.equal(api.getOwner(), ownerProxy);
	ownerThemes.dispatch('pointerenter', { pointerType: 'mouse' });
	assert.equal(api.isOpen(), true);
	assert.equal(api.getOwner(), ownerThemes);
	assert.equal(ownerProxy.getAttribute('aria-expanded'), 'false');
	assert.equal(ownerThemes.getAttribute('aria-expanded'), 'true');
});

test('Zero-copy ImageBitmap wire forwarding: VdomWorkerRuntime presentBitmap -> ShadowFrame applyCanvasBitmap and close-on-dispose', () => {
	const posted = [];
	const rt = new VdomWorkerRuntime((msg, transfer) => {
		posted.push({ msg, transfer });
	});

	// Initialize runtime and verify ShadowFrame -> ViewportHost ImageBitmap forwarding.
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.INIT, {
			tabId: 'tab-bitmap',
			url: 'https://canvas.example/',
			origin: 'https://canvas.example',
		}),
	);
	assert.ok(rt.isInitialized);

	// Verify VdomWorkerRuntime -> ShadowFrame ImageBitmap forwarding directly.
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const frame = createShadowFrame(container, {
		tabId: 'shadow-bitmap',
		url: 'https://canvas.example/',
		hostDocument: hostDoc,
		inProcess: true,
	});

	const appliedBitmaps = [];
	frame.viewport.applyCanvasBitmap = (nodeId, bitmap) => {
		appliedBitmaps.push({ nodeId, bitmap });
	};

	const fakeBitmap = {
		width: 128,
		height: 64,
		closed: false,
		close() {
			this.closed = true;
		},
	};

	// Send transferable CANVAS_FRAME object with bitmap (as worker posts with [bitmap]).
	frame.handleWorkerInbound({
		opcode: WIRE_OP.CANVAS_FRAME,
		tabId: 'shadow-bitmap',
		nodeId: 42,
		bitmap: fakeBitmap,
	});
	assert.equal(appliedBitmaps.length, 1);
	assert.equal(appliedBitmaps[0].nodeId, 42);
	assert.equal(appliedBitmaps[0].bitmap, fakeBitmap);
	assert.equal(fakeBitmap.closed, false);

	// Dispose closes incoming bitmaps rather than leaking them.
	frame.dispose();
	const lateBitmap = {
		width: 64,
		height: 64,
		closed: false,
		close() {
			this.closed = true;
		},
	};
	frame.handleWorkerInbound({
		opcode: WIRE_OP.CANVAS_FRAME,
		tabId: 'shadow-bitmap',
		nodeId: 42,
		bitmap: lateBitmap,
	});
	assert.equal(lateBitmap.closed, true);
	assert.equal(appliedBitmaps.length, 1);

	const vdomWorkerSrc = readFileSync(`${root}src/vdom/vdomWorker.ts`, 'utf8');
	assert.match(vdomWorkerSrc, /presentBitmap:\s*\(nodeId,\s*bitmap\)/);
	assert.match(vdomWorkerSrc, /opcode:\s*WIRE_OP\.CANVAS_FRAME/);
	assert.match(vdomWorkerSrc, /\[bitmap\]/);
	rt.dispose();
});

test('Bidirectional OAuth Popup Bridge: window.open -> attachOpener -> OPENER_POST_MESSAGE / POPUP_POST_MESSAGE / POPUP_CLOSE', async () => {
	const hostDoc = createFakeHostDocument();
	const openerEl = hostDoc.createElement('div');
	const openedRequests = [];

	const openerFrame = createShadowFrame(openerEl, {
		tabId: 'oauth-opener',
		url: 'https://app.example/login',
		hostDocument: hostDoc,
		inProcess: true,
		onOpen: (req) => openedRequests.push(req),
	});
	openerFrame.loadHTML(
		'<!doctype html><html><body><button id="login">Login</button></body></html>',
		'https://app.example/login',
	);

	// Opener opens cross-origin OAuth popup.
	const popupInfoJson = await openerFrame.eval(`(() => {
		window.__receivedFromPopup = [];
		window.addEventListener('message', (e) => {
			window.__receivedFromPopup.push({
				data: e.data,
				origin: e.origin,
				sourceIsPopup: e.source === window.__oauthPopup,
			});
		});
		const popup = window.open('https://oauth.example/authorize?client_id=1', 'oauth', 'width=500,height=600');
		window.__oauthPopup = popup;
		return JSON.stringify({
			hasPopup: Boolean(popup),
			closed: popup.closed,
			hasPostMessage: typeof popup.postMessage === 'function',
			hasClose: typeof popup.close === 'function',
			hasFocus: typeof popup.focus === 'function',
		});
	})()`);
	const popupInfo = JSON.parse(popupInfoJson);
	assert.equal(popupInfo.hasPopup, true);
	assert.equal(popupInfo.closed, false);
	assert.equal(popupInfo.hasPostMessage, true);
	assert.equal(popupInfo.hasClose, true);
	assert.equal(popupInfo.hasFocus, true);

	assert.equal(openedRequests.length, 1);
	const req = openedRequests[0];
	assert.ok(typeof req.popupId === 'string' && req.popupId.length > 0);
	// Enumerable keys remain compatible with existing onOpen assertions.
	assert.deepEqual(Object.keys(req), [
		'url',
		'target',
		'features',
		'noopener',
		'noreferrer',
	]);

	// Mount popup ShadowFrame and attach opener.
	const popupEl = hostDoc.createElement('div');
	let popupClosedByHost = false;
	let popupFocusedByHost = false;
	const popupFrame = createShadowFrame(popupEl, {
		tabId: 'oauth-popup',
		url: req.url,
		hostDocument: hostDoc,
		inProcess: true,
	});
	popupFrame.attachOpener(openerFrame, req.popupId, {
		onClose: () => {
			popupClosedByHost = true;
		},
		onFocus: () => {
			popupFocusedByHost = true;
		},
	});
	popupFrame.loadHTML(
		'<!doctype html><html><body><h1>Authorize</h1></body></html>',
		req.url,
	);

	// Verify window.opener exists in popup and OPENER_POST_MESSAGE reaches opener with e.source === popup!
	const popupReady = await popupFrame.eval(`(() => {
		window.__receivedFromOpener = [];
		window.addEventListener('message', (e) => {
			window.__receivedFromOpener.push({
				data: e.data,
				origin: e.origin,
				sourceIsOpener: e.source === window.opener,
			});
		});
		const hasOpener = Boolean(window.opener);
		window.opener.postMessage({ code: 'oauth-code-123', state: 'xyz' }, 'https://app.example');
		return JSON.stringify({ hasOpener, openerClosed: window.opener.closed });
	})()`);
	assert.deepEqual(JSON.parse(popupReady), {
		hasOpener: true,
		openerClosed: false,
	});

	await new Promise((r) => setTimeout(r, 20));
	const fromPopup = JSON.parse(
		await openerFrame.eval('JSON.stringify(window.__receivedFromPopup)'),
	);
	assert.equal(fromPopup.length, 1);
	assert.deepEqual(fromPopup[0], {
		data: { code: 'oauth-code-123', state: 'xyz' },
		origin: 'https://oauth.example',
		sourceIsPopup: true,
	});

	// Verify POPUP_POST_MESSAGE from opener reaches popup with e.source === window.opener, and popup.focus() works.
	await openerFrame.eval(`(() => {
		window.__oauthPopup.focus();
		window.__oauthPopup.postMessage({ ack: 'received' }, 'https://oauth.example');
	})()`);
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(popupFocusedByHost, true);

	const fromOpener = JSON.parse(
		await popupFrame.eval('JSON.stringify(window.__receivedFromOpener)'),
	);
	assert.equal(fromOpener.length, 1);
	assert.deepEqual(fromOpener[0], {
		data: { ack: 'received' },
		origin: 'https://app.example',
		sourceIsOpener: true,
	});

	// Verify popup calling window.close() triggers hooks.onClose and updates popup.closed === true in opener!
	// First navigate popup cross-site (simulating OAuth redirect back to app callback) to ensure opener survives site migration!
	popupFrame.loadHTML(
		'<!doctype html><html><body>Callback</body></html>',
		'https://app.example/oauth/callback?code=ok',
	);
	const afterRedirectRes = await popupFrame.eval(`(() => {
		const hasOpener = Boolean(window.opener);
		window.opener.postMessage({ redirected: true }, 'https://app.example');
		return hasOpener;
	})()`);
	assert.equal(afterRedirectRes, true);
	await new Promise((r) => setTimeout(r, 20));
	const fromPopupAfterRedirect = JSON.parse(
		await openerFrame.eval('JSON.stringify(window.__receivedFromPopup)'),
	);
	assert.equal(fromPopupAfterRedirect.length, 2);
	assert.deepEqual(fromPopupAfterRedirect[1], {
		data: { redirected: true },
		origin: 'https://app.example',
		sourceIsPopup: true,
	});

	await popupFrame.eval('window.close()');
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(popupClosedByHost, true);
	assert.equal(await openerFrame.eval('window.__oauthPopup.closed'), true);

	// Also verify opener calling popup.close() closes a second popup!
	await openerFrame.eval(
		`window.__oauthPopup2 = window.open('https://oauth.example/step2', 'oauth2'); true;`,
	);
	const req2 = openedRequests[1];
	const popup2El = hostDoc.createElement('div');
	let popup2Closed = false;
	const popup2Frame = createShadowFrame(popup2El, {
		tabId: 'oauth-popup-2',
		url: req2.url,
		hostDocument: hostDoc,
		inProcess: true,
	});
	popup2Frame.attachOpener(openerFrame, req2.popupId, {
		onClose: () => {
			popup2Closed = true;
			popup2Frame.dispose();
		},
	});
	await openerFrame.eval('window.__oauthPopup2.close()');
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(popup2Closed, true);

	popupFrame.dispose();
	openerFrame.dispose();
});

test('Same-tick inline style geometry, hidden/canvas/img dimensions, host metadata WIRE_OP.INIT, and Error.stack sanitization', async () => {
	// 1. Standalone VirtualDocument same-tick geometry checks.
	const doc = new VirtualDocument({ url: 'https://geom.example/' });
	doc.parseHTML('<!doctype html><html><body></body></html>');
	const box = doc.createElement('div');
	doc.body.appendChild(box);
	box.style.width = '240px';
	box.style.height = '120px';
	box.style.left = '15px';
	box.style.top = '25px';

	const r1 = box.getBoundingClientRect();
	assert.equal(r1.width, 240);
	assert.equal(r1.height, 120);
	assert.equal(r1.left, 15);
	assert.equal(r1.top, 25);
	assert.equal(r1.right, 255);
	assert.equal(r1.bottom, 145);
	assert.equal(box.offsetWidth, 240);
	assert.equal(box.offsetHeight, 120);
	assert.equal(box.clientWidth, 240);
	assert.equal(box.clientHeight, 120);

	// display: none and hidden immediately collapse rect to 0 in same tick.
	box.style.display = 'none';
	assert.equal(box.getBoundingClientRect().width, 0);
	assert.equal(box.offsetWidth, 0);
	assert.equal(box.clientHeight, 0);
	box.style.display = 'block';
	assert.equal(box.offsetWidth, 240);

	box.setAttribute('hidden', '');
	assert.equal(box.offsetWidth, 0);
	assert.equal(box.clientWidth, 0);
	box.removeAttribute('hidden');
	assert.equal(box.offsetHeight, 120);

	// 2. ShadowFrame full integration: hostEnv, canvas/img dims, webdriver/visibility/hasFocus, stack stripping.
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const frame = createShadowFrame(container, {
		tabId: 'fidelity-tab',
		url: 'https://captcha.example/challenge',
		hostDocument: hostDoc,
		inProcess: true,
		hostEnv: {
			userAgent:
				'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
			language: 'en-GB',
			languages: ['en-GB', 'en'],
			platform: 'Win32',
			hardwareConcurrency: 16,
			deviceMemory: 16,
			maxTouchPoints: 5,
			devicePixelRatio: 2,
			screen: {
				width: 1920,
				height: 1080,
				availWidth: 1920,
				availHeight: 1040,
				colorDepth: 24,
				pixelDepth: 24,
			},
		},
	});
	frame.loadHTML(
		'<!doctype html><html><body><div id="box"></div><canvas id="c"></canvas><img id="im" /></body></html>',
		'https://captcha.example/challenge',
	);

	const resJson = await frame.eval(`(() => {
		const box = document.getElementById('box');
		box.style.width = '310px';
		box.style.height = '78px';
		box.style.left = '12px';
		box.style.top = '18px';
		const boxRect = box.getBoundingClientRect();
		const boxDims = {
			w: boxRect.width,
			h: boxRect.height,
			ow: box.offsetWidth,
			oh: box.offsetHeight,
			cw: box.clientWidth,
			ch: box.clientHeight,
		};
		box.hidden = true;
		const hiddenW = box.offsetWidth;
		box.hidden = false;
		box.style.display = 'none';
		const dispNoneH = box.clientHeight;
		box.style.display = '';

		const c = document.getElementById('c');
		c.width = 400;
		c.height = 300;
		const cRect = c.getBoundingClientRect();

		const im = document.getElementById('im');
		im.width = 64;
		im.height = 48;
		const imRect = im.getBoundingClientRect();

		const err = new Error('probe');
		return JSON.stringify({
			boxDims,
			hiddenW,
			dispNoneH,
			canvasRect: { w: cRect.width, h: cRect.height, ow: c.offsetWidth, ch: c.clientHeight },
			imgRect: { w: imRect.width, h: imRect.height, ow: im.offsetWidth, ch: im.clientHeight },
			ua: navigator.userAgent,
			languages: navigator.languages,
			platform: navigator.platform,
			hc: navigator.hardwareConcurrency,
			dm: navigator.deviceMemory,
			mtp: navigator.maxTouchPoints,
			webdriver: navigator.webdriver,
			dpr: window.devicePixelRatio,
			screen: {
				w: window.screen.width,
				h: window.screen.height,
				aw: window.screen.availWidth,
				ah: window.screen.availHeight,
			},
			vis: document.visibilityState,
			hidden: document.hidden,
			hasFocus: document.hasFocus(),
			stack: String(err.stack || ''),
		});
	})()`);

	const res = JSON.parse(resJson);
	assert.deepEqual(res.boxDims, {
		w: 310,
		h: 78,
		ow: 310,
		oh: 78,
		cw: 310,
		ch: 78,
	});
	assert.equal(res.hiddenW, 0);
	assert.equal(res.dispNoneH, 0);
	assert.deepEqual(res.canvasRect, { w: 400, h: 300, ow: 400, ch: 300 });
	assert.deepEqual(res.imgRect, { w: 64, h: 48, ow: 64, ch: 48 });
	assert.equal(
		res.ua,
		'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
	);
	assert.deepEqual(res.languages, ['en-GB', 'en']);
	assert.equal(res.platform, 'Win32');
	assert.equal(res.hc, 16);
	assert.equal(res.dm, 16);
	assert.equal(res.mtp, 5);
	assert.equal(res.webdriver, false);
	assert.equal(res.dpr, 2);
	assert.deepEqual(res.screen, { w: 1920, h: 1080, aw: 1920, ah: 1040 });
	assert.equal(res.vis, 'visible');
	assert.equal(res.hidden, false);
	assert.equal(res.hasFocus, true);
	assert.doesNotMatch(
		res.stack,
		/__stomp_env__|__stomp_this__|__stomp_lex__|vdomWorker\.js|StompRealm/,
	);

	// Direct sanitizer check for __stomp_env__, __stomp_this__, __stomp_lex__, vdomWorker.js, StompRealm.
	const rawLeak = [
		'Error: boom',
		'    at guestFn (https://captcha.example/app.js:12:3)',
		'    at __stomp_env__ (https://host.example/vdomWorker.js:99:1)',
		'    at __stomp_this__ (https://host.example/vdomWorker.js:100:2)',
		'    at __stomp_lex__ (https://host.example/vdomWorker.js:101:3)',
		'    at StompRealm.evaluate (https://host.example/vdomWorker.js:200:4)',
	].join('\n');
	const cleaned = sanitizeGuestStackTrace(
		rawLeak,
		() => 'https://captcha.example/challenge',
	);
	assert.match(cleaned, /guestFn \(https:\/\/captcha\.example\/app\.js:12:3\)/);
	assert.doesNotMatch(
		cleaned,
		/__stomp_env__|__stomp_this__|__stomp_lex__|vdomWorker\.js|StompRealm/,
	);

	frame.dispose();
});
