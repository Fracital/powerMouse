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
let vdomMod;
let mdnMod;
let wasmMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w26-archive-lit-'));
	const vdomOut = path.join(tmpDir, 'VirtualDOM.mjs');
	const mdnOut = path.join(tmpDir, 'mdnDomCore.mjs');
	const wasmOut = path.join(tmpDir, 'vdomCoreWasm.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: [path.join(REPO_ROOT, 'src/vdom/VirtualDOM.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: vdomOut,
			logLevel: 'silent',
		}),
		esbuild.build({
			entryPoints: [path.join(REPO_ROOT, 'src/vdom/mdnDomCore.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: mdnOut,
			logLevel: 'silent',
		}),
		esbuild.build({
			entryPoints: [path.join(REPO_ROOT, 'src/vdom/vdomCoreWasm.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: wasmOut,
			logLevel: 'silent',
		}),
	]);
	vdomMod = await import(pathToFileURL(vdomOut).href);
	mdnMod = await import(pathToFileURL(mdnOut).href);
	wasmMod = await import(pathToFileURL(wasmOut).href);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

describe('w26 Archive.org Lit ChildPart bogus comment parity', () => {
	test('HTML parser emits <?...> bogus comments as COMMENT_NODE with leading ?', () => {
		const doc = new vdomMod.VirtualDocument();
		const tpl = doc.createElement('template');
		tpl.innerHTML =
			'<a id="skip-to-main-content-link" href="#maincontent"><?lit$123456789$></a>' +
			'<header><?lit$123456789$><!----><?lit$123456789$></header>' +
			'<div id="edge"><?><!doctype html><?lit$unclosed';

		const comments = [];
		const walker = new mdnMod.VirtualTreeWalker(tpl.content, 128);
		let node;
		while ((node = walker.nextNode()) !== null) {
			comments.push({ nodeType: node.nodeType, data: node.data });
		}

		assert.deepEqual(comments, [
			{ nodeType: 8, data: '?lit$123456789$' },
			{ nodeType: 8, data: '?lit$123456789$' },
			{ nodeType: 8, data: '' },
			{ nodeType: 8, data: '?lit$123456789$' },
			{ nodeType: 8, data: '?' },
			{ nodeType: 8, data: '?lit$unclosed' },
		]);
	});

	test('long templates containing <?...> preserve ChildPart markers even when WASM is ready', () => {
		const doc = new vdomMod.VirtualDocument();
		const padding = '<div class="pad"></div>'.repeat(200);
		assert.ok(padding.length > 2048);

		const html = `${padding}<a id="skip"><?lit$999888777$></a><header><?lit$999888777$></header>`;
		// Attempt to initialize WASM if available; test must pass either way.
		if (typeof wasmMod.initVdomCoreWasmSync === 'function') {
			try {
				wasmMod.initVdomCoreWasmSync();
			} catch {
				// Ignore if wasm binary is not loaded in this standalone bundle.
			}
		}

		const tpl = doc.createElement('template');
		tpl.innerHTML = html;

		const litMarkers = [];
		const walker = new mdnMod.VirtualTreeWalker(tpl.content, 129);
		let node;
		while ((node = walker.nextNode()) !== null) {
			if (node.nodeType === 8 && node.data === '?lit$999888777$') {
				litMarkers.push(node.data);
			}
		}
		assert.equal(litMarkers.length, 2);
	});

	test('importNode + shared TreeWalker(doc, 129) populates Lit ChildPart slots', () => {
		const doc = new vdomMod.VirtualDocument();
		const marker = 'lit$424242424$';
		const markerMatch = `?${marker}`;
		const nodeMarker = `<${markerMatch}>`;

		const tpl = doc.createElement('template');
		tpl.innerHTML =
			`<a id="skip-to-main-content-link" href="#maincontent" @click$lit$="${marker}">${nodeMarker}</a>` +
			`<header>${nodeMarker} ${nodeMarker}</header>` +
			`<main>${nodeMarker}</main>`;

		// Mirrors lit-html: single shared walker rooted at document with SHOW_ELEMENT | SHOW_COMMENT (129).
		const walker = new mdnMod.VirtualTreeWalker(doc, 129);
		walker.currentNode = tpl.content;

		const parts = [];
		let index = 0;
		let n;
		while ((n = walker.nextNode()) !== null) {
			if (n.nodeType === 1) {
				if (n.hasAttribute('@click$lit$')) {
					parts.push({ type: 1, index, name: 'click' });
					n.removeAttribute('@click$lit$');
				}
			} else if (n.nodeType === 8 && n.data === markerMatch) {
				parts.push({ type: 2, index });
			}
			index++;
		}

		assert.deepEqual(
			parts.filter((p) => p.type === 2).map((p) => p.index),
			[1, 3, 4, 6],
		);

		// Clone via document.importNode(tpl.content, true) just like TemplateInstance._clone.
		const fragment = doc.importNode(tpl.content, true);
		walker.currentNode = fragment;

		const values = [
			() => {},
			'Skip to main content',
			doc.createElement('ia-topnav'),
			doc.createElement('section'),
			'Main content',
		];

		const instances = [];
		let cur = walker.nextNode();
		let walkIdx = 0;
		let partIdx = 0;
		let part = parts[0];
		while (part !== undefined) {
			if (walkIdx === part.index) {
				instances.push({ type: part.type, node: cur });
				part = parts[++partIdx];
			}
			if (walkIdx !== part?.index) {
				cur = walker.nextNode();
				walkIdx++;
			}
		}

		// Commit values after the clone walk completes (mirrors TemplateInstance.p).
		instances.forEach((inst, i) => {
			if (inst.type === 2) {
				const val = values[i];
				const insertion =
					typeof val === 'string' ? doc.createTextNode(val) : val;
				inst.node.parentNode.insertBefore(insertion, inst.node.nextSibling);
			}
		});

		const skip = fragment.querySelector('#skip-to-main-content-link');
		assert.equal(skip.textContent, 'Skip to main content');
		assert.equal(skip.hasAttribute('@click$lit$'), false);

		const header = fragment.querySelector('header');
		assert.equal(header.children.length, 2);
		assert.equal(header.children[0].localName, 'ia-topnav');
		assert.equal(header.children[1].localName, 'section');

		const main = fragment.querySelector('main');
		assert.equal(main.textContent, 'Main content');
	});
});
