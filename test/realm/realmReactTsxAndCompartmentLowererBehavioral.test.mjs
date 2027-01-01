import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('reactTsxRuntime transformReactTsx handles directives, TS stripping, JSX entities, and enums', () => {
	const { transformReactTsx } = loadTs('src/realm/reactTsxRuntime.ts');

	const res = transformReactTsx(
		`"use client";
interface Props { label: string }
enum Color { Red = 1, Blue = 2 }
export function App(props: Props) {
	return <div title="a&amp;b"><span>{props.label}</span><span>{Color.Blue}</span></div>;
}`,
		{ jsxRuntime: 'automatic', filename: 'App.tsx' },
	);
	assert.equal(res.isClientModule, true);
	assert.equal(res.usedJsxs, true);
	assert.doesNotMatch(res.code, /interface Props/);
	assert.match(res.code, /_jsxs\(/);
	assert.match(res.code, /a&b/);
	assert.match(res.code, /Color/);

	const classic = transformReactTsx(
		'export const El = () => <><span>hi</span></>;',
		{ runtime: 'classic', filename: 'Frag.tsx' },
	);
	assert.equal(classic.runtime, 'classic');
	assert.match(classic.code, /React\.createElement\(React\.Fragment,/);
});

test('compartmentLowerer lowers scripts, caches results, bails out on with/eval, and rewrites typeof document.all', () => {
	const {
		clearCompartmentLowerCache,
		getCompartmentLowerCacheSize,
		lowerCompartmentScript,
		rewriteTypeofDocumentAll,
	} = loadTs('src/realm/compartmentLowerer.ts');

	clearCompartmentLowerCache();
	assert.equal(getCompartmentLowerCacheSize(), 0);

	const r1 = lowerCompartmentScript('const x = window.foo + 1;');
	assert.equal(r1.prelowered, true);
	assert.ok(getCompartmentLowerCacheSize() >= 1);

	const r2 = lowerCompartmentScript('const x = window.foo + 1;');
	assert.equal(r2.code, r1.code);

	assert.equal(
		lowerCompartmentScript('with (obj) { a = 1; }').prelowered,
		false,
	);
	assert.equal(lowerCompartmentScript('eval("1+1");').prelowered, false);

	const rewritten = rewriteTypeofDocumentAll(
		'const a = typeof document.all; const b = "typeof document.all";',
	);
	assert.doesNotMatch(rewritten, /const a = typeof document\.all;/);
	assert.match(rewritten, /"typeof document\.all"/);

	clearCompartmentLowerCache();
	assert.equal(getCompartmentLowerCacheSize(), 0);
});
