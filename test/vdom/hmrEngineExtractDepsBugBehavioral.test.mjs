import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadHmr() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { extractModuleDependencies } from './src/kernel/HmrEngine.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		'#' +
		++harnessId;
	return import(url);
}

test('extractModuleDependencies skips commented imports and captures static dynamic import()', async () => {
	const { extractModuleDependencies } = await loadHmr();
	const source = [
		'// import ignored from "./line-comment.js";',
		'/* import ignored2 from "./block-comment.js";',
		'   require("./block-req.js"); */',
		'import a from "./static.js";',
		'export { b } from "./reexport.js";',
		'const c = require("./cjs.js");',
		'const url = "https://example.com";',
		'const d = await import("./dyn.js");',
		'const e = await import("./dyn-json.json", { with: { type: "json" } });',
		'const f = await import(expr);',
		'export default { a, b, c, d, e, f, url };',
	].join('\n');

	const deps = extractModuleDependencies(source);
	assert.deepEqual(
		new Set(deps),
		new Set([
			'./static.js',
			'./reexport.js',
			'./cjs.js',
			'./dyn.js',
			'./dyn-json.json',
		]),
	);
});
