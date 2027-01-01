import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadReactTsxRuntime() {
	const res = await esbuild.build({
		entryPoints: ['src/realm/reactTsxRuntime.ts'],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('transformReactTsx handles automatic mode, directives, TS stripping, and entity decoding', async () => {
	const { transformReactTsx } = await loadReactTsxRuntime();
	const out = transformReactTsx(
		`
		'use client';
		interface Props { label: string; }
		export function Card({ label }: Props) {
			return <div data-ok={1 < 2}><span>{label}</span><span>A &amp; B &#x1F600;</span></div>;
		}
		`,
		{ filename: 'Card.tsx', runtime: 'automatic' },
	);
	assert.equal(out.isClientModule, true);
	assert.deepEqual(out.directives, ['use client']);
	assert.doesNotMatch(out.code, /interface Props/);
	assert.match(out.code, /_jsxs/);
	assert.match(out.code, /A & B/);
	assert.match(out.code, /\u{1F600}/u);
});

test('transformReactTsx handles classic mode Fragment, spread props, and enum lowering', async () => {
	const { transformReactTsx } = await loadReactTsxRuntime();
	const out = transformReactTsx(
		`
		enum Kind { A = 1, B = 2 }
		export function View(props: any) {
			return <><div {...props}>{Kind.A}</div></>;
		}
		`,
		{ filename: 'View.tsx', runtime: 'classic' },
	);
	assert.match(out.code, /React\.Fragment/);
	assert.match(out.code, /Object\.assign\(\{\}, props/);
	assert.doesNotMatch(out.code, /\benum Kind\b/);
});

test('createFastRefreshRuntime and createReactRuntime manage families and element symbols', async () => {
	const {
		createFastRefreshRuntime,
		createReactRuntime,
		REACT_ELEMENT_TYPE,
		REACT_FRAGMENT_TYPE,
	} = await loadReactTsxRuntime();

	const refresh = createFastRefreshRuntime();
	const CompV1 = function Comp() {};
	const CompV2 = function Comp() {};
	refresh.register(CompV1, 'Card');
	refresh.register(CompV2, 'Card');
	refresh.performReactRefresh();
	const fam = refresh.getFamilyByID('Card');
	assert.ok(fam !== undefined);
	assert.equal(fam.current, CompV2);

	const rt = createReactRuntime();
	const el = rt.createElement(REACT_FRAGMENT_TYPE, { key: 'k' }, 'hi');
	assert.equal(el.$$typeof, REACT_ELEMENT_TYPE);
	assert.equal(el.type, REACT_FRAGMENT_TYPE);
	assert.equal(el.key, 'k');
	const ctx = rt.createContext('default-val');
	assert.equal(ctx._currentValue, 'default-val');
});
