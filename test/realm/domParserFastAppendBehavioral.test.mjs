import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadDomCore() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1023-beh-'));
	const out = path.join(dir, 'mdnDomCore.mjs');
	await build({
		entryPoints: ['src/vdom/mdnDomCore.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return { dir, mod };
}

test('parseXMLDocument builds detached tree with _appendParsedChild and attaches root once', () => {
	const src = readFileSync('src/vdom/mdnDomCore.ts', 'utf8');
	assert.ok(src.includes('doc._skipDetachedRegister = true;'));
	assert.ok(
		src.includes('stack[stack.length - 1]._appendParsedChild(el, doc);'),
	);
	assert.ok(src.includes('doc.appendChild(rootEl);'));
});

test('VirtualDOMParser XML/SVG/HTML parsing preserves exact structure and errors', async () => {
	const { dir, mod } = await loadDomCore();
	try {
		const parser = new mod.VirtualDOMParser();
		const ser = new mod.VirtualXMLSerializer();

		const items = Array.from(
			{ length: 60 },
			(_, i) =>
				`<item id="i${i}"><name>N${i}</name><!--c${i}--><![CDATA[<x${i}>]]></item>`,
		).join('');
		const xmlDoc = parser.parseFromString(
			`<root>${items}</root>`,
			'application/xml',
		);
		assert.equal(xmlDoc.documentElement?.tagName, 'root');
		assert.equal(xmlDoc.documentElement?.children.length, 60);
		assert.equal(xmlDoc.getElementById('i59')?.tagName, 'item');
		const first = xmlDoc.documentElement?.children[0];
		assert.equal(first?.children[0]?.textContent, 'N0');
		assert.ok(ser.serializeToString(xmlDoc.documentElement).includes('N59'));

		const svgDoc = parser.parseFromString(
			'<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>',
			'image/svg+xml',
		);
		assert.equal(
			svgDoc.documentElement?.namespaceURI,
			'http://www.w3.org/2000/svg',
		);
		assert.equal(svgDoc.documentElement?.children[0]?.localName, 'rect');

		const badDoc = parser.parseFromString(
			'<root><unclosed></root>',
			'application/xml',
		);
		assert.equal(badDoc.documentElement?.localName, 'parsererror');

		const multiRoot = parser.parseFromString('<a/><b/>', 'application/xml');
		assert.equal(multiRoot.documentElement?.localName, 'parsererror');

		const htmlDoc = parser.parseFromString(
			'<html><body><div id="h">ok</div></body></html>',
			'text/html',
		);
		assert.equal(htmlDoc.getElementById('h')?.textContent, 'ok');
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
