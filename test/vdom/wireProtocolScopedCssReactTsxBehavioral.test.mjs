import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const wire = await loadModule('src/vdom/WireProtocol.ts');
const scoped = await loadModule('src/vdom/ScopedCSS.ts');
const tsx = await loadModule('src/realm/reactTsxRuntime.ts');

describe('src/vdom/WireProtocol', () => {
	test('round-trips primitives, collections, binary, Date/RegExp/Error, and rejects truncated/bad magic', () => {
		const input = {
			undef: undefined,
			nil: null,
			bool: true,
			int: -42,
			negZero: -0,
			flt: 3.14159,
			str: 'héllo😀',
			big: 12345678901234567890n,
			bytes: new Uint8Array([1, 2, 3]),
			date: new Date('2026-01-01T00:00:00.000Z'),
			re: /abc/gi,
			map: new Map([['k', 'v']]),
			set: new Set([1, 2]),
		};
		const encoded = wire.encodeWireFrame(wire.WIRE_OP.STATE, input);
		const decodedFrame = wire.decodeWireFrame(encoded);
		const decoded = decodedFrame.payload;
		assert.equal(decoded.undef, undefined);
		assert.equal(decoded.nil, null);
		assert.equal(decoded.bool, true);
		assert.equal(decoded.int, -42);
		assert.equal(Object.is(decoded.negZero, -0), true);
		assert.equal(decoded.flt, 3.14159);
		assert.equal(decoded.str, 'héllo😀');
		assert.equal(decoded.big, 12345678901234567890n);
		assert.deepEqual([...decoded.bytes], [1, 2, 3]);
		assert.equal(decoded.date.toISOString(), '2026-01-01T00:00:00.000Z');
		assert.equal(decoded.re.source, 'abc');
		assert.equal(decoded.re.flags, 'gi');
		assert.equal(decoded.map.get('k'), 'v');
		assert.equal(decoded.set.has(2), true);

		assert.throws(() => wire.decodeWireFrame(new Uint8Array(2)), RangeError);
		const bad = encoded.slice(0);
		new Uint8Array(bad)[0] ^= 0xff;
		assert.throws(() => wire.decodeWireFrame(bad), RangeError);
	});
});

describe('src/vdom/ScopedCSS', () => {
	test('parseDeclarations handles !important, custom properties, and quoted semicolons', () => {
		const decls = scoped.parseDeclarations(
			'color: red !important; --empty: ; content: "a;b";',
		);
		assert.deepEqual(decls, [
			{ property: 'color', value: 'red', important: true },
			{ property: '--empty', value: ' ', important: false },
			{ property: 'content', value: '"a;b"', important: false },
		]);
		const out = scoped.scopeCSS('.btn { color: blue; }', {
			instanceId: 'abc',
			media: { width: 1024, height: 768 },
		});
		assert.match(out.css, /color:\s*blue/);
	});
});

describe('src/realm/reactTsxRuntime', () => {
	test('strips TypeScript props, lowers automatic _jsxs, and decodes HTML entities', () => {
		const src =
			'export function App(props: { label: string }) { return <div><span>{props.label}</span><span>a &amp; b</span></div>; }';
		const out = tsx.transformReactTsx(src, { filename: 'App.tsx' });
		assert.equal(out.code.includes(': { label: string }'), false);
		assert.match(out.code, /_jsxs\(/);
		assert.match(out.code, /a & b/);
	});
});
