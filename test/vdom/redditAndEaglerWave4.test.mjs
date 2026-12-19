import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const {
	MUTATION_OP,
	VdomWorkerRuntime,
	WIRE_OP,
	decodeWireFrame,
	encodeWireFrame,
	decodeMutationBatch,
} = await import('../../dist/vdom.mjs');

async function loadUnifiedBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument, parseHTMLFragment } from './src/vdom/VirtualDOM.ts';
				export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${b64}`);
}

test('insertBefore with comment marker resolves refId to next non-comment sibling', async () => {
	const ops = [];
	const rt = new VdomWorkerRuntime(
		(msg) => {
			const f = decodeWireFrame(msg);
			if (f && f.opcode === WIRE_OP.MUTATIONS) {
				const bytes = f.payload;
				if (bytes instanceof Uint8Array && bytes.byteLength > 0) {
					for (const cmd of decodeMutationBatch(bytes)) {
						ops.push(cmd);
					}
				}
			}
		},
		{ useWireProtocol: true },
	);
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.INIT, {
			tabId: 'c1',
			url: 'https://example.com/',
			origin: 'https://example.com',
			width: 1280,
			height: 800,
			dpr: 1,
		}),
	);
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.LOAD_HTML, {
			tabId: 'c1',
			url: 'https://example.com/',
			html: '<!doctype html><html><body><div id="host"><!--$?--><!--/$--><section id="after">A</section></div><div id="src"><span>NEW</span></div></body></html>',
		}),
	);
	await new Promise((r) => setTimeout(r, 40));
	ops.length = 0;
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.EVAL, {
			id: 1,
			tabId: 'c1',
			code: `
				const host = document.getElementById('host');
				const after = document.getElementById('after');
				const span = document.querySelector('#src span');
				let marker = host.firstChild;
				while (marker && marker.nodeType === 8 && marker.data !== '/$') {
					marker = marker.nextSibling;
				}
				host.insertBefore(span, marker);
				after.id;
			`,
		}),
	);
	await new Promise((r) => setTimeout(r, 40));
	const ib = ops.find((o) => o.op === MUTATION_OP.INSERT_BEFORE);
	assert.ok(ib, 'expected INSERT_BEFORE mutation');
	assert.ok(
		ib.refId > 0,
		'expected comment marker refId to advance to #after element',
	);
	rt.dispose();
});

test('setHTMLUnsafe parses top-level DSD, parseHTMLUnsafe works, and custom element upgrades wait for attributes and DSD', async () => {
	const mod = await loadUnifiedBundle();
	const doc = new mod.VirtualDocument({ url: 'https://www.reddit.com/' });
	const htmlEl = doc.createElement('html');
	const bodyEl = doc.createElement('body');
	htmlEl.appendChild(bodyEl);
	doc.appendChild(htmlEl);
	const target = {};
	const handle = mod.installWorkerDomGlobals(target, {
		doc,
		url: 'https://www.reddit.com/',
		origin: 'https://www.reddit.com',
	});

	const seen = [];
	class MyWidget extends target.HTMLElement {
		constructor() {
			super();
			seen.push({
				hasAttr: this.getAttribute('data-ok'),
				hasShadow: Boolean(this.shadowRoot),
				isDefinedAttr: this.hasAttribute('data-vdom-defined'),
			});
		}
	}
	target.customElements.define('my-widget', MyWidget);

	const container = doc.createElement('div');
	doc.body.appendChild(container);
	container.setHTMLUnsafe(
		'<template shadowrootmode="open"><span class="inner">DSD</span></template><my-widget data-ok="yes"><template shadowrootmode="open"><b>Hi</b></template></my-widget>',
	);
	assert.ok(container.shadowRoot, 'expected top-level DSD on setHTMLUnsafe');
	assert.equal(seen.length, 1);
	assert.equal(seen[0].hasAttr, 'yes');
	assert.equal(seen[0].hasShadow, true);

	const direct = new MyWidget();
	assert.equal(direct._isCustomElementDefined, true);

	const parsed = mod.VirtualDocument.parseHTMLUnsafe(
		'<!doctype html><html><body><div id="p"><template shadowrootmode="open"><p>ok</p></template></div></body></html>',
	);
	assert.ok(parsed.getElementById('p')?.shadowRoot);

	// Nested <template shadowrootmode> inside inert <template> must not attach.
	const inertWrap = doc.createElement('div');
	inertWrap.setHTMLUnsafe(
		'<template><template shadowrootmode="open"><i>nope</i></template></template>',
	);
	const outerTpl = inertWrap.querySelector('template');
	assert.equal(outerTpl?.shadowRoot ?? null, null);
	handle.dispose();
});

test('iframe.contentDocument.write delegates postMessage and suppresses inline script createText mutations', async () => {
	const mod = await loadUnifiedBundle();
	const doc = new mod.VirtualDocument({ url: 'https://eaglercraft.com/play' });
	const htmlEl = doc.createElement('html');
	const bodyEl = doc.createElement('body');
	htmlEl.appendChild(bodyEl);
	doc.appendChild(htmlEl);
	const mutations = [];
	doc.setMutationSink((ev) => mutations.push(ev));

	const forwardedMessages = [];
	const wroteHtml = [];
	const target = {};
	const handle = mod.installWorkerDomGlobals(target, {
		doc,
		url: 'https://eaglercraft.com/play',
		origin: 'https://eaglercraft.com',
		onChildFrameDocumentWrite: (nodeId, html) =>
			wroteHtml.push({ nodeId, html }),
		onIFramePostMessage: (nodeId, msg) => {
			forwardedMessages.push({ nodeId, msg });
			return true;
		},
	});

	mutations.length = 0;
	const hostDiv = doc.createElement('div');
	hostDiv.innerHTML =
		'<script type="application/octet-stream" id="blob">ABCDEFGH</script><p>hi</p>';
	const createTexts = mutations.filter((m) => m.kind === 'createText');
	assert.equal(
		createTexts.some((m) => m.data === 'ABCDEFGH'),
		false,
		'script body should not emit createText mutation',
	);
	assert.equal(hostDiv.querySelector('#blob')?.textContent, 'ABCDEFGH');

	const iframe = doc.createElement('iframe');
	doc.body.appendChild(iframe);
	const cdoc = iframe.contentDocument;
	cdoc.open();
	cdoc.write('<!doctype html><html><body>ok</body></html>');
	cdoc.close();
	assert.equal(wroteHtml.length, 1);
	iframe.contentWindow.postMessage({ hello: 'world' }, '*');
	assert.equal(forwardedMessages.length, 1);
	assert.equal(forwardedMessages[0].msg.hello, 'world');
	handle.dispose();
});

test('document.currentScript stays visible across microtask checkpoint and clears before setTimeout', async () => {
	const results = [];
	const rt = new VdomWorkerRuntime(
		(msg) => {
			const f = decodeWireFrame(msg);
			if (f && f.opcode === WIRE_OP.EVAL_RESULT) {
				results.push(f.payload.value);
			}
		},
		{ useWireProtocol: true },
	);
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.INIT, {
			tabId: 'cs1',
			url: 'https://example.com/',
			origin: 'https://example.com',
			width: 1280,
			height: 800,
			dpr: 1,
		}),
	);
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.LOAD_HTML, {
			tabId: 'cs1',
			url: 'https://example.com/',
			html: `<!doctype html><html><body><script id="s1">
				globalThis.__cs = { sync: document.currentScript?.id ?? null };
				Promise.all([Promise.resolve()]).then(() => {
					globalThis.__cs.micro = document.currentScript?.id ?? null;
				});
				setTimeout(() => {
					globalThis.__cs.timer = document.currentScript?.id ?? null;
				}, 0);
			</script></body></html>`,
		}),
	);
	await new Promise((r) => setTimeout(r, 60));
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.EVAL, {
			id: 7,
			tabId: 'cs1',
			code: 'JSON.stringify(globalThis.__cs)',
		}),
	);
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(results.length, 1);
	const parsedCs = JSON.parse(results[0]);
	assert.equal(parsedCs.sync, 's1');
	assert.equal(parsedCs.micro, 's1');
	assert.equal(parsedCs.timer, null);
	rt.dispose();
});

test('Discord GLOBAL_ENV inline script still executes when ssrState skips pureDataScripts without hydrating globals', async () => {
	const results = [];
	const rt = new VdomWorkerRuntime(
		(msg) => {
			const f = decodeWireFrame(msg);
			if (f && f.opcode === WIRE_OP.EVAL_RESULT) {
				results.push(f.payload.value);
			}
		},
		{ useWireProtocol: true },
	);
	const envCode = 'window.GLOBAL_ENV = { API_VERSION: 9 };';
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.INIT, {
			tabId: 'ge1',
			url: 'https://discord.com/login',
			origin: 'https://discord.com',
			width: 1280,
			height: 800,
			dpr: 1,
		}),
	);
	rt.handleMessage(
		encodeWireFrame(WIRE_OP.LOAD_HTML, {
			tabId: 'ge1',
			url: 'https://discord.com/login',
			html: `<!doctype html><html><head><script>${envCode}</script></head><body></body></html>`,
		}),
	);
	await new Promise((r) => setTimeout(r, 40));
	const keys = rt.getExecutedScriptKeys();
	const inlineKey = keys.find((k) => k.startsWith('inline:'));
	assert.ok(inlineKey, 'expected inline script key');

	const rt2 = new VdomWorkerRuntime(
		(msg) => {
			const f = decodeWireFrame(msg);
			if (f && f.opcode === WIRE_OP.EVAL_RESULT) {
				results.push(f.payload.value);
			}
		},
		{ useWireProtocol: true },
	);
	rt.dispose();
	rt2.handleMessage(
		encodeWireFrame(WIRE_OP.INIT, {
			tabId: 'ge2',
			url: 'https://discord.com/login',
			origin: 'https://discord.com',
			width: 1280,
			height: 800,
			dpr: 1,
		}),
	);
	rt2.handleMessage(
		encodeWireFrame(WIRE_OP.LOAD_HTML, {
			tabId: 'ge2',
			url: 'https://discord.com/login',
			html: `<!doctype html><html><head><script>${envCode}</script></head><body></body></html>`,
			ssrState: {
				executedScripts: [inlineKey],
				globals: {},
				heap: { pureDataScripts: [inlineKey] },
			},
		}),
	);
	await new Promise((r) => setTimeout(r, 40));
	rt2.handleMessage(
		encodeWireFrame(WIRE_OP.EVAL, {
			id: 1,
			tabId: 'ge2',
			code: 'window.GLOBAL_ENV?.API_VERSION ?? null',
		}),
	);
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(results[0], 9);
	rt2.dispose();
});
