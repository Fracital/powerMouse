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

const { functionMark, holderStatement, sourceKey } = await loadModule(
	'src/functionSource.ts',
);
const { DEFAULT_NAMES, attributeMarker, helperNames, mintClientName } =
	await loadModule('src/helperNames.ts');

describe('src/functionSource sourceKey, functionMark, and holderStatement', () => {
	test('generates 9-char base-36 keys, base-36 marks, and single-line escaping holders', () => {
		const k1 = sourceKey('function a() { return 1; }');
		const k2 = sourceKey('function b() { return 2; }');
		assert.match(k1, /^[0-9a-z]{9}$/);
		assert.notEqual(k1, k2);
		assert.equal(functionMark(k1, 10, 46), `/*${k1}.a.10*/`);

		const src = 'const s = "a*b<c\nd\re\u2028f\u2029</script>";';
		const stmt = holderStatement('$s$j', k1, src);
		assert.ok(stmt);
		assert.equal(stmt.includes('\n'), false);
		assert.equal(stmt.includes('\r'), false);
		assert.equal(stmt.includes('\u2028'), false);
		assert.equal(stmt.includes('\u2029'), false);
		assert.equal(stmt.toLowerCase().includes('</script'), false);
		assert.ok(stmt.startsWith(`0..$s$j?.src("${k1}",`));
	});
});

describe('src/helperNames helperNames, attributeMarker, and mintClientName', () => {
	test('falls back on null/empty config, generates collision-free markers, and mints unique client names', () => {
		assert.deepEqual(helperNames(null), DEFAULT_NAMES);
		assert.deepEqual(helperNames({ names: { access: '' } }), DEFAULT_NAMES);
		assert.equal(
			helperNames({ names: { access: '$custom' } }).access,
			'$custom',
		);

		assert.equal(attributeMarker(DEFAULT_NAMES.access), 's_o:');
		const m1 = attributeMarker('$a1');
		const m2 = attributeMarker('$a2');
		assert.notEqual(m1, m2);
		assert.match(m1, /^s[0-9a-z]+:$/);

		const c1 = mintClientName();
		const c2 = mintClientName([c1]);
		assert.match(c1, /^\$[A-Za-z0-9_]{16}$/);
		assert.notEqual(c1, c2);
	});
});
