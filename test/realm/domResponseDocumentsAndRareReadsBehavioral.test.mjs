import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadModule(rel) {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, rel)],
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

test('responseURLOf reads registered XHR response document URLs for documents and child nodes', () => {
	const { responseURLs, responseURLOf } = loadModule(
		'src/inject/dom/responseDocuments.ts',
	);
	const doc = { nodeType: 9 };
	const child = { nodeType: 1, ownerDocument: doc };
	const other = { nodeType: 9 };
	responseURLs.set(doc, 'https://example.test/data.xml');

	assert.equal(responseURLOf(null), null);
	assert.equal(responseURLOf(undefined), null);
	assert.equal(responseURLOf(doc), 'https://example.test/data.xml');
	assert.equal(responseURLOf(child), 'https://example.test/data.xml');
	assert.equal(responseURLOf(other), null);
});

test('rareReads returns frozen viewportSegments and SecurityError opaqueRefusal messages', () => {
	const { viewportSegments, opaqueRefusal } = loadModule(
		'src/inject/dom/rareReads.ts',
	);
	class FakeDOMRect {
		constructor(x, y, width, height) {
			this.x = x;
			this.y = y;
			this.width = width;
			this.height = height;
		}
	}
	class FakeDOMException extends Error {
		constructor(message, name) {
			super(message);
			this.name = name;
		}
	}
	const fakeGlobal = {
		Object,
		Array,
		DOMRect: FakeDOMRect,
		DOMException: FakeDOMException,
		innerWidth: 1280,
		innerHeight: 720,
	};

	const segs = viewportSegments(fakeGlobal);
	assert.equal(Object.isFrozen(segs), true);
	assert.equal(segs.length, 1);
	assert.equal(segs[0].width, 1280);
	assert.equal(segs[0].height, 720);

	const ls = opaqueRefusal(fakeGlobal, 'localStorage');
	assert.equal(ls.name, 'SecurityError');
	assert.ok(ls.message.includes('localStorage'));

	const setCookie = opaqueRefusal(fakeGlobal, 'cookie', true);
	assert.equal(setCookie.name, 'SecurityError');
	assert.ok(setCookie.message.includes('Failed to set'));

	const idb = opaqueRefusal(fakeGlobal, 'open');
	assert.equal(idb.name, 'SecurityError');
	assert.ok(idb.message.includes("'open' on 'IDBFactory'"));

	const protoSafe = opaqueRefusal(fakeGlobal, 'toString');
	assert.equal(protoSafe.name, 'SecurityError');
	assert.ok(protoSafe.message.includes("'toString' on 'IDBFactory'"));
});
