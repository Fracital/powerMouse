import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadReactTsx() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/reactTsxRuntime.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('transformReactTsx lowers TSX under automatic and classic runtimes and strips TS types', async () => {
	const { transformReactTsx } = await loadReactTsx();

	const source = [
		"'use client';",
		'export interface CardProps { title: string; count?: number; }',
		'export function Card(props: CardProps) {',
		'  return <><h1 className="t">{props.title}</h1><span>{props.count ?? 0}</span></>;',
		'}',
	].join('\n');

	const auto = transformReactTsx(source, { runtime: 'automatic' });
	assert.deepEqual(auto.directives, ['use client']);
	assert.equal(auto.isClientModule, true);
	assert.equal(auto.isServerModule, false);
	assert.equal(auto.usedFragment, true);
	assert.doesNotMatch(auto.code, /interface CardProps/);
	assert.doesNotMatch(auto.code, /props:\s*CardProps/);
	assert.match(auto.code, /_jsx|_jsxs/);
	assert.match(auto.code, /Fragment/);

	const classic = transformReactTsx(source, { runtime: 'classic' });
	assert.deepEqual(classic.directives, ['use client']);
	assert.doesNotMatch(classic.code, /interface CardProps/);
	assert.match(classic.code, /React\.createElement/);
});

test('transformReactTsx handles prop spreads and preserves plain JS without directives', async () => {
	const { transformReactTsx } = await loadReactTsx();

	const src =
		'export const Btn = ({ id, ...rest }: { id: string; disabled?: boolean }) => <button id={id} {...rest}>Go</button>;';
	const res = transformReactTsx(src, { runtime: 'automatic' });
	assert.deepEqual(res.directives, []);
	assert.equal(res.isClientModule, false);
	assert.doesNotMatch(res.code, /<button/);
	assert.match(res.code, /rest/);

	const plain = transformReactTsx('export const add = (a, b) => a + b;');
	assert.deepEqual(plain.directives, []);
	assert.equal(plain.usedJsx, false);
	assert.match(plain.code, /export const add/);
});
