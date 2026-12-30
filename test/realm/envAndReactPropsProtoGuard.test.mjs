import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entry) {
	const result = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('environment storage snapshot, parseCSPHeader, and React createElement guard __proto__', async () => {
	const envMod = await loadModule('src/realm/environment.ts');
	const storage = new envMod.VirtualStorage();
	storage.setItem('__proto__', 'val');
	const snap = storage.snapshot();
	assert.equal(Object.getPrototypeOf(snap), null);
	assert.equal(snap['__proto__'], 'val');

	const csp = envMod.parseCSPHeader("__proto__ 'none'; default-src 'self'");
	assert.equal(Object.getPrototypeOf(csp), null);
	assert.deepEqual(csp['__proto__'], ["'none'"]);
	assert.deepEqual(csp['default-src'], ["'self'"]);

	const reactMod = await loadModule('src/realm/reactTsxRuntime.ts');
	const runtime = reactMod.createReactRuntime();
	const maliciousProps = JSON.parse('{"__proto__":{"polluted":true},"id":"x"}');
	const el = runtime.createElement('div', maliciousProps);
	assert.equal(Object.getPrototypeOf(el.props), Object.prototype);
	assert.equal(Object.hasOwn(el.props, '__proto__'), true);
	assert.equal(el.props.polluted, undefined);
	assert.deepEqual(el.props['__proto__'], { polluted: true });
	assert.equal(el.props.id, 'x');
});
