import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadDomCore() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/mdnDomCore.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const api = loadDomCore();

test('mdnDomCore handles DOMRect geometry, DOMException codes, and AbortController lifecycle', () => {
	const rect = new api.VirtualDOMRect(10, 20, 30, 40);
	assert.equal(rect.top, 20);
	assert.equal(rect.right, 40);
	assert.equal(rect.bottom, 60);
	assert.equal(rect.left, 10);
	assert.deepEqual(rect.toJSON(), {
		x: 10,
		y: 20,
		width: 30,
		height: 40,
		top: 20,
		right: 40,
		bottom: 60,
		left: 10,
	});

	const neg = new api.VirtualDOMRectReadOnly(10, 20, -5, -10);
	assert.equal(neg.left, 5);
	assert.equal(neg.right, 10);
	assert.equal(neg.top, 10);
	assert.equal(neg.bottom, 20);

	const err = new api.VirtualDOMException('nope', 'NotFoundError');
	assert.equal(err.name, 'NotFoundError');
	assert.equal(err.code, 8);

	const ac = new api.VirtualAbortController();
	let fired = 0;
	ac.signal.addEventListener('abort', () => {
		fired++;
	});
	assert.equal(ac.signal.aborted, false);
	ac.abort('cancelled');
	assert.equal(ac.signal.aborted, true);
	assert.equal(ac.signal.reason, 'cancelled');
	assert.equal(fired, 1);
	assert.throws(
		() => ac.signal.throwIfAborted(),
		(e) => e === 'cancelled',
	);
});

test('mdnDomCore handles DOMParser, XMLSerializer, and TreeWalker traversal', () => {
	const parser = new api.VirtualDOMParser();
	const doc = parser.parseFromString(
		'<div id="root"><span>a</span>hi<p>b</p></div>',
		'text/html',
	);
	const serializer = new api.VirtualXMLSerializer();
	const xml = serializer.serializeToString(doc.body.firstChild);
	assert.ok(xml.includes('id="root"'));
	assert.ok(xml.includes('<span>a</span>'));

	const walker = new api.VirtualTreeWalker(
		doc.body.firstChild,
		api.VirtualNodeFilter.SHOW_ELEMENT,
	);
	const tags = [];
	let cur = walker.nextNode();
	while (cur) {
		tags.push(cur.tagName);
		cur = walker.nextNode();
	}
	assert.deepEqual(tags, ['SPAN', 'P']);
});
