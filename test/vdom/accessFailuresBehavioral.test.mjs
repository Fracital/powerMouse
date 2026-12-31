import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadAccessFailures() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/accessFailures.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-access-failure-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\/errorMessages$/ }, () => ({
						path: 'stub:errorMessages',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/rewriter$/ }, () => ({
						path: 'stub:rewriter',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'stub:errorMessages') {
							return {
								contents: `
									export function messageOf(err) {
										return err && typeof err.message === 'string' ? err.message : String(err);
									}
								`,
								loader: 'js',
							};
						}
						return {
							contents: `
								export function printExpression(partial, part) {
									if (!partial || partial === 'FAIL') return null;
									const parsed = JSON.parse(partial);
									return parsed[part] ?? null;
								}
							`,
							loader: 'js',
						};
					});
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

function makeMessages() {
	return {
		client: { names: { access: '$s$' } },
		printed: new Map(),
		templates: new Map(),
		error: (msg) => new TypeError(msg),
	};
}

test('accessFailures.callee formats call and construct errors and falls back on spread/unprintable', async () => {
	const { accessFailures } = await loadAccessFailures();
	const messages = makeMessages();
	const thrown = new TypeError('fallback message');

	const callErr = accessFailures.callee(
		messages,
		false,
		thrown,
		JSON.stringify({ callee: 'obj.fn' }),
	);
	assert.equal(callErr.message, 'obj.fn is not a function');

	const newErr = accessFailures.callee(
		messages,
		true,
		thrown,
		JSON.stringify({ callee: 'obj.Ctor' }),
	);
	assert.equal(newErr.message, 'obj.Ctor is not a constructor');

	// Spread fallback keeps thrown message.
	const spreadErr = accessFailures.callee(
		messages,
		false,
		thrown,
		JSON.stringify({ callee: 'obj.fn', spread: '1' }),
	);
	assert.equal(spreadErr.message, 'fallback message');

	// Unprintable partial keeps thrown message.
	const nullErr = accessFailures.callee(messages, false, thrown, 'FAIL');
	assert.equal(nullErr.message, 'fallback message');
});

test('accessFailures.iterate formats call, bare, and value iteration errors and returns null when unprintable', async () => {
	const { accessFailures } = await loadAccessFailures();
	const messages = makeMessages();

	assert.equal(accessFailures.iterate(messages, 123, 'of', 'FAIL'), null);

	const callErr = accessFailures.iterate(
		messages,
		123,
		'of',
		JSON.stringify({ type: 'CallExpression', callee: 'getItems' }),
	);
	assert.match(callErr.message, /getItems/);
	assert.match(callErr.message, /not iterable/);

	const bareErr = accessFailures.iterate(
		messages,
		123,
		'array',
		JSON.stringify({ type: 'Identifier', value: 'myNum' }),
	);
	assert.match(bareErr.message, /myNum/);
	assert.match(bareErr.message, /not iterable/);

	const memberErr = accessFailures.iterate(
		messages,
		null,
		'spread',
		JSON.stringify({ type: 'MemberExpression', value: 'obj.items' }),
	);
	assert.match(memberErr.message, /obj\.items/);
	assert.match(memberErr.message, /not iterable/);
});

test('accessFailures.coerce formats destructuring errors for property, empty pattern, and parameter', async () => {
	const { accessFailures } = await loadAccessFailures();
	const messages = makeMessages();

	assert.equal(accessFailures.coerce(messages, null, 'FAIL'), null);

	const propErr = accessFailures.coerce(
		messages,
		null,
		JSON.stringify({ key: 'foo', init: 'user.profile' }),
	);
	assert.match(propErr.message, /'foo'/);
	assert.match(propErr.message, /'user\.profile'/);

	const emptyErr = accessFailures.coerce(
		messages,
		undefined,
		JSON.stringify({ key: '', init: 'emptyVal' }),
	);
	assert.match(emptyErr.message, /emptyVal/);

	const paramErr = accessFailures.coerce(
		messages,
		null,
		JSON.stringify({ key: 'id', init: '$s$a0' }),
	);
	assert.match(paramErr.message, /'id'/);
	assert.match(paramErr.message, /null/);
});
