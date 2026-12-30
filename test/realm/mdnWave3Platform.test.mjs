import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;
let streamsMod;
let webMod;
let vdomMod;
let domCoreMod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-mdn-wave3-test-'));
	const outWave3 = join(tempDir, 'mdnWave3Platform.mjs');
	const outStreams = join(tempDir, 'mdnStreamsCrypto.mjs');
	const outWeb = join(tempDir, 'mdnWebPlatform.mjs');
	const outVdom = join(tempDir, 'VirtualDOM.mjs');
	const outDomCore = join(tempDir, 'mdnDomCore.mjs');

	// Bundle each entry sharing no host globals; wait: to share instanceof across
	// VirtualBlob/VirtualFile/VirtualRange/VirtualDocument, build a single
	// test entry that re-exports all needed classes from the same bundle graph.
	const entryFile = join(tempDir, 'bundle-entry.ts');
	const { writeFileSync } = await import('node:fs');
	writeFileSync(
		entryFile,
		[
			`export * as wave3 from ${JSON.stringify(resolve('src/realm/mdnWave3Platform.ts'))};`,
			`export * as streams from ${JSON.stringify(resolve('src/realm/mdnStreamsCrypto.ts'))};`,
			`export * as web from ${JSON.stringify(resolve('src/realm/mdnWebPlatform.ts'))};`,
			`export * as vdom from ${JSON.stringify(resolve('src/vdom/VirtualDOM.ts'))};`,
			`export * as domCore from ${JSON.stringify(resolve('src/vdom/mdnDomCore.ts'))};`,
		].join('\n'),
	);

	await esbuild.build({
		entryPoints: [entryFile],
		outfile: outWave3,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});

	void outStreams;
	void outWeb;
	void outVdom;
	void outDomCore;

	const bundled = await import(pathToFileURL(outWave3).href);
	mod = bundled.wave3;
	streamsMod = bundled.streams;
	webMod = bundled.web;
	vdomMod = bundled.vdom;
	domCoreMod = bundled.domCore;
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

function waitMicrotasks(count = 8) {
	let p = Promise.resolve();
	for (let i = 0; i < count; i++) {
		p = p.then(() => {});
	}
	return p;
}

async function readAllBytes(readable) {
	const reader = readable.getReader();
	const chunks = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	let total = 0;
	for (const c of chunks) total += c.byteLength;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

function makeByteStream(chunks) {
	return new streamsMod.VirtualReadableStream({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(chunk);
			}
			controller.close();
		},
	});
}

describe('MDN Wave 3 module isolation', () => {
	test('importing mdnWave3Platform has zero host global side effects', () => {
		assert.equal(typeof mod.VirtualCompressionStream, 'function');
		assert.equal(typeof mod.VirtualDecompressionStream, 'function');
		assert.equal(typeof mod.VirtualFileReader, 'function');
		assert.equal(typeof mod.VirtualFileList, 'function');
		assert.equal(typeof mod.VirtualDataTransfer, 'function');
		assert.equal(typeof mod.VirtualCustomElementRegistry, 'function');
		assert.equal(typeof mod.VirtualSelection, 'function');
		assert.equal(typeof mod.VirtualReportingObserver, 'function');
		assert.equal(typeof mod.VirtualGeolocation, 'function');
		assert.equal(typeof mod.VirtualNotification, 'function');
		assert.equal(typeof mod.VirtualWakeLock, 'function');
		assert.equal('VirtualCompressionStream' in globalThis, false);
		assert.equal('VirtualSelection' in globalThis, false);
		assert.equal('VirtualWakeLock' in globalThis, false);
	});
});

describe('VirtualCompressionStream & VirtualDecompressionStream', () => {
	const formats = ['gzip', 'deflate', 'deflate-raw'];
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	for (const format of formats) {
		test(`round-trips ${format} through VirtualReadableStream.pipeThrough (node:zlib)`, async () => {
			const payload =
				`Hello MDN Wave 3 compression (${format})! `.repeat(200) +
				'End of stream.';
			const raw = encoder.encode(payload);
			const source = makeByteStream([
				raw.subarray(0, 100),
				raw.subarray(100, 1500),
				raw.subarray(1500),
			]);

			const compressedStream = source.pipeThrough(
				new mod.VirtualCompressionStream(format),
			);
			const compressed = await readAllBytes(compressedStream);
			assert.ok(compressed.byteLength > 0);
			assert.ok(compressed.byteLength < raw.byteLength);

			const decompressedStream = makeByteStream([compressed]).pipeThrough(
				new mod.VirtualDecompressionStream(format),
			);
			const decompressed = await readAllBytes(decompressedStream);
			assert.equal(decoder.decode(decompressed), payload);
		});

		test(`round-trips ${format} with pure-JS fallback and cross-interop with node:zlib`, async () => {
			const payload =
				`Cross-interop test for ${format}: `.repeat(80) + '0123456789abcdef';
			const raw = encoder.encode(payload);

			// Pure-JS compress -> node:zlib decompress
			const pureCompressed = await readAllBytes(
				makeByteStream([raw]).pipeThrough(
					new mod.VirtualCompressionStream(format, { forceFallback: true }),
				),
			);
			const zlibDecompressed = await readAllBytes(
				makeByteStream([pureCompressed]).pipeThrough(
					new mod.VirtualDecompressionStream(format),
				),
			);
			assert.equal(decoder.decode(zlibDecompressed), payload);

			// node:zlib compress (dynamic/fixed Huffman) -> Pure-JS decompress
			const zlibCompressed = await readAllBytes(
				makeByteStream([raw]).pipeThrough(
					new mod.VirtualCompressionStream(format),
				),
			);
			const pureDecompressed = await readAllBytes(
				makeByteStream([zlibCompressed]).pipeThrough(
					new mod.VirtualDecompressionStream(format, { forceFallback: true }),
				),
			);
			assert.equal(decoder.decode(pureDecompressed), payload);
		});
	}

	test('rejects unsupported compression formats with TypeError', () => {
		assert.throws(() => new mod.VirtualCompressionStream('brotli'), TypeError);
		assert.throws(() => new mod.VirtualDecompressionStream('lz4'), TypeError);
	});

	test('errors on corrupted compressed payload in both zlib and pure-JS paths', async () => {
		const garbage = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]);
		await assert.rejects(async () => {
			await readAllBytes(
				makeByteStream([garbage]).pipeThrough(
					new mod.VirtualDecompressionStream('gzip'),
				),
			);
		}, TypeError);
		await assert.rejects(async () => {
			await readAllBytes(
				makeByteStream([garbage]).pipeThrough(
					new mod.VirtualDecompressionStream('gzip', {
						forceFallback: true,
					}),
				),
			);
		}, TypeError);
	});
});

describe('VirtualFileReader, VirtualFileList, and VirtualDataTransfer', () => {
	test('VirtualFileReader reads as text, ArrayBuffer, DataURL, and BinaryString', async () => {
		const blob = new webMod.VirtualBlob(['Hello, world!'], {
			type: 'text/plain',
		});

		// readAsText
		const rText = new mod.VirtualFileReader();
		assert.equal(rText.readyState, mod.VirtualFileReader.EMPTY);
		const events = [];
		rText.onloadstart = (e) => events.push(e.type);
		rText.onprogress = (e) => events.push(e.type);
		rText.onload = (e) => events.push(e.type);
		rText.onloadend = (e) => events.push(e.type);
		rText.readAsText(blob);
		assert.equal(rText.readyState, mod.VirtualFileReader.LOADING);
		await waitMicrotasks();
		assert.equal(rText.readyState, mod.VirtualFileReader.DONE);
		assert.equal(rText.result, 'Hello, world!');
		assert.equal(rText.error, null);
		assert.deepEqual(events, ['loadstart', 'progress', 'load', 'loadend']);

		// readAsArrayBuffer
		const rBuf = new mod.VirtualFileReader();
		rBuf.readAsArrayBuffer(blob);
		await waitMicrotasks();
		assert.ok(rBuf.result instanceof ArrayBuffer);
		assert.equal(new TextDecoder().decode(rBuf.result), 'Hello, world!');

		// readAsDataURL
		const rUrl = new mod.VirtualFileReader();
		rUrl.readAsDataURL(blob);
		await waitMicrotasks();
		assert.equal(rUrl.result, 'data:text/plain;base64,SGVsbG8sIHdvcmxkIQ==');

		// readAsBinaryString
		const binBlob = new webMod.VirtualBlob([new Uint8Array([65, 66, 67])]);
		const rBin = new mod.VirtualFileReader();
		rBin.readAsBinaryString(binBlob);
		await waitMicrotasks();
		assert.equal(rBin.result, 'ABC');
	});

	test('VirtualFileReader throws InvalidStateError on concurrent read and supports abort()', async () => {
		const blob = new webMod.VirtualBlob(['abc']);
		const reader = new mod.VirtualFileReader();
		const fired = [];
		reader.onabort = () => fired.push('abort');
		reader.onloadend = () => fired.push('loadend');
		reader.onload = () => fired.push('load');

		reader.readAsText(blob);
		assert.throws(
			() => reader.readAsText(blob),
			(err) => {
				return (
					err instanceof webMod.VirtualDOMException &&
					err.name === 'InvalidStateError'
				);
			},
		);

		reader.abort();
		assert.equal(reader.readyState, mod.VirtualFileReader.DONE);
		assert.equal(reader.result, null);
		await waitMicrotasks();
		assert.deepEqual(fired, ['abort', 'loadend']);
	});

	test('VirtualFileList supports indexing, item(), length, and iteration', () => {
		const f1 = new webMod.VirtualFile(['one'], 'one.txt', {
			type: 'text/plain',
		});
		const f2 = new webMod.VirtualFile(['two'], 'two.json', {
			type: 'application/json',
		});
		const list = new mod.VirtualFileList([f1, f2]);
		assert.equal(list.length, 2);
		assert.equal(list[0], f1);
		assert.equal(list[1], f2);
		assert.equal(list.item(0), f1);
		assert.equal(list.item(1), f2);
		assert.equal(list.item(5), null);
		assert.equal(list.item(-1), null);
		assert.deepEqual([...list], [f1, f2]);
	});

	test('VirtualDataTransfer manages string data, files, items, and drop/effect properties', async () => {
		const dt = new mod.VirtualDataTransfer();
		assert.equal(dt.dropEffect, 'none');
		assert.equal(dt.effectAllowed, 'uninitialized');
		dt.dropEffect = 'copy';
		dt.dropEffect = 'invalid';
		assert.equal(dt.dropEffect, 'copy');
		dt.effectAllowed = 'copyMove';
		dt.effectAllowed = 'bogus';
		assert.equal(dt.effectAllowed, 'copyMove');

		dt.setData('text', 'plain value');
		dt.setData(
			'URL',
			'# comment\nhttps://example.com/page\nhttps://other.test',
		);
		assert.equal(dt.getData('text/plain'), 'plain value');
		assert.equal(dt.getData('text'), 'plain value');
		assert.equal(dt.getData('url'), 'https://example.com/page');
		assert.equal(
			dt.getData('text/uri-list'),
			'# comment\nhttps://example.com/page\nhttps://other.test',
		);

		const file = new webMod.VirtualFile(['hello'], 'hello.txt', {
			type: 'text/plain',
		});
		dt.items.add(file);
		assert.equal(dt.items.length, 3);
		assert.equal(dt.files.length, 1);
		assert.equal(dt.files[0], file);
		assert.deepEqual(dt.types, ['text/plain', 'text/uri-list', 'Files']);

		// Duplicate string type throws NotSupportedError
		assert.throws(
			() => dt.items.add('dup', 'text/plain'),
			(err) =>
				err instanceof webMod.VirtualDOMException &&
				err.name === 'NotSupportedError',
		);

		// getAsString & getAsFile
		let asyncText = null;
		dt.items[0].getAsString((val) => {
			asyncText = val;
		});
		await waitMicrotasks();
		assert.equal(asyncText, 'plain value');
		assert.equal(dt.items[0].getAsFile(), null);
		assert.equal(dt.items[2].getAsFile(), file);
		assert.equal(dt.items[2].webkitGetAsEntry(), null);
		assert.equal(await dt.items[2].getAsFileSystemHandle(), null);

		// clearData removes string items without removing files
		dt.clearData('text/plain');
		assert.equal(dt.getData('text/plain'), '');
		assert.equal(dt.files.length, 1);
		dt.clearData();
		assert.equal(dt.getData('text/uri-list'), '');
		assert.equal(dt.files.length, 1);

		dt.setDragImage({ tag: 'img' }, 10, 20);
		assert.deepEqual(dt._getDragImage(), {
			image: { tag: 'img' },
			x: 10,
			y: 20,
		});
		dt.items.remove(0);
		assert.equal(dt.items.length, 0);
	});
});

describe('Wave 3 Event subclasses', () => {
	test('ClipboardEvent, DragEvent, AnimationEvent, TransitionEvent, BeforeUnloadEvent, PageTransitionEvent, SecurityPolicyViolationEvent', () => {
		const dt = new mod.VirtualDataTransfer();
		dt.setData('text/plain', 'copied');

		const clip = new mod.VirtualClipboardEvent('copy', {
			bubbles: true,
			cancelable: true,
			clipboardData: dt,
		});
		assert.equal(clip.type, 'copy');
		assert.equal(clip.bubbles, true);
		assert.equal(clip.clipboardData, dt);

		const drag = new mod.VirtualDragEvent('drop', {
			bubbles: true,
			clientX: 42,
			clientY: 84,
			dataTransfer: dt,
		});
		assert.equal(drag.type, 'drop');
		assert.equal(drag.clientX, 42);
		assert.equal(drag.clientY, 84);
		assert.equal(drag.dataTransfer, dt);

		const anim = new mod.VirtualAnimationEvent('animationend', {
			animationName: 'fade-in',
			elapsedTime: 1.25,
			pseudoElement: '::before',
		});
		assert.equal(anim.animationName, 'fade-in');
		assert.equal(anim.elapsedTime, 1.25);
		assert.equal(anim.pseudoElement, '::before');

		const trans = new mod.VirtualTransitionEvent('transitionend', {
			propertyName: 'opacity',
			elapsedTime: 0.3,
			pseudoElement: '',
		});
		assert.equal(trans.propertyName, 'opacity');
		assert.equal(trans.elapsedTime, 0.3);

		const beforeUnload = new mod.VirtualBeforeUnloadEvent('beforeunload', {
			cancelable: true,
		});
		assert.equal(beforeUnload.returnValue, '');
		assert.equal(beforeUnload.defaultPrevented, false);
		beforeUnload.returnValue = 'Leave?';
		assert.equal(beforeUnload.returnValue, 'Leave?');
		assert.equal(beforeUnload.defaultPrevented, true);

		const pageTrans = new mod.VirtualPageTransitionEvent('pageshow', {
			persisted: true,
		});
		assert.equal(pageTrans.persisted, true);

		const csp = new mod.VirtualSecurityPolicyViolationEvent(
			'securitypolicyviolation',
			{
				documentURI: 'https://example.com/',
				referrer: 'https://ref.test/',
				blockedURI: 'https://evil.test/script.js',
				violatedDirective: 'script-src',
				effectiveDirective: 'script-src-elem',
				originalPolicy: "default-src 'self'",
				sourceFile: 'https://example.com/app.js',
				sample: 'eval("x")',
				disposition: 'report',
				statusCode: 200,
				lineNumber: 12,
				columnNumber: 5,
			},
		);
		assert.equal(csp.documentURI, 'https://example.com/');
		assert.equal(csp.blockedURI, 'https://evil.test/script.js');
		assert.equal(csp.violatedDirective, 'script-src');
		assert.equal(csp.effectiveDirective, 'script-src-elem');
		assert.equal(csp.disposition, 'report');
		assert.equal(csp.statusCode, 200);
		assert.equal(csp.lineNumber, 12);
		assert.equal(csp.columnNumber, 5);
		assert.equal(csp.sample, 'eval("x")');
	});
});

describe('VirtualCustomElementRegistry', () => {
	test('define, get, getName, whenDefined, validation, and upgrade lifecycle', async () => {
		const doc = new vdomMod.VirtualDocument();
		const body = doc.createElement('body');
		doc.appendChild(body);
		const host = doc.createElement('x-widget');
		host.setAttribute('label', 'alpha');
		body.appendChild(host);

		const registry = new mod.VirtualCustomElementRegistry();
		const log = [];

		class XWidget {
			static observedAttributes = ['label'];
			connectedCallback() {
				log.push(`connected:${this.tagName}`);
			}
			attributeChangedCallback(name, oldVal, newVal) {
				log.push(`attr:${name}:${oldVal}->${newVal}`);
			}
			greet() {
				return `hello:${this.getAttribute('label')}`;
			}
		}

		const pending = registry.whenDefined('x-widget');
		registry.define('x-widget', XWidget);
		const resolvedCtor = await pending;
		assert.equal(resolvedCtor, XWidget);
		assert.equal(registry.get('x-widget'), XWidget);
		assert.equal(registry.get('missing-el'), undefined);
		assert.equal(registry.getName(XWidget), 'x-widget');
		assert.equal(registry.getName(class Unregistered {}), null);

		registry.upgrade(doc);
		assert.deepEqual(log, ['attr:label:null->alpha', 'connected:X-WIDGET']);
		assert.equal(host.greet(), 'hello:alpha');

		// Re-upgrading is idempotent
		registry.upgrade(doc);
		assert.equal(log.length, 2);

		// Invalid names and duplicate registrations
		assert.throws(
			() => registry.define('nohyphen', class A {}),
			(err) => err.name === 'SyntaxError',
		);
		assert.throws(
			() => registry.define('font-face', class B {}),
			(err) => err.name === 'SyntaxError',
		);
		assert.throws(
			() => registry.define('x-widget', class C {}),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() => registry.define('x-other', XWidget),
			(err) => err.name === 'NotSupportedError',
		);
		await assert.rejects(
			() => registry.whenDefined('Bad-Name'),
			(err) => err.name === 'SyntaxError',
		);
	});
});

describe('VirtualSelection', () => {
	test('supports range selection, collapse, extend (forward & backward), selectAllChildren, containsNode, and toString', () => {
		const doc = new vdomMod.VirtualDocument();
		const body = doc.createElement('body');
		doc.appendChild(body);
		const div = doc.createElement('div');
		const t1 = doc.createTextNode('Hello ');
		const span = doc.createElement('span');
		const t2 = doc.createTextNode('world');
		span.appendChild(t2);
		div.appendChild(t1);
		div.appendChild(span);
		body.appendChild(div);

		const sel = new mod.VirtualSelection(doc);
		assert.equal(sel.rangeCount, 0);
		assert.equal(sel.type, 'None');
		assert.equal(sel.isCollapsed, true);
		assert.equal(sel.anchorNode, null);
		assert.equal(sel.focusNode, null);
		assert.equal(sel.toString(), '');

		assert.throws(
			() => sel.getRangeAt(0),
			(err) => err.name === 'IndexSizeError',
		);

		// selectAllChildren
		sel.selectAllChildren(div);
		assert.equal(sel.rangeCount, 1);
		assert.equal(sel.type, 'Range');
		assert.equal(sel.isCollapsed, false);
		assert.equal(sel.toString(), 'Hello world');
		assert.equal(sel.containsNode(span, false), true);
		assert.equal(sel.containsNode(t1, false), true);

		// collapse & collapseToEnd / collapseToStart
		sel.collapse(t1, 2);
		assert.equal(sel.type, 'Caret');
		assert.equal(sel.isCollapsed, true);
		assert.equal(sel.anchorNode, t1);
		assert.equal(sel.anchorOffset, 2);
		assert.equal(sel.focusNode, t1);
		assert.equal(sel.focusOffset, 2);

		// extend forward
		sel.extend(t2, 3);
		assert.equal(sel.type, 'Range');
		assert.equal(sel.direction, 'forward');
		assert.equal(sel.anchorNode, t1);
		assert.equal(sel.anchorOffset, 2);
		assert.equal(sel.focusNode, t2);
		assert.equal(sel.focusOffset, 3);
		assert.equal(sel.toString(), 'llo wor');
		assert.equal(sel.containsNode(span, true), true);
		assert.equal(sel.containsNode(span, false), false);

		// collapseToEnd then extend backward
		sel.collapseToEnd();
		assert.equal(sel.anchorNode, t2);
		assert.equal(sel.anchorOffset, 3);
		sel.extend(t1, 0);
		assert.equal(sel.direction, 'backward');
		assert.equal(sel.anchorNode, t2);
		assert.equal(sel.anchorOffset, 3);
		assert.equal(sel.focusNode, t1);
		assert.equal(sel.focusOffset, 0);
		assert.equal(sel.toString(), 'Hello wor');

		// collapseToStart
		sel.collapseToStart();
		assert.equal(sel.isCollapsed, true);
		assert.equal(sel.anchorNode, t1);
		assert.equal(sel.anchorOffset, 0);

		// addRange / removeRange / removeAllRanges
		sel.removeAllRanges();
		assert.equal(sel.rangeCount, 0);
		const r = new domCoreMod.VirtualRange(doc);
		r.setStart(t1, 0);
		r.setEnd(t1, 5);
		sel.addRange(r);
		assert.equal(sel.getRangeAt(0), r);
		assert.equal(sel.toString(), 'Hello');
		sel.removeRange(r);
		assert.equal(sel.rangeCount, 0);
	});
});

describe('VirtualReportingObserver & VirtualReport', () => {
	test('delivers filtered reports, buffered reports, and supports takeRecords/disconnect', async () => {
		const hub = new mod.VirtualReportingHub();
		const ScopedObserver = mod.createReportingObserverClass(hub);

		// Buffered report emitted before observer starts
		hub.report('deprecation', 'https://example.com/a', {
			id: 'OldAPI',
			message: 'OldAPI is deprecated.',
		});
		hub.report('intervention', 'https://example.com/b', {
			id: 'AutoPlay',
			message: 'Autoplay blocked.',
		});

		const received = [];
		const observer = new ScopedObserver(
			(reports, obs) => {
				assert.equal(obs, observer);
				received.push(...reports);
			},
			{ types: ['deprecation'], buffered: true },
		);

		observer.observe();
		await waitMicrotasks();
		assert.equal(received.length, 1);
		assert.equal(received[0].type, 'deprecation');
		assert.equal(received[0].url, 'https://example.com/a');
		assert.deepEqual(received[0].toJSON(), {
			type: 'deprecation',
			url: 'https://example.com/a',
			body: { id: 'OldAPI', message: 'OldAPI is deprecated.' },
		});

		// takeRecords synchronously drains queue before microtask fires
		hub.report('deprecation', 'https://example.com/c', { id: 'Legacy' });
		const taken = observer.takeRecords();
		assert.equal(taken.length, 1);
		assert.equal(taken[0].url, 'https://example.com/c');
		await waitMicrotasks();
		assert.equal(received.length, 1);

		// disconnect stops delivery
		observer.disconnect();
		hub.report('deprecation', 'https://example.com/d', { id: 'Ignored' });
		await waitMicrotasks();
		assert.equal(received.length, 1);
	});
});

describe('VirtualGeolocation, VirtualNotification, and VirtualWakeLock', () => {
	test('VirtualGeolocation enforces permission, delivers position, and updates watches', async () => {
		const geo = new mod.VirtualGeolocation();
		let deniedErr = null;
		geo.getCurrentPosition(
			() => {
				assert.fail('should not succeed when denied');
			},
			(err) => {
				deniedErr = err;
			},
		);
		await waitMicrotasks();
		assert.equal(
			deniedErr.code,
			mod.VirtualGeolocationPositionError.PERMISSION_DENIED,
		);

		geo.setPermission('granted');
		geo.setPosition({
			latitude: 37.7749,
			longitude: -122.4194,
			accuracy: 12,
			altitude: 15,
		});

		let currentPos = null;
		geo.getCurrentPosition((pos) => {
			currentPos = pos;
		});
		await waitMicrotasks();
		assert.equal(currentPos.coords.latitude, 37.7749);
		assert.equal(currentPos.coords.longitude, -122.4194);
		assert.equal(currentPos.coords.accuracy, 12);
		assert.equal(currentPos.coords.altitude, 15);
		assert.equal(currentPos.coords.heading, null);
		assert.equal(currentPos.toJSON().coords.latitude, 37.7749);

		const updates = [];
		const watchId = geo.watchPosition((pos) => {
			updates.push(pos.coords.latitude);
		});
		await waitMicrotasks();
		assert.deepEqual(updates, [37.7749]);

		geo.setPosition({
			latitude: 40.7128,
			longitude: -74.006,
			accuracy: 8,
		});
		await waitMicrotasks();
		assert.deepEqual(updates, [37.7749, 40.7128]);

		geo.clearWatch(watchId);
		geo.setPosition({
			latitude: 51.5074,
			longitude: -0.1278,
			accuracy: 5,
		});
		await waitMicrotasks();
		assert.deepEqual(updates, [37.7749, 40.7128]);
	});

	test('VirtualNotification supports isolated permission, show/error/close events, and validation', async () => {
		const GrantedNotification = mod.createNotificationClass('granted');
		const DeniedNotification = mod.createNotificationClass('denied');

		assert.equal(await GrantedNotification.requestPermission(), 'granted');
		assert.equal(await DeniedNotification.requestPermission(), 'denied');

		const events = [];
		const n = new GrantedNotification('Build finished', {
			body: 'All tests passed',
			tag: 'ci-1',
			renotify: true,
			data: { run: 7 },
			actions: [
				{ action: 'open', title: 'Open' },
				{ action: 'dismiss', title: 'Dismiss' },
				{ action: 'extra', title: 'Truncated' },
			],
		});
		n.onshow = () => events.push('show');
		n.onclose = () => events.push('close');

		assert.equal(n.title, 'Build finished');
		assert.equal(n.body, 'All tests passed');
		assert.equal(n.tag, 'ci-1');
		assert.equal(n.renotify, true);
		assert.deepEqual(n.data, { run: 7 });
		assert.equal(n.actions.length, 2);

		await waitMicrotasks();
		assert.deepEqual(events, ['show']);
		n.close();
		n.close(); // idempotent
		assert.deepEqual(events, ['show', 'close']);

		let errFired = false;
		const denied = new DeniedNotification('Blocked');
		denied.onerror = () => {
			errFired = true;
		};
		await waitMicrotasks();
		assert.equal(errFired, true);

		assert.throws(
			() =>
				new GrantedNotification('Bad', { silent: true, vibrate: [100, 50] }),
			TypeError,
		);
		assert.throws(
			() => new GrantedNotification('Bad', { renotify: true }),
			TypeError,
		);
		const nullOpts = new GrantedNotification('NullOpts', null);
		assert.deepEqual(nullOpts.actions, []);
		nullOpts.close();
		assert.equal(
			new mod.VirtualSecurityPolicyViolationEvent('csp', null).disposition,
			'enforce',
		);
		const nullObs = new mod.VirtualReportingObserver(() => {}, null);
		assert.deepEqual(nullObs.takeRecords(), []);
		assert.equal(
			new mod.VirtualClipboardEvent('copy', null).clipboardData,
			null,
		);
		assert.equal(new mod.VirtualDragEvent('drag', null).dataTransfer, null);
		assert.equal(
			new mod.VirtualAnimationEvent('animationstart', null).animationName,
			'',
		);
		assert.equal(
			new mod.VirtualTransitionEvent('transitionend', null).propertyName,
			'',
		);
		assert.equal(
			new mod.VirtualBeforeUnloadEvent('beforeunload', null).returnValue,
			'',
		);
		assert.equal(
			new mod.VirtualPageTransitionEvent('pageshow', null).persisted,
			false,
		);
		let fmtCoercions = 0;
		const badFmt = {
			toString() {
				fmtCoercions++;
				return 'lzma';
			},
		};
		assert.throws(() => new mod.VirtualCompressionStream(badFmt), TypeError);
		assert.equal(fmtCoercions, 1);
	});

	test('VirtualWakeLock & VirtualWakeLockSentinel acquire, release, and reject invalid/disallowed requests', async () => {
		const wakeLock = new mod.VirtualWakeLock();
		const sentinel = await wakeLock.request('screen');
		assert.equal(sentinel.type, 'screen');
		assert.equal(sentinel.released, false);
		assert.equal(wakeLock.activeCount, 1);

		let releaseCount = 0;
		sentinel.onrelease = () => {
			releaseCount++;
		};

		await sentinel.release();
		assert.equal(sentinel.released, true);
		assert.equal(releaseCount, 1);
		assert.equal(wakeLock.activeCount, 0);

		// Releasing twice is a no-op
		await sentinel.release();
		assert.equal(releaseCount, 1);

		// releaseAll releases active sentinels
		const s2 = await wakeLock.request('screen');
		assert.equal(wakeLock.activeCount, 1);
		await wakeLock.releaseAll();
		assert.equal(s2.released, true);
		assert.equal(wakeLock.activeCount, 0);

		// Invalid type rejects with TypeError
		await assert.rejects(() => wakeLock.request('system'), TypeError);

		// Disallowed wakeLock rejects with NotAllowedError
		wakeLock.setAllowed(false);
		await assert.rejects(
			() => wakeLock.request('screen'),
			(err) =>
				err instanceof webMod.VirtualDOMException &&
				err.name === 'NotAllowedError',
		);
	});

	test('VirtualMessageEvent, VirtualMessagePort, and VirtualBroadcastChannel handle null dicts and type coercion', async () => {
		const nullEv = new streamsMod.VirtualMessageEvent('message', null);
		assert.equal(nullEv.origin, '');
		assert.equal(nullEv.lastEventId, '');
		assert.equal(nullEv.source, null);
		assert.deepEqual(nullEv.ports, []);

		const coercedEv = new streamsMod.VirtualMessageEvent(123, {
			origin: 456,
			lastEventId: 789,
		});
		assert.equal(coercedEv.type, '123');
		assert.equal(coercedEv.origin, '456');
		assert.equal(coercedEv.lastEventId, '789');

		const ch = new streamsMod.VirtualMessageChannel();
		let seen = 0;
		const handler = () => {
			seen += 1;
		};
		ch.port1.addEventListener(123, handler);
		ch.port1.dispatchEvent(coercedEv);
		assert.equal(seen, 1);
		ch.port1.removeEventListener(123, handler);
		ch.port1.dispatchEvent(coercedEv);
		assert.equal(seen, 1);

		const received = new Promise((resolveMsg) => {
			ch.port2.onmessage = (ev) => resolveMsg(ev.data);
		});
		ch.port1.postMessage('ok', null);
		assert.equal(await received, 'ok');
		ch.port1.close();
		ch.port2.close();

		const hub = new streamsMod.VirtualBroadcastChannelHub();
		const bc = new streamsMod.VirtualBroadcastChannel('ch', {
			origin: 'https://bc.example',
			hub,
		});
		bc.close();
		assert.throws(
			() => bc.postMessage('after-close'),
			(err) => err.name === 'InvalidStateError',
		);
	});

	test('ReportBody, SecurityPolicyViolationEvent, and Notification handle null dicts, single reads, and non-finite ints', async () => {
		const nullBody = new mod.VirtualReportBody(null);
		assert.deepEqual(nullBody.toJSON(), {});

		let statusReads = 0;
		const csp = new mod.VirtualSecurityPolicyViolationEvent('csp', {
			get statusCode() {
				statusReads += 1;
				return Number.NaN;
			},
			lineNumber: Number.POSITIVE_INFINITY,
			columnNumber: '12.9',
		});
		assert.equal(statusReads, 1);
		assert.equal(csp.statusCode, 0);
		assert.equal(csp.lineNumber, 0);
		assert.equal(csp.columnNumber, 12);

		const GrantedNotification = mod.createNotificationClass('granted');
		let vibrateReads = 0;
		const n = new GrantedNotification('Vibe', {
			get vibrate() {
				vibrateReads += 1;
				return [100, Number.NaN, 50.8];
			},
		});
		assert.equal(vibrateReads, 1);
		assert.deepEqual(n.vibrate, [100, 0, 50]);
		n.close();

		const reg = new mod.VirtualCustomElementRegistry();
		let extendsReads = 0;
		class MyButton {}
		reg.define('my-btn', MyButton, {
			get extends() {
				extendsReads += 1;
				return 'BUTTON';
			},
		});
		assert.equal(extendsReads, 1);
		assert.equal(reg.get('my-btn'), MyButton);

		const deniedWake = new mod.VirtualWakeLock({ allowed: 0 });
		await assert.rejects(
			() => deniedWake.request('screen'),
			(err) => err.name === 'NotAllowedError',
		);
	});
});
