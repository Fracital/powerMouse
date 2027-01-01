import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const storageSrc = fs.readFileSync(
	path.join(ROOT, 'src/inject/dom/modules/Storage.ts'),
	'utf8',
);

test('Storage later beacon URL query builder matches URLSearchParams semantics without Object.entries', () => {
	const idx = storageSrc.indexOf(
		'if (beaconInURL(routeOf(directory).href + query))',
	);
	assert.ok(idx !== -1);
	const snippet = storageSrc.slice(Math.max(0, idx - 500), idx);
	assert.ok(!snippet.includes('Object.entries('));
	assert.ok(snippet.includes('for (const name in operation)'));
	assert.ok(snippet.includes('encodeURIComponent(operation[name])'));

	const build = (base, operation, args, encode) => {
		let query = '';
		for (const name in operation) {
			if (Object.hasOwn(operation, name)) {
				query +=
					(query ? '&' : '?') +
					encodeURIComponent(name) +
					'=' +
					encodeURIComponent(operation[name]);
			}
		}
		query +=
			(query ? '&' : '?') +
			'args=' +
			encodeURIComponent(encode(JSON.stringify(args)));
		return base + query;
	};

	const base = 'https://proxy.test/stomp/t1/ordered';
	const op = {
		name: 'setItem',
		sender: 's/1?a=b&c#d',
		seq: '7',
		origin: 'https://site.test',
		key: 'k space=🚀',
	};
	const args = ['k space=🚀', 'val&with=special?chars#here'];
	const built = new URL(build(base, op, args, (s) => s));

	const ref = new URL(base);
	for (const [k, v] of Object.entries(op)) ref.searchParams.set(k, v);
	ref.searchParams.set('args', JSON.stringify(args));

	for (const [k, v] of ref.searchParams.entries()) {
		assert.equal(built.searchParams.get(k), v);
	}
	assert.equal(built.origin + built.pathname, ref.origin + ref.pathname);
});
