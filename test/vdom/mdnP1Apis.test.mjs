import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const cssomBundle = `${outDir}mdn-p1-cssom-observers.mjs`;
const streamsBundle = `${outDir}mdn-p1-streams-crypto.mjs`;
const vdomBundle = `${outDir}mdn-p1-vdom-helper.mjs`;

await Promise.all([
	esbuild.build({
		entryPoints: [`${root}src/vdom/mdnCssomObservers.ts`],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: cssomBundle,
		logLevel: 'silent',
	}),
	esbuild.build({
		entryPoints: [`${root}src/realm/mdnStreamsCrypto.ts`],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: streamsBundle,
		logLevel: 'silent',
	}),
	esbuild.build({
		entryPoints: [`${root}src/vdom/VirtualDOM.ts`],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: vdomBundle,
		logLevel: 'silent',
	}),
]);

const cssom = await import(pathToFileURL(cssomBundle).href);
const streamsCrypto = await import(pathToFileURL(streamsBundle).href);
const vdom = await import(pathToFileURL(vdomBundle).href);

const {
	VirtualCSS,
	VirtualCSSMediaRule,
	VirtualCSSRule,
	VirtualCSSStyleDeclaration,
	VirtualCSSStyleRule,
	VirtualCSSStyleSheet,
	VirtualFontFace,
	VirtualFontFaceSet,
	VirtualIntersectionObserver,
	VirtualMediaQueryList,
	VirtualPerformanceObserver,
	VirtualResizeObserver,
	createVirtualPerformanceEntry,
} = cssom;

const {
	VirtualBroadcastChannel,
	VirtualBroadcastChannelHub,
	VirtualByteLengthQueuingStrategy,
	VirtualCountQueuingStrategy,
	VirtualCrypto,
	VirtualCryptoKey,
	VirtualMessageChannel,
	VirtualReadableStream,
	VirtualTransformStream,
	VirtualWritableStream,
	createBroadcastChannelConstructor,
} = streamsCrypto;

const { VirtualDocument } = vdom;

function flushMicrotasks() {
	return new Promise((resolve) => setTimeout(resolve, 10));
}

describe('P1 CSSOM APIs', () => {
	test('VirtualCSSStyleDeclaration supports methods, priority, cssText, and camelCase/kebab-case proxy', () => {
		const style = new VirtualCSSStyleDeclaration();
		style.backgroundColor = 'rgb(10, 20, 30)';
		style.setProperty('font-size', '16px', 'important');
		style.setProperty('--theme-accent', '#ff00aa');
		style.cssFloat = 'left';

		assert.equal(style.length, 4);
		assert.equal(style.getPropertyValue('background-color'), 'rgb(10, 20, 30)');
		assert.equal(style.backgroundColor, 'rgb(10, 20, 30)');
		assert.equal(style['background-color'], 'rgb(10, 20, 30)');
		assert.equal(style.getPropertyPriority('font-size'), 'important');
		assert.equal(style.getPropertyPriority('background-color'), '');
		assert.equal(style.getPropertyValue('--theme-accent'), '#ff00aa');
		assert.equal(style.float, 'left');
		assert.equal(style.item(0), 'background-color');
		assert.equal(style[1], 'font-size');
		assert.equal(style.item(99), '');

		assert.ok(style.cssText.includes('font-size: 16px !important;'));
		assert.equal(style.removeProperty('font-size'), '16px');
		assert.equal(style.length, 3);

		style.cssText = 'color: red; margin-top: 8px !important;';
		assert.equal(style.length, 2);
		assert.equal(style.color, 'red');
		assert.equal(style.marginTop, '8px');
		assert.equal(style.getPropertyPriority('margin-top'), 'important');
	});

	test('VirtualCSSStyleSheet, VirtualCSSStyleRule, and VirtualCSSMediaRule manage rules', async () => {
		const sheet = new VirtualCSSStyleSheet({
			title: 'theme',
			media: 'screen',
			href: 'https://example.test/app.css',
		});

		assert.equal(sheet.disabled, false);
		assert.equal(sheet.title, 'theme');
		assert.equal(sheet.media.mediaText, 'screen');
		assert.equal(sheet.href, 'https://example.test/app.css');
		assert.equal(sheet.ownerRule, null);

		const idx0 = sheet.insertRule('.card { color: blue; padding: 10px; }', 0);
		assert.equal(idx0, 0);
		assert.equal(sheet.cssRules.length, 1);

		const styleRule = sheet.cssRules[0];
		assert.ok(styleRule instanceof VirtualCSSStyleRule);
		assert.equal(styleRule.type, VirtualCSSRule.STYLE_RULE);
		assert.equal(styleRule.selectorText, '.card');
		assert.equal(styleRule.style.color, 'blue');
		assert.equal(styleRule.style.parentRule, styleRule);
		assert.equal(styleRule.parentStyleSheet, sheet);

		sheet.insertRule(
			'@media (min-width: 768px) { .card { padding: 20px; } }',
			1,
		);
		const mediaRule = sheet.cssRules[1];
		assert.ok(mediaRule instanceof VirtualCSSMediaRule);
		assert.equal(mediaRule.type, VirtualCSSRule.MEDIA_RULE);
		assert.equal(mediaRule.conditionText, '(min-width: 768px)');
		assert.equal(mediaRule.cssRules.length, 1);
		assert.equal(mediaRule.cssRules[0].parentRule, mediaRule);

		mediaRule.insertRule('.grid { display: grid; }', 1);
		assert.equal(mediaRule.cssRules.length, 2);
		mediaRule.deleteRule(0);
		assert.equal(mediaRule.cssRules.length, 1);

		assert.throws(
			() => sheet.insertRule('.x {}', 99),
			(err) => err instanceof DOMException && err.name === 'IndexSizeError',
		);
		assert.throws(
			() => sheet.deleteRule(99),
			(err) => err instanceof DOMException && err.name === 'IndexSizeError',
		);

		sheet.replaceSync('body { margin: 0; }');
		assert.equal(sheet.cssRules.length, 1);
		assert.equal(sheet.cssRules[0].selectorText, 'body');

		const resolved = await sheet.replace('h1 { font-weight: 700; }');
		assert.equal(resolved, sheet);
		assert.equal(sheet.cssRules.length, 1);
		assert.equal(sheet.cssRules[0].style.fontWeight, '700');
	});

	test('VirtualCSS.escape and VirtualCSS.supports follow CSSOM rules', () => {
		assert.equal(VirtualCSS.escape('foo.bar#baz'), 'foo\\.bar\\#baz');
		assert.equal(VirtualCSS.escape('123abc'), '\\31 23abc');
		assert.equal(VirtualCSS.escape('-1foo'), '-\\31 foo');
		assert.equal(VirtualCSS.escape('-'), '\\-');
		assert.equal(VirtualCSS.escape('a\u0000b'), 'a\uFFFDb');

		assert.equal(VirtualCSS.supports('display', 'grid'), true);
		assert.equal(VirtualCSS.supports('display', 'not-a-real-display'), false);
		assert.equal(VirtualCSS.supports('--custom-var', '10px'), true);
		assert.equal(VirtualCSS.supports('not-a-prop', '10px'), false);
		assert.equal(VirtualCSS.supports('(display: flex) and (color: red)'), true);
		assert.equal(
			VirtualCSS.supports('(display: nope) or (display: grid)'),
			true,
		);
		assert.equal(VirtualCSS.supports('not (display: nope)'), true);
		assert.equal(VirtualCSS.supports('selector(:has(a))'), true);
	});

	test('VirtualMediaQueryList evaluates viewports and fires change listeners', () => {
		const mql = new VirtualMediaQueryList(
			'screen and (min-width: 800px) and (prefers-color-scheme: dark)',
			{ width: 640, height: 480, colorScheme: 'light', mediaType: 'screen' },
		);
		assert.equal(mql.matches, false);

		const events = [];
		const onChange = (ev) => events.push(['onchange', ev.matches, ev.media]);
		const onListener = (ev) => events.push(['listener', ev.matches]);
		const onLegacy = (ev) => events.push(['legacy', ev.matches]);

		mql.onchange = onChange;
		mql.addEventListener('change', onListener);
		mql.addListener(onLegacy);

		// Still false -> should not fire
		assert.equal(mql.evaluate({ width: 700, colorScheme: 'dark' }), false);
		assert.equal(events.length, 0);

		// Becomes true -> fires all three
		assert.equal(mql.evaluate({ width: 1024, colorScheme: 'dark' }), true);
		assert.equal(mql.matches, true);
		assert.equal(events.length, 3);
		assert.deepEqual(events[0], ['onchange', true, mql.media]);

		// Remove legacy listener and flip back to false
		mql.removeListener(onLegacy);
		mql.removeEventListener('change', onListener);
		assert.equal(mql.evaluate({ width: 1024, colorScheme: 'light' }), false);
		assert.equal(events.length, 4);
		assert.deepEqual(events[3], ['onchange', false, mql.media]);

		// Range syntax check
		const rangeMql = new VirtualMediaQueryList('(width >= 600px)', {
			width: 599,
		});
		assert.equal(rangeMql.matches, false);
		assert.equal(rangeMql.evaluate({ width: 600 }), true);
	});

	test('VirtualFontFace and VirtualFontFaceSet track loading and check()', async () => {
		const inter = new VirtualFontFace('Inter', 'url(/fonts/inter.woff2)', {
			weight: '600',
			style: 'normal',
			display: 'swap',
		});
		const broken = new VirtualFontFace('BrokenFont', '');

		assert.equal(inter.status, 'unloaded');
		assert.equal(inter.weight, '600');
		assert.equal(inter.display, 'swap');

		const set = new VirtualFontFaceSet();
		set.add(inter);
		assert.equal(set.size, 1);
		assert.equal(set.has(inter), true);
		assert.equal(set.check('16px Inter'), false);
		assert.equal(set.check('16px sans-serif'), true);

		const lifecycle = [];
		set.addEventListener('loading', () => lifecycle.push('loading'));
		set.addEventListener('loadingdone', () => lifecycle.push('loadingdone'));
		set.addEventListener('loadingerror', () => lifecycle.push('loadingerror'));

		const loaded = await set.load('16px "Inter"');
		assert.equal(loaded.length, 1);
		assert.equal(loaded[0], inter);
		assert.equal(inter.status, 'loaded');
		assert.equal(await inter.loaded, inter);
		assert.equal(set.check('16px Inter'), true);
		assert.equal(set.status, 'loaded');
		assert.equal(await set.ready, set);
		assert.deepEqual(lifecycle, ['loading', 'loadingdone']);

		set.add(broken);
		await set.load('14px BrokenFont');
		assert.equal(broken.status, 'error');
		assert.equal(lifecycle[lifecycle.length - 1], 'loadingerror');

		assert.equal(set.delete(broken), true);
		assert.equal(set.size, 1);
		set.clear();
		assert.equal(set.size, 0);
	});
});

describe('P1 Observer APIs', () => {
	test('VirtualIntersectionObserver computes ratios, rootMargin, thresholds, and takeRecords', () => {
		const doc = new VirtualDocument();
		const target = doc.createElement('div');
		const delivered = [];

		const io = new VirtualIntersectionObserver(
			(entries) => {
				delivered.push(...entries);
			},
			{
				rootMargin: '10px 0px',
				threshold: [0, 0.5, 1],
			},
		);

		assert.equal(io.root, null);
		assert.equal(io.rootMargin, '10px 0px 10px 0px');
		assert.deepEqual(io.thresholds, [0, 0.5, 1]);

		io.observe(target);
		const rootRect = {
			x: 0,
			y: 0,
			width: 200,
			height: 200,
			top: 0,
			left: 0,
			right: 200,
			bottom: 200,
		};

		// Fully outside (even with 10px vertical margin, root bottom is 210)
		io.notifyLayout(
			new Map([
				[
					target,
					{
						x: 0,
						y: 300,
						width: 100,
						height: 100,
						top: 300,
						left: 0,
						right: 100,
						bottom: 400,
					},
				],
			]),
			rootRect,
		);
		assert.equal(delivered.length, 1);
		assert.equal(delivered[0].isIntersecting, false);
		assert.equal(delivered[0].intersectionRatio, 0);

		// Half intersecting: top 160..210 inside expanded root (height 50 of 100 => 0.5)
		io.notifyLayout(
			new Map([
				[
					target,
					{
						x: 0,
						y: 160,
						width: 100,
						height: 100,
						top: 160,
						left: 0,
						right: 100,
						bottom: 260,
					},
				],
			]),
			rootRect,
		);
		assert.equal(delivered.length, 2);
		assert.equal(delivered[1].isIntersecting, true);
		assert.equal(delivered[1].intersectionRatio, 0.5);

		// Deferred layout + takeRecords
		io.notifyLayout(
			new Map([
				[
					target,
					{
						x: 0,
						y: 50,
						width: 100,
						height: 100,
						top: 50,
						left: 0,
						right: 100,
						bottom: 150,
					},
				],
			]),
			rootRect,
			{ defer: true },
		);
		const taken = io.takeRecords();
		assert.equal(taken.length, 1);
		assert.equal(taken[0].intersectionRatio, 1);
		assert.equal(io.takeRecords().length, 0);

		io.unobserve(target);
		io.disconnect();
	});

	test('VirtualResizeObserver delivers entries only when dimensions change', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('section');
		const received = [];

		const ro = new VirtualResizeObserver((entries) => {
			received.push(...entries);
		});
		ro.observe(el);

		ro.notifyResize(el, { width: 320, height: 180 }, 2);
		assert.equal(received.length, 1);
		assert.equal(received[0].target, el);
		assert.equal(received[0].contentRect.width, 320);
		assert.equal(received[0].contentBoxSize[0].inlineSize, 320);
		assert.equal(received[0].borderBoxSize[0].blockSize, 180);
		assert.equal(received[0].devicePixelContentBoxSize[0].inlineSize, 640);

		// Same dimensions -> no callback
		ro.notifyResize(el, { width: 320, height: 180 }, 2);
		assert.equal(received.length, 1);

		// New dimensions -> fires
		ro.notifyResize(el, { width: 400, height: 180 }, 2);
		assert.equal(received.length, 2);

		ro.disconnect();
		ro.notifyResize(el, { width: 500, height: 200 }, 2);
		assert.equal(received.length, 2);
	});

	test('VirtualPerformanceObserver filters entries and supports takeRecords', () => {
		assert.ok(VirtualPerformanceObserver.supportedEntryTypes.includes('mark'));
		assert.ok(
			VirtualPerformanceObserver.supportedEntryTypes.includes('measure'),
		);

		const lists = [];
		const po = new VirtualPerformanceObserver((list) => {
			lists.push(list);
		});

		assert.throws(() => po.observe({}), TypeError);
		assert.throws(
			() => po.observe({ type: 'mark', entryTypes: ['mark'] }),
			TypeError,
		);

		po.observe({ entryTypes: ['mark', 'measure'] });
		const e1 = createVirtualPerformanceEntry('boot', 'mark', 10, 0);
		const e2 = createVirtualPerformanceEntry('paint-1', 'paint', 15, 0);
		const e3 = createVirtualPerformanceEntry('boot-total', 'measure', 10, 25);

		po.notifyEntries([e1, e2, e3]);
		assert.equal(lists.length, 1);
		assert.equal(lists[0].getEntries().length, 2);
		assert.equal(lists[0].getEntriesByType('mark').length, 1);
		assert.equal(lists[0].getEntriesByName('boot-total', 'measure').length, 1);
		assert.equal(lists[0].getEntriesByType('paint').length, 0);

		po.notifyEntries([e1], { defer: true });
		const buffered = po.takeRecords();
		assert.equal(buffered.length, 1);
		assert.equal(buffered[0].name, 'boot');

		po.disconnect();
		po.notifyEntries([e1]);
		assert.equal(lists.length, 1);
	});
});

describe('P1 Streams APIs', () => {
	test('Queuing strategies compute highWaterMark and chunk sizes', () => {
		const byteStrat = new VirtualByteLengthQueuingStrategy({
			highWaterMark: 1024,
		});
		assert.equal(byteStrat.highWaterMark, 1024);
		assert.equal(byteStrat.size(new Uint8Array(64)), 64);

		const countStrat = new VirtualCountQueuingStrategy({ highWaterMark: 4 });
		assert.equal(countStrat.highWaterMark, 4);
		assert.equal(countStrat.size('anything'), 1);
	});

	test('VirtualReadableStream supports reader, lock, async iteration, and tee()', async () => {
		const stream = new VirtualReadableStream({
			start(controller) {
				controller.enqueue('a');
				controller.enqueue('b');
				controller.enqueue('c');
				controller.close();
			},
		});

		assert.equal(stream.locked, false);
		const reader = stream.getReader();
		assert.equal(stream.locked, true);
		assert.throws(() => stream.getReader(), TypeError);

		assert.deepEqual(await reader.read(), { value: 'a', done: false });
		reader.releaseLock();
		assert.equal(stream.locked, false);

		const rest = [];
		for await (const chunk of stream) {
			rest.push(chunk);
		}
		assert.deepEqual(rest, ['b', 'c']);

		// tee() test
		const source = VirtualReadableStream.from([1, 2, 3, 4]);
		const [b1, b2] = source.tee();
		assert.equal(source.locked, true);

		const out1 = [];
		const out2 = [];
		await Promise.all([
			(async () => {
				for await (const v of b1) out1.push(v);
			})(),
			(async () => {
				for await (const v of b2) out2.push(v);
			})(),
		]);
		assert.deepEqual(out1, [1, 2, 3, 4]);
		assert.deepEqual(out2, [1, 2, 3, 4]);
	});

	test('VirtualWritableStream and VirtualTransformStream support pipeThrough and pipeTo', async () => {
		const received = [];
		let closed = false;

		const writable = new VirtualWritableStream(
			{
				write(chunk) {
					received.push(chunk);
				},
				close() {
					closed = true;
				},
			},
			new VirtualCountQueuingStrategy({ highWaterMark: 2 }),
		);

		const upper = new VirtualTransformStream({
			transform(chunk, controller) {
				controller.enqueue(String(chunk).toUpperCase());
			},
			flush(controller) {
				controller.enqueue('END');
			},
		});

		const readable = VirtualReadableStream.from(['hello', 'world']);
		await readable.pipeThrough(upper).pipeTo(writable);

		assert.deepEqual(received, ['HELLO', 'WORLD', 'END']);
		assert.equal(closed, true);
		assert.equal(readable.locked, false);
		assert.equal(writable.locked, false);
	});

	test('VirtualWritableStream writer tracks desiredSize, ready, write, close, and abort', async () => {
		const chunks = [];
		const ws = new VirtualWritableStream(
			{
				write(chunk) {
					chunks.push(chunk);
				},
			},
			new VirtualCountQueuingStrategy({ highWaterMark: 2 }),
		);
		const writer = ws.getWriter();
		assert.equal(writer.desiredSize, 2);
		await writer.ready;
		await writer.write('x');
		await writer.write('y');
		await writer.close();
		await writer.closed;
		assert.deepEqual(chunks, ['x', 'y']);

		let abortedReason = null;
		const abortable = new VirtualWritableStream({
			abort(reason) {
				abortedReason = reason;
			},
		});
		await abortable.abort('stop-now');
		assert.equal(abortedReason, 'stop-now');

		const nullReadable = new VirtualReadableStream({}, null);
		const nullWritable = new VirtualWritableStream({}, null);
		const nullIter = nullReadable.values(null);
		assert.equal(typeof nullIter.next, 'function');
		await VirtualReadableStream.from(['ok']).pipeTo(nullWritable, null);
	});
});

describe('P1 WebCrypto APIs', () => {
	test('VirtualCrypto.getRandomValues and randomUUID work with validation', () => {
		const vc = new VirtualCrypto();
		const bytes = new Uint8Array(32);
		const ret = vc.getRandomValues(bytes);
		assert.equal(ret, bytes);
		assert.ok(bytes.some((b) => b !== 0));

		assert.throws(
			() => vc.getRandomValues(new Float32Array(4)),
			(err) => err instanceof TypeError && err.name === 'TypeMismatchError',
		);
		assert.throws(
			() => vc.getRandomValues(new Uint8Array(65537)),
			(err) => err instanceof RangeError && err.name === 'QuotaExceededError',
		);

		const uuid = vc.randomUUID();
		assert.match(
			uuid,
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	});

	test('VirtualSubtleCrypto digest, AES-GCM encrypt/decrypt, HMAC sign/verify, import/export, PBKDF2 derive', async () => {
		const vc = new VirtualCrypto();
		const enc = new TextEncoder();
		const dec = new TextDecoder();

		// SHA-256 of "abc"
		const digestBuf = await vc.subtle.digest('SHA-256', enc.encode('abc'));
		assert.ok(digestBuf instanceof ArrayBuffer);
		const digestHex = Array.from(new Uint8Array(digestBuf), (b) =>
			b.toString(16).padStart(2, '0'),
		).join('');
		assert.equal(
			digestHex,
			'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
		);

		// AES-GCM generateKey, exportKey, importKey, encrypt, decrypt
		const aesKey = await vc.subtle.generateKey(
			{ name: 'AES-GCM', length: 256 },
			true,
			['encrypt', 'decrypt'],
		);
		assert.ok(aesKey instanceof VirtualCryptoKey);
		assert.equal(aesKey.type, 'secret');
		assert.equal(aesKey.extractable, true);
		if (typeof globalThis.CryptoKey === 'function') {
			assert.equal(aesKey instanceof globalThis.CryptoKey, false);
		}
		assert.equal(Object.getOwnPropertySymbols(aesKey).length, 0);

		const rawKey = await vc.subtle.exportKey('raw', aesKey);
		assert.ok(rawKey instanceof ArrayBuffer);
		assert.equal(rawKey.byteLength, 32);

		const jwkKey = await vc.subtle.exportKey('jwk', aesKey);
		assert.equal(jwkKey.kty, 'oct');

		const importedAes = await vc.subtle.importKey(
			'raw',
			rawKey,
			{ name: 'AES-GCM' },
			false,
			['encrypt', 'decrypt'],
		);

		const iv = vc.getRandomValues(new Uint8Array(12));
		const ciphertext = await vc.subtle.encrypt(
			{ name: 'AES-GCM', iv },
			aesKey,
			enc.encode('secret message'),
		);
		const plaintext = await vc.subtle.decrypt(
			{ name: 'AES-GCM', iv },
			importedAes,
			ciphertext,
		);
		assert.equal(dec.decode(plaintext), 'secret message');

		// HMAC sign & verify
		const hmacKey = await vc.subtle.generateKey(
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign', 'verify'],
		);
		const payload = enc.encode('verify-me');
		const sig = await vc.subtle.sign('HMAC', hmacKey, payload);
		assert.equal(await vc.subtle.verify('HMAC', hmacKey, sig, payload), true);
		assert.equal(
			await vc.subtle.verify('HMAC', hmacKey, sig, enc.encode('tampered')),
			false,
		);

		// PBKDF2 deriveBits & deriveKey
		const baseKey = await vc.subtle.importKey(
			'raw',
			enc.encode('password123'),
			'PBKDF2',
			false,
			['deriveBits', 'deriveKey'],
		);
		const salt = vc.getRandomValues(new Uint8Array(16));
		const bits = await vc.subtle.deriveBits(
			{ name: 'PBKDF2', salt, iterations: 1000, hash: 'SHA-256' },
			baseKey,
			256,
		);
		assert.equal(bits.byteLength, 32);

		const derivedKey = await vc.subtle.deriveKey(
			{ name: 'PBKDF2', salt, iterations: 1000, hash: 'SHA-256' },
			baseKey,
			{ name: 'AES-GCM', length: 256 },
			true,
			['encrypt', 'decrypt'],
		);
		assert.ok(derivedKey instanceof VirtualCryptoKey);
		assert.equal(derivedKey.type, 'secret');

		// Reject raw host CryptoKey to preserve isolation
		const hostKey = await globalThis.crypto.subtle.generateKey(
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign'],
		);
		await assert.rejects(
			() => vc.subtle.sign('HMAC', hostKey, payload),
			TypeError,
		);
	});
});

describe('P1 MessageChannel & BroadcastChannel APIs', () => {
	test('VirtualMessageChannel delivers cloned messages and respects start()/close()', async () => {
		const channel = new VirtualMessageChannel();
		const p1Received = [];
		const p2Received = [];

		// Messages queued before start() are flushed once start() is called
		const outgoing = { nested: { count: 1 } };
		channel.port1.postMessage(outgoing);
		outgoing.nested.count = 999; // Mutate sender object

		channel.port2.addEventListener('message', (ev) => {
			p2Received.push(ev.data);
		});
		await flushMicrotasks();
		assert.equal(p2Received.length, 0);

		channel.port2.start();
		await flushMicrotasks();
		assert.deepEqual(p2Received, [{ nested: { count: 1 } }]);

		// Assigning onmessage implicitly starts port1
		channel.port1.onmessage = (ev) => p1Received.push(ev.data);
		channel.port2.postMessage('reply-from-port2');
		await flushMicrotasks();
		assert.deepEqual(p1Received, ['reply-from-port2']);

		// Closing stops further delivery
		channel.port2.close();
		channel.port1.postMessage('after-close');
		await flushMicrotasks();
		assert.equal(p2Received.length, 1);
	});

	test('VirtualBroadcastChannel partitions strictly by origin and excludes sender', async () => {
		const hub = new VirtualBroadcastChannelHub();
		const OriginA = createBroadcastChannelConstructor('https://a.example', hub);
		const OriginB = createBroadcastChannelConstructor('https://b.example', hub);

		const a1 = new OriginA('sync');
		const a2 = new OriginA('sync');
		const aOther = new OriginA('other');
		const b1 = new OriginB('sync');
		const directA = new VirtualBroadcastChannel('sync', {
			origin: 'https://a.example',
			hub,
		});

		const received = { a1: [], a2: [], aOther: [], b1: [], directA: [] };
		a1.onmessage = (ev) => received.a1.push(ev.data);
		a2.onmessage = (ev) => received.a2.push(ev.data);
		aOther.onmessage = (ev) => received.aOther.push(ev.data);
		b1.onmessage = (ev) => received.b1.push(ev.data);
		directA.addEventListener('message', (ev) =>
			received.directA.push([ev.origin, ev.data]),
		);

		const msg = { step: 1 };
		a1.postMessage(msg);
		msg.step = 2; // Verify structured clone isolation

		await flushMicrotasks();

		// Sender does not receive its own message
		assert.deepEqual(received.a1, []);
		// Same-origin same-name peers receive cloned payload
		assert.deepEqual(received.a2, [{ step: 1 }]);
		assert.deepEqual(received.directA, [['https://a.example', { step: 1 }]]);
		// Different channel name does not receive
		assert.deepEqual(received.aOther, []);
		// Different origin with identical channel name does NOT receive
		assert.deepEqual(received.b1, []);

		// Closing removes channel and forbids postMessage
		a2.close();
		assert.throws(() => a2.postMessage('nope'), { name: 'InvalidStateError' });
		assert.equal(hub.getChannelCount('https://a.example', 'sync'), 2);

		a1.postMessage({ step: 3 });
		await flushMicrotasks();
		assert.equal(received.a2.length, 1);
		assert.equal(received.directA.length, 2);

		a1.close();
		aOther.close();
		b1.close();
		directA.close();
		assert.equal(hub.getChannelCount('https://a.example'), 0);
		assert.equal(hub.getChannelCount('https://b.example'), 0);
	});
});
