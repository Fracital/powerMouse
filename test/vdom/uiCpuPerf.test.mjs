import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = resolve(import.meta.dirname, '../..');
const MAIN_CSS = resolve(ROOT, 'demo/public/pm/main.css');
const EXT_CSS = resolve(ROOT, 'demo/public/pm/extensions-page.css');
const MAIN_JS = resolve(ROOT, 'demo/public/pm/main.js');
const THEME_JS = resolve(ROOT, 'demo/public/pm/theme.js');

const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

describe('PowerMouse UI zero-GPU / CPU paint regressions', () => {
	const cssFiles = [
		['demo/public/pm/main.css', readFileSync(MAIN_CSS, 'utf8')],
		['demo/public/pm/extensions-page.css', readFileSync(EXT_CSS, 'utf8')],
	];

	it('has zero backdrop-filter rules in PowerMouse stylesheets', () => {
		for (const [name, raw] of cssFiles) {
			const css = stripCssComments(raw);
			assert.doesNotMatch(
				css,
				/(?:-webkit-)?backdrop-filter\s*:/i,
				`${name} must not use backdrop-filter (software rasterizer bottleneck)`,
			);
		}
	});

	it('has zero universal transition rules or transition: all in PowerMouse stylesheets', () => {
		for (const [name, raw] of cssFiles) {
			const css = stripCssComments(raw);
			assert.doesNotMatch(
				css,
				/(?:^|\})\s*\*\s*\{[^}]*transition\s*:\s*(?!none\b)/im,
				`${name} must not apply a universal * transition`,
			);
			assert.doesNotMatch(
				css,
				/transition(?:-property)?\s*:\s*[^;]*\ball\b/i,
				`${name} must not use transition: all`,
			);
			assert.doesNotMatch(
				css,
				/transition\s*:\s*(?:ease|linear|cubic-bezier|\d)/i,
				`${name} must specify explicit composited transition properties (never shorthand all)`,
			);
		}
	});

	it('has zero excessive will-change hints', () => {
		for (const [name, raw] of cssFiles) {
			const css = stripCssComments(raw);
			assert.doesNotMatch(
				css,
				/\bwill-change\s*:/i,
				`${name} should avoid will-change to conserve software compositor memory`,
			);
		}
	});

	it('applies CSS containment and content-visibility on independent panels and lists', () => {
		const mainCss = stripCssComments(cssFiles[0][1]);
		const extCss = stripCssComments(cssFiles[1][1]);

		assert.match(mainCss, /contain\s*:\s*layout\s+style\s+paint\s*;/);
		assert.match(mainCss, /contain\s*:\s*strict\s*;/);
		assert.match(mainCss, /content-visibility\s*:\s*auto\s*;/);
		assert.match(mainCss, /contain-intrinsic-size\s*:/);
		assert.match(
			mainCss,
			/\.hidden,\s*\[hidden\]\s*\{[^}]*animation\s*:\s*none/i,
		);

		assert.match(extCss, /contain\s*:\s*layout\s+style\s+paint\s*;/);
		assert.match(extCss, /content-visibility\s*:\s*auto\s*;/);
		assert.match(extCss, /contain-intrinsic-size\s*:/);
	});

	it('has clean JS syntax in main.js and theme.js', () => {
		for (const file of [MAIN_JS, THEME_JS]) {
			execFileSync(process.execPath, ['--check', file], {
				stdio: 'pipe',
			});
		}
	});

	it('batches DOM updates, coalesces resize/pointer events, and pauses hidden timers in main.js and theme.js', () => {
		const mainJs = readFileSync(MAIN_JS, 'utf8');
		const themeJs = readFileSync(THEME_JS, 'utf8');

		// DocumentFragment used for commits and bookmarks rendering
		assert.match(
			mainJs,
			/function renderCommits[\s\S]*?createDocumentFragment\(\)/,
		);
		assert.match(
			mainJs,
			/function renderBookmarks[\s\S]*?createDocumentFragment\(\)/,
		);
		// Uptime and polling respect document.hidden
		assert.match(
			mainJs,
			/function renderUptime\(\)\s*\{\s*if\s*\(document\.hidden\)\s*return;/,
		);
		// Submenu size caching and rAF coalescing
		assert.match(mainJs, /subMenuSizeCache/);
		assert.match(mainJs, /scheduleFitCommits/);
		// theme.js coalesces MutationObserver title-bar updates
		assert.match(themeJs, /schedulePaintTitleBar/);
	});
});
