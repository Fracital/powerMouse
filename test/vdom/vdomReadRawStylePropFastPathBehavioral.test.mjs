import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const src = fs.readFileSync(path.resolve('src/vdom/VirtualDOM.ts'), 'utf8');
const start = src.indexOf('const VDOM_IMPORTANT_SUFFIX_RE =');
const end = src.indexOf('\nconst CAMEL_TO_KEBAB_CACHE_MAX =');
assert.ok(start >= 0 && end > start, 'readRawStyleProp block not found');
assert.ok(
	!src.includes('vdomStylePropRegexCache'),
	'vdomStylePropRegexCache must be removed',
);

const built = esbuild.transformSync(
	`${src.slice(start, end)}\nexport { readRawStyleProp };`,
	{ loader: 'ts', target: 'es2022' },
);
const { readRawStyleProp } = await import(
	`data:text/javascript;base64,${Buffer.from(built.code).toString('base64')}`
);

function refReadRawStyleProp(lowerRaw, prop) {
	const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`);
	const m = re.exec(lowerRaw);
	if (!m) return '';
	return m[1].replace(/\s*!important\s*$/i, '').trim();
}

test('readRawStyleProp matches regex semantics across edge cases', () => {
	const cases = [
		['display:none', 'display'],
		['  display : none !important ; color: red', 'display'],
		['color: red; my-display: block; display: flex;', 'display'],
		['content: "display: none"; display: block', 'display'],
		['display:; display: block', 'display'],
		['display:   ; display: none', 'display'],
		['display:   ', 'display'],
		['color: red; font-size: 12px; visibility: hidden;', 'visibility'],
		['color: red; font-size: 12px; opacity: 0.5;', 'display'],
		['my-display: 1; x-display: 2; z-display: 3', 'display'],
		[
			'color: red; position: absolute; top: 0; left: 0; width: 100%; height: 100%; display: none !important;',
			'display',
		],
		['', 'display'],
		['display', 'display'],
		['display:', 'display'],
		['a:b; display\t:\n\r\f flex\t ;', 'display'],
		['content-visibility: auto !important', 'content-visibility'],
		['opacity: 0', 'opacity'],
	];
	for (const [raw, prop] of cases) {
		assert.equal(
			readRawStyleProp(raw, prop),
			refReadRawStyleProp(raw, prop),
			JSON.stringify([raw, prop]),
		);
	}
});
