import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					rewriteModuleWorkerSpecifiers,
					discoverModuleWorkerDependencies,
				} from './src/vdom/WorkerPlatformApis.ts';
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

test('scanModuleWorkerSource early return preserves exact parity for plain and ESM sources', async () => {
	const { rewriteModuleWorkerSpecifiers, discoverModuleWorkerDependencies } =
		await loadModule();
	const resolve = (spec) =>
		spec.startsWith('.') ? `https://example.com/${spec.slice(2)}` : null;

	// Plain JS with neither 'import' nor 'export'.
	const plain = 'const x = 1; function add(a, b) { return a + b; }\n';
	assert.equal(
		rewriteModuleWorkerSpecifiers(plain, 'https://example.com/w.js', resolve),
		plain,
	);
	assert.deepEqual(
		discoverModuleWorkerDependencies(
			plain,
			'https://example.com/w.js',
			resolve,
		),
		[],
	);

	// Real ESM with import/export/import.meta still rewrites and discovers specifiers.
	const esm = `import { a } from './a.js';\nexport { b } from './b.js';\nconst u = import.meta.url;\n`;
	const rewritten = rewriteModuleWorkerSpecifiers(
		esm,
		'https://example.com/w.js',
		resolve,
	);
	assert.ok(rewritten.includes('https://example.com/a.js'));
	assert.ok(rewritten.includes('https://example.com/b.js'));
	assert.ok(rewritten.includes('"https://example.com/w.js"'));
	const deps = discoverModuleWorkerDependencies(
		esm,
		'https://example.com/w.js',
		resolve,
	);
	assert.ok(deps.includes('https://example.com/a.js'));
	assert.ok(deps.includes('https://example.com/b.js'));
});

test('rewriteModuleWorkerSpecifiers and discoverModuleWorkerDependencies early-return beats scanning on 35KB plain JS (15r paired/rotated)', async () => {
	const { rewriteModuleWorkerSpecifiers, discoverModuleWorkerDependencies } =
		await loadModule();
	const chunk = 'const compute = (a, b) => { return a * 3 + b * 7 - 1; };\n';
	const plain = chunk.repeat(600);
	const withImport = plain + 'const k = "import";\n';

	let sink = 0;
	for (let i = 0; i < 6; i++) {
		sink += rewriteModuleWorkerSpecifiers(
			plain,
			'https://example.com/w.js',
		).length;
		sink += rewriteModuleWorkerSpecifiers(
			withImport,
			'https://example.com/w.js',
		).length;
		sink += discoverModuleWorkerDependencies(
			plain,
			'https://example.com/w.js',
		).length;
	}
	const tf = [];
	const ts = [];
	const iters = 25;
	for (let r = 0; r < 15; r++) {
		const mf = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				sink += rewriteModuleWorkerSpecifiers(
					plain,
					'https://example.com/w.js',
				).length;
			}
			return ((performance.now() - t0) * 1000) / iters;
		};
		const ms = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				sink += rewriteModuleWorkerSpecifiers(
					withImport,
					'https://example.com/w.js',
				).length;
			}
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			ts.push(ms());
			tf.push(mf());
		} else {
			tf.push(mf());
			ts.push(ms());
		}
	}
	ts.sort((a, b) => a - b);
	tf.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		tf[7] < ts[7],
		`expected early-return p50 (${tf[7].toFixed(2)}us) < scanned p50 (${ts[7].toFixed(2)}us)`,
	);
});
