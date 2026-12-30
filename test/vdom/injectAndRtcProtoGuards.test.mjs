import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('rtc records, worker Permissions, and inject Client guard against prototype pollution', () => {
	const records = fs.readFileSync('src/rtc/records.ts', 'utf8');
	assert.match(
		records,
		/for \(const key in fields\) \{\s*if \(Object\.prototype\.hasOwnProperty\.call\(fields, key\)\) \{/,
	);

	const perms = fs.readFileSync(
		'src/inject/worker/modules/Permissions.ts',
		'utf8',
	);
	assert.match(
		perms,
		/let states: Record<string, PermissionState> = Object\.create\(null\);/,
	);
	assert.match(
		perms,
		/Object\.prototype\.hasOwnProperty\.call\(states, name\)\s*\? states\[name\]\s*: 'prompt'/,
	);

	const client = fs.readFileSync('src/inject/Client.ts', 'utf8');
	assert.match(
		client,
		/for \(const name in modules\)\s*if \(Object\.prototype\.hasOwnProperty\.call\(modules, name\)\)\s*adopt\(name, modules\[name\]\);/,
	);
});
