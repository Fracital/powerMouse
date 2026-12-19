import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import {
	launchStompBrowser,
	resolveDriverBinary,
} from '../../dist/stomp-driver.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}roblox-font-css-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/ViewportHost.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const hostMod = await import(pathToFileURL(bundlePath).href);
const { ViewportHost, filterHoistableFontFaces } = hostMod;

const cssBundlePath = `${outDir}roblox-scoped-css-bundle.mjs`;
await esbuild.build({
	entryPoints: [`${root}src/vdom/ScopedCSS.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: cssBundlePath,
	logLevel: 'silent',
});
const { buildHostResetCSS, scopeCSS } = await import(
	pathToFileURL(cssBundlePath).href
);

const ringBundlePath = `${outDir}roblox-ring-bundle.mjs`;
await esbuild.build({
	entryPoints: [`${root}src/vdom/MutationRing.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: ringBundlePath,
	logLevel: 'silent',
});
const { MUTATION_OP } = await import(pathToFileURL(ringBundlePath).href);

function createMockHostEnvironment() {
	const makeStyle = () => {
		const props = new Map();
		return {
			props,
			setProperty(k, v) {
				props.set(k, v);
			},
			removeProperty(k) {
				props.delete(k);
			},
		};
	};

	const makeNode = (nodeType, tagName = '') => {
		const attrs = new Map();
		const children = [];
		const node = {
			nodeType,
			tagName: tagName.toUpperCase(),
			localName: tagName.toLowerCase(),
			className: '',
			textContent: '',
			parentNode: null,
			children,
			childNodes: children,
			attrs,
			style: makeStyle(),
			get firstChild() {
				return children[0] ?? null;
			},
			setAttribute(k, v) {
				attrs.set(k, String(v));
			},
			removeAttribute(k) {
				attrs.delete(k);
			},
			getAttribute(k) {
				return attrs.has(k) ? attrs.get(k) : null;
			},
			hasAttribute(k) {
				return attrs.has(k);
			},
			appendChild(child) {
				if (child.parentNode && child.parentNode !== node) {
					child.parentNode.removeChild(child);
				}
				const idx = children.indexOf(child);
				if (idx !== -1) children.splice(idx, 1);
				child.parentNode = node;
				children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return node.appendChild(child);
				const idx = children.indexOf(ref);
				if (idx === -1) return node.appendChild(child);
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = node;
				children.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = children.indexOf(child);
				if (idx !== -1) {
					children.splice(idx, 1);
					child.parentNode = null;
				}
				return child;
			},
		};
		return node;
	};

	const head = makeNode(1, 'head');
	const shadowChildren = [];
	const shadowRoot = {
		mode: 'closed',
		children: shadowChildren,
		get firstChild() {
			return shadowChildren[0] ?? null;
		},
		appendChild(child) {
			child.parentNode = shadowRoot;
			shadowChildren.push(child);
			return child;
		},
		removeChild(child) {
			const idx = shadowChildren.indexOf(child);
			if (idx !== -1) {
				shadowChildren.splice(idx, 1);
				child.parentNode = null;
			}
			return child;
		},
		addEventListener() {},
		removeEventListener() {},
	};

	const hostDoc = {
		head,
		createElement(tag) {
			return makeNode(1, tag);
		},
		createTextNode(text) {
			const n = makeNode(3);
			n.textContent = text;
			return n;
		},
		createDocumentFragment() {
			return makeNode(11);
		},
	};

	const hostEl = {
		ownerDocument: hostDoc,
		attachShadow() {
			return shadowRoot;
		},
	};

	return { hostEl, hostDoc, head, shadowRoot };
}

function hasLiveDriver() {
	try {
		const bin = resolveDriverBinary({ autoBuild: false });
		if (!existsSync(bin)) return false;
		const help = execFileSync(bin, ['--help'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		return help.includes('--driver');
	} catch {
		return false;
	}
}

describe('filterHoistableFontFaces and ViewportHost font hoisting', () => {
	test('filterHoistableFontFaces strips data:, and invalid URLs while preserving valid blob:, data:font, local(), and proxied URLs', () => {
		const input = [
			'@font-face { font-family: "Pending"; src: url("data:,") format("woff2"), url("data:,") format("woff"); font-weight: 400; }',
			'@font-face { font-family: "Partial"; src: url("blob:https://host.test/ok") format("woff2"), url("data:,") format("woff"); font-weight: 500; }',
			'@font-face { font-family: "EmptyData"; src: url("data:font/woff2;base64,") format("woff2"); }',
			'@font-face { font-family: "ValidData"; src: url("data:font/woff2;base64,d09GMgAB") format("woff2"); }',
			'@font-face { font-family: "ValidAppData"; src: url("data:application/font-woff2;base64,d09GMgAB"); }',
			'@font-face { font-family: "LocalFallback"; src: local("Builder Sans"), url("data:,") format("woff2"); }',
			'@font-face { font-family: "Proxied"; src: url("/stomp/tab/binary/https://css.rbxcdn.com/f.woff2?v=1") format("woff2"); }',
		].join('\n');

		const out = filterHoistableFontFaces(input);
		assert.equal(out.includes('data:,'), false);
		assert.equal(out.includes('"Pending"'), false);
		assert.equal(out.includes('"EmptyData"'), false);
		assert.ok(out.includes('"Partial"'));
		assert.ok(out.includes('url("blob:https://host.test/ok") format("woff2")'));
		assert.ok(out.includes('"ValidData"'));
		assert.ok(out.includes('data:font/woff2;base64,d09GMgAB'));
		assert.ok(out.includes('"ValidAppData"'));
		assert.ok(out.includes('"LocalFallback"'));
		assert.ok(out.includes('local("Builder Sans")'));
		assert.ok(out.includes('"Proxied"'));
		assert.ok(
			out.includes('/stomp/tab/binary/https://css.rbxcdn.com/f.woff2?v=1'),
		);
	});

	test('ViewportHost never emits data:, in <style data-stomp-fonts> while fonts load or fail, and hoists resolved font blobs', async () => {
		const env = createMockHostEnvironment();
		const fetched = [];
		let resolveSlowImage;
		const slowImagePromise = new Promise((r) => {
			resolveSlowImage = r;
		});

		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-roblox',
			baseUrl: 'https://www.roblox.com/login',
			hostDocument: env.hostDoc,
			loadAssetBlobUrl: async (absUrl) => {
				fetched.push(absUrl);
				if (absUrl.includes('slow-bg.png')) {
					return await slowImagePromise;
				}
				if (absUrl.includes('BuilderSans-Thin.woff?v=broken')) {
					return null;
				}
				return `blob:https://host.test/${fetched.length}`;
			},
		});

		host.enqueue([
			{
				op: MUTATION_OP.SET_SHEET,
				sheetId: 1,
				cssText: [
					'/*@stomp-base:https://css.rbxcdn.com/Builder.css*/',
					'@font-face { font-family: "Builder Sans"; src: url("https://cdn.foundation.roblox.com/current/fonts/builder-sans/BuilderSans-Thin.woff2?v=2") format("woff2"), url("https://cdn.foundation.roblox.com/current/fonts/builder-sans/BuilderSans-Thin.woff?v=legacy") format("woff"); font-weight: 100; }',
					'@font-face { font-family: "Builder Sans Broken"; src: url("https://cdn.foundation.roblox.com/current/fonts/builder-sans/BuilderSans-Thin.woff?v=broken") format("woff"); font-weight: 300; }',
					'@font-face { font-family: "RedditSans"; src: url("https://www.redditstatic.com/fonts/RedditSans.ttf?hash=abc") format("truetype"); }',
					'@font-face { font-family: "gg sans"; src: url("https://discord.com/assets/gg-sans.otf#subset") format("opentype"); }',
					'.hero { background: url("https://images.rbxcdn.com/slow-bg.png"); }',
				].join('\n'),
			},
		]);
		host.flush();

		// Immediately after SET_SHEET, before blobs resolve: ZERO data:, in head!
		assert.equal(env.head.children.length, 0);

		// Wait for font blobs to resolve while the slow image is STILL pending.
		await new Promise((r) => setTimeout(r, 20));
		host.flush();

		assert.equal(env.head.children.length, 1);
		const fontStyleEl = env.head.children[0];
		assert.equal(fontStyleEl.getAttribute('data-stomp-fonts'), 'vp-roblox');
		assert.equal(fontStyleEl.textContent.includes('data:,'), false);
		assert.ok(fontStyleEl.textContent.includes('vdom-vp-roblox-Builder Sans'));
		assert.ok(fontStyleEl.textContent.includes('vdom-vp-roblox-RedditSans'));
		assert.ok(fontStyleEl.textContent.includes('vdom-vp-roblox-gg sans'));
		assert.ok(fontStyleEl.textContent.includes('blob:https://host.test/'));

		// All three CDN font URLs (including query strings/fragments) were fetched.
		assert.ok(
			fetched.includes(
				'https://cdn.foundation.roblox.com/current/fonts/builder-sans/BuilderSans-Thin.woff2?v=2',
			),
		);
		assert.ok(
			fetched.includes(
				'https://www.redditstatic.com/fonts/RedditSans.ttf?hash=abc',
			),
		);
		assert.ok(
			fetched.includes('https://discord.com/assets/gg-sans.otf'),
			'Font URL with #fragment fetches by base URL',
		);
		assert.ok(
			fontStyleEl.textContent.includes('#subset'),
			'Resolved font blob URL preserves #subset fragment',
		);

		// Now resolve the slow image and ensure broken font URL is NOT retried.
		const brokenFetchCountBefore = fetched.filter((u) =>
			u.includes('v=broken'),
		).length;
		resolveSlowImage('blob:https://host.test/slow-bg');
		await new Promise((r) => setTimeout(r, 20));
		host.flush();

		const brokenFetchCountAfter = fetched.filter((u) =>
			u.includes('v=broken'),
		).length;
		assert.equal(
			fetched.some((u) => u.includes('v=legacy')),
			false,
			'Legacy .woff fallback beside .woff2 is pruned cleanly',
		);
		assert.equal(brokenFetchCountBefore, 1);
		assert.equal(brokenFetchCountAfter, 1);
		assert.equal(fontStyleEl.textContent.includes('data:,'), false);

		host.dispose();
	});

	test('ViewportHost does not set inline all: initial on .stomp-root so :root styles inherit', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-root',
			baseUrl: 'https://www.roblox.com/login',
			hostDocument: env.hostDoc,
		});
		const rootEl = env.shadowRoot.children[0];
		assert.equal(rootEl.style.props.has('all'), false);
		const resetCss = buildHostResetCSS();
		assert.ok(resetCss.includes(':host { all: initial;'));
		assert.equal(resetCss.includes('.stomp-root { all: initial;'), false);
		host.dispose();
	});
});

describe('Roblox dark-theme LightningCSS custom property toggle & :root cascade', () => {
	test('scopeCSS preserves whitespace-only custom property toggles (--lightningcss-light: ;)', () => {
		const robloxCss = [
			':root { --color-extended-gray-100: #f4f7f6; --color-extended-gray-1100: #111216; --light-mode-content-emphasis: var(--color-extended-gray-1100); --dark-mode-content-emphasis: var(--color-extended-gray-100); --lightningcss-light: initial; --lightningcss-dark: ; }',
			'.dark-theme { --lightningcss-light: ; --lightningcss-dark: initial; color-scheme: dark; }',
			'.light-theme, .dark-theme { --color-content-emphasis: var(--lightningcss-light, var(--light-mode-content-emphasis)) var(--lightningcss-dark, var(--dark-mode-content-emphasis)); }',
			'.dark-theme .rbx-header .text-header { color: var(--color-content-emphasis); }',
		].join('\n');

		const scoped = scopeCSS(robloxCss, {
			instanceId: 'rbx1',
			namespaceCustomProps: true,
		});

		assert.ok(
			scoped.css.includes('--vdom-rbx1-lightningcss-light:  ;') ||
				scoped.css.includes('--vdom-rbx1-lightningcss-light: ;'),
			`Expected whitespace-toggle custom property in scoped CSS:\n${scoped.css}`,
		);
		assert.ok(scoped.css.includes('--vdom-rbx1-lightningcss-dark: initial;'));
		assert.ok(
			scoped.css.includes(
				'var(--vdom-rbx1-lightningcss-light, var(--vdom-rbx1-light-mode-content-emphasis)) var(--vdom-rbx1-lightningcss-dark, var(--vdom-rbx1-dark-mode-content-emphasis))',
			),
		);
	});

	test(
		'live headless stomp-webview verifies dark-theme navbar text color and zero data:, font decode errors',
		{ skip: !hasLiveDriver() },
		async () => {
			const scopedRoblox = scopeCSS(
				[
					':root { color: rgb(250, 250, 250); --color-extended-gray-100: rgb(244, 247, 246); --color-extended-gray-1100: rgb(17, 18, 22); --light-mode-content-emphasis: var(--color-extended-gray-1100); --dark-mode-content-emphasis: var(--color-extended-gray-100); --lightningcss-light: initial; --lightningcss-dark: ; }',
					'.dark-theme { --lightningcss-light: ; --lightningcss-dark: initial; background-color: rgb(27, 29, 31); color-scheme: dark; }',
					'.dark-theme { --color-content-emphasis: var(--lightningcss-light, var(--light-mode-content-emphasis)) var(--lightningcss-dark, var(--dark-mode-content-emphasis)); }',
					'.dark-theme .rbx-header .text-header { color: var(--color-content-emphasis); }',
					'@font-face { font-family: "Builder Sans"; src: url("data:,") format("woff2"); }',
				].join('\n'),
				{
					instanceId: 'rbx-live',
					namespaceCustomProps: true,
					hoistFontFaces: true,
				},
			);
			const hoistedFonts = filterHoistableFontFaces(scopedRoblox.fontFacesCss);
			assert.equal(hoistedFonts, '');

			const resetCss = buildHostResetCSS();
			const html = `<!doctype html>
<html>
<head>
	<style>body { color: rgb(10, 20, 30); }</style>
	${hoistedFonts ? `<style data-stomp-fonts="rbx-live">${hoistedFonts}</style>` : ''}
</head>
<body>
	<div id="vp"></div>
	<script>
		const vp = document.getElementById('vp');
		const sr = vp.attachShadow({ mode: 'open' });
		const s0 = document.createElement('style');
		s0.textContent = ${JSON.stringify(resetCss)};
		const s1 = document.createElement('style');
		s1.textContent = ${JSON.stringify(scopedRoblox.css)};
		sr.appendChild(s0);
		sr.appendChild(s1);
		const root = document.createElement('div');
		root.className = 'stomp-root';
		root.innerHTML = '<div class="vdom-html"><div class="vdom-body dark-theme"><div class="rbx-header"><a id="charts" class="text-header">Charts</a><span id="inherited">Inherited</span></div></div></div>';
		sr.appendChild(root);
		window.__result = {
			chartsColor: getComputedStyle(sr.getElementById('charts')).color,
			inheritedColor: getComputedStyle(sr.getElementById('inherited')).color,
		};
	</script>
</body>
</html>`;

			const browser = await launchStompBrowser({
				headless: true,
				width: 800,
				height: 600,
			});
			try {
				const page = await browser.newPage();
				const consoleErrors = [];
				page.on('console', (msg) => {
					if (msg.type() === 'error') consoleErrors.push(msg.text());
				});
				await page.goto(
					`data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
				);
				const result = await page.evaluate(() => window.__result);
				assert.equal(result.chartsColor, 'rgb(244, 247, 246)');
				assert.equal(result.inheritedColor, 'rgb(250, 250, 250)');
				assert.equal(
					consoleErrors.some((e) => e.includes('Failed to decode downloaded')),
					false,
				);
			} finally {
				await browser.close();
			}
		},
	);
});
