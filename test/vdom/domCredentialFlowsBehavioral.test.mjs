import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLoginStatus() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { loginStatus } from './src/inject/dom/credentialFlows.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'stub-inject-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/modules\/Proxy$/ }, () => ({
						path: 'stub:Proxy',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/modules\/Unroute$/ }, () => ({
						path: 'stub:Unroute',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/modules\/WebTransport$/ }, () => ({
						path: 'stub:WebTransport',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/rewriter$/ }, () => ({
						path: 'stub:rewriter',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/loadGrants$/ }, () => ({
						path: 'stub:loadGrants',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/modules\/Credentials$/ }, () => ({
						path: 'stub:Credentials',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /^stub:Proxy$/, namespace: 'stub' }, () => ({
						contents: `export const requiredArgumentsMessage = (got, need, iface, fn) => \`Failed to execute '\${fn}' on '\${iface}': \${need} argument required, but only \${got} present.\`;`,
						loader: 'js',
					}));
					build.onLoad({ filter: /^stub:Unroute$/, namespace: 'stub' }, () => ({
						contents: `export const scopePrefix = () => '';`,
						loader: 'js',
					}));
					build.onLoad(
						{ filter: /^stub:WebTransport$/, namespace: 'stub' },
						() => ({
							contents: `export const later = () => {}; export const now = () => 0; export const random = () => 0;`,
							loader: 'js',
						}),
					);
					build.onLoad(
						{ filter: /^stub:rewriter$/, namespace: 'stub' },
						() => ({
							contents: `export const getPublicSuffix = () => '';`,
							loader: 'js',
						}),
					);
					build.onLoad(
						{ filter: /^stub:loadGrants$/, namespace: 'stub' },
						() => ({
							contents: `export const loadFetch = async () => null; export const loadSource = async () => null;`,
							loader: 'js',
						}),
					);
					build.onLoad(
						{ filter: /^stub:Credentials$/, namespace: 'stub' },
						() => ({
							contents: `export const DECLINED = Symbol('declined');`,
							loader: 'js',
						}),
					);
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('loginStatus accepts logged-in/logged-out and rejects missing or invalid LoginStatus values', async () => {
	const { loginStatus } = await loadLoginStatus();
	const mkTypeError = (msg) => new TypeError(msg);

	assert.equal(
		await loginStatus(['logged-in'], Promise, mkTypeError),
		undefined,
	);
	assert.equal(
		await loginStatus(['logged-out'], Promise, mkTypeError),
		undefined,
	);

	await assert.rejects(
		() => loginStatus([], Promise, mkTypeError),
		(err) => {
			assert.ok(err instanceof TypeError);
			assert.match(err.message, /setStatus.*NavigatorLogin.*1 argument/);
			return true;
		},
	);

	await assert.rejects(
		() => loginStatus(['pending'], Promise, mkTypeError),
		(err) => {
			assert.ok(err instanceof TypeError);
			assert.match(
				err.message,
				/The provided value 'pending' is not a valid enum value of type LoginStatus\./,
			);
			return true;
		},
	);
});
