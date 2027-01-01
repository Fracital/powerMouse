import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					parseDeclarations,
					parseStylesheet,
					remapShadowRootSelector,
					rewriteFontShorthandValue,
					rewriteFontFamilyValue,
					rewriteAnimationValue,
					makeSafeCssPrefix,
					namespaceCustomPropertyName,
					scopeViewportUnitsInValue,
				} from './src/vdom/ScopedCSS.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const css = await loadScopedCss();

describe('ScopedCSS parser and helper edge cases', () => {
	test('parseDeclarations handles important flags, quoted semicolons, and empty entries', () => {
		const decls = css.parseDeclarations(
			' ; color: red !important; content: "a;b:c"; --x: 1 !IMPORTANT ; background: url(https://a.test/x.png) ',
		);
		assert.deepEqual(decls, [
			{ property: 'color', value: 'red', important: true },
			{ property: 'content', value: '"a;b:c"', important: false },
			{ property: '--x', value: '1', important: true },
			{
				property: 'background',
				value: 'url(https://a.test/x.png)',
				important: false,
			},
		]);
	});

	test('parseStylesheet parses statement, block, declaration, raw, scope, and nested rules', () => {
		const sheet = css.parseStylesheet(`
			/* leading comment */
			@import url("https://cdn.test/a.css");
			@media (min-width: 600px) {
				.card {
					color: blue;
					&:hover { color: navy; }
				}
			}
			@supports (display: grid) {
				.grid { display: grid; }
			}
			@scope (.root) to (.stop) {
				color: green;
				.item { padding: 4px; }
			}
			@font-face {
				font-family: "Demo";
				src: url("./demo.woff2");
			}
			@keyframes pulse {
				0% { opacity: 0; }
				100% { opacity: 1; }
			}
			.quoted::before { content: "} not a brace {"; }
			{ orphan: 1; }
		`);

		assert.equal(sheet[0].type, 'at-rule');
		assert.equal(sheet[0].name, 'import');
		assert.equal(sheet[0].block, null);
		assert.equal(sheet[0].rawBlock, null);
		assert.equal(sheet[0].declarations, null);

		assert.equal(sheet[1].name, 'media');
		assert.equal(sheet[1].block.length, 1);
		assert.equal(sheet[1].block[0].selectorText, '.card');
		assert.equal(sheet[1].block[0].nestedRules.length, 1);
		assert.equal(sheet[1].block[0].nestedRules[0].selectorText, '&:hover');

		assert.equal(sheet[2].name, 'supports');
		assert.equal(sheet[2].block[0].selectorText, '.grid');

		assert.equal(sheet[3].name, 'scope');
		assert.deepEqual(sheet[3].declarations, [
			{ property: 'color', value: 'green', important: false },
		]);
		assert.equal(sheet[3].block.length, 1);
		assert.equal(sheet[3].block[0].selectorText, '.item');

		assert.equal(sheet[4].name, 'font-face');
		assert.equal(sheet[4].declarations.length, 2);
		assert.equal(sheet[4].block, null);

		assert.equal(sheet[5].name, 'keyframes');
		assert.equal(sheet[5].prelude, 'pulse');
		assert.match(sheet[5].rawBlock, /100%/);

		assert.equal(sheet[6].type, 'style');
		assert.equal(sheet[6].selectorText, '.quoted::before');
		assert.equal(sheet[6].declarations[0].value, '"} not a brace {"');
		assert.equal(sheet.length, 7);
	});

	test('remapShadowRootSelector keeps host/slotted, remaps host-context inner, and skips attrs/quotes', () => {
		assert.equal(css.remapShadowRootSelector(':host(.open)'), ':host(.open)');
		assert.equal(
			css.remapShadowRootSelector('::slotted(span)'),
			'::slotted(span)',
		);
		assert.equal(
			css.remapShadowRootSelector(':host-context(html body.dark)'),
			':host-context(div:where(.vdom-html) div:where(.vdom-body).dark)',
		);
		assert.equal(
			css.remapShadowRootSelector('[data-x=":host-context(html)"]'),
			'[data-x=":host-context(html)"]',
		);
		assert.equal(
			css.remapShadowRootSelector(':host-context(body):not(.off)'),
			':host-context(div:where(.vdom-body)):not(.off)',
		);
		const def = css.remapShadowRootSelector('my-el:defined');
		assert.notEqual(def, 'my-el:defined');
	});

	test('font and animation rewriters handle empty maps, functions, quotes, and case', () => {
		const empty = new Map();
		assert.equal(
			css.rewriteFontFamilyValue('Inter, sans-serif', empty),
			'Inter, sans-serif',
		);
		assert.equal(
			css.rewriteFontShorthandValue('italic 14px/1.5 Inter, serif', empty),
			'italic 14px/1.5 Inter, serif',
		);
		assert.equal(
			css.rewriteAnimationValue('fade 1s ease', empty),
			'fade 1s ease',
		);

		const fontMap = new Map([
			['inter', 'vdom_s1_inter'],
			['open sans', 'vdom_s1_open_sans'],
		]);
		assert.equal(
			css.rewriteFontFamilyValue(
				'"Open Sans", var(--brand-font), inter, system-ui',
				fontMap,
			),
			'"vdom_s1_open_sans", var(--brand-font), "vdom_s1_inter", system-ui',
		);
		assert.equal(
			css.rewriteFontShorthandValue(
				'bold italic 16px/1.4 "Open Sans", Inter, sans-serif',
				fontMap,
			),
			'bold italic 16px/1.4 "vdom_s1_open_sans", "vdom_s1_inter", sans-serif',
		);
		assert.equal(
			css.rewriteFontShorthandValue(
				'calc(1rem + 2px)/2 Inter, sans-serif',
				fontMap,
			),
			'calc(1rem + 2px)/2 "vdom_s1_inter", sans-serif',
		);
		assert.equal(
			css.rewriteFontShorthandValue('medium Inter', fontMap),
			'medium  "vdom_s1_inter"',
		);

		const kfMap = new Map([
			['fade', 'vdom_s1_fade'],
			['slide in', 'vdom_s1_slide_in'],
		]);
		assert.equal(
			css.rewriteAnimationValue(
				'fade 0.3s cubic-bezier(0.4, 0, 0.2, 1) both, "slide in" 1s steps(4, end) infinite, unknown 2s linear',
				kfMap,
			),
			'vdom_s1_fade 0.3s cubic-bezier(0.4, 0, 0.2, 1) both, vdom_s1_slide_in 1s steps(4, end) infinite, unknown 2s linear',
		);
	});

	test('makeSafeCssPrefix, namespaceCustomPropertyName, and scopeViewportUnitsInValue handle edge cases', () => {
		assert.equal(css.makeSafeCssPrefix('tab-1_a'), 'vdom-tab-1_a');
		assert.equal(css.makeSafeCssPrefix('a:b/c.d'), 'vdom-a_b_c_d');

		assert.equal(css.namespaceCustomPropertyName('color', 'vdom-s1'), 'color');
		assert.equal(
			css.namespaceCustomPropertyName('--accent', 'vdom-s1'),
			'--vdom-s1-accent',
		);
		assert.equal(
			css.namespaceCustomPropertyName('--vdom-s1-accent', 'vdom-s1'),
			'--vdom-s1-accent',
		);

		assert.equal(
			css.scopeViewportUnitsInValue('100vw 50VH .5vmin 2e1vmax'),
			'100cqw 50cqh .5cqmin 2e1cqmax',
		);
		assert.equal(
			css.scopeViewportUnitsInValue('10dvw 20svh 30lvw 40dvmin 50lvmax'),
			'10cqw 20cqh 30cqw 40cqmin 50cqmax',
		);
		assert.equal(
			css.scopeViewportUnitsInValue('url(https://cdn.test/100vw.png) "100vh"'),
			'url(https://cdn.test/100vw.png) "100vh"',
		);
		assert.equal(
			css.scopeViewportUnitsInValue('foo100vw bar-20vh 10vwx'),
			'foo100vw bar-20vh 10vwx',
		);
	});
});
