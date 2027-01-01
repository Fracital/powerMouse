import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import ts from 'typescript';

function loadControllerFor(controllers, scope = '/stomp/') {
	const src = readFileSync('src/server/serviceWorker.ts', 'utf8');
	const start = src.indexOf('function controllerFor(');
	const end = src.indexOf('\nfunction ', start + 1);
	assert.ok(start !== -1 && end > start, 'controllerFor not found');
	const snippet = src.slice(start, end);
	const js = ts.transpileModule(snippet, {
		compilerOptions: {
			module: ts.ModuleKind.ESNext,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	return new Function(
		'controllers',
		'scopePathname',
		`${js}\nreturn controllerFor;`,
	)(controllers, () => scope);
}

it('controllerFor resolves single-segment dirs in O(1) and falls back to longest-prefix scan', () => {
	const c1 = { directory: '/stomp/tab1/' };
	const c2 = { directory: '/stomp/tab2/' };
	const nested = { directory: '/stomp/tab1/sub/' };
	const controllers = new Map([
		[c1.directory, c1],
		[c2.directory, c2],
	]);
	const lookup = loadControllerFor(controllers);

	assert.equal(lookup('/stomp/tab1/html/abc'), c1);
	assert.equal(lookup('/stomp/tab2/js/xyz'), c2);
	assert.equal(lookup('/stomp/unknown/x'), undefined);
	assert.equal(lookup('/other/tab1/x'), undefined);

	// Fallback handles nested/non-standard directories via longest-prefix scan.
	controllers.clear();
	controllers.set(nested.directory, nested);
	assert.equal(lookup('/stomp/tab1/sub/page'), nested);
	assert.equal(lookup('/stomp/tab1/other'), undefined);

	// Empty map returns undefined immediately.
	controllers.clear();
	assert.equal(lookup('/stomp/tab1/html/abc'), undefined);
});
