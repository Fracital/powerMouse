// Regression suite for @sysce/stomp/direct (No-SW Wisp loader) with
// obfuscateDom enabled: CSSOM & text-node <style> injection (Google AdChoices
// / MuteThisAd repro), dynamic attribute selectors, DocumentFragment / Range /
// DOMParser / ShadowRoot, alternate attribute APIs, script rewriting bypasses,
// CSS @import & url() rewriting, srcset / FontFace / SVG <image>, and zero
// leaked external network requests.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { done, launch, ok } from '../lib.mjs';

const DIST_DIRECT = fileURLToPath(
	new URL('../../dist/direct.mjs', import.meta.url),
);
const DIST_WASM = fileURLToPath(
	new URL('../../dist/core.wasm', import.meta.url),
);

const directJs = readFileSync(DIST_DIRECT);
const coreWasm = readFileSync(DIST_WASM);

const HOST_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>direct-loader test</title></head>
<body><div id="mount"></div></body>
</html>`;

const server = createServer((req, res) => {
	const path = new URL(req.url, 'http://127.0.0.1').pathname;
	if (path === '/direct.mjs') {
		res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
		res.end(directJs);
		return;
	}
	if (path === '/core.wasm') {
		res.writeHead(200, { 'content-type': 'application/wasm' });
		res.end(coreWasm);
		return;
	}
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
	res.end(HOST_HTML);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}/`;

const browser = await launch();
const page = await browser.newPage();
const pageErrors = [];
const leakedRequests = [];

page.on('pageerror', (e) => pageErrors.push(e.stack || e.message));
page.on('request', (req) => {
	const u = req.url();
	if (u.includes('example.test')) leakedRequests.push(u);
});

try {
	await page.goto(baseUrl);

	const result = await page.evaluate(async () => {
		const { createDirectLoader } = await import('/direct.mjs');

		// Minimal 1x1 transparent PNG
		const PNG_BYTES = Uint8Array.from(
			atob(
				'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
			),
			(c) => c.charCodeAt(0),
		);
		const fetchedUrls = [];
		const mockRoutes = {
			'https://ads.example.test/pixel.png': {
				status: 200,
				headers: { 'content-type': 'image/png' },
				body: PNG_BYTES,
			},
			'https://ads.example.test/bg.png': {
				status: 200,
				headers: { 'content-type': 'image/png' },
				body: PNG_BYTES,
			},
			'https://ads.example.test/bg2.png': {
				status: 200,
				headers: { 'content-type': 'image/png' },
				body: PNG_BYTES,
			},
			'https://ads.example.test/bg3.png': {
				status: 200,
				headers: { 'content-type': 'image/png' },
				body: PNG_BYTES,
			},
			'https://ads.example.test/img1x.png': {
				status: 200,
				headers: { 'content-type': 'image/png' },
				body: PNG_BYTES,
			},
			'https://ads.example.test/img2x.png': {
				status: 200,
				headers: { 'content-type': 'image/png' },
				body: PNG_BYTES,
			},
			'https://ads.example.test/svg-img.png': {
				status: 200,
				headers: { 'content-type': 'image/png' },
				body: PNG_BYTES,
			},
			'https://ads.example.test/font.woff2': {
				status: 200,
				headers: { 'content-type': 'font/woff2' },
				body: new Uint8Array([0x77, 0x4f, 0x46, 0x32]),
			},
			'https://ads.example.test/main.css': {
				status: 200,
				headers: { 'content-type': 'text/css' },
				body: new TextEncoder().encode(
					'@import "https://ads.example.test/imported.css"; .ad-ext-css { display: none; }',
				),
			},
			'https://ads.example.test/imported.css': {
				status: 200,
				headers: { 'content-type': 'text/css' },
				body: new TextEncoder().encode('.ad-imported-css { display: none; }'),
			},
			'https://ads.example.test/ext.js': {
				status: 200,
				headers: { 'content-type': 'application/javascript' },
				body: new TextEncoder().encode(
					'window.__dwOrder = window.__dwOrder || []; window.__dwOrder.push("ext:" + location.hostname);',
				),
			},
			'https://ads.example.test/ext.js?type=1': {
				status: 200,
				headers: { 'content-type': 'application/javascript' },
				body: new TextEncoder().encode(
					'window.__dwOrder = window.__dwOrder || []; window.__dwOrder.push("ext-q:" + location.hostname);',
				),
			},
		};

		const transport = {
			ready: true,
			async init() {},
			async request(remote, _method, _body, _headers) {
				const url = String(remote);
				fetchedUrls.push(url);
				const hit = mockRoutes[url];
				if (!hit) {
					return {
						status: 404,
						statusText: 'Not Found',
						headers: { 'content-type': 'text/plain' },
						body: new ReadableStream({
							start(c) {
								c.close();
							},
						}),
					};
				}
				return {
					status: hit.status,
					statusText: 'OK',
					headers: hit.headers,
					body: new ReadableStream({
						start(c) {
							c.enqueue(hit.body);
							c.close();
						},
					}),
				};
			},
		};

		const loader = await createDirectLoader({
			transport,
			wasm: '/core.wasm',
			obfuscateDom: true,
			rewriteWorkers: 0,
		});

		const iframe = document.createElement('iframe');
		iframe.style.width = '400px';
		iframe.style.height = '300px';
		document.getElementById('mount').appendChild(iframe);

		const html = `<!doctype html>
<html>
<head>
	<link rel="preload" as="image" href="https://ads.example.test/preload.png">
	<link rel="compression-dictionary" href="https://ads.example.test/dict-initial">
	<link rel="stylesheet" href="https://ads.example.test/main.css">
	<style id="ad-css">.ad-initial { display: none; } yt-icon { display: none; }</style>
</head>
<body>
	<yt-icon id="direct-yt">yt</yt-icon>
	<div id="div-gpt-ad-1" class="adsbygoogle ad-feedback" data-ad-status="filled">AdChoices</div>
	<div class="ad-initial">init</div>
	<div class="ad-ext-css">ext</div>
	<div class="ad-imported-css">imp</div>
	<div class="ad-ins-before">ins</div>
	<div class="ad-append-str">app</div>
	<div class="ad-prepend-str">pre</div>
	<div class="ad-data-mut">dat</div>
	<div class="ad-nv-mut">nv</div>
	<div class="ad-append-data">apdat</div>
	<div class="ad-innertext">itxt</div>
	<div class="ad-insert-rule">ir</div>
	<div class="ad-add-rule">ar</div>
	<div class="ad-replace-sync">rs</div>
	<div class="ad-replace-async">ra</div>
	<div class="ad-media-rule">mr</div>
	<div class="ad-sel-text">st</div>
	<div id="inline-bg" style="background-image: url(https://ads.example.test/bg.png)"></div>
	<div id="js-bg"></div>
	<div id="js-bg-setprop"></div>
	<img id="srcset-img" srcset="https://ads.example.test/img1x.png 1x, https://ads.example.test/img2x.png 2x">
	<svg width="10" height="10">
		<defs><linearGradient id="ad-grad"></linearGradient></defs>
		<rect id="svg-rect" fill="url(#ad-grad)" width="10" height="10"></rect>
		<use id="svg-use" href="#ad-grad"></use>
		<image id="svg-img" href="https://ads.example.test/svg-img.png" width="10" height="10"></image>
	</svg>
	<label id="ad-lbl" for="div-gpt-ad-1">Label</label>
	<input id="q-input" name="search_q" value="ok">
	<iframe id="sf-frame" name='1-0-40;12;{"creative":"ok"}' srcdoc="<script>window.__sfName = window.name; window.__parentEval = parent.eval('location.hostname');</script>"></iframe>
	<iframe id="gpt-frame" name="google_ads_iframe_0"></iframe>
	<div id="frag-host"></div>
	<div id="range-host"></div>
	<div id="dp-host"></div>
	<div id="sr-host"></div>
	<script id="gpt-tag" type="application/ecmascript">
		window.__mimeScript = location.hostname;
	</script >
	<script>
		(async () => {
			// 1. Google AdChoices / MuteThisAd <style> text-node & CSSOM injection paths
			const s1 = document.createElement('style');
			s1.appendChild(document.createTextNode('.ad-feedback { display: none; }'));
			document.head.appendChild(s1);

			const s2 = document.createElement('style');
			const anchor = document.createTextNode('/* anchor */');
			s2.appendChild(anchor);
			s2.insertBefore(document.createTextNode('.ad-ins-before { display: none; }'), anchor);
			document.head.appendChild(s2);

			const s3 = document.createElement('style');
			s3.append('.ad-append-str { display: none; }');
			document.head.appendChild(s3);

			const s4 = document.createElement('style');
			s4.prepend('.ad-prepend-str { display: none; }');
			document.head.appendChild(s4);

			const s5 = document.createElement('style');
			const tnData = document.createTextNode('');
			s5.appendChild(tnData);
			document.head.appendChild(s5);
			tnData.data = '.ad-data-mut { display: none; }';
			tnData.appendData(' .ad-append-data { display: none; }');

			const s6 = document.createElement('style');
			const tnNv = document.createTextNode('');
			s6.appendChild(tnNv);
			document.head.appendChild(s6);
			tnNv.nodeValue = '.ad-nv-mut { display: none; }';

			const s7 = document.createElement('style');
			document.head.appendChild(s7);
			s7.innerText = '.ad-innertext { display: none; }';

			const s8 = document.createElement('style');
			document.head.appendChild(s8);
			s8.sheet.insertRule('.ad-insert-rule { display: none; }', 0);
			s8.sheet.addRule('.ad-add-rule', 'display: none');
			const mIdx = s8.sheet.insertRule('@media all {}', s8.sheet.cssRules.length);
			s8.sheet.cssRules[mIdx].insertRule('.ad-media-rule { display: none; }', 0);
			const stIdx = s8.sheet.insertRule('.ad-placeholder { display: none; }', s8.sheet.cssRules.length);
			s8.sheet.cssRules[stIdx].selectorText = '.ad-sel-text';
			window.__selTextRead = s8.sheet.cssRules[stIdx].selectorText;
			window.__cssTextRead = s8.sheet.cssRules[stIdx].cssText;
			window.__styleTextRead = s1.textContent;

			const s9 = new CSSStyleSheet();
			s9.replaceSync('.ad-replace-sync { display: none; }');
			const s10 = new CSSStyleSheet();
			await s10.replace('.ad-replace-async { display: none; }');
			document.adoptedStyleSheets = [s9, s10];

			// 2. Dynamic attribute selectors
			const el1 = document.getElementById('div-gpt-ad-1');
			window.__dynSelectors = {
				qsPrefix: document.querySelector('[id^="div-gpt-ad"]') === el1,
				qsaSub: document.querySelectorAll('[class*="ad-feed"]').length === 1,
				matchesPrefix: el1.matches('[id^="div-gpt-ad"]'),
				closestSub: el1.closest('[class*="adsby"]') === el1,
			};

			// 3. DocumentFragment (must not be emptied before hydration)
			const frag = document.createDocumentFragment();
			const fDiv = document.createElement('div');
			fDiv.id = 'frag-ad';
			fDiv.className = 'ad-frag';
			const fImg = document.createElement('img');
			fImg.id = 'frag-img';
			fImg.src = 'https://ads.example.test/pixel.png';
			fDiv.appendChild(fImg);
			frag.appendChild(fDiv);
			document.getElementById('frag-host').appendChild(frag);
			window.__fragImgSrc = document.getElementById('frag-img').src;

			// 4. Range.createContextualFragment
			const range = document.createRange();
			range.selectNode(document.getElementById('range-host'));
			const rFrag = range.createContextualFragment('<div id="range-ad" class="ad-range">r</div>');
			document.getElementById('range-host').appendChild(rFrag);

			// 5. DOMParser
			const parsed = new DOMParser().parseFromString('<div id="dp-ad" class="ad-dp">dp</div>', 'text/html');
			document.getElementById('dp-host').appendChild(parsed.body.firstElementChild);

			// 6. ShadowRoot
			const sr = document.getElementById('sr-host').attachShadow({ mode: 'open' });
			sr.innerHTML = '<style>.sr-hide { display: none; }</style><div id="sr-box" class="sr-hide">sr</div>';
			const srBox = sr.getElementById('sr-box');
			window.__sr = {
				foundById: !!srBox,
				foundByPrefix: sr.querySelector('[id^="sr-b"]') === srBox,
				display: srBox ? getComputedStyle(srBox).display : null,
			};

			// 7. Alternate attribute APIs & IDREFs & SVG
			const nsEl = document.createElement('div');
			nsEl.setAttributeNS(null, 'id', 'ns-ad-1');
			nsEl.toggleAttribute('data-ad-toggle', true);
			document.body.appendChild(nsEl);
			const idAttrNode = nsEl.getAttributeNode('id');
			idAttrNode.value = 'ns-ad-2';
			window.__altAttrs = {
				nsRead: nsEl.getAttributeNS(null, 'id'),
				hasToggle: nsEl.hasAttribute('data-ad-toggle'),
				namedItem: document.getElementsByTagName('div').namedItem('div-gpt-ad-1') === el1,
				htmlFor: document.getElementById('ad-lbl').htmlFor,
				svgFill: document.getElementById('svg-rect').getAttribute('fill'),
				svgHref: document.getElementById('svg-use').getAttribute('href'),
				inputName: document.getElementById('q-input').name,
				sfIframeName: document.getElementById('sf-frame').name,
				gptIframeName: document.getElementById('gpt-frame').name,
			};

			// 8. Script text-node & setTimeout string eval
			const sc = document.createElement('script');
			sc.appendChild(document.createTextNode('window.__txtScript = location.hostname;'));
			document.head.appendChild(sc);

			setTimeout('window.__stEval = location.hostname;', 0);

			// 9. JS inline style url(), FontFace, and dynamic compression-dictionary <link>
			const dictLink = document.createElement('link');
			dictLink.rel = 'compression-dictionary';
			dictLink.href = 'https://ads.example.test/dict-dynamic';
			document.head.appendChild(dictLink);
			document.getElementById('js-bg').style.backgroundImage = 'url(https://ads.example.test/bg2.png)';
			document.getElementById('js-bg-setprop').style.setProperty('background-image', 'url(https://ads.example.test/bg3.png)');
			try {
				const ff = new FontFace('AdFont', 'url(https://ads.example.test/font.woff2)');
				await ff.load().catch(() => {});
			} catch {}

			// 10. Custom element randomization (yt-icon)
			class DirectYtIcon extends HTMLElement {}
			customElements.define('yt-icon', DirectYtIcon);
			const ytEl = document.getElementById('direct-yt');
			const ytDyn = document.createElement('yt-icon');
			document.body.appendChild(ytDyn);
			window.__directCustomEl = {
				instance: ytEl instanceof DirectYtIcon && ytDyn instanceof DirectYtIcon,
				tagName: ytEl.tagName,
				localName: ytEl.localName,
				nodeName: ytEl.nodeName,
				byTag: document.getElementsByTagName('yt-icon').length,
				display: getComputedStyle(ytEl).display,
			};

			// 11. document.write trailing inline script order after uncached external script
			const dwFrame = document.createElement('iframe');
			dwFrame.id = 'dw-frame';
			document.body.appendChild(dwFrame);
			const dwDoc = dwFrame.contentDocument;
			dwDoc.open();
			dwDoc.write('<script src="https://ads.example.test/ext.js"></' + 'script><script>window.__dwOrder = window.__dwOrder || []; window.__dwOrder.push("inline-after");</' + 'script>');
			dwDoc.close();

			// 12. Child iframe with src="about:blank" and src="javascript:false" + data-type/data-src/?type=1 script attrs
			const blankFrame = document.createElement('iframe');
			blankFrame.src = 'about:blank';
			document.body.appendChild(blankFrame);
			const blankDoc = blankFrame.contentDocument;
			blankDoc.open();
			blankDoc.write('<script data-type="text/plain" data-src="https://ignore.example.test/bad.js" src="https://ads.example.test/ext.js?type=1"></' + 'script>');
			blankDoc.close();

			const jsFrame = document.createElement('iframe');
			jsFrame.setAttribute('src', 'javascript:false');
			document.body.appendChild(jsFrame);
			const jsDoc = jsFrame.contentDocument;
			jsDoc.open();
			jsDoc.write('<script src="https://ads.example.test/ext.js"></' + 'script>');
			jsDoc.close();

			// 13. Empty getElementById('') returns null without warning
			window.__emptyById = document.getElementById('') === null;

			// 14. Detached container holding <script> with .src set via property
			const detWrap = document.createElement('div');
			const detSc = document.createElement('script');
			detSc.src = 'https://ads.example.test/ext.js';
			detWrap.appendChild(detSc);
			document.body.appendChild(detWrap);

			await new Promise((r) => setTimeout(r, 300));
			window.__dwOrderResult = dwFrame.contentWindow.__dwOrder || [];
			window.__blankFrameRan = (blankFrame.contentWindow.__dwOrder || []).length > 0;
			window.__jsFrameRan = (jsFrame.contentWindow.__dwOrder || []).length > 0;
			window.__detScriptRan = (window.__dwOrder || []).length > 0;
			window.__done = true;
		})();
	</script>
</body>
</html>`;

		const frame = await loader.mount(iframe, 'https://ad.example.test/slot', {
			html,
		});

		for (let i = 0; i < 100; i++) {
			await new Promise((r) => setTimeout(r, 50));
			if (iframe.contentWindow?.__done) break;
		}

		const win = iframe.contentWindow;
		const doc = iframe.contentDocument;
		const getAttr = Element.prototype.getAttribute;
		const qsa = Document.prototype.querySelectorAll;

		const displayOf = (cls) => {
			const el = win.document.querySelector('.' + cls);
			return el ? win.getComputedStyle(el).display : 'missing';
		};

		const displays = {};
		for (const cls of [
			'ad-feedback',
			'ad-initial',
			'ad-ext-css',
			'ad-imported-css',
			'ad-ins-before',
			'ad-append-str',
			'ad-prepend-str',
			'ad-data-mut',
			'ad-nv-mut',
			'ad-append-data',
			'ad-innertext',
			'ad-insert-rule',
			'ad-add-rule',
			'ad-replace-sync',
			'ad-replace-async',
			'ad-media-rule',
			'ad-sel-text',
		]) {
			displays[cls] = displayOf(cls);
		}

		const realEl1 = win.document.getElementById('div-gpt-ad-1');
		const realInput = win.document.getElementById('q-input');
		const realGptFrame = win.document.getElementById('gpt-frame');
		const realFragAd = win.document.getElementById('frag-ad');
		const realFragImg = win.document.getElementById('frag-img');
		const realRangeAd = win.document.getElementById('range-ad');
		const realDpAd = win.document.getElementById('dp-ad');
		const realSrHost = win.document.getElementById('sr-host');
		const realSrBox = realSrHost.shadowRoot.querySelector('div');
		const realLabel = win.document.getElementById('ad-lbl');
		const realSvgRect = win.document.getElementById('svg-rect');
		const realScriptTag = win.document.getElementById('gpt-tag');
		const sfWin = win.document.getElementById('sf-frame').contentWindow;

		const realDom = {
			el1Id: getAttr.call(realEl1, 'id'),
			el1Class: getAttr.call(realEl1, 'class'),
			inputName: getAttr.call(realInput, 'name'),
			gptFrameName: getAttr.call(realGptFrame, 'name'),
			fragAdClass: getAttr.call(realFragAd, 'class'),
			fragImgSrc: getAttr.call(realFragImg, 'src'),
			rangeAdId: getAttr.call(realRangeAd, 'id'),
			dpAdId: getAttr.call(realDpAd, 'id'),
			srBoxId: getAttr.call(realSrBox, 'id'),
			labelFor: getAttr.call(realLabel, 'for'),
			svgRectFill: getAttr.call(realSvgRect, 'fill'),
			scriptTagId: getAttr.call(realScriptTag, 'id'),
			cosmeticGptHits: qsa.call(doc, '[id^="div-gpt-ad"]').length,
			cosmeticAdFeedbackHits: qsa.call(doc, '.ad-feedback').length,
			cosmeticYtIconHits: qsa.call(doc, 'yt-icon').length,
		};

		const out = {
			done: !!win.__done,
			displays,
			directCustomEl: win.__directCustomEl,
			selTextRead: win.__selTextRead,
			cssTextRead: win.__cssTextRead,
			styleTextRead: win.__styleTextRead,
			dynSelectors: win.__dynSelectors,
			fragImgSrc: win.__fragImgSrc,
			sr: win.__sr,
			altAttrs: win.__altAttrs,
			mimeScript: win.__mimeScript,
			txtScript: win.__txtScript,
			stEval: win.__stEval,
			sfName: sfWin?.__sfName,
			parentEval: sfWin?.__parentEval,
			dwOrder: win.__dwOrderResult,
			blankFrameRan: !!win.__blankFrameRan,
			jsFrameRan: !!win.__jsFrameRan,
			emptyById: !!win.__emptyById,
			detScriptRan: !!win.__detScriptRan,
			realDom,
			fetchedUrls,
		};

		frame.destroy();
		loader.dispose?.();
		return out;
	});

	ok(
		'direct-loader completed without pageerror',
		pageErrors.length === 0,
		pageErrors.join('; '),
	);
	ok('direct-loader test script finished', result.done === true);
	ok(
		'zero external network requests leaked to example.test',
		leakedRequests.length === 0,
		leakedRequests.join(', '),
	);

	// CSSOM & <style> text-node injection (AdChoices repro)
	for (const [cls, val] of Object.entries(result.displays)) {
		ok(`CSS hides .${cls} under obfuscateDom`, val === 'none', `got ${val}`);
	}
	ok(
		'CSSStyleRule.selectorText deobfuscated on read',
		result.selTextRead === '.ad-sel-text',
		result.selTextRead,
	);
	ok(
		'CSSRule.cssText deobfuscated on read',
		result.cssTextRead?.includes('.ad-sel-text'),
		result.cssTextRead,
	);
	ok(
		'style.textContent deobfuscated on read',
		result.styleTextRead?.includes('.ad-feedback'),
		result.styleTextRead,
	);

	// Real DOM obfuscation checks
	ok(
		'real DOM obfuscates #div-gpt-ad-1',
		result.realDom.el1Id !== 'div-gpt-ad-1',
		result.realDom.el1Id,
	);
	ok(
		'real DOM obfuscates .ad-feedback',
		!result.realDom.el1Class?.includes('ad-feedback'),
		result.realDom.el1Class,
	);
	ok(
		'real DOM keeps <input name> raw',
		result.realDom.inputName === 'search_q',
		result.realDom.inputName,
	);
	ok(
		'real DOM obfuscates <iframe name>',
		result.realDom.gptFrameName !== 'google_ads_iframe_0',
		result.realDom.gptFrameName,
	);
	ok(
		'real DOM obfuscates <script id>',
		result.realDom.scriptTagId !== 'gpt-tag',
		result.realDom.scriptTagId,
	);
	ok(
		'real DOM obfuscates <label for>',
		result.realDom.labelFor === result.realDom.el1Id,
		`${result.realDom.labelFor} vs ${result.realDom.el1Id}`,
	);
	ok(
		'real DOM obfuscates SVG url(#id)',
		result.realDom.svgRectFill !== 'url(#ad-grad)',
		result.realDom.svgRectFill,
	);
	ok(
		'real DOM cosmetic filter sees 0 [id^="div-gpt-ad"]',
		result.realDom.cosmeticGptHits === 0,
	);
	ok(
		'real DOM cosmetic filter sees 0 .ad-feedback',
		result.realDom.cosmeticAdFeedbackHits === 0,
	);
	ok(
		'real DOM cosmetic filter sees 0 <yt-icon>',
		result.realDom.cosmeticYtIconHits === 0,
	);
	ok(
		'DirectLoader custom element (yt-icon) upgraded, styled, and transparent',
		result.directCustomEl?.instance === true &&
			result.directCustomEl?.tagName === 'YT-ICON' &&
			result.directCustomEl?.localName === 'yt-icon' &&
			result.directCustomEl?.nodeName === 'YT-ICON' &&
			result.directCustomEl?.byTag === 2 &&
			result.directCustomEl?.display === 'none',
		JSON.stringify(result.directCustomEl),
	);

	// Dynamic attribute selectors
	ok(
		'querySelector([id^="div-gpt-ad"]) matches',
		result.dynSelectors?.qsPrefix === true,
	);
	ok(
		'querySelectorAll([class*="ad-feed"]) matches',
		result.dynSelectors?.qsaSub === true,
	);
	ok(
		'el.matches([id^="div-gpt-ad"]) matches',
		result.dynSelectors?.matchesPrefix === true,
	);
	ok(
		'el.closest([class*="adsby"]) matches',
		result.dynSelectors?.closestSub === true,
	);

	// Fragment, Range, DOMParser, ShadowRoot
	ok(
		'DocumentFragment class obfuscated in real DOM',
		result.realDom.fragAdClass !== 'ad-frag',
		result.realDom.fragAdClass,
	);
	ok(
		'DocumentFragment <img> hydrated to blob: in real DOM',
		result.realDom.fragImgSrc?.startsWith('blob:'),
		result.realDom.fragImgSrc,
	);
	ok(
		'DocumentFragment <img> virtual src preserved',
		result.fragImgSrc === 'https://ads.example.test/pixel.png',
		result.fragImgSrc,
	);
	ok(
		'Range.createContextualFragment obfuscated in real DOM',
		result.realDom.rangeAdId !== 'range-ad',
		result.realDom.rangeAdId,
	);
	ok(
		'DOMParser element obfuscated in real DOM',
		result.realDom.dpAdId !== 'dp-ad',
		result.realDom.dpAdId,
	);
	ok(
		'ShadowRoot innerHTML obfuscated in real DOM',
		result.realDom.srBoxId !== 'sr-box',
		result.realDom.srBoxId,
	);
	ok(
		'ShadowRoot style hides .sr-hide',
		result.sr?.display === 'none',
		result.sr?.display,
	);
	ok(
		'ShadowRoot getElementById & dynamic selector work',
		result.sr?.foundById && result.sr?.foundByPrefix,
	);

	// Alternate attribute APIs & SafeFrame
	ok(
		'setAttributeNS + Attr.prototype.value work',
		result.altAttrs?.nsRead === 'ns-ad-2',
		result.altAttrs?.nsRead,
	);
	ok('toggleAttribute works', result.altAttrs?.hasToggle === true);
	ok('HTMLCollection.namedItem works', result.altAttrs?.namedItem === true);
	ok(
		'label.htmlFor deobfuscated',
		result.altAttrs?.htmlFor === 'div-gpt-ad-1',
		result.altAttrs?.htmlFor,
	);
	ok(
		'SVG fill & href deobfuscated',
		result.altAttrs?.svgFill === 'url(#ad-grad)' &&
			result.altAttrs?.svgHref === '#ad-grad',
	);
	ok(
		'SafeFrame JSON iframe.name & window.name lossless',
		result.altAttrs?.sfIframeName === '1-0-40;12;{"creative":"ok"}' &&
			result.sfName === '1-0-40;12;{"creative":"ok"}',
	);

	// Script rewriting bypasses & ordering
	ok(
		'<script type="application/ecmascript">...</script > rewritten',
		result.mimeScript === 'ad.example.test',
		result.mimeScript,
	);
	ok(
		'script.appendChild(createTextNode) rewritten',
		result.txtScript === 'ad.example.test',
		result.txtScript,
	);
	ok(
		'setTimeout string eval rewritten',
		result.stEval === 'ad.example.test',
		result.stEval,
	);
	ok(
		'cross-frame parent.eval rewritten',
		result.parentEval === 'ad.example.test',
		result.parentEval,
	);
	ok(
		'document.write external + trailing inline script order preserved',
		JSON.stringify(result.dwOrder) ===
			JSON.stringify(['ext:ad.example.test', 'inline-after']),
		JSON.stringify(result.dwOrder),
	);
	ok(
		'<iframe src="about:blank"> + data-type/data-src/?type=1 script proxied',
		result.blankFrameRan === true,
	);
	ok(
		'<iframe src="javascript:false"> shimmed and proxied',
		result.jsFrameRan === true,
	);
	ok('document.getElementById("") returns null', result.emptyById === true);
	ok(
		'detached container <script>.src executes through transport',
		result.detScriptRan === true,
	);

	// Wisp transport received all proxied subresources
	for (const expectedUrl of [
		'https://ads.example.test/pixel.png',
		'https://ads.example.test/bg.png',
		'https://ads.example.test/bg2.png',
		'https://ads.example.test/bg3.png',
		'https://ads.example.test/img1x.png',
		'https://ads.example.test/img2x.png',
		'https://ads.example.test/svg-img.png',
		'https://ads.example.test/font.woff2',
		'https://ads.example.test/main.css',
		'https://ads.example.test/imported.css',
		'https://ads.example.test/ext.js',
	]) {
		ok(
			`transport fetched ${expectedUrl}`,
			result.fetchedUrls.includes(expectedUrl),
		);
	}
} finally {
	await browser.close();
	server.close();
}

done();
