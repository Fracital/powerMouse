import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}w33-cf-widget-fidelity-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/index.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	ScopedStyleEngine,
	VirtualDocument,
	installWorkerDomGlobals,
	parseHTMLDocument,
} = await import(pathToFileURL(bundlePath).href);

describe('Wave 33: Cloudflare / Turnstile widget fidelity (VirtualDOM + WorkerDomBridge)', () => {
	test('same-origin about:blank / srcdoc iframe inherits parent cookieJar, referrer, ancestorOrigins, window.name, and frame dimensions', () => {
		const doc = parseHTMLDocument(
			'<!doctype html><html><head></head><body><div id="host"></div></body></html>',
			'https://kits4beats.com/',
		);
		const styleEngine = new ScopedStyleEngine('w33-cf-iframe-inherit');
		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			url: 'https://kits4beats.com/',
			origin: 'https://kits4beats.com',
			initialCookies: 'cf_clearance=abc123; path=/',
			innerWidth: 1280,
			innerHeight: 703,
		});

		const iframe = target.document.createElement('iframe');
		iframe.setAttribute('name', 'cf-probe-frame');
		iframe.style.width = '300px';
		iframe.style.height = '65px';
		target.document.body.appendChild(iframe);

		const cw = iframe.contentWindow;
		assert.ok(cw, 'same-origin about:blank iframe must expose contentWindow');
		assert.equal(cw.name, 'cf-probe-frame');
		assert.equal(cw.innerWidth, 300);
		assert.equal(cw.innerHeight, 65);
		assert.equal(cw.document.referrer, 'https://kits4beats.com/');
		assert.ok(
			cw.document.cookie.includes('cf_clearance=abc123'),
			`expected child iframe to share parent cookieJar, got: ${cw.document.cookie}`,
		);
		assert.equal(cw.location.ancestorOrigins.length, 1);
		assert.equal(cw.location.ancestorOrigins[0], 'https://kits4beats.com');

		// Cookie written inside same-origin child iframe must be visible to parent.
		cw.document.cookie = '__cf_bm=childtoken; path=/';
		assert.ok(
			target.document.cookie.includes('__cf_bm=childtoken'),
			`expected parent document.cookie to observe child write, got: ${target.document.cookie}`,
		);

		handle.dispose();
	});

	test('cross-origin Turnstile iframe postMessage does not fabricate an in-process child bridge before worker mounts', async () => {
		const doc = parseHTMLDocument(
			'<!doctype html><html><head></head><body><div id="turnstile-host"></div></body></html>',
			'https://voxiom.io/',
		);
		const styleEngine = new ScopedStyleEngine('w33-cf-xorigin-pm');
		const target = {};
		const forwarded = [];
		let childWorkerReady = false;

		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			url: 'https://voxiom.io/',
			origin: 'https://voxiom.io',
			onIFramePostMessage: (nodeId, message, targetOriginOrOptions) => {
				if (!childWorkerReady) return false;
				forwarded.push({ nodeId, message, targetOriginOrOptions });
				return true;
			},
		});

		const host = target.document.getElementById('turnstile-host');
		const sr = host.attachShadow({ mode: 'closed' });
		const iframe = target.document.createElement('iframe');
		iframe.id = 'cf-chl-widget-abc12';
		iframe.src =
			'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/f/av0/rch/abc12/sitekey/dark/fbE/new/normal';
		sr.appendChild(iframe);

		// 1. Before child worker is mounted, postMessage must NOT throw or fabricate
		//    a local childHandle that would swallow subsequent messages.
		assert.doesNotThrow(() => {
			iframe.contentWindow.postMessage(
				{ source: 'cloudflare-challenge', event: 'init' },
				'https://challenges.cloudflare.com',
			);
		});
		assert.equal(forwarded.length, 0);

		// 2. Once child worker is ready, subsequent postMessage calls must still
		//    route through onIFramePostMessage (not a stale local childHandle).
		childWorkerReady = true;
		iframe.contentWindow.postMessage(
			{ source: 'cloudflare-challenge', event: 'ready' },
			'https://challenges.cloudflare.com',
		);
		assert.equal(forwarded.length, 1);
		assert.equal(forwarded[0].nodeId, iframe.nodeId);
		assert.deepEqual(forwarded[0].message, {
			source: 'cloudflare-challenge',
			event: 'ready',
		});
		assert.equal(
			forwarded[0].targetOriginOrOptions,
			'https://challenges.cloudflare.com',
		);

		handle.dispose();
	});

	test('iframes mounted inside closed ShadowRoot are included in window.length and window[i]', () => {
		const doc = parseHTMLDocument(
			'<!doctype html><html><head></head><body><div id="cf-container"></div></body></html>',
			'https://florr.io/',
		);
		const styleEngine = new ScopedStyleEngine('w33-cf-shadow-frames');
		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			url: 'https://florr.io/',
			origin: 'https://florr.io',
		});

		assert.equal(target.length, 0);

		const host = target.document.getElementById('cf-container');
		const sr = host.attachShadow({ mode: 'closed' });
		const iframe = target.document.createElement('iframe');
		iframe.id = 'cf-chl-widget-xyz99';
		iframe.setAttribute('name', 'cf-turnstile-frame');
		iframe.src =
			'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/widget';
		sr.appendChild(iframe);

		assert.equal(
			target.length,
			1,
			'window.length must count iframes inside closed ShadowRoot',
		);
		assert.equal(
			target[0],
			iframe.contentWindow,
			'window[0] must resolve to closed-shadow iframe contentWindow',
		);
		assert.equal(
			target['cf-turnstile-frame'],
			iframe.contentWindow,
			'named frame slot must resolve to closed-shadow iframe contentWindow',
		);

		// Removing the iframe from the shadow root updates window.length back to 0.
		iframe.remove();
		assert.equal(target.length, 0);

		handle.dispose();
	});

	test('Document and ShadowRoot elementFromPoint / elementsFromPoint hit-test elements using layout geometry', () => {
		const doc = new VirtualDocument({
			url: 'https://challenges.cloudflare.com/',
		});
		doc.parseHTML(
			'<!doctype html><html><body><div id="wrap"><div id="box"></div></div></body></html>',
		);
		const wrap = doc.getElementById('wrap');
		const box = doc.getElementById('box');
		const sr = box.attachShadow({ mode: 'open' });
		const label = doc.createElement('label');
		label.id = 'cb-label';
		const input = doc.createElement('input');
		input.id = 'cb-input';
		input.setAttribute('type', 'checkbox');
		const hidden = doc.createElement('div');
		hidden.id = 'hidden-overlay';
		hidden.style.display = 'none';
		const peNone = doc.createElement('div');
		peNone.id = 'pe-none-overlay';
		peNone.style.pointerEvents = 'none';
		label.appendChild(input);
		sr.appendChild(label);
		sr.appendChild(hidden);
		sr.appendChild(peNone);

		const rects = new Map([
			[doc.documentElement.nodeId, { left: 0, top: 0, width: 300, height: 65 }],
			[doc.body.nodeId, { left: 0, top: 0, width: 300, height: 65 }],
			[wrap.nodeId, { left: 0, top: 0, width: 300, height: 65 }],
			[box.nodeId, { left: 0, top: 0, width: 300, height: 65 }],
			[label.nodeId, { left: 10, top: 15, width: 200, height: 32 }],
			[input.nodeId, { left: 16, top: 20, width: 24, height: 24 }],
			[hidden.nodeId, { left: 0, top: 0, width: 300, height: 65 }],
			[peNone.nodeId, { left: 0, top: 0, width: 300, height: 65 }],
		]);
		doc.setGeometryReader((nodeId) => {
			const r = rects.get(nodeId);
			if (!r) return null;
			return {
				x: r.left,
				y: r.top,
				width: r.width,
				height: r.height,
				scrollWidth: r.width,
				scrollHeight: r.height,
				clientWidth: r.width,
				clientHeight: r.height,
			};
		});

		// Light DOM hit-test stops at shadow host (encapsulation)
		assert.equal(doc.elementFromPoint(24, 28), box);
		const docHits = doc.elementsFromPoint(24, 28);
		assert.equal(docHits[0], box);
		assert.equal(docHits[1], wrap);

		// ShadowRoot hit-test returns deepest visible element and skips display:none & pointer-events:none
		assert.equal(sr.elementFromPoint(24, 28), input);
		const srHits = sr.elementsFromPoint(24, 28);
		assert.deepEqual(
			srHits.map((el) => el.id),
			['cb-input', 'cb-label'],
		);

		// Out-of-bounds point returns null / []
		assert.equal(sr.elementFromPoint(290, 60), null);
		assert.deepEqual(sr.elementsFromPoint(290, 60), []);
	});
});
