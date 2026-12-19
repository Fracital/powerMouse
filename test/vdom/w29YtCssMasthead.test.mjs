import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}w29-yt-css-masthead-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/index.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { ScopedStyleEngine, parseHTMLDocument, scopeCSS } = await import(
	pathToFileURL(bundlePath).href
);

describe('Wave 29: YouTube computed styles, rolling number, and masthead CSS', () => {
	test('resolves rem font-size and line-height against html font-size (fixes yt-animated-rolling-number NaNpx)', () => {
		const doc = parseHTMLDocument(
			'<!doctype html><html><head></head><body><ytd-watch-info-text><yt-animated-rolling-number class="animatedRollingNumberHost"><span class="animatedRollingNumberDigits">1.1B</span></yt-animated-rolling-number></ytd-watch-info-text></body></html>',
			'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
		);
		const engine = new ScopedStyleEngine('yt-w29');
		engine.addStylesheet(`
			html { font-size: 10px; }
			.animatedRollingNumberHost {
				font-size: 1.4rem;
				line-height: 2rem;
				display: flex;
				overflow: hidden;
			}
		`);

		const html = doc.documentElement;
		const rn = doc.querySelector('yt-animated-rolling-number');
		const digits = doc.querySelector('.animatedRollingNumberDigits');
		assert.ok(html && rn && digits);

		const htmlCs = engine.getComputedStyle(html);
		assert.equal(htmlCs.getPropertyValue('font-size'), '10px');

		const rnCs = engine.getComputedStyle(rn);
		assert.equal(rnCs.getPropertyValue('font-size'), '14px');
		assert.equal(rnCs.getPropertyValue('line-height'), '20px');

		// YouTube parses lineHeight by stripping 'px' and multiplying digit indices.
		const parsedLh = Number(
			rnCs.getPropertyValue('line-height').replace('px', ''),
		);
		assert.equal(parsedLh, 20);
		assert.equal(Number.isNaN(parsedLh), false);

		// Descendant inherits computed 20px line-height and 14px font-size.
		const digitsCs = engine.getComputedStyle(digits);
		assert.equal(digitsCs.getPropertyValue('font-size'), '14px');
		assert.equal(digitsCs.getPropertyValue('line-height'), '20px');

		// toObject() matches getPropertyValue().
		const obj = rnCs.toObject();
		assert.equal(obj['font-size'], '14px');
		assert.equal(obj['line-height'], '20px');
	});

	test('resolves percentage root font-size, em nesting, unitless vs length line-height inheritance, font shorthand, and calc()', () => {
		const doc = parseHTMLDocument(
			`
			<!doctype html>
			<html>
				<body>
					<div id="parent">
						<span id="child"></span>
						<span id="unitless-child"></span>
					</div>
					<div id="shorthand"></div>
					<div id="calc-box"></div>
					<div id="vw-box"></div>
				</body>
			</html>
		`,
			'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
		);
		const engine = new ScopedStyleEngine('yt-w29-units');
		engine.addStylesheet(`
			:root { font-size: 62.5%; --rem-base: 10px; }
			#parent { font-size: 2em; line-height: 1.5; }
			#child { font-size: 0.5em; line-height: 2em; }
			#unitless-child { font-size: 2rem; }
			#shorthand { font: 500 1.4rem/2rem Roboto, Arial, sans-serif; }
			#calc-box {
				font-size: calc(1.4 * var(--rem-base));
				line-height: calc(2 * var(--rem-base));
				height: calc(1rem + 12px);
				margin-top: -0.5rem;
			}
			#vw-box { width: 100vw; height: 100%; }
		`);

		const parent = doc.querySelector('#parent');
		const child = doc.querySelector('#child');
		const unitlessChild = doc.querySelector('#unitless-child');
		const shorthand = doc.querySelector('#shorthand');
		const calcBox = doc.querySelector('#calc-box');
		const vwBox = doc.querySelector('#vw-box');
		assert.ok(
			parent && child && unitlessChild && shorthand && calcBox && vwBox,
		);

		// :root 62.5% -> 10px; #parent 2em -> 20px; unitless 1.5 * 20px -> 30px
		assert.equal(
			engine.getComputedStyle(parent).getPropertyValue('font-size'),
			'20px',
		);
		assert.equal(
			engine.getComputedStyle(parent).getPropertyValue('line-height'),
			'30px',
		);

		// #child 0.5em of 20px -> 10px; line-height 2em of 10px -> 20px
		assert.equal(
			engine.getComputedStyle(child).getPropertyValue('font-size'),
			'10px',
		);
		assert.equal(
			engine.getComputedStyle(child).getPropertyValue('line-height'),
			'20px',
		);

		// #unitless-child inherits unitless 1.5 and multiplies by its own 2rem (20px) -> 30px
		assert.equal(
			engine.getComputedStyle(unitlessChild).getPropertyValue('font-size'),
			'20px',
		);
		assert.equal(
			engine.getComputedStyle(unitlessChild).getPropertyValue('line-height'),
			'30px',
		);

		// font shorthand 1.4rem/2rem
		assert.equal(
			engine.getComputedStyle(shorthand).getPropertyValue('font-size'),
			'14px',
		);
		assert.equal(
			engine.getComputedStyle(shorthand).getPropertyValue('line-height'),
			'20px',
		);

		// calc() with var() and rem
		const calcCs = engine.getComputedStyle(calcBox);
		assert.equal(calcCs.getPropertyValue('font-size'), '14px');
		assert.equal(calcCs.getPropertyValue('line-height'), '20px');
		assert.equal(calcCs.getPropertyValue('height'), '22px');
		assert.equal(calcCs.getPropertyValue('margin-top'), '-5px');

		// Viewport/percentage width & height remain untouched for layout fallbacks.
		const vwCs = engine.getComputedStyle(vwBox);
		assert.equal(vwCs.getPropertyValue('width'), '100vw');
		assert.equal(vwCs.getPropertyValue('height'), '100%');
	});

	test('defaults unset font-size to 16px and unset line-height to normal', () => {
		const doc = parseHTMLDocument(
			'<!doctype html><html><body><div id="plain"></div></body></html>',
			'https://www.youtube.com/',
		);
		const engine = new ScopedStyleEngine('yt-w29-defaults');
		const plain = doc.querySelector('#plain');
		assert.ok(plain);

		const cs = engine.getComputedStyle(plain);
		assert.equal(cs.getPropertyValue('font-size'), '16px');
		assert.equal(cs.getPropertyValue('line-height'), 'normal');
	});

	test('preserves YouTube masthead-finish, [hidden], ytd-app[...], and :not(...) selectors in scopeCSS', () => {
		const css = `
			#masthead-skeleton-icons { display: flex; }
			ytd-masthead.masthead-finish #masthead-skeleton-icons { display: none; }
			[hidden] { display: none !important; }
			ytd-app[is-watch-page]:not([fullscreen]) ytd-masthead { position: fixed; }
		`;
		const scoped = scopeCSS(css, {
			instanceId: 'yt-mh',
			namespaceCustomProps: true,
			scopeViewportUnits: true,
		});
		assert.ok(
			scoped.css.includes(
				'ytd-masthead.masthead-finish #masthead-skeleton-icons { display: none; }',
			),
		);
		assert.ok(scoped.css.includes('[hidden] { display: none !important; }'));
		assert.ok(
			scoped.css.includes(
				'ytd-app[is-watch-page]:not([fullscreen]) ytd-masthead { position: fixed; }',
			),
		);
	});
});
