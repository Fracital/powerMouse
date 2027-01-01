import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const src = fs.readFileSync(
	path.resolve('src/vdom/WorkerDomBridge.ts'),
	'utf8',
);
const b64CharsStart = src.indexOf('const BASE64_CHARS =');
const b64CharsEnd = src.indexOf('\nfunction fallbackBtoa(');
const atobStart = src.indexOf('const ATOB_WS_STRIP_RE =');
const atobEnd = src.indexOf('\nfunction createBridgeDOMException(');
const cloneStart = src.indexOf('function safeClone<T>(');
const cloneEnd = src.indexOf('\n// Note: keep this helper');
const cloneEndFallback =
	cloneEnd > cloneStart
		? cloneEnd
		: src.indexOf('\nfunction ', cloneStart + 10);
assert.ok(
	b64CharsStart >= 0 &&
		atobStart >= 0 &&
		atobEnd > atobStart &&
		cloneStart >= 0,
	'WorkerDomBridge helpers not found',
);

const code = `
${src.slice(b64CharsStart, b64CharsEnd)}
function createBridgeDOMException(message: string, name: string): Error {
	const err = new Error(message);
	err.name = name;
	return err;
}
${src.slice(atobStart, atobEnd)}
${src.slice(cloneStart, cloneEndFallback)}
export { fallbackAtob, safeClone };
`;
const built = esbuild.transformSync(code, { loader: 'ts', target: 'es2022' });
const { fallbackAtob, safeClone } = await import(
	`data:text/javascript;base64,${Buffer.from(built.code).toString('base64')}`
);

test('WorkerDomBridge fallbackAtob decodes valid base64 with LUT and rejects invalid input', () => {
	assert.equal(fallbackAtob(''), '');
	assert.equal(fallbackAtob('YWJj'), 'abc');
	assert.equal(fallbackAtob('YQ=='), 'a');
	assert.equal(fallbackAtob('Y W\tI\n='), 'ab');
	const big = Buffer.alloc(768, 0x4b);
	assert.equal(fallbackAtob(big.toString('base64')), big.toString('latin1'));
	for (const bad of ['a', '!!!', 'ab=c', 'ab\u00e9c']) {
		assert.throws(
			() => fallbackAtob(bad),
			(err) => err.name === 'InvalidCharacterError',
		);
	}
});

test('WorkerDomBridge safeClone handles primitives, nested objects, Dates, and cyclic fallback', () => {
	assert.equal(safeClone(null), null);
	assert.equal(safeClone(undefined), undefined);
	assert.equal(safeClone(42), 42);
	assert.equal(safeClone('hi'), 'hi');

	const date = new Date(1700000000000);
	const obj = { a: 1, b: [2, 3], d: date };
	const cloned = safeClone(obj);
	assert.deepEqual(cloned, obj);
	assert.notEqual(cloned, obj);

	// Non-structured-cloneable property forces the lazy WeakMap recursive fallback.
	const cyclic = { name: 'root', fn: () => 1 };
	cyclic.self = cyclic;
	const fallbackCloned = safeClone(cyclic);
	assert.equal(fallbackCloned.name, 'root');
	assert.equal(fallbackCloned.self, fallbackCloned);
});
