import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMembrane() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/membrane.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

function makeAdapter(id) {
	class RealmTypeError extends TypeError {}
	return {
		id,
		TypeErrorCtor: RealmTypeError,
		createWrappedFunction(invoke, name, length) {
			const wrapped = (...args) => invoke(args);
			Object.defineProperty(wrapped, 'name', {
				value: name,
				configurable: true,
			});
			Object.defineProperty(wrapped, 'length', {
				value: length,
				configurable: true,
			});
			return wrapped;
		},
	};
}

test('CallableMembrane preserves wrapped <name>, caches per direction, passes 0..4 primitive args, and enforces boundary violations', async () => {
	const { CallableMembrane } = await loadMembrane();

	const host = makeAdapter('host');
	const realm = makeAdapter('realm');
	const mem = new CallableMembrane(host, realm);

	function greet(a, b, c, d) {
		return [a, b, c, d].filter((v) => v !== undefined).join('-');
	}
	const toHost = mem.wrapForHost(greet);
	assert.equal(toHost.name, 'wrapped greet');
	assert.equal(toHost.length, 4);
	assert.equal(mem.wrapForHost(greet), toHost);

	assert.equal(toHost(), '');
	assert.equal(toHost('one'), 'one');
	assert.equal(toHost('one', 'two'), 'one-two');
	assert.equal(toHost('one', 'two', 'three'), 'one-two-three');
	assert.equal(toHost('one', 'two', 'three', 'four'), 'one-two-three-four');

	assert.throws(() => toHost({ bad: true }), host.TypeErrorCtor);

	const badReturn = mem.wrapForHost(() => ({ raw: true }));
	assert.throws(() => badReturn(), host.TypeErrorCtor);

	mem.dispose();
	assert.throws(() => toHost(), host.TypeErrorCtor);
});

test('CallableMembrane converts realm DOMException and generic errors to destination TypeError preserving metadata', async () => {
	const { CallableMembrane } = await loadMembrane();

	const host = makeAdapter('host');
	const realm = makeAdapter('realm');
	const mem = new CallableMembrane(host, realm);

	const throwDom = mem.wrapForHost(() => {
		const err = new Error('blocked by policy');
		err.name = 'SecurityError';
		err.code = 18;
		throw err;
	});
	assert.throws(
		() => throwDom(),
		(err) =>
			err instanceof DOMException &&
			err.name === 'SecurityError' &&
			err.code === 18 &&
			err.message.includes('blocked by policy'),
	);

	const throwGeneric = mem.wrapForRealm(() => {
		throw new Error('boom');
	});
	assert.throws(
		() => throwGeneric(),
		(err) => err instanceof realm.TypeErrorCtor && err.message.includes('boom'),
	);
});
