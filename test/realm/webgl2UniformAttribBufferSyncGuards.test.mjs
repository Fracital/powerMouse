import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/vdom/mdnWebGlSvg.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('WebGL2 uniform*v, attrib, buffer copy/read, and sync guards reject invalid args', async () => {
	const { VirtualWebGL2RenderingContext } = await loadModule();
	const gl = new VirtualWebGL2RenderingContext({ width: 16, height: 16 });

	const vs = gl.createShader(gl.VERTEX_SHADER);
	gl.shaderSource(
		vs,
		'attribute vec4 a_pos; uniform vec4 u_val; void main() { gl_Position = a_pos + u_val; }',
	);
	gl.compileShader(vs);
	const fs = gl.createShader(gl.FRAGMENT_SHADER);
	gl.shaderSource(fs, 'void main() { gl_FragColor = vec4(1.0); }');
	gl.compileShader(fs);
	const prog = gl.createProgram();
	gl.attachShader(prog, vs);
	gl.attachShader(prog, fs);
	gl.linkProgram(prog);
	gl.useProgram(prog);

	// getActiveAttrib / getActiveUniform
	assert.equal(gl.getActiveAttrib(prog, Number.NaN), null);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	assert.equal(gl.getActiveAttrib(prog, 0.5), null);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	assert.equal(gl.getActiveUniform(prog, Number.NaN), null);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	assert.equal(gl.getActiveUniform(prog, 0.5), null);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	// getVertexAttrib / getVertexAttribOffset
	assert.equal(
		gl.getVertexAttrib(Number.NaN, gl.VERTEX_ATTRIB_ARRAY_ENABLED),
		null,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	assert.equal(gl.getVertexAttrib(0.5, gl.VERTEX_ATTRIB_ARRAY_ENABLED), null);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	assert.equal(
		gl.getVertexAttribOffset(Number.NaN, gl.VERTEX_ATTRIB_ARRAY_POINTER),
		0,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	// uniform{1,2,3,4}{f,i,ui}v
	const loc = gl.getUniformLocation(prog, 'u_val');
	assert.ok(loc);
	gl.uniform1fv(loc, []);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniform2fv(loc, [1, 2, 3]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniform3fv(loc, [1, 2]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniform4fv(loc, [1, 2, 3]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniform1iv(loc, []);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniform2iv(loc, [1]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniform3iv(loc, [1, 2]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniform4iv(loc, [1, 2, 3]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniform1uiv(loc, []);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniform2uiv(loc, [1]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniform3uiv(loc, [1, 2]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniform4uiv(loc, [1, 2, 3]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.uniform4fv(loc, [1, 2, 3, 4]);
	assert.equal(gl.getError(), gl.NO_ERROR);

	// copyBufferSubData
	const src = gl.createBuffer();
	const dst = gl.createBuffer();
	gl.bindBuffer(gl.COPY_READ_BUFFER, src);
	gl.bufferData(gl.COPY_READ_BUFFER, new Uint8Array(16), gl.STATIC_DRAW);
	gl.bindBuffer(gl.COPY_WRITE_BUFFER, dst);
	gl.bufferData(gl.COPY_WRITE_BUFFER, new Uint8Array(16), gl.STATIC_DRAW);

	gl.copyBufferSubData(
		gl.COPY_READ_BUFFER,
		gl.COPY_WRITE_BUFFER,
		Number.NaN,
		0,
		4,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0.5, 4);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.copyBufferSubData(
		gl.COPY_READ_BUFFER,
		gl.COPY_WRITE_BUFFER,
		0,
		0,
		Number.NaN,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0, 4);
	assert.equal(gl.getError(), gl.NO_ERROR);

	// getBufferSubData
	const out = new Uint8Array(8);
	gl.getBufferSubData(gl.COPY_READ_BUFFER, Number.NaN, out);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, out, -1);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, out, 0, -1);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, out, 0.5, 2);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, out, 0, 4);
	assert.equal(gl.getError(), gl.NO_ERROR);

	// fenceSync / clientWaitSync
	assert.equal(gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 1), null);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
	assert.ok(sync);
	assert.equal(gl.clientWaitSync(sync, 0, Number.NaN), gl.WAIT_FAILED);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	assert.equal(gl.clientWaitSync(sync, 0, -1), gl.WAIT_FAILED);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	assert.equal(
		gl.clientWaitSync(sync, 0, Number.POSITIVE_INFINITY),
		gl.WAIT_FAILED,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	assert.equal(gl.clientWaitSync(sync, 0, 0), gl.ALREADY_SIGNALED);
	assert.equal(gl.getError(), gl.NO_ERROR);
});
