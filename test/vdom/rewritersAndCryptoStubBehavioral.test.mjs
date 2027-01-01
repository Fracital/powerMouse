import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entryPoint, label) {
	const outDir = join(
		tmpdir(),
		`stomp-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${label}.mjs`);
	await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('rewriters: throws before registration and returns merged providers after provideRewriters', async () => {
	const { mod, cleanup } = await loadModule('src/rewriters.ts', 'rewriters');
	try {
		assert.throws(
			() => mod.rewriter('modifyJS'),
			/this bundle has no modifyJS/,
		);
		assert.throws(
			() => mod.rewriter('modifyCSS'),
			/this bundle has no modifyCSS/,
		);
		assert.throws(
			() => mod.rewriter('singleExpression'),
			/this bundle has no singleExpression/,
		);

		const jsFn = (code) => `js:${code}`;
		const cssFn = (code) => `css:${code}`;
		const exprFn = (code) => code === '1+1';
		mod.provideRewriters({ modifyJS: jsFn });
		assert.equal(mod.rewriter('modifyJS'), jsFn);
		assert.throws(
			() => mod.rewriter('modifyCSS'),
			/this bundle has no modifyCSS/,
		);

		mod.provideRewriters({ modifyCSS: cssFn, singleExpression: exprFn });
		assert.equal(mod.rewriter('modifyJS'), jsFn);
		assert.equal(mod.rewriter('modifyCSS'), cssFn);
		assert.equal(mod.rewriter('singleExpression')('1+1'), true);
	} finally {
		cleanup();
	}
});

test('cryptoStub: throws loud error on property read, call, and construct', async () => {
	const { mod, cleanup } = await loadModule('src/cryptoStub.ts', 'cryptoStub');
	try {
		const stub = mod.default;
		assert.throws(() => stub.AES, /lite inject bundle carries no crypto codec/);
		assert.throws(() => stub.enc, /lite inject bundle carries no crypto codec/);
		assert.throws(() => stub(), /lite inject bundle carries no crypto codec/);
		assert.throws(
			() => new stub(),
			/lite inject bundle carries no crypto codec/,
		);
	} finally {
		cleanup();
	}
});
