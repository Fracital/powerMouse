import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-mdn-p0-test-'));
	const outFile = join(tempDir, 'mdnWebPlatform.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/realm/mdnWebPlatform.ts')],
		outfile: outFile,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	mod = await import(pathToFileURL(outFile).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

describe('MDN P0 module isolation', () => {
	test('importing mdnWebPlatform has zero host global side effects', () => {
		assert.equal(typeof mod.VirtualHeaders, 'function');
		assert.equal(typeof mod.VirtualRequest, 'function');
		assert.equal(typeof mod.VirtualResponse, 'function');
		assert.equal(typeof mod.VirtualXMLHttpRequest, 'function');
		assert.equal('VirtualHeaders' in globalThis, false);
		assert.equal('VirtualNavigator' in globalThis, false);
	});
});

describe('VirtualHeaders', () => {
	test('normalizes names case-insensitively, trims values, and sorts iteration', () => {
		const h = new mod.VirtualHeaders({
			'X-Zebra': '  one  ',
			'Content-Type': 'application/json',
		});
		h.append('x-zebra', 'two');
		h.append('Set-Cookie', 'a=1; Path=/');
		h.append('set-cookie', 'b=2; HttpOnly');

		assert.equal(h.get('x-zebra'), 'one, two');
		assert.equal(h.get('X-ZEBRA'), 'one, two');
		assert.equal(h.has('content-type'), true);
		assert.deepEqual(h.getSetCookie(), ['a=1; Path=/', 'b=2; HttpOnly']);
		assert.equal(h.get('set-cookie'), 'a=1; Path=/, b=2; HttpOnly');

		assert.deepEqual(
			[...h.entries()],
			[
				['content-type', 'application/json'],
				['set-cookie', 'a=1; Path=/'],
				['set-cookie', 'b=2; HttpOnly'],
				['x-zebra', 'one, two'],
			],
		);
		assert.deepEqual(
			[...h.keys()],
			['content-type', 'set-cookie', 'set-cookie', 'x-zebra'],
		);
		assert.deepEqual(
			[...h.values()],
			['application/json', 'a=1; Path=/', 'b=2; HttpOnly', 'one, two'],
		);

		const seen = [];
		h.forEach((v, k) => seen.push(`${k}=${v}`));
		assert.equal(seen.length, 4);

		h.set('set-cookie', 'c=3');
		assert.deepEqual(h.getSetCookie(), ['c=3']);
		h.delete('set-cookie');
		assert.equal(h.has('set-cookie'), false);
		assert.deepEqual(h.getSetCookie(), []);
	});

	test('rejects invalid header names and values', () => {
		const h = new mod.VirtualHeaders();
		assert.throws(() => h.set('Bad Name', '1'), TypeError);
		assert.throws(() => h.set('', '1'), TypeError);
		assert.throws(() => h.set('X-Test', 'a\r\nb'), TypeError);
	});
});

describe('VirtualBlob and VirtualFile', () => {
	test('supports parts, type normalization, endings, slice, stream, and readers', async () => {
		const b = new mod.VirtualBlob(
			['hello\r\n', new Uint8Array([119, 111, 114, 108, 100])],
			{
				type: 'TEXT/PLAIN; Charset=UTF-8',
				endings: 'native',
			},
		);
		assert.equal(b.type, 'text/plain; charset=utf-8');
		assert.equal(await b.text(), 'hello\nworld');
		assert.equal(b.size, 11);

		const bytes = await b.bytes();
		assert.equal(bytes.byteLength, 11);
		bytes[0] = 0;
		assert.equal(await b.text(), 'hello\nworld');

		const ab = await b.arrayBuffer();
		assert.equal(ab.byteLength, 11);

		const sliced = b.slice(-5, undefined, 'application/octet-stream');
		assert.equal(await sliced.text(), 'world');
		assert.equal(sliced.type, 'application/octet-stream');

		const reader = b.stream().getReader();
		const chunk = await reader.read();
		assert.equal(chunk.done, false);
		assert.equal(chunk.value.byteLength, 11);
		const done = await reader.read();
		assert.equal(done.done, true);

		const invalidTypeBlob = new mod.VirtualBlob(['x'], {
			type: 'bad\u007ftype',
		});
		assert.equal(invalidTypeBlob.type, '');
	});

	test('VirtualFile exposes name, lastModified, and webkitRelativePath', async () => {
		const f = new mod.VirtualFile(['abc'], 'note.txt', {
			type: 'text/plain',
			lastModified: 1700000000000,
			webkitRelativePath: 'dir/note.txt',
		});
		assert.equal(f instanceof mod.VirtualBlob, true);
		assert.equal(f.name, 'note.txt');
		assert.equal(f.lastModified, 1700000000000);
		assert.equal(f.webkitRelativePath, 'dir/note.txt');
		assert.equal(f.size, 3);
		assert.equal(await f.text(), 'abc');
	});
});

describe('VirtualFormData', () => {
	test('supports append, set in-place, delete, getAll, and Blob-to-File wrapping', async () => {
		const fd = new mod.VirtualFormData();
		fd.append('k', 'v1');
		fd.append('other', 'x');
		fd.append('k', 'v2');
		assert.equal(fd.has('k'), true);
		assert.equal(fd.get('k'), 'v1');
		assert.deepEqual(fd.getAll('k'), ['v1', 'v2']);

		fd.set('k', 'replaced');
		assert.deepEqual(
			[...fd.entries()],
			[
				['k', 'replaced'],
				['other', 'x'],
			],
		);

		const blob = new mod.VirtualBlob(['data'], { type: 'text/plain' });
		fd.append('file', blob, 'upload.txt');
		const fileVal = fd.get('file');
		assert.equal(fileVal instanceof mod.VirtualFile, true);
		assert.equal(fileVal.name, 'upload.txt');
		assert.equal(await fileVal.text(), 'data');

		assert.throws(() => fd.append('bad', 'str', 'file.txt'), TypeError);

		fd.delete('other');
		assert.equal(fd.has('other'), false);
		assert.deepEqual([...fd.keys()], ['k', 'file']);
	});
});

describe('VirtualRequest and VirtualResponse', () => {
	test('VirtualRequest enforces Fetch semantics, clone, and body consumers', async () => {
		assert.throws(
			() =>
				new mod.VirtualRequest('https://example.test', {
					method: 'GET',
					body: 'no',
				}),
			TypeError,
		);

		const req = new mod.VirtualRequest('https://example.test/api', {
			method: 'post',
			headers: { 'X-Custom': '1' },
			body: JSON.stringify({ ok: true }),
			cache: 'no-store',
			credentials: 'include',
			mode: 'same-origin',
			redirect: 'manual',
			referrer: 'https://example.test/',
			referrerPolicy: 'no-referrer',
			keepalive: true,
			integrity: 'sha256-abc',
		});

		assert.equal(req.method, 'POST');
		assert.equal(req.url, 'https://example.test/api');
		assert.equal(req.cache, 'no-store');
		assert.equal(req.credentials, 'include');
		assert.equal(req.mode, 'same-origin');
		assert.equal(req.redirect, 'manual');
		assert.equal(req.referrer, 'https://example.test/');
		assert.equal(req.referrerPolicy, 'no-referrer');
		assert.equal(req.keepalive, true);
		assert.equal(req.integrity, 'sha256-abc');
		assert.equal(req.bodyUsed, false);

		const cloned = req.clone();
		assert.deepEqual(await req.json(), { ok: true });
		assert.equal(req.bodyUsed, true);
		await assert.rejects(() => req.text(), TypeError);
		assert.throws(() => req.clone(), TypeError);

		assert.equal(cloned.bodyUsed, false);
		assert.equal(await cloned.text(), '{"ok":true}');
	});

	test('VirtualRequest and VirtualResponse roundtrip FormData and URLSearchParams', async () => {
		const fd = new mod.VirtualFormData();
		fd.append('field', 'hello');
		fd.append(
			'doc',
			new mod.VirtualBlob(['file-body'], { type: 'text/plain' }),
			'a.txt',
		);
		const req = new mod.VirtualRequest('https://example.test/upload', {
			method: 'POST',
			body: fd,
		});
		assert.ok(
			req.headers
				.get('content-type')
				.startsWith('multipart/form-data; boundary='),
		);
		const parsed = await req.formData();
		assert.equal(parsed.get('field'), 'hello');
		const doc = parsed.get('doc');
		assert.equal(doc instanceof mod.VirtualFile, true);
		assert.equal(doc.name, 'a.txt');
		assert.equal(await doc.text(), 'file-body');

		const params = new mod.VirtualURLSearchParams([
			['a', '1 2'],
			['b', 'x'],
		]);
		const res = new mod.VirtualResponse(params);
		const parsedUrlEncoded = await res.formData();
		assert.equal(parsedUrlEncoded.get('a'), '1 2');
		assert.equal(parsedUrlEncoded.get('b'), 'x');
	});

	test('VirtualResponse static helpers, status validation, clone, and body readers', async () => {
		assert.throws(
			() => new mod.VirtualResponse('x', { status: 199 }),
			RangeError,
		);
		assert.throws(
			() => new mod.VirtualResponse('x', { status: 204 }),
			TypeError,
		);

		const okRes = mod.VirtualResponse.json(
			{ count: 7 },
			{ status: 201, statusText: 'Created' },
		);
		assert.equal(okRes.status, 201);
		assert.equal(okRes.statusText, 'Created');
		assert.equal(okRes.ok, true);
		assert.equal(okRes.headers.get('content-type'), 'application/json');
		const copy = okRes.clone();
		assert.deepEqual(await okRes.json(), { count: 7 });
		assert.equal((await copy.bytes()).byteLength, 11);

		const redir = mod.VirtualResponse.redirect(
			'https://example.test/next',
			307,
		);
		assert.equal(redir.status, 307);
		assert.equal(redir.ok, false);
		assert.equal(redir.headers.get('location'), 'https://example.test/next');
		assert.throws(
			() => mod.VirtualResponse.redirect('https://example.test/', 200),
			RangeError,
		);

		const errRes = mod.VirtualResponse.error();
		assert.equal(errRes.type, 'error');
		assert.equal(errRes.status, 0);
		assert.equal(errRes.ok, false);
	});
});

describe('VirtualXMLHttpRequest', () => {
	test('executes full lifecycle over pluggable transport with response types and headers', async () => {
		const seenStates = [];
		const seenEvents = [];
		let capturedRequest = null;

		const XHR = mod.createVirtualXMLHttpRequestClass({
			baseURL: 'https://app.test/base/',
			transport: async (req) => {
				capturedRequest = req;
				return new mod.VirtualResponse(JSON.stringify({ hello: 'world' }), {
					status: 200,
					statusText: 'OK',
					url: req.url,
					headers: {
						'Content-Type': 'application/json',
						'X-Reply': 'yes',
						'Set-Cookie': 'secret=1',
					},
				});
			},
		});

		const xhr = new XHR();
		assert.equal(xhr.UNSENT, 0);
		assert.equal(XHR.DONE, 4);
		assert.equal(xhr.readyState, 0);

		xhr.onreadystatechange = () => seenStates.push(xhr.readyState);
		xhr.onloadstart = () => seenEvents.push('loadstart');
		xhr.onprogress = () => seenEvents.push('progress');
		xhr.onload = () => seenEvents.push('load');

		const done = new Promise((resolveDone) => {
			xhr.onloadend = () => {
				seenEvents.push('loadend');
				resolveDone();
			};
		});

		xhr.open('POST', '../api/items');
		xhr.setRequestHeader('X-Token', 'abc');
		xhr.responseType = 'json';
		xhr.send('payload');
		await done;

		assert.equal(capturedRequest.url, 'https://app.test/api/items');
		assert.equal(capturedRequest.headers.get('x-token'), 'abc');
		assert.equal(await capturedRequest.text(), 'payload');
		assert.deepEqual(seenStates, [1, 2, 3, 4]);
		assert.deepEqual(seenEvents, ['loadstart', 'progress', 'load', 'loadend']);
		assert.equal(xhr.status, 200);
		assert.equal(xhr.statusText, 'OK');
		assert.equal(xhr.responseURL, 'https://app.test/api/items');
		assert.deepEqual(xhr.response, { hello: 'world' });
		assert.equal(xhr.getResponseHeader('x-reply'), 'yes');
		assert.equal(xhr.getResponseHeader('set-cookie'), null);
		assert.equal(xhr.getAllResponseHeaders().includes('set-cookie'), false);
		assert.throws(() => xhr.responseText, /InvalidStateError|Failed to read/);
	});

	test('supports overrideMimeType with blob responseType, abort, and timeout', async () => {
		const xhrBlob = new mod.VirtualXMLHttpRequest({
			transport: async () =>
				new mod.VirtualResponse('abc', {
					headers: { 'content-type': 'text/plain' },
				}),
		});
		xhrBlob.open('GET', 'https://app.test/blob');
		xhrBlob.responseType = 'blob';
		xhrBlob.overrideMimeType('application/custom');
		const blobDone = new Promise((r) => {
			xhrBlob.onloadend = () => r();
		});
		xhrBlob.send();
		await blobDone;
		assert.equal(xhrBlob.response instanceof mod.VirtualBlob, true);
		assert.equal(xhrBlob.response.type, 'application/custom');

		const xhrAbort = new mod.VirtualXMLHttpRequest({
			transport: () => new Promise(() => {}),
		});
		const abortEvents = [];
		xhrAbort.onabort = () => abortEvents.push('abort');
		xhrAbort.onloadend = () => abortEvents.push('loadend');
		xhrAbort.open('GET', 'https://app.test/hang');
		xhrAbort.send();
		xhrAbort.abort();
		assert.deepEqual(abortEvents, ['abort', 'loadend']);
		assert.equal(xhrAbort.readyState, 0);

		const xhrTimeout = new mod.VirtualXMLHttpRequest({
			transport: () => new Promise(() => {}),
		});
		xhrTimeout.timeout = 15;
		const timeoutEvents = [];
		const timedOut = new Promise((r) => {
			xhrTimeout.ontimeout = () => timeoutEvents.push('timeout');
			xhrTimeout.onloadend = () => {
				timeoutEvents.push('loadend');
				r();
			};
		});
		xhrTimeout.open('GET', 'https://app.test/slow');
		xhrTimeout.send();
		await timedOut;
		assert.deepEqual(timeoutEvents, ['timeout', 'loadend']);
		assert.equal(xhrTimeout.readyState, 4);
	});
});

describe('VirtualURL and VirtualURLSearchParams', () => {
	test('parses URLs, syncs searchParams live, and isolates object URL registries', () => {
		assert.equal(mod.VirtualURL.canParse('https://example.test/a?b=1'), true);
		assert.equal(mod.VirtualURL.canParse('not a url'), false);
		assert.equal(mod.VirtualURL.parse('not a url'), null);

		const u = mod.VirtualURL.parse(
			'/path?z=2&a=1&a=3#frag',
			'https://user:pass@example.test:8443',
		);
		assert.ok(u);
		assert.equal(u.origin, 'https://example.test:8443');
		assert.equal(u.username, 'user');
		assert.equal(u.password, 'pass');
		assert.equal(u.hostname, 'example.test');
		assert.equal(u.port, '8443');
		assert.equal(u.pathname, '/path');
		assert.equal(u.hash, '#frag');

		assert.equal(u.searchParams.size, 3);
		assert.deepEqual(u.searchParams.getAll('a'), ['1', '3']);
		assert.equal(u.searchParams.has('a', '3'), true);
		assert.equal(u.searchParams.has('a', '9'), false);

		u.searchParams.delete('a', '1');
		assert.equal(u.search, '?z=2&a=3');

		u.searchParams.sort();
		assert.equal(u.search, '?a=3&z=2');

		u.search = '?hello=world+1';
		assert.equal(u.searchParams.get('hello'), 'world 1');
		assert.equal(u.toJSON(), u.href);

		const realmA = mod.createVirtualURLClass('https://a.test');
		const realmB = mod.createVirtualURLClass('https://b.test');
		const blob = new mod.VirtualBlob(['hi']);
		const objUrl = realmA.URL.createObjectURL(blob);
		assert.ok(objUrl.startsWith('blob:https://a.test/'));
		assert.equal(realmA.URL.resolveObjectURL(objUrl), blob);
		assert.equal(realmB.URL.resolveObjectURL(objUrl), null);
		realmA.URL.revokeObjectURL(objUrl);
		assert.equal(realmA.URL.resolveObjectURL(objUrl), null);
	});
});

describe('VirtualTextEncoder and VirtualTextDecoder', () => {
	test('encodes and decodes UTF-8, surrogate pairs, encodeInto, BOM, fatal, and streaming', () => {
		const enc = new mod.VirtualTextEncoder();
		assert.equal(enc.encoding, 'utf-8');
		const bytes = enc.encode('hi \u{1F600}');
		assert.deepEqual([...bytes], [0x68, 0x69, 0x20, 0xf0, 0x9f, 0x98, 0x80]);

		const dest = new Uint8Array(5);
		const res = enc.encodeInto('hi \u{1F600}', dest);
		assert.deepEqual(res, { read: 3, written: 3 });

		const dec = new mod.VirtualTextDecoder('utf-8');
		assert.equal(dec.encoding, 'utf-8');
		assert.equal(dec.fatal, false);
		assert.equal(dec.ignoreBOM, false);

		// BOM stripping vs ignoreBOM
		const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x41, 0x42]);
		assert.equal(dec.decode(withBom), 'AB');
		const keepBom = new mod.VirtualTextDecoder('utf-8', { ignoreBOM: true });
		assert.equal(keepBom.decode(withBom), '\uFEFFAB');

		// Streaming split across a 4-byte emoji
		const streamDec = new mod.VirtualTextDecoder('utf-8');
		const p1 = streamDec.decode(new Uint8Array([0xf0, 0x9f]), { stream: true });
		const p2 = streamDec.decode(new Uint8Array([0x98, 0x80]), {
			stream: false,
		});
		assert.equal(p1 + p2, '\u{1F600}');

		// Fatal mode on invalid byte
		const fatalDec = new mod.VirtualTextDecoder('utf-8', { fatal: true });
		assert.throws(() => fatalDec.decode(new Uint8Array([0xff])), TypeError);
		assert.equal(dec.decode(new Uint8Array([0xff])), '\uFFFD');

		// Windows-1252 and unknown encoding
		const win = new mod.VirtualTextDecoder('latin1');
		assert.equal(win.encoding, 'windows-1252');
		assert.equal(win.decode(new Uint8Array([0x80])), '\u20AC');
		assert.throws(
			() => new mod.VirtualTextDecoder('bogus-charset'),
			RangeError,
		);
	});
});

describe('virtualAtob, virtualBtoa, virtualStructuredClone', () => {
	test('virtualBtoa and virtualAtob roundtrip and validate input', () => {
		assert.equal(mod.virtualBtoa('hello world'), 'aGVsbG8gd29ybGQ=');
		assert.equal(mod.virtualAtob('aGVs bG8g\nd29y bGQ'), 'hello world');
		assert.throws(
			() => mod.virtualBtoa('\u{1F600}'),
			(err) => err.name === 'InvalidCharacterError',
		);
		assert.throws(
			() => mod.virtualAtob('!!!'),
			(err) => err.name === 'InvalidCharacterError',
		);
	});

	test('virtualStructuredClone handles complex types, cycles, and errors', () => {
		const buf = new Uint8Array([1, 2, 3, 4]).buffer;
		const view = new Uint16Array(buf, 2, 1);
		const orig = {
			num: 42,
			big: 10n,
			date: new Date(1700000000000),
			re: /abc/gi,
			map: new Map([['k', { nested: true }]]),
			set: new Set([1, 2]),
			view,
			blob: new mod.VirtualBlob(['hi'], { type: 'text/plain' }),
		};
		orig.self = orig;

		const cloned = mod.virtualStructuredClone(orig);
		assert.notEqual(cloned, orig);
		assert.equal(cloned.self, cloned);
		assert.equal(cloned.num, 42);
		assert.equal(cloned.big, 10n);
		assert.equal(cloned.date.getTime(), 1700000000000);
		assert.notEqual(cloned.date, orig.date);
		assert.equal(cloned.re.source, 'abc');
		assert.equal(cloned.re.flags, 'gi');
		assert.deepEqual(cloned.map.get('k'), { nested: true });
		assert.notEqual(cloned.map.get('k'), orig.map.get('k'));
		assert.deepEqual([...cloned.set], [1, 2]);
		assert.equal(cloned.view[0], view[0]);
		assert.notEqual(cloned.view.buffer, orig.view.buffer);
		assert.equal(cloned.blob instanceof mod.VirtualBlob, true);

		assert.throws(
			() => mod.virtualStructuredClone(() => {}),
			(err) => err.name === 'DataCloneError',
		);
		assert.throws(
			() => mod.virtualStructuredClone(Symbol('x')),
			(err) => err.name === 'DataCloneError',
		);
	});
});

describe('VirtualNavigator, VirtualStorageManager, VirtualScreen, VirtualHistory', () => {
	test('VirtualNavigator and VirtualStorageManager expose expected members', async () => {
		let beaconUrl = '';
		const storage = new mod.VirtualStorageManager({
			quota: 1024,
			usage: 256,
			allowPersist: true,
		});
		const nav = new mod.VirtualNavigator({
			userAgent: 'TestAgent/1.0',
			language: 'en-GB',
			languages: ['en-GB', 'en'],
			hardwareConcurrency: 8,
			onSendBeacon: (url) => {
				beaconUrl = url;
				return true;
			},
		});
		assert.equal(nav.userAgent, 'TestAgent/1.0');
		assert.equal(nav.language, 'en-GB');
		assert.equal(Object.isFrozen(nav.languages), true);
		assert.equal(nav.hardwareConcurrency, 8);
		assert.equal(nav.onLine, true);
		assert.equal(nav.cookieEnabled, true);
		assert.equal(nav.sendBeacon('https://example.test/beacon', 'ok'), true);
		assert.equal(beaconUrl, 'https://example.test/beacon');

		await nav.clipboard.writeText('copied');
		assert.equal(await nav.clipboard.readText(), 'copied');

		assert.deepEqual(await storage.estimate(), { quota: 1024, usage: 256 });
		assert.equal(await storage.persisted(), false);
		assert.equal(await storage.persist(), true);
		assert.equal(await storage.persisted(), true);
	});

	test('VirtualScreen and VirtualScreenOrientation support dimensions and lock', async () => {
		const screen = new mod.VirtualScreen({ width: 1440, height: 900 });
		assert.equal(screen.width, 1440);
		assert.equal(screen.height, 900);
		assert.equal(screen.availWidth, 1440);
		assert.equal(screen.availHeight, 860);
		assert.equal(screen.colorDepth, 24);
		assert.equal(screen.pixelDepth, 24);
		assert.equal(screen.orientation.type, 'landscape-primary');

		let changed = false;
		screen.orientation.onchange = () => {
			changed = true;
		};
		await screen.orientation.lock('portrait-primary');
		assert.equal(screen.orientation.type, 'portrait-primary');
		assert.equal(screen.orientation.angle, 90);
		assert.equal(changed, true);
	});

	test('VirtualHistory tracks stack, clones state, and blocks cross-origin URLs', () => {
		const popped = [];
		const hist = new mod.VirtualHistory({
			url: 'https://example.test/home',
			onPopState: (state, url) => popped.push({ state, url }),
		});
		assert.equal(hist.length, 1);
		assert.equal(hist.scrollRestoration, 'auto');
		hist.scrollRestoration = 'manual';
		assert.equal(hist.scrollRestoration, 'manual');
		hist.scrollRestoration = 'invalid';
		assert.equal(hist.scrollRestoration, 'manual');

		const mutable = { page: 1 };
		hist.pushState(mutable, '', '/step1');
		mutable.page = 999;
		assert.deepEqual(hist.state, { page: 1 });
		assert.equal(hist.length, 2);

		hist.pushState({ page: 2 }, '', '/step2');
		assert.equal(hist.length, 3);
		hist.back();
		assert.deepEqual(hist.state, { page: 1 });
		assert.equal(popped.length, 1);
		assert.equal(popped[0].url, 'https://example.test/step1');

		hist.replaceState({ page: '1b' }, '', '/step1b');
		assert.deepEqual(hist.state, { page: '1b' });

		hist.forward();
		assert.deepEqual(hist.state, { page: 2 });

		hist.go(-2);
		assert.equal(hist.state, null);

		assert.throws(
			() => hist.pushState({}, '', 'https://evil.test/steal'),
			(err) => err.name === 'SecurityError',
		);
	});
});

describe('VirtualConsole, VirtualPerformance, virtualReportError', () => {
	test('VirtualConsole implements all 19 MDN methods with structured sink', () => {
		let tick = 1000;
		const entries = [];
		const con = new mod.VirtualConsole({
			now: () => tick,
			onEntry: (e) => entries.push(e),
		});

		con.log('a');
		con.info('b');
		con.warn('c');
		con.error('d');
		con.debug('e');
		con.trace('f');
		con.dir({ x: 1 });
		con.dirxml('<div/>');
		con.table([{ a: 1 }]);
		con.group('g1');
		con.groupCollapsed('g2');
		con.log('inside');
		con.groupEnd();
		con.groupEnd();
		con.time('t1');
		tick += 25;
		con.timeLog('t1', 'mid');
		tick += 15;
		con.timeEnd('t1');
		con.count('c1');
		con.count('c1');
		con.countReset('c1');
		con.assert(true, 'should not log');
		con.assert(false, 'boom');
		con.clear();

		const methods = new Set(entries.map((e) => e.method));
		for (const expected of [
			'log',
			'info',
			'warn',
			'error',
			'debug',
			'trace',
			'dir',
			'dirxml',
			'table',
			'group',
			'groupCollapsed',
			'groupEnd',
			'time',
			'timeLog',
			'timeEnd',
			'count',
			'countReset',
			'assert',
			'clear',
		]) {
			assert.equal(methods.has(expected), true, `missing console.${expected}`);
		}

		const inside = entries.find(
			(e) => e.method === 'log' && e.args[0] === 'inside',
		);
		assert.equal(inside.groupDepth, 2);

		const timeEnd = entries.find((e) => e.method === 'timeEnd');
		assert.equal(timeEnd.durationMs, 40);

		const asserts = entries.filter((e) => e.method === 'assert');
		assert.equal(asserts.length, 1);
		assert.equal(asserts[0].args[0], 'Assertion failed: boom');
	});

	test('VirtualPerformance supports marks, measures, queries, clearing, and toJSON', () => {
		let t = 10;
		const perf = new mod.VirtualPerformance({
			timeOrigin: 1700000000000,
			now: () => t,
		});
		assert.equal(perf.timeOrigin, 1700000000000);
		assert.equal(perf.now(), 10);

		const m1 = perf.mark('start', { detail: { step: 1 } });
		assert.equal(m1.startTime, 10);
		assert.deepEqual(m1.detail, { step: 1 });

		t = 55;
		perf.mark('end');
		const meas = perf.measure('total', 'start', 'end');
		assert.equal(meas.startTime, 10);
		assert.equal(meas.duration, 45);
		assert.equal(meas.entryType, 'measure');

		const measOpts = perf.measure('custom', {
			start: 'start',
			duration: 20,
			detail: 'ok',
		});
		assert.equal(measOpts.duration, 20);
		assert.equal(measOpts.detail, 'ok');

		assert.equal(perf.getEntries().length, 4);
		assert.equal(perf.getEntriesByType('mark').length, 2);
		assert.equal(perf.getEntriesByName('total', 'measure').length, 1);

		assert.throws(
			() => perf.measure('bad', 'missing-mark'),
			(err) => err.name === 'SyntaxError',
		);

		perf.clearMarks('start');
		assert.equal(perf.getEntriesByType('mark').length, 1);
		perf.clearMarks();
		assert.equal(perf.getEntriesByType('mark').length, 0);
		perf.clearMeasures();
		assert.equal(perf.getEntriesByType('measure').length, 0);
		assert.deepEqual(perf.toJSON(), { timeOrigin: 1700000000000 });
	});

	test('virtualReportError dispatches to sink without leaking to host', () => {
		const reported = [];
		const report = mod.createVirtualReportError((err) => reported.push(err));
		const boom = new Error('virtual failure');
		report(boom);
		assert.equal(reported.length, 1);
		assert.equal(reported[0], boom);
		mod.virtualReportError(boom);
	});

	test('VirtualFile, VirtualRequest, and VirtualResponse.json accept null init dicts', async () => {
		const file = new mod.VirtualFile(['x'], 'a.txt', null);
		assert.equal(file.name, 'a.txt');
		assert.equal(
			new mod.VirtualFile(['x'], 'a.txt', { lastModified: Number.NaN })
				.lastModified,
			0,
		);
		assert.equal(
			new mod.VirtualFile(['x'], 'a.txt', { lastModified: 1234.9 })
				.lastModified,
			1234,
		);
		const req = new mod.VirtualRequest('https://example.test/', null);
		assert.equal(req.method, 'GET');
		const res = mod.VirtualResponse.json({ ok: true }, null);
		assert.equal(res.status, 200);

		let endingsCoercions = 0;
		const badEndings = {
			toString() {
				endingsCoercions++;
				return 'bogus';
			},
		};
		assert.throws(
			() => new mod.VirtualBlob(['x'], { endings: badEndings }),
			TypeError,
		);
		assert.equal(endingsCoercions, 1);

		let statusCoercions = 0;
		const badStatus = {
			valueOf() {
				statusCoercions++;
				return 999;
			},
		};
		assert.throws(
			() => new mod.VirtualResponse('x', { status: badStatus }),
			RangeError,
		);
		assert.equal(statusCoercions, 1);

		const coercedReq = new mod.VirtualRequest('https://example.test/', {
			integrity: 123,
			isHistoryNavigation: 1,
			keepalive: 0,
			referrer: 456,
		});
		assert.equal(coercedReq.integrity, '123');
		assert.equal(coercedReq.isHistoryNavigation, true);
		assert.equal(coercedReq.keepalive, false);
		assert.equal(coercedReq.referrer, '456');

		let typeReads = 0;
		const coercedRes = new mod.VirtualResponse('ok', {
			get type() {
				typeReads += 1;
				return 'basic';
			},
			url: 789,
			statusText: 200,
		});
		assert.equal(typeReads, 1);
		assert.equal(coercedRes.type, 'basic');
		assert.equal(coercedRes.url, '789');
		assert.equal(coercedRes.statusText, '200');

		let lastModReads = 0;
		let relPathReads = 0;
		const singleReadFile = new mod.VirtualFile(['x'], 'b.txt', {
			get lastModified() {
				lastModReads += 1;
				return '555.9';
			},
			get webkitRelativePath() {
				relPathReads += 1;
				return 123;
			},
		});
		assert.equal(lastModReads, 1);
		assert.equal(relPathReads, 1);
		assert.equal(singleReadFile.lastModified, 555);
		assert.equal(singleReadFile.webkitRelativePath, '123');

		const xhr = new mod.VirtualXMLHttpRequest(null);
		assert.equal(xhr.readyState, 0);
		xhr.responseType = {
			toString() {
				return 'json';
			},
		};
		assert.equal(xhr.responseType, 'json');

		const storage = new mod.VirtualStorageManager(null);
		assert.equal(await storage.persisted(), false);
		const mark = new mod.VirtualPerformanceMark('m', null);
		assert.equal(mark.detail, null);
		const perf = new mod.VirtualPerformance(null);
		assert.ok(Number.isFinite(perf.timeOrigin));

		const BoundXHR = mod.createVirtualXMLHttpRequestClass(null);
		assert.equal(new BoundXHR(null).readyState, 0);
		assert.equal(new mod.VirtualNavigator(null).cookieEnabled, true);
		assert.equal(new mod.VirtualScreen(null).width, 1920);
		assert.doesNotThrow(() => new mod.VirtualConsole(null).log('ok'));
	});
});
