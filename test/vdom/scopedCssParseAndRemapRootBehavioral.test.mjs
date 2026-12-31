import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				parseDeclarations,
				parseStylesheet,
				remapRootSelector,
			} from './src/vdom/ScopedCSS.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { parseDeclarations, parseStylesheet, remapRootSelector } = mod;

describe('src/vdom/ScopedCSS.ts parseDeclarations, parseStylesheet, and remapRootSelector behavioral', () => {
	test('parseDeclarations handles !important, custom properties, quoted delimiters, and parens', () => {
		const decls = parseDeclarations(
			'color: red !important; --MyVar: "a;b:c"; background: url(data:image/png;base64,abc); ;',
		);
		assert.equal(decls.length, 3);
		assert.deepEqual(decls[0], {
			property: 'color',
			value: 'red',
			important: true,
		});
		assert.deepEqual(decls[1], {
			property: '--MyVar',
			value: '"a;b:c"',
			important: false,
		});
		assert.deepEqual(decls[2], {
			property: 'background',
			value: 'url(data:image/png;base64,abc)',
			important: false,
		});
	});

	test('parseStylesheet strips comments and parses at-rules, style rules, and nested blocks', () => {
		const rules = parseStylesheet(`
			/* leading comment */
			@import url("a.css");
			.card {
				color: blue;
				&:hover {
					color: green;
				}
			}
			@media (min-width: 600px) {
				.card { padding: 8px; }
			}
		`);
		assert.equal(rules.length, 3);
		assert.equal(rules[0].type, 'at-rule');
		assert.equal(rules[0].name, 'import');
		assert.equal(rules[0].prelude, 'url("a.css")');

		assert.equal(rules[1].type, 'style');
		assert.equal(rules[1].selectorText, '.card');
		assert.equal(rules[1].declarations.length, 1);
		assert.equal(rules[1].nestedRules.length, 1);
		assert.equal(rules[1].nestedRules[0].selectorText, '&:hover');

		assert.equal(rules[2].type, 'at-rule');
		assert.equal(rules[2].name, 'media');
		assert.equal(rules[2].prelude, '(min-width: 600px)');
		assert.equal(rules[2].block.length, 1);
		assert.equal(rules[2].block[0].selectorText, '.card');
	});

	test('remapRootSelector remaps :root, html, body and preserves attribute selectors', () => {
		assert.equal(remapRootSelector(':root'), '.vdom-html');
		assert.equal(remapRootSelector('html'), 'div:where(.vdom-html)');
		assert.equal(remapRootSelector('body'), 'div:where(.vdom-body)');
		assert.equal(
			remapRootSelector('html.dark > body .item'),
			'div:where(.vdom-html).dark > div:where(.vdom-body) .item',
		);
		assert.equal(
			remapRootSelector('[data-tag="body"] .inner'),
			'[data-tag="body"] .inner',
		);
		assert.equal(
			remapRootSelector('html > body', 'h-cls', 'b-cls'),
			'div:where(.h-cls) > div:where(.b-cls)',
		);
	});
});
