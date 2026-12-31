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
					discoverClassicWorkerImportScripts,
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

test('discoverModuleWorkerDependencies and rewriteModuleWorkerSpecifiers handle static and dynamic imports', async () => {
	const { discoverModuleWorkerDependencies, rewriteModuleWorkerSpecifiers } =
		await loadModule();

	const source = `
		import x from './a.js';
		import './b.js';
		import './a.js';
		// import './ignored-comment.js';
		const str = "import './ignored-string.js'";
		export const load = () => import('./c.js');
		export const dyn = (p) => import(p);
		import 'data:text/javascript,export default 1';
	`;
	const base = 'https://app.test/workers/main.js';

	assert.deepEqual(discoverModuleWorkerDependencies(source, base), [
		'https://app.test/workers/a.js',
		'https://app.test/workers/b.js',
		'https://app.test/workers/c.js',
	]);

	const rewritten = rewriteModuleWorkerSpecifiers(
		source,
		base,
		(spec) => (spec.startsWith('./') ? `blob:mapped:${spec.slice(2)}` : null),
		{ dynamicImportHelper: '__dynImport' },
	);
	assert.match(rewritten, /import x from 'blob:mapped:a\.js'/);
	assert.match(rewritten, /import 'blob:mapped:b\.js'/);
	assert.match(rewritten, /import\('blob:mapped:c\.js'\)/);
	assert.match(
		rewritten,
		/__dynImport\(p,\s*"https:\/\/app\.test\/workers\/main\.js"\)/,
	);
	assert.match(rewritten, /ignored-comment\.js/);
	assert.match(rewritten, /ignored-string\.js/);
});

test('discoverClassicWorkerImportScripts finds direct literals and webpack 5 chunk maps', async () => {
	const { discoverClassicWorkerImportScripts } = await loadModule();

	assert.deepEqual(
		discoverClassicWorkerImportScripts(
			'console.log(1);',
			'https://app.test/w.js',
		),
		[],
	);

	const source = `
		importScripts('./one.js', "two.js", './one.js');
		importScripts(\`./\${dynamic}.js\`);
		i.p="/assets/";
		i.u=e=>""+({10:"chunkA",20:"chunkB"})[e]+".js";
	`;
	assert.deepEqual(
		discoverClassicWorkerImportScripts(source, 'https://app.test/workers/w.js'),
		[
			'https://app.test/workers/one.js',
			'https://app.test/workers/two.js',
			'https://app.test/assets/chunkA.js',
			'https://app.test/assets/chunkB.js',
		],
	);
});
