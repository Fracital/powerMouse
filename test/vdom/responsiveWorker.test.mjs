import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const {
	MUTATION_OP,
	ScopedStyleEngine,
	ShadowFrame,
	ViewportHost,
	parseHTMLDocument,
	scopeCSS,
} = await import('../../dist/vdom.mjs');

function createMockHostEnvironment(initialWidth = 1024, initialHeight = 768) {
	let boxWidth = initialWidth;
	let boxHeight = initialHeight;

	const createEl = (tag) => {
		const attrs = new Map();
		const styleMap = new Map();
		const el = {
			nodeType: 1,
			tagName: tag.toUpperCase(),
			className: '',
			textContent: '',
			parentNode: null,
			children: [],
			style: {
				setProperty(name, value) {
					styleMap.set(name, String(value));
				},
				removeProperty(name) {
					styleMap.delete(name);
				},
				getPropertyValue(name) {
					return styleMap.get(name) ?? '';
				},
			},
			setAttribute(name, value) {
				attrs.set(name, String(value));
			},
			removeAttribute(name) {
				attrs.delete(name);
			},
			getAttribute(name) {
				return attrs.get(name) ?? null;
			},
			hasAttribute(name) {
				return attrs.has(name);
			},
			appendChild(child) {
				if (child.parentNode && child.parentNode.removeChild) {
					child.parentNode.removeChild(child);
				}
				child.parentNode = el;
				el.children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (child.parentNode && child.parentNode.removeChild) {
					child.parentNode.removeChild(child);
				}
				child.parentNode = el;
				const idx = ref ? el.children.indexOf(ref) : -1;
				if (idx >= 0) el.children.splice(idx, 0, child);
				else el.children.push(child);
				return child;
			},
			removeChild(child) {
				const idx = el.children.indexOf(child);
				if (idx >= 0) el.children.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
		};
		return el;
	};

	const head = createEl('head');
	const hostDoc = {
		head,
		createElement: createEl,
		createTextNode(data) {
			return { nodeType: 3, textContent: String(data), parentNode: null };
		},
	};
	const shadowRoot = {
		mode: 'closed',
		firstChild: null,
		children: [],
		appendChild(child) {
			child.parentNode = shadowRoot;
			shadowRoot.children.push(child);
			shadowRoot.firstChild = shadowRoot.children[0] ?? null;
			return child;
		},
		removeChild(child) {
			const idx = shadowRoot.children.indexOf(child);
			if (idx >= 0) shadowRoot.children.splice(idx, 1);
			child.parentNode = null;
			shadowRoot.firstChild = shadowRoot.children[0] ?? null;
			return child;
		},
		addEventListener() {},
		removeEventListener() {},
	};
	const hostEl = {
		ownerDocument: hostDoc,
		getBoundingClientRect() {
			return { x: 0, y: 0, width: boxWidth, height: boxHeight };
		},
		get clientWidth() {
			return boxWidth;
		},
		get clientHeight() {
			return boxHeight;
		},
		attachShadow() {
			return shadowRoot;
		},
	};
	return {
		hostDoc,
		head,
		hostEl,
		shadowRoot,
		setSize(w, h) {
			boxWidth = w;
			boxHeight = h;
		},
	};
}

function findElementsByTag(root, tagUpper, out = []) {
	if (!root) return out;
	if (root.tagName === tagUpper) out.push(root);
	if (Array.isArray(root.children)) {
		for (const child of root.children) {
			findElementsByTag(child, tagUpper, out);
		}
	}
	return out;
}

const flushMicrotasks = async (turns = 6) => {
	for (let i = 0; i < turns; i++) {
		await Promise.resolve();
	}
};

describe('ScopedCSS Media Queries Level 4 & @container preservation', () => {
	test('evaluates MQ4 range syntax, combinators, aspect-ratio, resolution, and preferences', () => {
		const css = [
			'@media (width >= 768px) { .desktop { display: grid; } }',
			'@media (width < 640px) { .mobile { display: flex; } }',
			'@media (600px <= width <= 1200px) { .tablet { padding: 16px; } }',
			'@media (height >= 500px) { .tall { min-height: 400px; } }',
			'@media (aspect-ratio >= 16/9) { .wide { max-width: 1400px; } }',
			'@media not (width < 640px) { .not-mobile { opacity: 1; } }',
			'@media (width < 500px) or (width > 1200px) { .extreme { color: red; } }',
			'@media (min-resolution: 2dppx), (-webkit-min-device-pixel-ratio: 2) { .retina { border-width: 0.5px; } }',
			'@media (prefers-color-scheme: dark) and (prefers-reduced-motion: reduce) { .dark-calm { transition: none; } }',
			'@media (hover: hover) and (pointer: fine) and (any-hover: hover) and (any-pointer: fine) { .mouse { cursor: pointer; } }',
			'@media (orientation: portrait) { .portrait-only { flex-direction: column; } }',
		].join('\n');

		const narrow = scopeCSS(css, {
			instanceId: 'mq-narrow',
			mediaEnv: {
				width: 480,
				height: 800,
				colorScheme: 'dark',
				mediaType: 'screen',
				dpr: 2,
				reducedMotion: 'reduce',
			},
		});
		assert.equal(narrow.hasMediaRules, true);
		assert.ok(narrow.css.includes('.mobile { display: flex; }'));
		assert.ok(narrow.css.includes('.tall { min-height: 400px; }'));
		assert.ok(narrow.css.includes('.extreme { color: red; }'));
		assert.ok(narrow.css.includes('.retina { border-width: 0.5px; }'));
		assert.ok(narrow.css.includes('.dark-calm { transition: none; }'));
		assert.ok(narrow.css.includes('.mouse { cursor: pointer; }'));
		assert.ok(
			narrow.css.includes('.portrait-only { flex-direction: column; }'),
		);
		assert.ok(!narrow.css.includes('.desktop'));
		assert.ok(!narrow.css.includes('.tablet'));
		assert.ok(!narrow.css.includes('.wide'));
		assert.ok(!narrow.css.includes('.not-mobile'));

		const mid = scopeCSS(css, {
			instanceId: 'mq-mid',
			mediaEnv: {
				width: 960,
				height: 540,
				colorScheme: 'light',
				mediaType: 'screen',
				dpr: 1,
				reducedMotion: 'no-preference',
			},
		});
		assert.ok(mid.css.includes('.desktop { display: grid; }'));
		assert.ok(mid.css.includes('.tablet { padding: 16px; }'));
		assert.ok(mid.css.includes('.tall { min-height: 400px; }'));
		assert.ok(mid.css.includes('.wide { max-width: 1400px; }'));
		assert.ok(mid.css.includes('.not-mobile { opacity: 1; }'));
		assert.ok(!mid.css.includes('.mobile'));
		assert.ok(!mid.css.includes('.extreme'));
		assert.ok(!mid.css.includes('.retina'));
		assert.ok(!mid.css.includes('.dark-calm'));
		assert.ok(!mid.css.includes('.portrait-only'));
	});

	test('ScopedStyleEngine computes styles accurately with MQ4 range syntax', () => {
		const doc = parseHTMLDocument(
			'<!doctype html><html><body><div class="box"></div></body></html>',
			{ url: 'https://example.com/' },
		);
		const box = doc.querySelector('.box');
		assert.ok(box);

		const engine = new ScopedStyleEngine('mq-engine', {
			width: 500,
			height: 700,
			colorScheme: 'light',
			mediaType: 'screen',
		});
		engine.addStylesheet(`
			.box { width: 100px; }
			@media (600px <= width <= 1200px) { .box { width: 300px; } }
			@media (width > 1200px) { .box { width: 600px; } }
		`);

		assert.equal(
			engine.getComputedStyle(box).getPropertyValue('width'),
			'100px',
		);

		engine.setMediaEnv({ width: 900, height: 700 });
		assert.equal(
			engine.getComputedStyle(box).getPropertyValue('width'),
			'300px',
		);

		engine.setMediaEnv({ width: 1400, height: 700 });
		assert.equal(
			engine.getComputedStyle(box).getPropertyValue('width'),
			'600px',
		);
	});

	test('preserves @container rules, container-type, and container-name intact', () => {
		const css = [
			'.card-wrap { container-type: inline-size; container-name: card; }',
			'@container card (inline-size >= 300px) { .card-title { font-size: 2rem; } }',
			'@container (min-width: 400px) { @media (width >= 768px) { .card-body { gap: 24px; } } }',
		].join('\n');

		const res = scopeCSS(css, {
			instanceId: 'container-test',
			mediaEnv: {
				width: 1024,
				height: 768,
				colorScheme: 'light',
				mediaType: 'screen',
			},
		});

		assert.ok(res.css.includes('container-type: inline-size;'));
		assert.ok(res.css.includes('container-name: card;'));
		assert.ok(
			res.css.includes(
				'@container card (inline-size >= 300px) { .card-title { font-size: calc(2 * var(--vdom-rem, 16px)); } }',
			),
		);
		assert.ok(
			res.css.includes(
				'@container (min-width: 400px) { .card-body { gap: 24px; } }',
			),
		);
	});
});

describe('Live viewport resize propagation, matchMedia change events, and @media rescope', () => {
	test('updates innerWidth/visualViewport, fires resize + matchMedia change, and rescopes @media sheets', async () => {
		const env = createMockHostEnvironment(1024, 768);
		const frame = new ShadowFrame(env.hostEl, {
			url: 'https://responsive.example/',
			inProcess: true,
			hostDocument: env.hostDoc,
			hostEnv: { colorScheme: 'light', reducedMotion: 'no-preference' },
		});

		try {
			frame.loadHTML(
				`<!doctype html>
				<html>
				<head>
					<style>
						.panel { color: black; }
						@media (width >= 768px) { .panel { display: grid; } }
						@media (width < 768px) { .panel { display: block; } }
						@media (600px <= width <= 1200px) { .panel { padding: 12px; } }
					</style>
				</head>
				<body>
					<div class="panel">Hello</div>
					<script>
						window.__events = [];
						window.addEventListener('resize', () => {
							window.__events.push({
								kind: 'window',
								w: window.innerWidth,
								h: window.innerHeight,
								cw: document.documentElement.clientWidth,
								ch: document.documentElement.clientHeight,
								vw: window.visualViewport.width,
								vh: window.visualViewport.height,
							});
						});
						window.visualViewport.addEventListener('resize', () => {
							window.__events.push({
								kind: 'vv',
								w: window.visualViewport.width,
								h: window.visualViewport.height,
							});
						});
						const mqlDesktop = window.matchMedia('(width >= 768px)');
						const mqlBand = window.matchMedia('(600px <= width <= 1200px)');
						window.__initialMatches = {
							desktop: mqlDesktop.matches,
							band: mqlBand.matches,
						};
						mqlDesktop.addEventListener('change', (e) => {
							window.__events.push({
								kind: 'mql-desktop',
								media: e.media,
								matches: e.matches,
							});
						});
						mqlBand.onchange = (e) => {
							window.__events.push({
								kind: 'mql-band',
								media: e.media,
								matches: e.matches,
							});
						};
					</script>
				</body>
				</html>`,
				'https://responsive.example/',
			);
			await flushMicrotasks(10);

			// Initial 1024x768 state
			const initialMatches = JSON.parse(
				await frame.eval('JSON.stringify(window.__initialMatches)'),
			);
			assert.deepEqual(initialMatches, { desktop: true, band: true });

			const containerEl = env.shadowRoot.children[0];
			const rootEl = containerEl?.children[0];
			assert.equal(rootEl.style.getPropertyValue('--vdom-vw'), '10.24px');
			assert.equal(rootEl.style.getPropertyValue('--vdom-vh'), '7.68px');

			let joinedCss = frame.viewport.appliedStyleSheetTexts.join('\n');
			assert.ok(joinedCss.includes('.panel { display: grid; }'));
			assert.ok(joinedCss.includes('.panel { padding: 12px; }'));
			assert.ok(!joinedCss.includes('.panel { display: block; }'));

			// Resize container to mobile 500x800
			env.setSize(500, 800);
			frame.notifyViewportResize();
			await flushMicrotasks(10);

			assert.equal(rootEl.style.getPropertyValue('--vdom-vw'), '5px');
			assert.equal(rootEl.style.getPropertyValue('--vdom-vh'), '8px');

			joinedCss = frame.viewport.appliedStyleSheetTexts.join('\n');
			assert.ok(joinedCss.includes('.panel { display: block; }'));
			assert.ok(!joinedCss.includes('.panel { display: grid; }'));
			assert.ok(!joinedCss.includes('.panel { padding: 12px; }'));

			const afterMobile = JSON.parse(
				await frame.eval('JSON.stringify(window.__events)'),
			);
			const winEv = afterMobile.find((e) => e.kind === 'window');
			assert.deepEqual(winEv, {
				kind: 'window',
				w: 500,
				h: 800,
				cw: 500,
				ch: 800,
				vw: 500,
				vh: 800,
			});
			const vvEv = afterMobile.find((e) => e.kind === 'vv');
			assert.deepEqual(vvEv, { kind: 'vv', w: 500, h: 800 });
			const mqlDesktopEv = afterMobile.find((e) => e.kind === 'mql-desktop');
			assert.deepEqual(mqlDesktopEv, {
				kind: 'mql-desktop',
				media: '(width >= 768px)',
				matches: false,
			});
			const mqlBandEv = afterMobile.find((e) => e.kind === 'mql-band');
			assert.deepEqual(mqlBandEv, {
				kind: 'mql-band',
				media: '(600px <= width <= 1200px)',
				matches: false,
			});

			// Resize back to desktop 1400x900: desktop flips true, band stays false
			await frame.eval('window.__events.length = 0; true');
			frame.setViewportSize(1400, 900);
			await flushMicrotasks(10);

			const afterWide = JSON.parse(
				await frame.eval('JSON.stringify(window.__events)'),
			);
			assert.ok(
				afterWide.some((e) => e.kind === 'mql-desktop' && e.matches === true),
			);
			assert.ok(!afterWide.some((e) => e.kind === 'mql-band'));
		} finally {
			frame.dispose();
		}
	});
});

describe('Responsive images (srcset & <picture><source>)', () => {
	test('rewrites srcset candidates (including commas in CDN URLs) to blob: URLs and updates <source media> on resize', async () => {
		const env = createMockHostEnvironment(1024, 768);
		const fetchedUrls = [];
		const blobMap = new Map([
			[
				'https://cdn.example/w_400,c_scale/hero.jpg',
				'blob:https://host.local/hero-400',
			],
			[
				'https://cdn.example/w_800,c_scale/hero.jpg',
				'blob:https://host.local/hero-800',
			],
			[
				'https://img.example/desktop-1x.webp',
				'blob:https://host.local/desktop-1x',
			],
			[
				'https://img.example/desktop-2x.webp',
				'blob:https://host.local/desktop-2x',
			],
			['https://img.example/fallback.jpg', 'blob:https://host.local/fallback'],
		]);

		const viewport = new ViewportHost(env.hostEl, {
			instanceId: 'srcset-test',
			baseUrl: 'https://img.example/page/',
			hostDocument: env.hostDoc,
			loadAssetBlobUrl: async (absUrl) => {
				fetchedUrls.push(absUrl);
				return blobMap.get(absUrl) ?? null;
			},
		});

		try {
			viewport.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'picture' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'source' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 2,
					name: 'media',
					value: '(width >= 800px)',
				},
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 2,
					name: 'srcset',
					value: '/desktop-1x.webp 1x, /desktop-2x.webp 2x',
				},
				{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'img' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 3,
					name: 'srcset',
					value:
						'https://cdn.example/w_400,c_scale/hero.jpg 400w, https://cdn.example/w_800,c_scale/hero.jpg 800w',
				},
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 3,
					name: 'src',
					value: '/fallback.jpg',
				},
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 3 },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			]);
			viewport.flush();
			await flushMicrotasks(10);

			const sources = findElementsByTag(env.shadowRoot, 'SOURCE');
			const imgs = findElementsByTag(env.shadowRoot, 'IMG');
			assert.equal(sources.length, 1);
			assert.equal(imgs.length, 1);

			// Only the single best DPR/width-matched candidate is fetched through loadAssetBlobUrl (zero external URL leaks)
			assert.equal(
				sources[0].getAttribute('srcset'),
				'blob:https://host.local/desktop-1x 1x',
			);
			assert.equal(
				imgs[0].getAttribute('srcset'),
				'blob:https://host.local/hero-800 800w',
			);
			assert.equal(
				imgs[0].getAttribute('src'),
				'blob:https://host.local/fallback',
			);
			assert.ok(
				fetchedUrls.includes('https://cdn.example/w_800,c_scale/hero.jpg'),
			);
			assert.ok(
				!fetchedUrls.includes('https://cdn.example/w_400,c_scale/hero.jpg'),
			);
			assert.ok(!fetchedUrls.includes('https://img.example/desktop-2x.webp'));

			// <source media="(width >= 800px)"> evaluates against container width (1024 -> all, 500 -> not all)
			assert.equal(sources[0].getAttribute('media'), 'all');
			viewport.setViewportSize(500, 700);
			assert.equal(sources[0].getAttribute('media'), 'not all');
			viewport.setViewportSize(900, 700);
			assert.equal(sources[0].getAttribute('media'), 'all');
		} finally {
			viewport.dispose();
		}
	});

	test('defers <source srcset> until batch media is applied, fetches matching source high-priority, and applies cached skipped srcset on resize', async () => {
		const env = createMockHostEnvironment(1280, 800);
		const fetches = [];
		const blobMap = new Map([
			[
				'https://b.stripecdn.com/mkt-ssr-statics/assets/wave-fallback-desktop-1x.webp',
				'blob:https://host.local/wave-desktop-1x',
			],
			[
				'https://b.stripecdn.com/mkt-ssr-statics/assets/wave-fallback-tablet-1x.webp',
				'blob:https://host.local/wave-tablet-1x',
			],
			[
				'https://b.stripecdn.com/mkt-ssr-statics/assets/wave-fallback-mobile-1x.webp',
				'blob:https://host.local/wave-mobile-1x',
			],
		]);

		const viewport = new ViewportHost(env.hostEl, {
			instanceId: 'srcset-before-media-test',
			baseUrl: 'https://stripe.com/',
			hostDocument: env.hostDoc,
			loadAssetBlobUrl: async (absUrl, highPriority) => {
				fetches.push({ absUrl, highPriority: Boolean(highPriority) });
				return blobMap.get(absUrl) ?? null;
			},
		});

		try {
			viewport.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'picture' },
				// srcset arrives BEFORE media (Stripe hero markup), with /./ in URLs.
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'source' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 2,
					name: 'srcset',
					value:
						'https://b.stripecdn.com/mkt-ssr-statics/assets/./wave-fallback-desktop-1x.webp 1x, https://b.stripecdn.com/mkt-ssr-statics/assets/./wave-fallback-desktop-2x.webp 2x',
				},
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 2,
					name: 'media',
					value: '(min-width: 1264px)',
				},
				{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'source' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 3,
					name: 'srcset',
					value:
						'https://b.stripecdn.com/mkt-ssr-statics/assets/./wave-fallback-mobile-1x.webp 1x',
				},
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 3,
					name: 'media',
					value: '(max-width: 767px)',
				},
				{ op: MUTATION_OP.CREATE_EL, nodeId: 4, tagName: 'img' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 4,
					name: 'src',
					value:
						'https://b.stripecdn.com/mkt-ssr-statics/assets/./wave-fallback-desktop-1x.webp',
				},
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 3 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 4 },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			]);
			viewport.flush();
			await flushMicrotasks(10);

			const sources = findElementsByTag(env.shadowRoot, 'SOURCE');
			const imgs = findElementsByTag(env.shadowRoot, 'IMG');
			assert.equal(sources.length, 2);
			assert.equal(imgs.length, 1);

			// Non-matching mobile <source> must be skipped despite srcset arriving before media.
			assert.equal(sources[0].getAttribute('media'), 'all');
			assert.equal(
				sources[0].getAttribute('srcset'),
				'blob:https://host.local/wave-desktop-1x 1x',
			);
			assert.equal(sources[1].getAttribute('media'), 'not all');
			assert.equal(sources[1].getAttribute('srcset'), null);
			assert.equal(
				imgs[0].getAttribute('src'),
				'blob:https://host.local/wave-desktop-1x',
			);
			assert.deepEqual(fetches, [
				{
					absUrl:
						'https://b.stripecdn.com/mkt-ssr-statics/assets/wave-fallback-desktop-1x.webp',
					highPriority: true,
				},
			]);

			// Resizing to mobile width flushes the previously skipped mobile <source> srcset.
			viewport.setViewportSize(500, 700);
			await flushMicrotasks(10);
			assert.equal(sources[1].getAttribute('media'), 'all');
			assert.equal(
				sources[1].getAttribute('srcset'),
				'blob:https://host.local/wave-mobile-1x 1x',
			);

			// A skipped <source> whose blob is already cached resolves synchronously when resized to match.
			viewport.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 5, tagName: 'source' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 5,
					name: 'srcset',
					value:
						'https://b.stripecdn.com/mkt-ssr-statics/assets/./wave-fallback-desktop-1x.webp 1x',
				},
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 5,
					name: 'media',
					value: '(min-width: 1264px)',
				},
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 5 },
			]);
			viewport.flush();
			const cachedSource = viewport.getNode(5);
			assert.equal(cachedSource.getAttribute('media'), 'not all');
			assert.equal(cachedSource.getAttribute('srcset'), null);

			viewport.setViewportSize(1280, 800);
			assert.equal(cachedSource.getAttribute('media'), 'all');
			assert.equal(
				cachedSource.getAttribute('srcset'),
				'blob:https://host.local/wave-desktop-1x 1x',
			);
		} finally {
			viewport.dispose();
		}
	});
});
