import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTransform() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { transformReactTsx } from './src/realm/reactTsxRuntime.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(url)).transformReactTsx;
}

test('transformReactTsx detects use client and use server directives and strips TS types', async () => {
	const transformReactTsx = await loadTransform();

	const clientRes = transformReactTsx(
		`
		'use client';
		interface Props { label: string; count?: number; }
		type Label = string;
		export function Button(props: Props): any {
			const text: Label = props.label;
			return <button type="button">{text}</button>;
		}
		`,
		{ runtime: 'automatic', importSource: 'preact' },
	);
	assert.equal(clientRes.isClientModule, true);
	assert.equal(clientRes.isServerModule, false);
	assert.deepEqual(clientRes.directives, ['use client']);
	assert.equal(clientRes.usedJsx, true);
	assert.equal(clientRes.usedJsxs, false);
	assert.equal(clientRes.usedFragment, false);
	assert.match(clientRes.code, /from "preact\/jsx-runtime"/);
	assert.doesNotMatch(clientRes.code, /interface Props/);
	assert.doesNotMatch(clientRes.code, /type Label =/);

	const serverRes = transformReactTsx(
		`"use server";\nexport async function save(x: number): Promise<number> { return x + 1; }`,
	);
	assert.equal(serverRes.isServerModule, true);
	assert.equal(serverRes.isClientModule, false);
	assert.deepEqual(serverRes.directives, ['use server']);
	assert.equal(serverRes.usedJsx, false);
});

test('transformReactTsx handles automatic multi-child, fragments, entities, and injectImports=false', async () => {
	const transformReactTsx = await loadTransform();

	const res = transformReactTsx(
		`export const view = <><span>A &amp; B</span><span>&lt;C&gt;</span></>;`,
		{ runtime: 'automatic', injectImports: false },
	);
	assert.equal(res.usedJsx, true);
	assert.equal(res.usedJsxs, true);
	assert.equal(res.usedFragment, true);
	assert.doesNotMatch(res.code, /jsx-runtime/);
	assert.match(res.code, /_jsxs\(_Fragment,/);
	assert.match(res.code, /"A & B"/);
	assert.match(res.code, /"<C>"/);
});

test('transformReactTsx supports automatic-dev, classic custom pragma, and fastRefresh registration', async () => {
	const transformReactTsx = await loadTransform();

	const devRes = transformReactTsx(`export const el = <div id="x">hi</div>;`, {
		runtime: 'automatic',
		development: true,
		filename: 'src/Card.tsx',
	});
	assert.equal(devRes.runtime, 'automatic-dev');
	assert.equal(devRes.usedJsxDev, true);
	assert.match(devRes.code, /_jsxDEV\(/);
	assert.match(devRes.code, /jsx-dev-runtime/);
	assert.match(devRes.code, /src\/Card\.tsx/);

	const classicRes = transformReactTsx(
		`export const frag = <><span>1</span></>;`,
		{
			runtime: 'classic',
			pragma: 'h',
			pragmaFrag: 'Frag',
		},
	);
	assert.equal(classicRes.runtime, 'classic');
	assert.equal(classicRes.pragma, 'h');
	assert.equal(classicRes.pragmaFrag, 'Frag');
	assert.match(classicRes.code, /h\(Frag,/);

	const refreshRes = transformReactTsx(
		`export function ProfileCard() { return <section>ok</section>; }`,
		{ fastRefresh: true, filename: 'ProfileCard.tsx' },
	);
	assert.deepEqual(refreshRes.registeredComponents, [
		'ProfileCard.tsx#ProfileCard',
	]);
	assert.match(refreshRes.code, /\$RefreshReg\$\(ProfileCard/);
});
