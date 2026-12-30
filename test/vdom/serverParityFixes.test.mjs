import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-server-parity-'));
	const out = join(dir, 'bundle.mjs');
	const cwd = process.cwd();
	await build({
		stdin: {
			contents: `
export { mayKeep, freshnessLifetime, isPartCacheable, HttpCache } from ${JSON.stringify(join(cwd, 'src/server/cache.ts'))};
export { preflightAllows, preflightCached, exposedHeaders } from ${JSON.stringify(join(cwd, 'src/server/cors.ts'))};
export { parseSrcset } from ${JSON.stringify(join(cwd, 'src/srcset.ts'))};
export { parseCookie, cookieMatches, domainMatches, pathMatches, isSecureURL } from ${JSON.stringify(join(cwd, 'src/server/Cookies.ts'))};
export { rewriteCSSValueURLs } from ${JSON.stringify(join(cwd, 'src/cssURLs.ts'))};
export { default as StompURL } from ${JSON.stringify(join(cwd, 'src/StompURL.ts'))};
export { Base64Codec } from ${JSON.stringify(join(cwd, 'src/Codecs.ts'))};
export { sourceMatches } from ${JSON.stringify(join(cwd, 'src/cspSources.ts'))};
export { VirtualDocument } from ${JSON.stringify(join(cwd, 'src/vdom/VirtualDOM.ts'))};
export { VirtualNamedNodeMap, VirtualAttr, VirtualRange, VirtualDOMParser, VirtualAbortSignal } from ${JSON.stringify(join(cwd, 'src/vdom/mdnDomCore.ts'))};
export { VirtualHTMLInputElement, VirtualHTMLMediaElement, VirtualHTMLDialogElement, VirtualHTMLDetailsElement, VirtualHTMLSelectElement, VirtualHTMLOptionElement, VirtualHTMLTextAreaElement } from ${JSON.stringify(join(cwd, 'src/vdom/mdnHtmlElements.ts'))};
export { VirtualMediaSource, VirtualSourceBuffer } from ${JSON.stringify(join(cwd, 'src/vdom/WorkerGraphicsMediaApis.ts'))};
export { VirtualCanvasGradient, VirtualPath2D } from ${JSON.stringify(join(cwd, 'src/vdom/mdnCanvasGraphics.ts'))};
export { VirtualSVGLength, VirtualSVGAngle } from ${JSON.stringify(join(cwd, 'src/vdom/mdnWebGlSvg.ts'))};
export { VirtualCSSStyleDeclaration, VirtualIntersectionObserver } from ${JSON.stringify(join(cwd, 'src/vdom/mdnCssomObservers.ts'))};
export { VirtualUIEvent, VirtualMouseEvent, VirtualKeyboardEvent, VirtualErrorEvent, VirtualCloseEvent } from ${JSON.stringify(join(cwd, 'src/vdom/mdnEvents.ts'))};
export { VirtualTextDecoder, VirtualBlob, VirtualResponse, VirtualPerformance, VirtualHistory, virtualAtob } from ${JSON.stringify(join(cwd, 'src/realm/mdnWebPlatform.ts'))};
export { VirtualSelection, VirtualNotification, VirtualGeolocation, VirtualWakeLock, VirtualDataTransfer } from ${JSON.stringify(join(cwd, 'src/realm/mdnWave3Platform.ts'))};
export { VirtualTransformStream, VirtualByteLengthQueuingStrategy, VirtualReadableStream, VirtualWritableStream } from ${JSON.stringify(join(cwd, 'src/realm/mdnStreamsCrypto.ts'))};
export { VirtualAudioParam, VirtualRTCSessionDescription, VirtualAudioBuffer, VirtualAnalyserNode, VirtualOfflineAudioContext, VirtualStereoPannerNode, VirtualPannerNode, VirtualBiquadFilterNode, VirtualAudioBufferSourceNode, VirtualRTCPeerConnection } from ${JSON.stringify(join(cwd, 'src/realm/mdnWebAudioRtc.ts'))};
`,
			resolveDir: cwd,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

test('mayKeep rejects Vary list containing * member', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const base = {
			method: 'GET',
			requestHeaders: new Headers(),
			status: 200,
		};
		assert.equal(
			mod.mayKeep({
				...base,
				responseHeaders: new Headers({
					'cache-control': 'max-age=60',
					vary: '*',
				}),
			}),
			false,
		);
		assert.equal(
			mod.mayKeep({
				...base,
				responseHeaders: new Headers({
					'cache-control': 'max-age=60',
					vary: 'Accept-Encoding, *',
				}),
			}),
			false,
		);
		assert.equal(
			mod.mayKeep({
				...base,
				responseHeaders: new Headers({
					'cache-control': 'max-age=60',
					vary: '*, Accept-Language',
				}),
			}),
			false,
		);
		assert.equal(
			mod.mayKeep({
				...base,
				responseHeaders: new Headers({
					'cache-control': 'max-age=60',
					vary: 'Accept-Encoding',
				}),
			}),
			true,
		);
	} finally {
		cleanup();
	}
});

test('freshnessLifetime respects epoch Date header instead of falling back to at', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const headers = new Headers({
			date: 'Thu, 01 Jan 1970 00:00:00 GMT',
			expires: 'Thu, 01 Jan 1970 00:01:00 GMT',
		});
		const life = mod.freshnessLifetime(headers, 200, Date.now());
		assert.equal(life, 60);
	} finally {
		cleanup();
	}
});

test('preflightAllows falls back to default max-age on non-digit Access-Control-Max-Age', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const origin = 'https://app.example';
		const makeHeaders = (maxAge) =>
			new Headers({
				'access-control-allow-origin': origin,
				'access-control-allow-methods': 'DELETE',
				'access-control-max-age': maxAge,
			});

		for (const bad of ['-1', '0x10', '1.5', '1e2']) {
			const url = `https://api.example/bad-${bad}`;
			const allowed = mod.preflightAllows(
				{ status: 204, headers: makeHeaders(bad) },
				origin,
				url,
				false,
				'DELETE',
				[],
			);
			assert.equal(allowed, true);
			assert.equal(
				mod.preflightCached(origin, url, false, 'DELETE', []),
				true,
				`expected ${bad} to fall back to default max-age (5s) and be cached`,
			);
		}

		const zeroUrl = 'https://api.example/zero';
		assert.equal(
			mod.preflightAllows(
				{ status: 204, headers: makeHeaders('0') },
				origin,
				zeroUrl,
				false,
				'DELETE',
				[],
			),
			true,
		);
		assert.equal(
			mod.preflightCached(origin, zeroUrl, false, 'DELETE', []),
			false,
			'expected valid max-age 0 not to cache preflight',
		);
	} finally {
		cleanup();
	}
});

test('isPartCacheable matches Vary * as a member token instead of substring', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const base = {
			method: 'GET',
			requestHeaders: new Headers(),
			status: 206,
		};
		const makeHeaders = (vary) =>
			new Headers({
				'content-range': 'bytes 0-9/100',
				etag: '"abc"',
				vary,
			});
		assert.equal(
			mod.isPartCacheable({ ...base, responseHeaders: makeHeaders('*') }),
			false,
		);
		assert.equal(
			mod.isPartCacheable({
				...base,
				responseHeaders: makeHeaders('Accept-Encoding, *'),
			}),
			false,
		);
		assert.equal(
			mod.isPartCacheable({
				...base,
				responseHeaders: makeHeaders('X-Custom*'),
			}),
			true,
		);
	} finally {
		cleanup();
	}
});

test('HttpCache.varyKey is case-insensitive and order-independent', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const req = new Headers({
			'Accept-Encoding': 'gzip',
			Origin: 'https://a.example',
		});
		assert.equal(
			mod.HttpCache.varyKey('Accept-Encoding, Origin', req),
			mod.HttpCache.varyKey('origin, accept-encoding', req),
		);
	} finally {
		cleanup();
	}
});

test('exposedHeaders handles wildcard and credentials rules', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const headers = new Headers({
			'access-control-expose-headers': '*, X-Custom',
			'x-custom': 'yes',
			'x-other': 'secret',
			'set-cookie': 'a=1',
			'content-type': 'text/plain',
		});
		const anon = mod.exposedHeaders(headers, false);
		assert.equal(anon.get('x-custom'), 'yes');
		assert.equal(anon.get('x-other'), 'secret');
		assert.equal(anon.get('set-cookie'), null);

		const cred = mod.exposedHeaders(headers, true);
		assert.equal(cred.get('x-custom'), 'yes');
		assert.equal(cred.get('x-other'), null);
		assert.equal(cred.get('content-type'), 'text/plain');
		assert.equal(cred.get('set-cookie'), null);
	} finally {
		cleanup();
	}
});

test('parseSrcset handles data URLs, CDN commas, and descriptors', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const parsed = mod.parseSrcset(
			'data:image/png;base64,iVBORw0KGgo= 1x, https://cdn.example/f_auto,q_auto/a.jpg 400w',
		);
		assert.equal(parsed.length, 2);
		assert.equal(parsed[0].url, 'data:image/png;base64,iVBORw0KGgo=');
		assert.equal(parsed[0].density, 1);
		assert.equal(parsed[1].url, 'https://cdn.example/f_auto,q_auto/a.jpg');
		assert.equal(parsed[1].width, 400);
	} finally {
		cleanup();
	}
});

test('cookie domain, path, and SameSite matching follow RFC 6265bis rules', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const psl = (host) =>
			host === 'com' || host === 'co.uk' ? host : 'example.com';
		assert.equal(mod.domainMatches('sub.example.com', 'example.com'), true);
		assert.equal(mod.domainMatches('badexample.com', 'example.com'), false);
		assert.equal(mod.domainMatches('127.0.0.1', '0.0.1'), false);
		assert.equal(mod.pathMatches('/app/v1', '/app'), true);
		assert.equal(mod.pathMatches('/apple', '/app'), false);
		assert.equal(mod.isSecureURL(new URL('http://localhost/')), true);
		assert.equal(mod.isSecureURL(new URL('http://example.com/')), false);

		const url = new URL('https://app.example.com/dashboard');
		const strict = mod.parseCookie('s=1; Secure; SameSite=Strict', url, psl);
		assert.ok(strict);
		assert.equal(
			mod.cookieMatches(strict, url, { site: 'cross-site', navigation: true }),
			false,
		);
		const lax = mod.parseCookie('l=1; Secure; SameSite=Lax', url, psl);
		assert.ok(lax);
		assert.equal(
			mod.cookieMatches(lax, url, { site: 'cross-site', navigation: true }),
			true,
		);
		assert.equal(
			mod.cookieMatches(lax, url, { site: 'cross-site', navigation: false }),
			false,
		);
		const none = mod.parseCookie('n=1; Secure; SameSite=None', url, psl);
		assert.ok(none);
		assert.equal(
			mod.cookieMatches(none, url, { site: 'cross-site', navigation: false }),
			true,
		);
		const badNone = mod.parseCookie('b=1; SameSite=None', url, psl);
		assert.equal(badNone, null);
	} finally {
		cleanup();
	}
});

test('rewriteCSSValueURLs handles escaped quotes, trailing backslash, and data URLs', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const base = new mod.StompURL(
			'https://site.example/dir/style.css',
			new mod.Base64Codec(''),
			'/stomp/id/',
		);
		const quoted = mod.rewriteCSSValueURLs('url("a\\"b.png")', base);
		assert.ok(quoted.includes('/stomp/id/binary/'));

		const escapedSlash = mod.rewriteCSSValueURLs('url("dir\\\\")', base);
		assert.ok(escapedSlash.includes('/stomp/id/binary/'));

		const dataUri = 'url("data:image/svg+xml,<svg></svg>")';
		assert.equal(mod.rewriteCSSValueURLs(dataUri, base), dataUri);

		const local = 'url(#gradient)';
		assert.equal(mod.rewriteCSSValueURLs(local, base), local);
	} finally {
		cleanup();
	}
});

test('CSP self matches upgraded wss default port from http origin', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const httpSelf = new URL('http://site.example/page');
		assert.equal(
			mod.sourceMatches("'self'", new URL('wss://site.example/ws'), httpSelf),
			true,
		);
		assert.equal(
			mod.sourceMatches("'self'", new URL('ws://site.example/ws'), httpSelf),
			true,
		);
		assert.equal(
			mod.sourceMatches(
				"'self'",
				new URL('wss://site.example:8443/ws'),
				httpSelf,
			),
			false,
		);
		const httpsSelf = new URL('https://site.example/page');
		assert.equal(
			mod.sourceMatches("'self'", new URL('ws://site.example/ws'), httpsSelf),
			false,
		);
		assert.equal(
			mod.sourceMatches(
				'http://site.example:80',
				new URL('http://site.example:443/a'),
				httpSelf,
			),
			false,
		);
		assert.equal(
			mod.sourceMatches(
				'http://site.example:80',
				new URL('https://site.example:443/a'),
				httpSelf,
			),
			true,
		);
	} finally {
		cleanup();
	}
});

test('VirtualTokenList validates empty and whitespace tokens with spec DOMExceptions', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const doc = new mod.VirtualDocument();
		const el = doc.createElement('div');
		const list = el.classList;

		for (const fn of [
			() => list.add(''),
			() => list.remove(''),
			() => list.toggle('', false),
			() => list.replace('', 'a'),
			() => list.replace('a', ''),
		]) {
			assert.throws(fn, (err) => err.name === 'SyntaxError');
		}
		for (const fn of [
			() => list.add('a b'),
			() => list.remove('a b'),
			() => list.toggle('a b', false),
			() => list.replace('a b', 'c'),
			() => list.replace('a', 'b c'),
		]) {
			assert.throws(fn, (err) => err.name === 'InvalidCharacterError');
		}
		list.add('one');
		assert.equal(list.replace('one', 'two'), true);
		assert.equal(list.contains('two'), true);
	} finally {
		cleanup();
	}
});

test('dataset validates invalid property and attribute names per HTML spec', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const doc = new mod.VirtualDocument();
		const el = doc.createElement('div');
		assert.throws(
			() => {
				el.dataset['foo-bar'] = '1';
			},
			(err) => err.name === 'SyntaxError',
		);
		assert.throws(
			() => {
				el.dataset['bad name'] = '1';
			},
			(err) => err.name === 'InvalidCharacterError',
		);
		el.dataset.fooBar = 'ok';
		assert.equal(el.getAttribute('data-foo-bar'), 'ok');
		assert.equal(el.dataset.fooBar, 'ok');
	} finally {
		cleanup();
	}
});

test('insertAdjacentElement/Text and toggleAttribute coerce once and throw spec SyntaxError', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const doc = new mod.VirtualDocument();
		const host = doc.createElement('div');
		const child = doc.createElement('span');
		let toggleCalls = 0;
		const attrKey = {
			toString() {
				toggleCalls++;
				return 'data-flag';
			},
		};
		assert.equal(host.toggleAttribute(attrKey), true);
		assert.equal(toggleCalls, 1);
		assert.equal(host.hasAttribute('data-flag'), true);

		assert.equal(
			host.insertAdjacentElement({ toString: () => 'beforeend' }, child),
			child,
		);
		host.insertAdjacentText({ toString: () => 'afterbegin' }, 'hi');
		assert.equal(host.textContent, 'hi');

		assert.throws(
			() => host.insertAdjacentElement('invalid', child),
			(err) => err.name === 'SyntaxError' && err instanceof DOMException,
		);
		assert.throws(
			() => host.insertAdjacentText('invalid', 'x'),
			(err) => err.name === 'SyntaxError' && err instanceof DOMException,
		);
		host.insertAdjacentHTML({ toString: () => 'beforeend' }, '<b>!</b>');
		assert.equal(host.textContent, 'hi!');
		assert.throws(
			() => host.insertAdjacentHTML('invalid', '<b>x</b>'),
			(err) => err.name === 'SyntaxError' && err instanceof DOMException,
		);
	} finally {
		cleanup();
	}
});

test('VirtualDocument validates QNames/names and coerces getElementById', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const doc = new mod.VirtualDocument();
		doc.parseHTML('<html><body></body></html>');
		const div = doc.createElement('div');
		div.id = '42';
		doc.body.appendChild(div);
		assert.equal(doc.getElementById(42), div);
		assert.equal(doc.getElementById({ toString: () => '42' }), div);

		assert.throws(
			() => doc.createElementNS(null, 'a:b'),
			(err) => err.name === 'NamespaceError' && err instanceof DOMException,
		);
		assert.throws(
			() => doc.createElementNS('http://www.w3.org/1999/xhtml', 'a:b:c'),
			(err) => err.name === 'NamespaceError' && err instanceof DOMException,
		);
		assert.throws(
			() => doc.createElementNS('http://example.com/ns', 'xml:lang'),
			(err) => err.name === 'NamespaceError' && err instanceof DOMException,
		);
		assert.throws(
			() => doc.createAttribute('bad name'),
			(err) =>
				err.name === 'InvalidCharacterError' && err instanceof DOMException,
		);
		assert.throws(
			() => doc.createAttributeNS(null, 'p:attr'),
			(err) => err.name === 'NamespaceError' && err instanceof DOMException,
		);
		assert.throws(
			() => doc.createAttributeNS('http://example.com/ns', 'xmlns:p'),
			(err) => err.name === 'NamespaceError' && err instanceof DOMException,
		);
		assert.throws(
			() => doc.createProcessingInstruction('bad target', 'ok'),
			(err) =>
				err.name === 'InvalidCharacterError' && err instanceof DOMException,
		);
		assert.throws(
			() => doc.createProcessingInstruction('pi', 'a?>b'),
			(err) =>
				err.name === 'InvalidCharacterError' && err instanceof DOMException,
		);
		const pi = doc.createProcessingInstruction('xml-stylesheet', 'href="a"');
		assert.equal(pi.target, 'xml-stylesheet');
		assert.equal(pi.data, 'href="a"');
	} finally {
		cleanup();
	}
});

test('VirtualNamedNodeMap and VirtualRange coerce arguments once', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const map = new mod.VirtualNamedNodeMap();
		const nsAttr = new mod.VirtualAttr(
			'x:foo',
			'bar',
			null,
			'http://example.com/ns',
		);
		map.setNamedItemNS(nsAttr);

		let nsCalls = 0;
		let localCalls = 0;
		assert.equal(
			map.getNamedItemNS(
				{
					toString() {
						nsCalls++;
						return 'http://example.com/ns';
					},
				},
				{
					toString() {
						localCalls++;
						return 'foo';
					},
				},
			),
			nsAttr,
		);
		assert.equal(nsCalls, 1);
		assert.equal(localCalls, 1);

		let remCalls = 0;
		assert.throws(
			() =>
				map.removeNamedItem({
					toString() {
						remCalls++;
						return 'missing';
					},
				}),
			(err) => err.name === 'NotFoundError',
		);
		assert.equal(remCalls, 1);

		let remNsCalls = 0;
		let remLocalCalls = 0;
		assert.throws(
			() =>
				map.removeNamedItemNS(
					{
						toString() {
							remNsCalls++;
							return 'http://example.com/ns';
						},
					},
					{
						toString() {
							remLocalCalls++;
							return 'nope';
						},
					},
				),
			(err) => err.name === 'NotFoundError',
		);
		assert.equal(remNsCalls, 1);
		assert.equal(remLocalCalls, 1);

		const doc = new mod.VirtualDocument();
		const text = doc.createTextNode('hi');
		const range = new mod.VirtualRange(doc);
		let offCalls = 0;
		assert.throws(
			() =>
				range.setStart(text, {
					valueOf() {
						offCalls++;
						return 99;
					},
				}),
			(err) => err.name === 'IndexSizeError',
		);
		assert.equal(offCalls, 1);
	} finally {
		cleanup();
	}
});

test('VirtualDOMParser returns parsererror on invalid XML tag name and coerces MIME once', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const parser = new mod.VirtualDOMParser();
		const errDoc = parser.parseFromString('<123/>', 'application/xml');
		assert.equal(errDoc.querySelector('parsererror') !== null, true);

		let mimeCalls = 0;
		const okDoc = parser.parseFromString('<root/>', {
			toString() {
				mimeCalls++;
				return 'application/xml';
			},
		});
		assert.equal(mimeCalls, 1);
		assert.equal(okDoc.querySelector('root') !== null, true);

		let msCalls = 0;
		assert.throws(
			() =>
				mod.VirtualAbortSignal.timeout({
					valueOf() {
						msCalls++;
						return -5;
					},
				}),
			(err) => err instanceof TypeError,
		);
		assert.equal(msCalls, 1);
	} finally {
		cleanup();
	}
});

test('HTML elements coerce valueAsNumber/dialog/details once and reject non-finite volume with TypeError', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const doc = new mod.VirtualDocument();
		const input = new mod.VirtualHTMLInputElement(doc, 1001, 'input', null);
		input.type = 'number';
		let numCalls = 0;
		input.valueAsNumber = {
			valueOf() {
				numCalls++;
				return 7;
			},
		};
		assert.equal(numCalls, 1);
		assert.equal(input.value, '7');

		const media = new mod.VirtualHTMLMediaElement(doc, 1002, 'video', null);
		assert.throws(
			() => {
				media.volume = Number.NaN;
			},
			(err) => err instanceof TypeError,
		);
		assert.throws(
			() => {
				media.volume = Number.POSITIVE_INFINITY;
			},
			(err) => err instanceof TypeError,
		);
		assert.throws(
			() => {
				media.volume = 1.5;
			},
			(err) => err.name === 'IndexSizeError',
		);

		const dialog = new mod.VirtualHTMLDialogElement(doc, 1003, 'dialog', null);
		dialog.showModal();
		let dlgCalls = 0;
		dialog.removeAttribute({
			toString() {
				dlgCalls++;
				return 'open';
			},
		});
		assert.equal(dlgCalls, 1);
		assert.equal(dialog.open, false);

		const details = new mod.VirtualHTMLDetailsElement(
			doc,
			1004,
			'details',
			null,
		);
		let setCalls = 0;
		details.setAttribute(
			{
				toString() {
					setCalls++;
					return 'open';
				},
			},
			'',
		);
		assert.equal(setCalls, 1);
		assert.equal(details.open, true);
		let remCalls = 0;
		details.removeAttribute({
			toString() {
				remCalls++;
				return 'open';
			},
		});
		assert.equal(remCalls, 1);
		assert.equal(details.open, false);
	} finally {
		cleanup();
	}
});

test('select item/namedItem/selectedIndex and textarea min/maxLength handle WebIDL conversion', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const doc = new mod.VirtualDocument();
		const select = new mod.VirtualHTMLSelectElement(doc, 1101, 'select', null);
		const o1 = new mod.VirtualHTMLOptionElement(doc, 1102, 'option', null);
		o1.id = '42';
		const o2 = new mod.VirtualHTMLOptionElement(doc, 1103, 'option', null);
		select.appendChild(o1);
		select.appendChild(o2);

		assert.equal(select.item(1.9), o2);
		assert.equal(select.item(Number.NaN), o1);
		assert.equal(select.namedItem(42), o1);
		assert.equal(select.namedItem({ toString: () => '42' }), o1);

		select.selectedIndex = 1;
		assert.equal(select.selectedIndex, 1);
		select.selectedIndex = Number.NaN;
		assert.equal(select.selectedIndex, 0);

		const ta = new mod.VirtualHTMLTextAreaElement(doc, 1104, 'textarea', null);
		ta.maxLength = Number.NaN;
		ta.minLength = Number.POSITIVE_INFINITY;
		assert.equal(ta.maxLength, 0);
		assert.equal(ta.minLength, 0);
	} finally {
		cleanup();
	}
});

test('VirtualMediaSource and VirtualSourceBuffer coerce MIME types once', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const ms = new mod.VirtualMediaSource();
		let addCalls = 0;
		assert.throws(
			() =>
				ms.addSourceBuffer({
					toString() {
						addCalls++;
						return 'audio/x-invalid';
					},
				}),
			(err) => err.name === 'NotSupportedError',
		);
		assert.equal(addCalls, 1);

		const sb = new mod.VirtualSourceBuffer('video/mp4');
		let changeCalls = 0;
		assert.throws(
			() =>
				sb.changeType({
					toString() {
						changeCalls++;
						return 'audio/x-invalid';
					},
				}),
			(err) => err.name === 'NotSupportedError',
		);
		assert.equal(changeCalls, 1);
	} finally {
		cleanup();
	}
});

test('VirtualCanvasGradient and VirtualPath2D enforce WebIDL error types and single coercion', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const grad = new mod.VirtualCanvasGradient('linear', [0, 0, 10, 0]);
		let offCalls = 0;
		let colCalls = 0;
		grad.addColorStop(
			{
				valueOf() {
					offCalls++;
					return 0.5;
				},
			},
			{
				toString() {
					colCalls++;
					return '#ff0000';
				},
			},
		);
		assert.equal(offCalls, 1);
		assert.equal(colCalls, 1);

		assert.throws(
			() => grad.addColorStop(Number.NaN, '#000'),
			(err) => err instanceof TypeError,
		);
		assert.throws(
			() => grad.addColorStop(2, '#000'),
			(err) => err.name === 'IndexSizeError' && err instanceof DOMException,
		);
		assert.throws(
			() => grad.addColorStop(0.5, 'not-a-color'),
			(err) => err.name === 'SyntaxError' && err instanceof DOMException,
		);

		const path = new mod.VirtualPath2D();
		assert.throws(
			() => path.arc(0, 0, -1, 0, Math.PI),
			(err) => err.name === 'IndexSizeError' && err instanceof DOMException,
		);
		assert.throws(
			() => path.arcTo(0, 0, 1, 1, -1),
			(err) => err.name === 'IndexSizeError' && err instanceof DOMException,
		);
		assert.throws(
			() => path.ellipse(0, 0, -1, 2, 0, 0, Math.PI),
			(err) => err.name === 'IndexSizeError' && err instanceof DOMException,
		);
	} finally {
		cleanup();
	}
});

test('VirtualSVGLength and VirtualSVGAngle validate NaN unitType/values and coerce once', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const len = new mod.VirtualSVGLength();
		let strCalls = 0;
		assert.throws(
			() => {
				len.valueAsString = {
					toString() {
						strCalls++;
						return 'bad-unit';
					},
				};
			},
			(err) => err.name === 'SyntaxError',
		);
		assert.equal(strCalls, 1);

		assert.throws(
			() => len.newValueSpecifiedUnits(Number.NaN, 10),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() => len.newValueSpecifiedUnits(5, Number.NaN),
			(err) => err instanceof TypeError,
		);
		assert.throws(
			() => len.convertToSpecifiedUnits(Number.NaN),
			(err) => err.name === 'NotSupportedError',
		);

		const angle = new mod.VirtualSVGAngle();
		assert.throws(
			() => angle.newValueSpecifiedUnits(Number.NaN, 45),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() => angle.newValueSpecifiedUnits(2, Number.POSITIVE_INFINITY),
			(err) => err instanceof TypeError,
		);
		assert.throws(
			() => angle.convertToSpecifiedUnits(Number.NaN),
			(err) => err.name === 'NotSupportedError',
		);
	} finally {
		cleanup();
	}
});

test('VirtualCSSStyleDeclaration and VirtualIntersectionObserver coerce WebIDL args once', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const style = new mod.VirtualCSSStyleDeclaration();
		let valCalls = 0;
		style.setProperty('color', {
			toString() {
				valCalls++;
				return 'red';
			},
		});
		assert.equal(valCalls, 1);
		assert.equal(style.getPropertyValue('color'), 'red');
		assert.equal(style.item(Number.NaN), 'color');

		let tCalls = 0;
		const obs = new mod.VirtualIntersectionObserver(() => {}, {
			threshold: [
				{
					valueOf() {
						tCalls++;
						return 0.5;
					},
				},
				'0.25',
			],
		});
		assert.equal(tCalls, 1);
		assert.deepEqual(obs.thresholds, [0.25, 0.5]);
	} finally {
		cleanup();
	}
});

test('mdnEvents initUIEvent/initMouseEvent update type/bubbles/cancelable and normalize NaN ints', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const mouse = new mod.VirtualMouseEvent('mousedown');
		mouse.initMouseEvent(
			'click',
			true,
			true,
			null,
			Number.NaN,
			0,
			0,
			0,
			0,
			false,
			false,
			false,
			false,
			Number.NaN,
			null,
		);
		assert.equal(mouse.type, 'click');
		assert.equal(mouse.bubbles, true);
		assert.equal(mouse.cancelable, true);
		assert.equal(mouse.detail, 0);
		assert.equal(mouse.button, 0);

		const kb = new mod.VirtualKeyboardEvent('keyup', {
			keyCode: Number.NaN,
			location: Number.POSITIVE_INFINITY,
		});
		assert.equal(kb.keyCode, 0);
		assert.equal(kb.location, 0);

		const err = new mod.VirtualErrorEvent('error', {
			lineno: Number.NaN,
			colno: Number.NEGATIVE_INFINITY,
		});
		assert.equal(err.lineno, 0);
		assert.equal(err.colno, 0);

		const close = new mod.VirtualCloseEvent('close', { code: Number.NaN });
		assert.equal(close.code, 0);
	} finally {
		cleanup();
	}
});

test('VirtualTextDecoder coerces label once and handles null options', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		let labelCalls = 0;
		assert.throws(
			() =>
				new mod.VirtualTextDecoder({
					toString() {
						labelCalls++;
						return 'x-not-an-encoding';
					},
				}),
			(err) => err instanceof RangeError,
		);
		assert.equal(labelCalls, 1);

		const dec = new mod.VirtualTextDecoder('utf-8', null);
		assert.equal(dec.fatal, false);
		assert.equal(dec.decode(new Uint8Array([104, 105]), null), 'hi');
	} finally {
		cleanup();
	}
});

test('VirtualBlob/VirtualResponse/VirtualPerformance validate NaN and coerce once', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		let endCalls = 0;
		assert.throws(
			() =>
				new mod.VirtualBlob(['a'], {
					endings: {
						toString() {
							endCalls++;
							return 'bogus';
						},
					},
				}),
			(err) => err instanceof TypeError,
		);
		assert.equal(endCalls, 1);

		const blob = new mod.VirtualBlob(['hello']);
		assert.equal(await blob.slice(Number.NaN, 2).text(), 'he');
		assert.equal(await blob.slice(1, Number.NaN).text(), 'ello');

		assert.throws(
			() => new mod.VirtualResponse(null, { status: Number.NaN }),
			(err) => err instanceof RangeError,
		);
		assert.throws(
			() => new mod.VirtualResponse(null, { status: 200.5 }),
			(err) => err instanceof RangeError,
		);
		const redir = mod.VirtualResponse.redirect('https://example.com/', '301');
		assert.equal(redir.status, 301);

		const perf = new mod.VirtualPerformance();
		const m = perf.mark('ok', null);
		assert.equal(m.name, 'ok');
		assert.throws(
			() => perf.mark('bad', { startTime: Number.NaN }),
			(err) => err instanceof TypeError,
		);
	} finally {
		cleanup();
	}
});

test('VirtualHistory accepts null options and coerces scrollRestoration', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const history = new mod.VirtualHistory(null);
		assert.equal(history.length, 1);
		assert.equal(history.scrollRestoration, 'auto');
		history.scrollRestoration = { toString: () => 'manual' };
		assert.equal(history.scrollRestoration, 'manual');
		history.scrollRestoration = 'invalid';
		assert.equal(history.scrollRestoration, 'manual');
	} finally {
		cleanup();
	}
});

test('virtualAtob rejects unaligned trailing padding per forgiving-base64', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		assert.equal(mod.virtualAtob('YWI='), 'ab');
		assert.equal(mod.virtualAtob('YQ=='), 'a');
		assert.equal(mod.virtualAtob('YQ'), 'a');
		for (const bad of ['ab=', '====', 'a==b', 'ab=c']) {
			assert.throws(
				() => mod.virtualAtob(bad),
				(err) => err.name === 'InvalidCharacterError',
			);
		}
	} finally {
		cleanup();
	}
});

test('VirtualSelection.getRangeAt coerces once and VirtualNotification handles null options', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const sel = new mod.VirtualSelection();
		let idxCalls = 0;
		assert.throws(
			() =>
				sel.getRangeAt({
					valueOf() {
						idxCalls++;
						return 5;
					},
				}),
			(err) => err.name === 'IndexSizeError',
		);
		assert.equal(idxCalls, 1);

		const n1 = new mod.VirtualNotification('hi', null);
		assert.equal(n1.silent, null);
		n1.close();

		const n2 = new mod.VirtualNotification('vib', {
			silent: null,
			vibrate: [Number.NaN, 100.9],
		});
		assert.equal(n2.silent, null);
		assert.deepEqual(n2.vibrate, [0, 100]);
		n2.close();
	} finally {
		cleanup();
	}
});

test('VirtualGeolocation and VirtualWakeLock accept null config and coerce type once', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const geo = new mod.VirtualGeolocation(null);
		assert.equal(typeof geo.getCurrentPosition, 'function');

		const wl = new mod.VirtualWakeLock(null);
		let typeCalls = 0;
		const sentinel = await wl.request({
			toString() {
				typeCalls++;
				return 'screen';
			},
		});
		assert.equal(typeCalls, 1);
		assert.equal(sentinel.type, 'screen');
		await sentinel.release();

		let badCalls = 0;
		await assert.rejects(
			() =>
				wl.request({
					toString() {
						badCalls++;
						return 'invalid';
					},
				}),
			(err) => err instanceof TypeError,
		);
		assert.equal(badCalls, 1);
	} finally {
		cleanup();
	}
});

test('VirtualDataTransfer.setDragImage normalizes non-finite coords to 0', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const dt = new mod.VirtualDataTransfer();
		dt.setDragImage({}, Number.NaN, Number.POSITIVE_INFINITY);
		assert.deepEqual(dt._getDragImage(), { image: {}, x: 0, y: 0 });
		dt.setDragImage({}, 12.9, -3.7);
		assert.deepEqual(dt._getDragImage(), { image: {}, x: 12, y: -3 });
	} finally {
		cleanup();
	}
});

test('VirtualTransformStream handles null args and coerces highWaterMark once', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const ts = new mod.VirtualTransformStream(null, null, null);
		const writer = ts.writable.getWriter();
		const reader = ts.readable.getReader();
		await writer.write('ok');
		await writer.close();
		const res = await reader.read();
		assert.equal(res.value, 'ok');

		let hwmCalls = 0;
		assert.throws(
			() =>
				new mod.VirtualTransformStream(null, {
					highWaterMark: {
						valueOf() {
							hwmCalls++;
							return -1;
						},
					},
				}),
			(err) => err instanceof RangeError,
		);
		assert.equal(hwmCalls, 1);
	} finally {
		cleanup();
	}
});

test('VirtualByteLengthQueuingStrategy.size returns byteLength directly and pipeTo sets AbortError name', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const strat = new mod.VirtualByteLengthQueuingStrategy({
			highWaterMark: 16,
		});
		assert.equal(strat.size(new Uint8Array(8)), 8);
		assert.equal(strat.size({ byteLength: '12' }), '12');
		assert.throws(() => strat.size(null), TypeError);

		const rs = new mod.VirtualReadableStream({});
		const ws = new mod.VirtualWritableStream({});
		const fakeSignal = {
			aborted: true,
			reason: undefined,
			addEventListener() {},
			removeEventListener() {},
		};
		await assert.rejects(
			() => rs.pipeTo(ws, { signal: fakeSignal }),
			(err) => err.name === 'AbortError',
		);
	} finally {
		cleanup();
	}
});

test('VirtualAudioParam and VirtualRTCSessionDescription coerce enum strings once', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const param = new mod.VirtualAudioParam(1, 'a-rate');
		let rateCalls = 0;
		param.automationRate = {
			toString() {
				rateCalls++;
				return 'k-rate';
			},
		};
		assert.equal(rateCalls, 1);
		assert.equal(param.automationRate, 'k-rate');

		let badRateCalls = 0;
		assert.throws(
			() => {
				param.automationRate = {
					toString() {
						badRateCalls++;
						return 'bad-rate';
					},
				};
			},
			(err) => err instanceof TypeError,
		);
		assert.equal(badRateCalls, 1);

		let sdpCalls = 0;
		const desc = new mod.VirtualRTCSessionDescription({
			type: {
				toString() {
					sdpCalls++;
					return 'offer';
				},
			},
			sdp: 'v=0',
		});
		assert.equal(sdpCalls, 1);
		assert.equal(desc.type, 'offer');

		let badSdpCalls = 0;
		assert.throws(
			() =>
				new mod.VirtualRTCSessionDescription({
					type: {
						toString() {
							badSdpCalls++;
							return 'bogus';
						},
					},
				}),
			(err) => err instanceof TypeError,
		);
		assert.equal(badSdpCalls, 1);
	} finally {
		cleanup();
	}
});

test('VirtualAudioBuffer normalizes channel index and VirtualAnalyserNode accepts null options', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const buf = new mod.VirtualAudioBuffer({
			numberOfChannels: 2,
			length: 4,
			sampleRate: 48000,
		});
		assert.equal(buf.getChannelData(Number.NaN), buf.getChannelData(0));
		assert.equal(buf.getChannelData(1.9), buf.getChannelData(1));

		const ctx = new mod.VirtualOfflineAudioContext(1, 128, 48000);
		const analyser = new mod.VirtualAnalyserNode(ctx, null);
		assert.equal(analyser.fftSize, 2048);

		const stereo = new mod.VirtualStereoPannerNode(ctx, null);
		assert.equal(stereo.pan.value, 0);
		const panner = new mod.VirtualPannerNode(ctx, null);
		assert.equal(panner.orientationX.value, 1);
		const biquad = new mod.VirtualBiquadFilterNode(ctx, null);
		assert.equal(biquad.type, 'lowpass');

		const src = new mod.VirtualAudioBufferSourceNode(ctx, null);
		let offCalls = 0;
		src.start(
			0,
			{
				valueOf() {
					offCalls++;
					return 0.5;
				},
			},
			1,
		);
		assert.equal(offCalls, 1);

		const pc = new mod.VirtualRTCPeerConnection(null);
		assert.equal(pc.signalingState, 'stable');
		pc.close();
	} finally {
		cleanup();
	}
});
