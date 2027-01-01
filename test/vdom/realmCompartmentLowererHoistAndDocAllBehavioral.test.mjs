import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLowerer() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					lowerCompartmentScript,
					rewriteTypeofDocumentAll,
				} from './src/realm/compartmentLowerer.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('lowerCompartmentScript hoists vars/functions and bails on with or direct eval', async () => {
	const { lowerCompartmentScript } = await loadLowerer();

	const ok = lowerCompartmentScript(
		'var a = fn(1); function fn(x) { var y = x + 1; return y + ext; } this.out = a;',
	);
	assert.equal(ok.prelowered, true);
	assert.equal(typeof ok.code, 'string');
	assert.match(ok.code, /function fn/);
	assert.match(ok.code, /ext/);

	const withBail = lowerCompartmentScript('with (obj) { x = 1; }');
	assert.equal(withBail.prelowered, false);

	const evalBail = lowerCompartmentScript('var a = 1; eval("a");');
	assert.equal(evalBail.prelowered, false);
});

test('rewriteTypeofDocumentAll rewrites document.all forms and skips strings, comments, and other typeof', async () => {
	const { rewriteTypeofDocumentAll } = await loadLowerer();

	const r1 = rewriteTypeofDocumentAll('typeof document.all');
	assert.notEqual(r1, 'typeof document.all');
	assert.match(r1, /void 0/);

	const r2 = rewriteTypeofDocumentAll('typeof window.document.all');
	assert.notEqual(r2, 'typeof window.document.all');
	assert.match(r2, /void 0/);

	const r3 = rewriteTypeofDocumentAll('typeof document?.all');
	assert.notEqual(r3, 'typeof document?.all');
	assert.match(r3, /void 0/);

	assert.equal(rewriteTypeofDocumentAll('typeof x'), 'typeof x');
	assert.equal(
		rewriteTypeofDocumentAll('const s = "typeof document.all";'),
		'const s = "typeof document.all";',
	);
	assert.equal(
		rewriteTypeofDocumentAll('// typeof document.all\n1;'),
		'// typeof document.all\n1;',
	);
});
