import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadPrewrite() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					scriptPreamble,
					handlerPreamble,
					packRewrite,
					packStyle,
					unpackStyle,
				} from './src/prewrite.ts';
				export { holderStatement, sourceKey } from './src/functionSource.ts';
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

const pw = await loadPrewrite();

describe('src/prewrite.ts packing and unpacking', () => {
	test('packStyle and unpackStyle handle threshold, identical, partial, and mostly-changed CSS', () => {
		const small = '.a { color: red; }';
		assert.equal(pw.packStyle(small, small), small);
		assert.equal(pw.unpackStyle(small, small), small);

		const unit = '.item { color: red; background: white; }\n';
		const big = unit.repeat(500);
		assert.ok(big.length > 16384);

		const same = pw.packStyle(big, big);
		assert.deepEqual(same, [[0, big.length]]);
		assert.equal(pw.unpackStyle(big, same), big);

		const modified = `${big.slice(0, unit.length * 10)}.changed { color: blue; }\n${big.slice(unit.length * 11)}`;
		const packed = pw.packStyle(big, modified);
		assert.equal(Array.isArray(packed), true);
		assert.equal(pw.unpackStyle(big, packed), modified);

		const mostlyChanged = '.z { padding: 1px; }\n'.repeat(1000);
		assert.equal(pw.packStyle(big, mostlyChanged), mostlyChanged);
	});

	test('packRewrite handles classic preamble+holder, preamble-only, module holder, and fallback', () => {
		const source = 'function f() { return 1; }';
		const access = '$s$j';
		const key = pw.sourceKey(source);
		const pre = pw.scriptPreamble(source);
		const holder = pw.holderStatement(access, key, source);

		const classicFull = `/*lead*/${pre}${holder}run();`;
		const [cRest, cAt, cHolder] = pw.packRewrite(
			'c',
			source,
			classicFull,
			access,
		);
		assert.equal(cRest, '/*lead*/run();');
		assert.equal(cAt, 8);
		assert.equal(cHolder, key);

		const classicPreOnly = `${pre}run();`;
		assert.deepEqual(pw.packRewrite('c', source, classicPreOnly, access), [
			'run();',
			0,
			0,
		]);

		const modWithHolder = `import "a";${holder}export const x = 1;`;
		assert.deepEqual(pw.packRewrite('m', source, modWithHolder, access), [
			'import "a";export const x = 1;',
			11,
			key,
		]);

		assert.deepEqual(pw.packRewrite('c', source, 'raw();', access), [
			'raw();',
			-1,
			0,
		]);
		assert.equal(
			pw.handlerPreamble('$s$j', 'k1'),
			'if(0..$s$j.csp(this,"k1"))return;',
		);
	});
});
