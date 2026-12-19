import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-wave7-reddit-css-range-'));
	const out = join(tempDir, 'bundle.mjs');

	await esbuild.build({
		stdin: {
			contents: `
				export * from ${JSON.stringify(resolve('src/vdom/VirtualDOM.ts'))};
				export { VirtualRange } from ${JSON.stringify(resolve('src/vdom/mdnDomCore.ts'))};
			`,
			resolveDir: resolve('.'),
			loader: 'ts',
		},
		outfile: out,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
	});

	mod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

describe('VirtualDOM.adoptNode ShadowRoot mutation ordering', () => {
	test('defers ShadowRoot child appends until #shadow-root is created and attached on connect', () => {
		const targetDoc = mod.parseHTMLDocument('<html><body></body></html>');
		const sourceDoc = mod.parseHTMLDocument('<html><body></body></html>');

		const host = sourceDoc.createElement('div');
		const sr = host.attachShadow({ mode: 'open' });
		const srChild = sourceDoc.createElement('span');
		srChild.textContent = 'hello';
		sr.appendChild(srChild);

		const adoptEvents = [];
		targetDoc.setMutationSink((ev) => adoptEvents.push(ev));

		const adopted = targetDoc.adoptNode(host);
		const srId = adopted.shadowRoot.nodeId;
		const childId = adopted.shadowRoot.firstChild.nodeId;

		// No append into the shadow root may be emitted before #shadow-root exists.
		const prematureShadowAppends = adoptEvents.filter(
			(ev) => ev.kind === 'append' && ev.parentId === srId,
		);
		assert.equal(
			prematureShadowAppends.length,
			0,
			`expected no premature shadowRoot appends during adoptNode, got ${JSON.stringify(prematureShadowAppends)}`,
		);

		const connectEvents = [];
		targetDoc.setMutationSink((ev) => connectEvents.push(ev));
		targetDoc.body.appendChild(adopted);

		const createSrIdx = connectEvents.findIndex(
			(ev) =>
				ev.kind === 'createElement' &&
				ev.nodeId === srId &&
				ev.tagName === '#shadow-root',
		);
		const attachSrIdx = connectEvents.findIndex(
			(ev) =>
				ev.kind === 'append' &&
				ev.parentId === adopted.nodeId &&
				ev.childId === srId,
		);
		const appendChildIdx = connectEvents.findIndex(
			(ev) =>
				ev.kind === 'append' && ev.parentId === srId && ev.childId === childId,
		);

		assert.ok(
			createSrIdx >= 0,
			'expected createElement #shadow-root on connect',
		);
		assert.ok(
			attachSrIdx > createSrIdx,
			'expected append(host, sr) after createElement #shadow-root',
		);
		assert.ok(
			appendChildIdx > attachSrIdx,
			'expected append(sr, child) after append(host, sr)',
		);
	});
});

describe('Range.createContextualFragment namespace handling', () => {
	test('uses SVG_NS when startContainer is an SVG element', () => {
		const doc = mod.parseHTMLDocument('<html><body></body></html>');
		const svg = doc.createElementNS(SVG_NS, 'svg');
		doc.body.appendChild(svg);

		const range = new mod.VirtualRange(doc);
		range.setStart(svg, 0);
		range.setEnd(svg, 0);

		const frag = range.createContextualFragment(
			'<circle cx="5" cy="5" r="4"></circle>',
		);
		const circle = frag.firstChild;
		assert.equal(circle.localName, 'circle');
		assert.equal(circle.namespaceURI, SVG_NS);
	});

	test('uses SVG_NS when startContainer is a text node inside an SVG element', () => {
		const doc = mod.parseHTMLDocument('<html><body></body></html>');
		const svg = doc.createElementNS(SVG_NS, 'svg');
		const text = doc.createTextNode('');
		svg.appendChild(text);
		doc.body.appendChild(svg);

		const range = new mod.VirtualRange(doc);
		range.setStart(text, 0);
		range.setEnd(text, 0);

		const frag = range.createContextualFragment(
			'<rect width="10" height="10"></rect>',
		);
		const rect = frag.firstChild;
		assert.equal(rect.localName, 'rect');
		assert.equal(rect.namespaceURI, SVG_NS);
	});

	test('uses HTML_NS when startContainer is foreignObject inside SVG', () => {
		const doc = mod.parseHTMLDocument('<html><body></body></html>');
		const svg = doc.createElementNS(SVG_NS, 'svg');
		const fo = doc.createElementNS(SVG_NS, 'foreignObject');
		svg.appendChild(fo);
		doc.body.appendChild(svg);

		const range = new mod.VirtualRange(doc);
		range.setStart(fo, 0);
		range.setEnd(fo, 0);

		const frag = range.createContextualFragment('<div>inside</div>');
		const div = frag.firstChild;
		assert.equal(div.localName, 'div');
		assert.equal(div.namespaceURI, HTML_NS);
	});

	test('uses HTML_NS for normal HTML containers', () => {
		const doc = mod.parseHTMLDocument('<html><body><div></div></body></html>');
		const div = doc.body.firstChild;

		const range = new mod.VirtualRange(doc);
		range.setStart(div, 0);
		range.setEnd(div, 0);

		const frag = range.createContextualFragment('<span>hi</span>');
		const span = frag.firstChild;
		assert.equal(span.localName, 'span');
		assert.equal(span.namespaceURI, HTML_NS);
	});
});
