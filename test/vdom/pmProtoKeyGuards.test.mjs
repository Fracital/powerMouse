import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('demo/public/pm table lookups guard against prototype keys', () => {
	const themeSrc = fs.readFileSync('demo/public/pm/theme.js', 'utf8');
	assert.match(themeSrc, /Object\.hasOwn\(IMAGE_TOKENS,\s*name\)/);

	const vaultSrc = fs.readFileSync('demo/public/pm/vault-ui.js', 'utf8');
	assert.match(vaultSrc, /Object\.hasOwn\(ACCT_PROVIDERS,\s*p\)/);

	const extSrc = fs.readFileSync('demo/public/pm/extensions-page.js', 'utf8');
	const start = extSrc.indexOf('const XP_KEY_NAMES = {');
	const end = extSrc.indexOf('\n/**\n * Chrome', start);
	assert.ok(start !== -1 && end !== -1, 'xpKeyName not found');
	const xpKeyName = new Function(
		`${extSrc.slice(start, end)}\nreturn xpKeyName;`,
	)();
	assert.equal(xpKeyName('constructor'), null);
	assert.equal(xpKeyName('toString'), null);
	assert.equal(xpKeyName('__proto__'), null);
	assert.equal(xpKeyName(32), 'Space');
	assert.equal(xpKeyName(65), 'A');
});
