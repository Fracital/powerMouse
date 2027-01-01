import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

async function loadTimers() {
	const res = await esbuild.build({
		entryPoints: [path.join(ROOT, 'src/inject/modules/Timers.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-timers-rewriter',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/rewriter$/ }, () => ({
						path: 'rewriter',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents:
							'export function modifyJS(code, _url, _cfg, kind) { return `/*${kind}*/${code}`; }',
						loader: 'js',
					}));
				},
			},
		],
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

test('TimersModule passes functions through, rewrites strings, and enforces TrustedTypes and CSP refusals', async () => {
	const { default: TimersModule } = await loadTimers();
	const calls = [];
	const proxyModule = {
		wrapFunction: (orig, handler) =>
			function (...args) {
				return handler(orig, this, args);
			},
	};
	let trustedResult = (v) => String(v);
	let cspBlocked = false;

	const globalObj = {
		setTimeout: (cb, ms) => {
			calls.push(['setTimeout', cb, ms]);
			return 11;
		},
		setInterval: (cb, ms) => {
			calls.push(['setInterval', cb, ms]);
			return 22;
		},
	};
	const client = {
		isWorker: false,
		baseURL: 'https://site.test/page',
		config: {},
		global: globalObj,
		getModule: () => proxyModule,
		trustedValue: (v) => trustedResult(v),
		codeEval: () => cspBlocked,
	};

	const mod = new TimersModule(client);
	mod.apply();

	const fn = () => {};
	assert.equal(globalObj.setTimeout(fn, 10), 11);
	assert.equal(calls[0][1], fn);

	assert.equal(globalObj.setInterval('tick()', 50), 22);
	assert.equal(calls[1][0], 'setInterval');
	assert.equal(calls[1][1], '/*generic*/tick()');

	trustedResult = () => null;
	assert.equal(globalObj.setTimeout('blocked()', 5), 0);
	assert.equal(calls.length, 2);

	trustedResult = (v) => String(v);
	cspBlocked = true;
	assert.equal(globalObj.setInterval('csp()', 5), 0);
	assert.equal(calls.length, 2);
});
