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
let mod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w27-rust-archive-'));
	const entry = path.join(tmpDir, 'entry.ts');
	const out = path.join(tmpDir, 'bundle.mjs');
	await fs.writeFile(
		entry,
		[
			`export { VirtualDocument } from ${JSON.stringify(path.join(REPO_ROOT, 'src/vdom/VirtualDOM.ts'))};`,
			`export { installWorkerDomGlobals } from ${JSON.stringify(path.join(REPO_ROOT, 'src/vdom/WorkerDomBridge.ts'))};`,
			`export { initVdomCoreWasm, isVdomCoreWasmReady, tokenizeHtmlWasm, forEachVdomHtmlToken, VDOM_TOK_COMMENT } from ${JSON.stringify(path.join(REPO_ROOT, 'src/vdom/vdomCoreWasm.ts'))};`,
		].join('\n'),
	);
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	mod = await import(pathToFileURL(out).href);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

describe('w27 Rust vdom_core bogus comment parity', () => {
	test('vdomCore.wasm tokenize_html emits TOK_COMMENT with leading ? for <?...>', async () => {
		const wasmBytes = await fs.readFile(
			path.join(REPO_ROOT, 'src/wasm/vdomCore.wasm'),
		);
		assert.equal(mod.initVdomCoreWasm(wasmBytes), true);
		assert.equal(mod.isVdomCoreWasmReady(), true);

		const html =
			'<!DOCTYPE html><!--std--><a href="#main"><?lit$123456789$></a>' +
			'<!skip-me><div id="edge"><?><?lit$unclosed';
		const buf = mod.tokenizeHtmlWasm(html);
		assert.ok(buf instanceof Uint8Array && buf.byteLength > 4);

		const comments = [];
		mod.forEachVdomHtmlToken(buf, (tok) => {
			if (tok.kind === mod.VDOM_TOK_COMMENT) {
				comments.push(tok.readText());
			}
		});

		assert.deepEqual(comments, [
			'std',
			'?lit$123456789$',
			'?',
			'?lit$unclosed',
		]);
	});

	test('VirtualDocument uses WASM tokenizer for >2048-char Lit templates with <?...>', async () => {
		const wasmBytes = await fs.readFile(
			path.join(REPO_ROOT, 'src/wasm/vdomCore.wasm'),
		);
		assert.equal(mod.initVdomCoreWasm(wasmBytes), true);
		assert.equal(mod.isVdomCoreWasmReady(), true);

		const doc = new mod.VirtualDocument({ url: 'https://archive.org/' });
		const padding = '<div class="pad"></div>'.repeat(120);
		assert.ok(padding.length > 2048);

		const html = `${padding}<main><?lit$777888999$><!----><?></main><?lit$eof`;
		const tpl = doc.createElement('template');
		tpl.innerHTML = html;

		const comments = [];
		const walk = (node) => {
			if (node.nodeType === 8) comments.push(node.data);
			for (const child of node.childNodes) walk(child);
		};
		walk(tpl.content);

		assert.deepEqual(comments, ['?lit$777888999$', '', '?', '?lit$eof']);
	});
});

describe('w27 Archive.org router-slot & direct custom element construction', () => {
	test('new CustomElement() emits createElement before customElementDefined, attachShadow, and appendChild', () => {
		const doc = new mod.VirtualDocument({ url: 'https://archive.org/' });
		const htmlEl = doc.createElement('html');
		const bodyEl = doc.createElement('body');
		htmlEl.appendChild(bodyEl);
		doc.appendChild(htmlEl);
		const mutations = [];
		doc.setMutationSink((ev) => mutations.push(ev));

		const target = {};
		const bridge = mod.installWorkerDomGlobals(target, { doc });
		const { HTMLElement, customElements } = target;

		class HomePage extends HTMLElement {
			constructor() {
				super();
				const sr = this.attachShadow({ mode: 'open' });
				const h1 = doc.createElement('h1');
				h1.textContent = 'Internet Archive';
				sr.appendChild(h1);
			}
		}
		customElements.define('home-page', HomePage);

		const routerSlot = doc.createElement('router-slot');
		doc.body.appendChild(routerSlot);
		mutations.length = 0;

		// Archive.org's vendor-router instantiates route components via `new (mod.default)`
		const page = new HomePage();
		routerSlot.appendChild(page);

		assert.equal(page.localName, 'home-page');
		assert.equal(doc.getNodeById(page.nodeId), page);
		assert.equal(routerSlot.firstChild, page);

		const createIdx = mutations.findIndex(
			(m) =>
				m.kind === 'createElement' &&
				m.nodeId === page.nodeId &&
				m.tagName === 'home-page',
		);
		const definedIdx = mutations.findIndex(
			(m) => m.kind === 'customElementDefined' && m.nodeId === page.nodeId,
		);
		const shadowChildIdx = mutations.findIndex(
			(m) => m.kind === 'append' && m.parentId === page.shadowRoot.nodeId,
		);
		const appendIdx = mutations.findIndex(
			(m) =>
				m.kind === 'append' &&
				m.parentId === routerSlot.nodeId &&
				m.childId === page.nodeId,
		);

		assert.ok(
			createIdx >= 0,
			`expected createElement mutation for new HomePage(), got: ${JSON.stringify(mutations)}`,
		);
		assert.ok(
			definedIdx > createIdx,
			'customElementDefined must follow createElement',
		);
		assert.ok(
			shadowChildIdx > createIdx,
			'shadowRoot child insertBefore must follow createElement',
		);
		assert.ok(appendIdx > createIdx, 'insertBefore must follow createElement');

		bridge.dispose();
	});

	test('custom element setting this.listeners = [] does not break VirtualEventTarget dispatchEvent', () => {
		const doc = new mod.VirtualDocument({ url: 'https://archive.org/' });
		const htmlEl = doc.createElement('html');
		const bodyEl = doc.createElement('body');
		htmlEl.appendChild(bodyEl);
		doc.appendChild(htmlEl);
		const target = {};
		const bridge = mod.installWorkerDomGlobals(target, { doc });
		const { HTMLElement, CustomEvent, customElements } = target;

		class RouterSlot extends HTMLElement {
			constructor() {
				super();
				// Exact pattern from Archive.org's vendor-router (`router-slot` & `router-link`)
				this.listeners = [];
			}
		}
		customElements.define('router-slot', RouterSlot);

		const slot = new RouterSlot();
		doc.body.appendChild(slot);

		const received = [];
		const onChange = (ev) => received.push(ev.detail);
		slot.addEventListener('changestate', onChange);
		slot.dispatchEvent(
			new CustomEvent('changestate', { detail: { path: '/' } }),
		);

		assert.deepEqual(received, [{ path: '/' }]);
		assert.ok(Array.isArray(slot.listeners));
		assert.equal(slot.listeners.length, 0);

		slot.removeEventListener('changestate', onChange);
		slot.dispatchEvent(
			new CustomEvent('changestate', { detail: { path: '/2' } }),
		);
		assert.deepEqual(received, [{ path: '/' }]);

		bridge.dispose();
	});
});
