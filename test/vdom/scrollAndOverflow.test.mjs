import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const vdomBundlePath = `${outDir}scroll-overflow-vdom.mjs`;
await esbuild.build({
	entryPoints: [`${root}src/vdom/index.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: vdomBundlePath,
	logLevel: 'silent',
});

const browserHostBundlePath = `${outDir}scroll-overflow-host-browser.js`;
await esbuild.build({
	entryPoints: [`${root}src/vdom/ViewportHost.ts`],
	bundle: true,
	format: 'iife',
	globalName: '__StompHost',
	platform: 'browser',
	target: 'es2022',
	outfile: browserHostBundlePath,
	logLevel: 'silent',
});

const {
	buildHostResetCSS,
	MUTATION_OP,
	scopeCSS,
	VdomWorkerRuntime,
	ViewportHost,
	WIRE_OP,
	decodeWireFrame,
	isWireFrame,
} = await import(pathToFileURL(vdomBundlePath).href);

function createMockHostEnvironment() {
	const makeStyle = () => {
		const props = new Map();
		return {
			props,
			setProperty(name, value) {
				props.set(String(name), String(value));
			},
			removeProperty(name) {
				props.delete(String(name));
			},
			getPropertyValue(name) {
				return props.get(String(name)) ?? '';
			},
		};
	};

	const makeElement = (tagName) => {
		const attrs = new Map();
		const el = {
			nodeType: 1,
			tagName: String(tagName).toUpperCase(),
			localName: String(tagName).toLowerCase(),
			className: '',
			style: makeStyle(),
			attrs,
			children: [],
			parentNode: null,
			textContent: '',
			scrollTop: 0,
			scrollLeft: 0,
			scrollWidth: 1280,
			scrollHeight: 800,
			clientWidth: 1280,
			clientHeight: 800,
			scrollIntoViewCalls: [],
			scrollIntoView(arg) {
				this.scrollIntoViewCalls.push(arg);
			},
			setAttribute(name, value) {
				attrs.set(String(name), String(value));
				if (name === 'class') this.className = String(value);
			},
			removeAttribute(name) {
				attrs.delete(String(name));
				if (name === 'class') this.className = '';
			},
			getAttribute(name) {
				return attrs.has(String(name)) ? attrs.get(String(name)) : null;
			},
			hasAttribute(name) {
				return attrs.has(String(name));
			},
			appendChild(child) {
				if (child.parentNode) {
					const idx = child.parentNode.children.indexOf(child);
					if (idx >= 0) child.parentNode.children.splice(idx, 1);
				}
				child.parentNode = el;
				el.children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (child.parentNode) {
					const idx = child.parentNode.children.indexOf(child);
					if (idx >= 0) child.parentNode.children.splice(idx, 1);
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

	const listeners = [];
	const shadowRoot = {
		mode: 'closed',
		children: [],
		get firstChild() {
			return this.children[0] ?? null;
		},
		appendChild(child) {
			child.parentNode = shadowRoot;
			shadowRoot.children.push(child);
			return child;
		},
		removeChild(child) {
			const idx = shadowRoot.children.indexOf(child);
			if (idx >= 0) shadowRoot.children.splice(idx, 1);
			child.parentNode = null;
			return child;
		},
		addEventListener(type, fn, opts) {
			listeners.push({ type, fn, opts });
		},
		removeEventListener(type, fn) {
			for (let i = listeners.length - 1; i >= 0; i--) {
				if (listeners[i].type === type && listeners[i].fn === fn) {
					listeners.splice(i, 1);
				}
			}
		},
		dispatch(type, ev) {
			for (const entry of listeners) {
				if (entry.type === type) entry.fn(ev);
			}
		},
	};

	const hostDoc = {
		head: makeElement('head'),
		createElement: makeElement,
		createTextNode(data) {
			return { nodeType: 3, textContent: String(data), parentNode: null };
		},
	};
	const hostEl = {
		ownerDocument: hostDoc,
		attachShadow() {
			return shadowRoot;
		},
	};

	return { hostEl, hostDoc, shadowRoot, listeners };
}

function findChromeBinary() {
	const candidates = [
		process.env.CHROME_PATH,
		'/usr/bin/google-chrome-stable',
		'/usr/bin/google-chrome',
		'/usr/bin/chromium',
		'/usr/bin/chromium-browser',
	].filter(Boolean);
	for (const c of candidates) {
		if (existsSync(c)) return c;
	}
	return null;
}

async function runInHeadlessChrome(evalFnSource) {
	const chromeBin = findChromeBinary();
	if (!chromeBin) throw new Error('Chrome binary not found');
	const userDataDir = mkdtempSync(join(tmpdir(), 'stomp-scroll-cdp-'));
	const proc = spawn(
		chromeBin,
		[
			'--headless=new',
			'--no-sandbox',
			'--disable-gpu',
			'--disable-dev-shm-usage',
			'--remote-debugging-port=0',
			`--user-data-dir=${userDataDir}`,
			'about:blank',
		],
		{ stdio: ['ignore', 'pipe', 'pipe'] },
	);

	try {
		const wsUrl = await new Promise((resolve, reject) => {
			let stderr = '';
			const timer = setTimeout(
				() => reject(new Error(`Timed out waiting for CDP URL: ${stderr}`)),
				15000,
			);
			proc.stderr.on('data', (chunk) => {
				stderr += chunk.toString();
				const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
				if (match) {
					clearTimeout(timer);
					resolve(match[1]);
				}
			});
			proc.once('exit', (code) => {
				clearTimeout(timer);
				reject(new Error(`Chrome exited early (${code}): ${stderr}`));
			});
		});

		let browserWs = null;
		try {
			browserWs = new WebSocket(wsUrl);
			await new Promise((resolve, reject) => {
				browserWs.addEventListener('open', resolve, { once: true });
				browserWs.addEventListener('error', reject, { once: true });
			});

			let nextId = 1;
			const pending = new Map();
			browserWs.addEventListener('message', (ev) => {
				const msg = JSON.parse(String(ev.data));
				if (msg.id && pending.has(msg.id)) {
					const { resolve, reject } = pending.get(msg.id);
					pending.delete(msg.id);
					if (msg.error) reject(new Error(msg.error.message));
					else resolve(msg.result);
				}
			});
			const send = (method, params = {}, sessionId) =>
				new Promise((resolve, reject) => {
					const id = nextId++;
					pending.set(id, { resolve, reject });
					const payload = sessionId
						? { id, method, params, sessionId }
						: { id, method, params };
					browserWs.send(JSON.stringify(payload));
				});

			const { targetId } = await send('Target.createTarget', {
				url: 'about:blank',
			});
			const { sessionId } = await send('Target.attachToTarget', {
				targetId,
				flatten: true,
			});
			await send('Page.enable', {}, sessionId);
			await send('Runtime.enable', {}, sessionId);
			await send(
				'Emulation.setDeviceMetricsOverride',
				{ width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
				sessionId,
			);

			const { readFileSync } = await import('node:fs');
			const hostScript = readFileSync(browserHostBundlePath, 'utf8');
			await send(
				'Runtime.evaluate',
				{ expression: hostScript, awaitPromise: true },
				sessionId,
			);

			const evalRes = await send(
				'Runtime.evaluate',
				{
					expression: `(${evalFnSource})()`,
					returnByValue: true,
					awaitPromise: true,
				},
				sessionId,
			);
			if (evalRes.exceptionDetails) {
				throw new Error(
					evalRes.exceptionDetails.exception?.description ??
						evalRes.exceptionDetails.text ??
						'CDP evaluation failed',
				);
			}
			return evalRes.result.value;
		} finally {
			try {
				browserWs?.close();
			} catch {
				// ignore
			}
		}
	} finally {
		proc.kill('SIGKILL');
		proc.stdout?.destroy();
		proc.stderr?.destroy();
		await new Promise((r) => proc.once('exit', r));
		rmSync(userDataDir, { recursive: true, force: true });
	}
}

describe('buildHostResetCSS and ViewportHost overflow propagation', () => {
	test('buildHostResetCSS uses flow-root on html, auto sizing on body, and overflow propagation override', () => {
		const css = buildHostResetCSS();
		assert.ok(
			css.includes(
				'.vdom-html { display: flow-root; box-sizing: border-box; width: 100%; min-height: 100%; margin: 0; padding: 0; color: CanvasText; }',
			),
		);
		assert.ok(
			css.includes(
				'.vdom-body { display: block; box-sizing: border-box; width: auto; height: auto; }',
			),
		);
		assert.ok(
			css.includes(
				'.vdom-html[data-vdom-overflow-propagated], .vdom-body[data-vdom-overflow-propagated] { overflow: visible !important; }',
			),
		);
	});

	test('ViewportHost propagates html/body overflow to rootEl and suppresses nested scrollbox', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-overflow',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});
		try {
			const rootEl = env.shadowRoot.children[0]?.children[0];

			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'body' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'overflow-x',
					value: 'hidden',
				},
			]);
			host.flush();

			const htmlEl = host.getNode(1);
			const bodyEl = host.getNode(2);
			assert.equal(rootEl.style.getPropertyValue('overflow-x'), 'hidden');
			assert.equal(rootEl.style.getPropertyValue('overflow-y'), 'auto');
			assert.equal(bodyEl.hasAttribute('data-vdom-overflow-propagated'), true);
			assert.equal(htmlEl.hasAttribute('data-vdom-overflow-propagated'), false);

			// Setting overflow: hidden on html overrides body and propagates html instead
			host.enqueue([
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 1,
					name: 'overflow',
					value: 'hidden',
				},
			]);
			host.flush();
			assert.equal(rootEl.style.getPropertyValue('overflow-x'), 'hidden');
			assert.equal(rootEl.style.getPropertyValue('overflow-y'), 'hidden');
			assert.equal(htmlEl.hasAttribute('data-vdom-overflow-propagated'), true);
			assert.equal(bodyEl.hasAttribute('data-vdom-overflow-propagated'), false);

			// Clearing both restores auto overflow and removes suppression attributes
			host.enqueue([
				{ op: MUTATION_OP.SET_STYLE, nodeId: 1, name: 'overflow', value: '' },
				{ op: MUTATION_OP.SET_STYLE, nodeId: 2, name: 'overflow-x', value: '' },
			]);
			host.flush();
			assert.equal(rootEl.style.getPropertyValue('overflow-x'), 'auto');
			assert.equal(rootEl.style.getPropertyValue('overflow-y'), 'auto');
			assert.equal(htmlEl.hasAttribute('data-vdom-overflow-propagated'), false);
			assert.equal(bodyEl.hasAttribute('data-vdom-overflow-propagated'), false);

			// Wheel and scroll listeners are registered passive so native scrolling is never blocked
			const wheelListener = env.listeners.find((l) => l.type === 'wheel');
			const scrollListener = env.listeners.find((l) => l.type === 'scroll');
			assert.ok(wheelListener && wheelListener.opts?.passive === true);
			assert.ok(
				scrollListener &&
					scrollListener.opts?.passive === true &&
					scrollListener.opts?.capture === true,
			);
		} finally {
			host.dispose();
		}
	});
});

describe('Bidirectional scroll sync between VdomWorkerRuntime and ViewportHost', () => {
	test('window.scrollTo, scrollBy, documentElement.scrollTop, body.scrollTop, inner scrollTop, scrollIntoView, and scroll events sync cleanly', () => {
		const env = createMockHostEnvironment();
		const forwardedEvents = [];
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-scroll',
			hostDocument: env.hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
			onEvent: (ev) => forwardedEvents.push(ev),
		});
		const rootEl = env.shadowRoot.children[0]?.children[0];

		const worker = new VdomWorkerRuntime((msg) => {
			if (isWireFrame(msg)) {
				const frame = decodeWireFrame(msg);
				if (frame.opcode === WIRE_OP.MUTATIONS) {
					const payload = frame.payload;
					if (payload instanceof ArrayBuffer) {
						host.enqueueTransferable(payload);
					} else if (ArrayBuffer.isView(payload)) {
						host.enqueueTransferable(
							payload.buffer.slice(
								payload.byteOffset,
								payload.byteOffset + payload.byteLength,
							),
						);
					} else if (payload?.buffer instanceof ArrayBuffer) {
						host.enqueueTransferable(payload.buffer);
					} else if (ArrayBuffer.isView(payload?.buffer)) {
						host.enqueueTransferable(
							payload.buffer.buffer.slice(
								payload.buffer.byteOffset,
								payload.buffer.byteOffset + payload.buffer.byteLength,
							),
						);
					} else if (Array.isArray(payload)) {
						host.enqueue(payload);
					}
				} else if (frame.opcode === WIRE_OP.MEDIA_CMD) {
					host.handleMediaCommand(frame.payload);
				}
			}
		});

		try {
			worker.handleMessage({
				type: 'INIT',
				tabId: 'scroll-tab',
				url: 'https://example.com/long',
				html: `<!doctype html><html><body>
					<div id="scroller" style="overflow:auto;height:200px"><div style="height:1000px"></div></div>
					<div id="target" style="margin-top:1800px">Target</div>
				</body></html>`,
			});
			host.flush();

			// 1. window.scrollTo(0, 600) -> rootEl.scrollTop === 600
			worker.handleMessage({
				type: 'EVAL',
				requestId: 'r1',
				code: 'window.scrollTo(0, 600);',
			});
			assert.equal(rootEl.scrollTop, 600);
			assert.equal(rootEl.scrollLeft, 0);

			// 2. window.scrollBy(20, 150) -> rootEl.scrollTop === 750, scrollLeft === 20
			worker.handleMessage({
				type: 'EVAL',
				requestId: 'r2',
				code: 'window.scrollBy(20, 150);',
			});
			assert.equal(rootEl.scrollTop, 750);
			assert.equal(rootEl.scrollLeft, 20);

			// 3. document.documentElement.scrollTop = 400 -> rootEl.scrollTop === 400
			worker.handleMessage({
				type: 'EVAL',
				requestId: 'r3',
				code: 'document.documentElement.scrollTop = 400;',
			});
			assert.equal(rootEl.scrollTop, 400);

			// 4. document.body.scrollTop = 250 -> rootEl.scrollTop === 250
			worker.handleMessage({
				type: 'EVAL',
				requestId: 'r4',
				code: 'document.body.scrollTop = 250;',
			});
			assert.equal(rootEl.scrollTop, 250);

			// 5. Inner scrollable container scrollTop = 180 does NOT overwrite rootEl.scrollTop
			const scrollerNodeId = worker.doc.getElementById('scroller').nodeId;
			const hostScroller = host.getNode(scrollerNodeId);
			worker.handleMessage({
				type: 'EVAL',
				requestId: 'r5',
				code: 'document.getElementById("scroller").scrollTop = 180;',
			});
			assert.equal(hostScroller.scrollTop, 180);
			assert.equal(rootEl.scrollTop, 250);

			// 6. el.scrollIntoView({ block: 'center', behavior: 'instant' })
			const targetNodeId = worker.doc.getElementById('target').nodeId;
			const hostTarget = host.getNode(targetNodeId);
			worker.handleMessage({
				type: 'EVAL',
				requestId: 'r6',
				code: 'document.getElementById("target").scrollIntoView({ block: "center", behavior: "instant" });',
			});
			assert.equal(hostTarget.scrollIntoViewCalls.length, 1);
			assert.deepEqual(hostTarget.scrollIntoViewCalls[0], {
				block: 'center',
				behavior: 'instant',
			});

			// 7. Host scroll events on rootEl fire on document and window and sync scrollY
			worker.handleMessage({
				type: 'EVAL',
				requestId: 'r7',
				code: `
					window.__scrollLog = [];
					window.addEventListener('scroll', () => window.__scrollLog.push('win:' + window.scrollY));
					document.addEventListener('scroll', () => window.__scrollLog.push('doc:' + document.documentElement.scrollTop));
					document.getElementById('scroller').addEventListener('scroll', (e) => window.__scrollLog.push('inner:' + e.target.scrollTop));
				`,
			});

			rootEl.scrollTop = 512;
			env.shadowRoot.dispatch('scroll', {
				target: rootEl,
				bubbles: false,
				cancelable: false,
			});
			assert.equal(forwardedEvents.length, 1);
			worker.handleMessage({ type: 'EVENT', event: forwardedEvents[0] });

			hostScroller.scrollTop = 333;
			env.shadowRoot.dispatch('scroll', {
				target: hostScroller,
				bubbles: false,
				cancelable: false,
			});
			assert.equal(forwardedEvents.length, 2);
			worker.handleMessage({ type: 'EVENT', event: forwardedEvents[1] });

			const logResult = worker.realm.evaluate('window.__scrollLog.join(",")');
			assert.equal(logResult, 'doc:512,win:512,inner:333');
		} finally {
			worker.dispose();
			host.dispose();
		}
	});
});

describe('Real headless Chromium CDP layout & scroll verification', () => {
	const hasChrome = findChromeBinary() !== null;

	test(
		'Google /sorry/index has ZERO horizontal and vertical scrollbars, tall pages scroll cleanly, and overflow propagates without double scrollbars',
		{ skip: !hasChrome },
		async () => {
			const resetCss = buildHostResetCSS();
			const tallScopedCss = scopeCSS(
				'html { height: 100%; overflow: auto; } .full { width: 100%; height: 2400px; }',
				{ instanceId: 'cdp-tall', scopeViewportUnits: true },
			).css;
			const overflowXHiddenCss = scopeCSS(
				'body { overflow-x: hidden; margin: 8px; } .wide { width: 2000px; height: 100px; }',
				{ instanceId: 'cdp-ox', scopeViewportUnits: true },
			).css;
			const modalLockCss = scopeCSS(
				'html, body { overflow: hidden; height: 100%; margin: 0; }',
				{ instanceId: 'cdp-lock', scopeViewportUnits: true },
			).css;

			const evalScript = `async () => {
				document.documentElement.style.cssText = 'margin:0;padding:0;width:100%;height:100%;overflow:hidden;';
				document.body.style.cssText = 'margin:0;padding:0;width:100%;height:100%;overflow:hidden;';

				const { ViewportHost } = window.__StompHost;
				const makeHost = (id) => {
					const hostEl = document.createElement('div');
					hostEl.style.cssText = 'width:1280px;height:800px;position:fixed;top:0;left:0;';
					document.body.appendChild(hostEl);
					let closedShadow = null;
					const origAttach = hostEl.attachShadow.bind(hostEl);
					hostEl.attachShadow = (init) => {
						closedShadow = origAttach({ mode: 'open' });
						return closedShadow;
					};
					const vh = new ViewportHost(hostEl, {
						instanceId: id,
						hostDocument: document,
						scheduleFrame: () => 1,
						cancelFrame: () => {},
					});
					const containerEl = closedShadow.firstElementChild;
					return { hostEl, vh, shadow: closedShadow, rootEl: containerEl?.firstElementChild ?? containerEl };
				};

				// 1. Google /sorry/index (padding: 20px + margin: 8px + reCAPTCHA anchor + hidden bframe at -10000px)
				const sorry = makeHost('sorry');
				sorry.vh.enqueue([
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 1, tagName: 'html' },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 2, tagName: 'body' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 2, name: 'font-family', value: 'arial, sans-serif' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 2, name: 'padding', value: '20px' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 2, name: 'margin', value: '8px' },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 3, tagName: 'div' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 3, name: 'max-width', value: '600px' },
					{ op: ${MUTATION_OP.CREATE_TEXT}, nodeId: 4, text: 'Our systems have detected unusual traffic from your computer network.' },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 5, tagName: 'div' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 5, name: 'width', value: '304px' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 5, name: 'height', value: '78px' },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 6, tagName: 'div' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 6, name: 'position', value: 'absolute' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 6, name: 'top', value: '-10000px' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 6, name: 'left', value: '-10000px' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 6, name: 'width', value: '400px' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 6, name: 'height', value: '580px' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 6, name: 'visibility', value: 'hidden' },
					{ op: ${MUTATION_OP.APPEND}, parentId: 0, childId: 1 },
					{ op: ${MUTATION_OP.APPEND}, parentId: 1, childId: 2 },
					{ op: ${MUTATION_OP.APPEND}, parentId: 2, childId: 3 },
					{ op: ${MUTATION_OP.APPEND}, parentId: 3, childId: 4 },
					{ op: ${MUTATION_OP.APPEND}, parentId: 2, childId: 5 },
					{ op: ${MUTATION_OP.APPEND}, parentId: 2, childId: 6 },
				]);
				sorry.vh.flush();
				const sorryMetrics = {
					clientWidth: sorry.rootEl.clientWidth,
					scrollWidth: sorry.rootEl.scrollWidth,
					clientHeight: sorry.rootEl.clientHeight,
					scrollHeight: sorry.rootEl.scrollHeight,
				};
				sorry.vh.dispose();
				sorry.hostEl.remove();

				// 2. Tall page with html { height: 100%; overflow: auto; } + 100vw child
				const tall = makeHost('cdp-tall');
				tall.vh.enqueue([
					{ op: ${MUTATION_OP.SET_SHEET}, sheetId: 1, cssText: ${JSON.stringify(tallScopedCss)} },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 1, tagName: 'html' },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 2, tagName: 'body' },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 3, tagName: 'div' },
					{ op: ${MUTATION_OP.SET_ATTR}, nodeId: 3, name: 'class', value: 'full' },
					{ op: ${MUTATION_OP.APPEND}, parentId: 0, childId: 1 },
					{ op: ${MUTATION_OP.APPEND}, parentId: 1, childId: 2 },
					{ op: ${MUTATION_OP.APPEND}, parentId: 2, childId: 3 },
				]);
				tall.vh.flush();
				const tallHtmlEl = tall.vh.getNode(1);
				tall.vh.handleMediaCommand({ op: 'scroll_to', nodeId: 0, left: 0, top: 600 });
				const afterWindowScrollTo = tall.rootEl.scrollTop;
				tall.vh.handleMediaCommand({ op: 'scroll_to', nodeId: 1, top: 400 });
				const afterDocElScrollTop = tall.rootEl.scrollTop;
				const tallMetrics = {
					clientWidth: tall.rootEl.clientWidth,
					scrollWidth: tall.rootEl.scrollWidth,
					clientHeight: tall.rootEl.clientHeight,
					scrollHeight: tall.rootEl.scrollHeight,
					rootOverflowY: getComputedStyle(tall.rootEl).overflowY,
					htmlOverflowY: getComputedStyle(tallHtmlEl).overflowY,
					afterWindowScrollTo,
					afterDocElScrollTop,
				};
				tall.vh.dispose();
				tall.hostEl.remove();

				// 3. body { overflow-x: hidden; } propagates to rootEl and prevents horizontal scroll
				const ox = makeHost('cdp-ox');
				ox.vh.enqueue([
					{ op: ${MUTATION_OP.SET_SHEET}, sheetId: 1, cssText: ${JSON.stringify(overflowXHiddenCss)} },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 1, tagName: 'html' },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 2, tagName: 'body' },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 3, tagName: 'div' },
					{ op: ${MUTATION_OP.SET_ATTR}, nodeId: 3, name: 'class', value: 'wide' },
					{ op: ${MUTATION_OP.APPEND}, parentId: 0, childId: 1 },
					{ op: ${MUTATION_OP.APPEND}, parentId: 1, childId: 2 },
					{ op: ${MUTATION_OP.APPEND}, parentId: 2, childId: 3 },
				]);
				ox.vh.flush();
				const oxBodyEl = ox.vh.getNode(2);
				const oxMetrics = {
					rootOverflowX: getComputedStyle(ox.rootEl).overflowX,
					rootOverflowY: getComputedStyle(ox.rootEl).overflowY,
					bodyOverflowX: getComputedStyle(oxBodyEl).overflowX,
					bodyOverflowY: getComputedStyle(oxBodyEl).overflowY,
				};
				ox.vh.dispose();
				ox.hostEl.remove();

				// 4. html, body { overflow: hidden; } locks scrolling on rootEl
				const lock = makeHost('cdp-lock');
				lock.vh.enqueue([
					{ op: ${MUTATION_OP.SET_SHEET}, sheetId: 1, cssText: ${JSON.stringify(modalLockCss)} },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 1, tagName: 'html' },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 2, tagName: 'body' },
					{ op: ${MUTATION_OP.CREATE_EL}, nodeId: 3, tagName: 'div' },
					{ op: ${MUTATION_OP.SET_STYLE}, nodeId: 3, name: 'height', value: '2400px' },
					{ op: ${MUTATION_OP.APPEND}, parentId: 0, childId: 1 },
					{ op: ${MUTATION_OP.APPEND}, parentId: 1, childId: 2 },
					{ op: ${MUTATION_OP.APPEND}, parentId: 2, childId: 3 },
				]);
				lock.vh.flush();
				const lockMetrics = {
					rootOverflowX: getComputedStyle(lock.rootEl).overflowX,
					rootOverflowY: getComputedStyle(lock.rootEl).overflowY,
				};
				lock.vh.dispose();
				lock.hostEl.remove();

				return { sorryMetrics, tallMetrics, oxMetrics, lockMetrics, hasResetCss: ${JSON.stringify(resetCss)}.length > 0 };
			}`;

			const res = await runInHeadlessChrome(evalScript);

			// Google /sorry/index: ZERO horizontal and vertical scrollbars!
			assert.equal(res.sorryMetrics.clientWidth, 1280);
			assert.equal(res.sorryMetrics.clientHeight, 800);
			assert.ok(
				res.sorryMetrics.scrollWidth <= res.sorryMetrics.clientWidth,
				`Expected no horizontal scrollbar on /sorry/index, got scrollWidth=${res.sorryMetrics.scrollWidth} > clientWidth=${res.sorryMetrics.clientWidth}`,
			);
			assert.ok(
				res.sorryMetrics.scrollHeight <= res.sorryMetrics.clientHeight,
				`Expected no vertical scrollbar on /sorry/index, got scrollHeight=${res.sorryMetrics.scrollHeight} > clientHeight=${res.sorryMetrics.clientHeight}`,
			);

			// Tall page: scrolls cleanly via scrollTo & documentElement.scrollTop, no double scrollbar, no horizontal overflow
			assert.ok(res.tallMetrics.scrollHeight >= 2400);
			assert.ok(
				res.tallMetrics.scrollWidth <= res.tallMetrics.clientWidth,
				`Expected tall page not to overflow horizontally, got scrollWidth=${res.tallMetrics.scrollWidth} > clientWidth=${res.tallMetrics.clientWidth}`,
			);
			assert.equal(res.tallMetrics.rootOverflowY, 'auto');
			assert.equal(res.tallMetrics.htmlOverflowY, 'visible');
			assert.equal(res.tallMetrics.afterWindowScrollTo, 600);
			assert.equal(res.tallMetrics.afterDocElScrollTop, 400);

			// body { overflow-x: hidden } propagates to rootEl and clears body's nested overflow
			assert.equal(res.oxMetrics.rootOverflowX, 'hidden');
			assert.equal(res.oxMetrics.rootOverflowY, 'auto');
			assert.equal(res.oxMetrics.bodyOverflowX, 'visible');
			assert.equal(res.oxMetrics.bodyOverflowY, 'visible');

			// html, body { overflow: hidden } locks viewport scrolling
			assert.equal(res.lockMetrics.rootOverflowX, 'hidden');
			assert.equal(res.lockMetrics.rootOverflowY, 'hidden');
		},
	);
});
