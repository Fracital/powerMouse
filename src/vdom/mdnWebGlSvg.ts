/**
 * MDN WebGL, WebGL2, and SVG DOM APIs for virtual DOM execution.
 * Implements WebGLObject subclasses, WebGLRenderingContext,
 * WebGL2RenderingContext (state machine for buffers, shaders, programs,
 * uniforms, textures, framebuffers, renderbuffers, VAOs, queries, samplers,
 * syncs, transform feedback, drawing, and pixel readback), and SVG DOM
 * geometry/graphics elements extending VirtualSVGElement.
 *
 * Pure TypeScript with zero side effects on import and no Node-only imports.
 */

import {
	VirtualDOMMatrix,
	VirtualDOMMatrixReadOnly,
	VirtualDOMPoint,
	type VirtualDOMPointInit,
} from './mdnCanvasGraphics';
import { VirtualDOMException, VirtualDOMRect } from './mdnDomCore';
import { VirtualSVGElement } from './mdnHtmlElements';
import { VirtualDocument, VirtualElement } from './VirtualDOM';

const DRAW_COLOR_RE = /color/i;
const IS_LITTLE_ENDIAN =
	new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;
const SCRATCH_F32_BYTES = new Uint8Array(4);
const SCRATCH_F32_VIEW = new DataView(SCRATCH_F32_BYTES.buffer);
const EMPTY_BYTES = new Uint8Array(0);

function readFloat32LE(data: Uint8Array, pos: number): number {
	SCRATCH_F32_BYTES[0] = data[pos];
	SCRATCH_F32_BYTES[1] = data[pos + 1];
	SCRATCH_F32_BYTES[2] = data[pos + 2];
	SCRATCH_F32_BYTES[3] = data[pos + 3];
	return SCRATCH_F32_VIEW.getFloat32(0, true);
}

// ---------------------------------------------------------------------------
// WebGL / WebGL2 Constants
// ---------------------------------------------------------------------------

export const GL_CONSTANTS = {
	// ClearBufferMask
	DEPTH_BUFFER_BIT: 0x00000100,
	STENCIL_BUFFER_BIT: 0x00000400,
	COLOR_BUFFER_BIT: 0x00004000,

	// BeginMode
	POINTS: 0x0000,
	LINES: 0x0001,
	LINE_LOOP: 0x0002,
	LINE_STRIP: 0x0003,
	TRIANGLES: 0x0004,
	TRIANGLE_STRIP: 0x0005,
	TRIANGLE_FAN: 0x0006,

	// BlendingFactorDest / Src
	ZERO: 0,
	ONE: 1,
	SRC_COLOR: 0x0300,
	ONE_MINUS_SRC_COLOR: 0x0301,
	SRC_ALPHA: 0x0302,
	ONE_MINUS_SRC_ALPHA: 0x0303,
	DST_ALPHA: 0x0304,
	ONE_MINUS_DST_ALPHA: 0x0305,
	DST_COLOR: 0x0306,
	ONE_MINUS_DST_COLOR: 0x0307,
	SRC_ALPHA_SATURATE: 0x0308,

	// BlendEquationSeparate
	FUNC_ADD: 0x8006,
	BLEND_EQUATION: 0x8009,
	BLEND_EQUATION_RGB: 0x8009,
	BLEND_EQUATION_ALPHA: 0x883d,
	FUNC_SUBTRACT: 0x800a,
	FUNC_REVERSE_SUBTRACT: 0x800b,

	// Separate Blend Functions
	BLEND_DST_RGB: 0x80c8,
	BLEND_SRC_RGB: 0x80c9,
	BLEND_DST_ALPHA: 0x80ca,
	BLEND_SRC_ALPHA: 0x80cb,
	CONSTANT_COLOR: 0x8001,
	ONE_MINUS_CONSTANT_COLOR: 0x8002,
	CONSTANT_ALPHA: 0x8003,
	ONE_MINUS_CONSTANT_ALPHA: 0x8004,
	BLEND_COLOR: 0x8005,

	// Buffer Objects
	ARRAY_BUFFER: 0x8892,
	ELEMENT_ARRAY_BUFFER: 0x8893,
	ARRAY_BUFFER_BINDING: 0x8894,
	ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
	STREAM_DRAW: 0x88e0,
	STATIC_DRAW: 0x88e4,
	DYNAMIC_DRAW: 0x88e8,
	BUFFER_SIZE: 0x8764,
	BUFFER_USAGE: 0x8765,
	CURRENT_VERTEX_ATTRIB: 0x8626,

	// CullFaceMode
	FRONT: 0x0404,
	BACK: 0x0405,
	FRONT_AND_BACK: 0x0408,

	// EnableCap
	CULL_FACE: 0x0b44,
	BLEND: 0x0be2,
	DITHER: 0x0bd0,
	STENCIL_TEST: 0x0b90,
	DEPTH_TEST: 0x0b71,
	SCISSOR_TEST: 0x0c11,
	POLYGON_OFFSET_FILL: 0x8037,
	SAMPLE_ALPHA_TO_COVERAGE: 0x809e,
	SAMPLE_COVERAGE: 0x80a0,

	// ErrorCode
	NO_ERROR: 0,
	INVALID_ENUM: 0x0500,
	INVALID_VALUE: 0x0501,
	INVALID_OPERATION: 0x0502,
	OUT_OF_MEMORY: 0x0505,
	CONTEXT_LOST_WEBGL: 0x9242,

	// FrontFaceDirection
	CW: 0x0900,
	CCW: 0x0901,

	// GetPName
	LINE_WIDTH: 0x0b21,
	ALIASED_POINT_SIZE_RANGE: 0x846d,
	ALIASED_LINE_WIDTH_RANGE: 0x846e,
	CULL_FACE_MODE: 0x0b45,
	FRONT_FACE: 0x0b46,
	DEPTH_RANGE: 0x0b70,
	DEPTH_WRITEMASK: 0x0b72,
	DEPTH_CLEAR_VALUE: 0x0b73,
	DEPTH_FUNC: 0x0b74,
	STENCIL_CLEAR_VALUE: 0x0b91,
	STENCIL_FUNC: 0x0b92,
	STENCIL_FAIL: 0x0b94,
	STENCIL_PASS_DEPTH_FAIL: 0x0b95,
	STENCIL_PASS_DEPTH_PASS: 0x0b96,
	STENCIL_REF: 0x0b97,
	STENCIL_VALUE_MASK: 0x0b93,
	STENCIL_WRITEMASK: 0x0b98,
	STENCIL_BACK_FUNC: 0x8800,
	STENCIL_BACK_FAIL: 0x8801,
	STENCIL_BACK_PASS_DEPTH_FAIL: 0x8802,
	STENCIL_BACK_PASS_DEPTH_PASS: 0x8803,
	STENCIL_BACK_REF: 0x8ca3,
	STENCIL_BACK_VALUE_MASK: 0x8ca4,
	STENCIL_BACK_WRITEMASK: 0x8ca5,
	VIEWPORT: 0x0ba2,
	SCISSOR_BOX: 0x0c10,
	COLOR_CLEAR_VALUE: 0x0c22,
	COLOR_WRITEMASK: 0x0c23,
	UNPACK_ALIGNMENT: 0x0cf5,
	PACK_ALIGNMENT: 0x0d05,
	MAX_TEXTURE_SIZE: 0x0d33,
	MAX_VIEWPORT_DIMS: 0x0d3a,
	SUBPIXEL_BITS: 0x0d50,
	RED_BITS: 0x0d52,
	GREEN_BITS: 0x0d53,
	BLUE_BITS: 0x0d54,
	ALPHA_BITS: 0x0d55,
	DEPTH_BITS: 0x0d56,
	STENCIL_BITS: 0x0d57,
	POLYGON_OFFSET_UNITS: 0x2a00,
	POLYGON_OFFSET_FACTOR: 0x8038,
	TEXTURE_BINDING_2D: 0x8069,
	SAMPLE_BUFFERS: 0x80a8,
	SAMPLES: 0x80a9,
	SAMPLE_COVERAGE_VALUE: 0x80aa,
	SAMPLE_COVERAGE_INVERT: 0x80ab,
	COMPRESSED_TEXTURE_FORMATS: 0x86a3,

	// HintMode / HintTarget
	DONT_CARE: 0x1100,
	FASTEST: 0x1101,
	NICEST: 0x1102,
	GENERATE_MIPMAP_HINT: 0x8192,

	// DataType
	BYTE: 0x1400,
	UNSIGNED_BYTE: 0x1401,
	SHORT: 0x1402,
	UNSIGNED_SHORT: 0x1403,
	INT: 0x1404,
	UNSIGNED_INT: 0x1405,
	FLOAT: 0x1406,

	// PixelFormat
	DEPTH_COMPONENT: 0x1902,
	ALPHA: 0x1906,
	RGB: 0x1907,
	RGBA: 0x1908,
	LUMINANCE: 0x1909,
	LUMINANCE_ALPHA: 0x190a,

	// PixelType
	UNSIGNED_SHORT_4_4_4_4: 0x8033,
	UNSIGNED_SHORT_5_5_5_1: 0x8034,
	UNSIGNED_SHORT_5_6_5: 0x8363,

	// Shaders
	FRAGMENT_SHADER: 0x8b30,
	VERTEX_SHADER: 0x8b31,
	MAX_VERTEX_ATTRIBS: 0x8869,
	MAX_VERTEX_UNIFORM_VECTORS: 0x8dfb,
	MAX_VARYING_VECTORS: 0x8dfc,
	MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
	MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8b4c,
	MAX_TEXTURE_IMAGE_UNITS: 0x8872,
	MAX_FRAGMENT_UNIFORM_VECTORS: 0x8dfd,
	SHADER_TYPE: 0x8b4f,
	DELETE_STATUS: 0x8b80,
	LINK_STATUS: 0x8b82,
	VALIDATE_STATUS: 0x8b83,
	ATTACHED_SHADERS: 0x8b85,
	ACTIVE_UNIFORMS: 0x8b86,
	ACTIVE_ATTRIBUTES: 0x8b89,
	SHADING_LANGUAGE_VERSION: 0x8b8c,
	CURRENT_PROGRAM: 0x8b8d,

	// StencilFunction / DepthFunction
	NEVER: 0x0200,
	LESS: 0x0201,
	EQUAL: 0x0202,
	LEQUAL: 0x0203,
	GREATER: 0x0204,
	NOTEQUAL: 0x0205,
	GEQUAL: 0x0206,
	ALWAYS: 0x0207,

	// StencilOp
	KEEP: 0x1e00,
	REPLACE: 0x1e01,
	INCR: 0x1e02,
	DECR: 0x1e03,
	INVERT: 0x150a,
	INCR_WRAP: 0x8507,
	DECR_WRAP: 0x8508,

	// StringName
	VENDOR: 0x1f00,
	RENDERER: 0x1f01,
	VERSION: 0x1f02,

	// TextureMagFilter / TextureMinFilter
	NEAREST: 0x2600,
	LINEAR: 0x2601,
	NEAREST_MIPMAP_NEAREST: 0x2700,
	LINEAR_MIPMAP_NEAREST: 0x2701,
	NEAREST_MIPMAP_LINEAR: 0x2702,
	LINEAR_MIPMAP_LINEAR: 0x2703,

	// TextureParameterName
	TEXTURE_MAG_FILTER: 0x2800,
	TEXTURE_MIN_FILTER: 0x2801,
	TEXTURE_WRAP_S: 0x2802,
	TEXTURE_WRAP_T: 0x2803,

	// TextureTarget
	TEXTURE_2D: 0x0de1,
	TEXTURE: 0x1702,
	TEXTURE_CUBE_MAP: 0x8513,
	TEXTURE_BINDING_CUBE_MAP: 0x8514,
	TEXTURE_CUBE_MAP_POSITIVE_X: 0x8515,
	TEXTURE_CUBE_MAP_NEGATIVE_X: 0x8516,
	TEXTURE_CUBE_MAP_POSITIVE_Y: 0x8517,
	TEXTURE_CUBE_MAP_NEGATIVE_Y: 0x8518,
	TEXTURE_CUBE_MAP_POSITIVE_Z: 0x8519,
	TEXTURE_CUBE_MAP_NEGATIVE_Z: 0x851a,
	MAX_CUBE_MAP_TEXTURE_SIZE: 0x851c,

	// TextureUnit
	TEXTURE0: 0x84c0,
	TEXTURE1: 0x84c1,
	TEXTURE2: 0x84c2,
	TEXTURE3: 0x84c3,
	TEXTURE4: 0x84c4,
	TEXTURE5: 0x84c5,
	TEXTURE6: 0x84c6,
	TEXTURE7: 0x84c7,
	TEXTURE8: 0x84c8,
	TEXTURE9: 0x84c9,
	TEXTURE10: 0x84ca,
	TEXTURE11: 0x84cb,
	TEXTURE12: 0x84cc,
	TEXTURE13: 0x84cd,
	TEXTURE14: 0x84ce,
	TEXTURE15: 0x84cf,
	ACTIVE_TEXTURE: 0x84e0,

	// TextureWrapMode
	REPEAT: 0x2901,
	CLAMP_TO_EDGE: 0x812f,
	MIRRORED_REPEAT: 0x8370,

	// Uniform Types
	FLOAT_VEC2: 0x8b50,
	FLOAT_VEC3: 0x8b51,
	FLOAT_VEC4: 0x8b52,
	INT_VEC2: 0x8b53,
	INT_VEC3: 0x8b54,
	INT_VEC4: 0x8b55,
	BOOL: 0x8b56,
	BOOL_VEC2: 0x8b57,
	BOOL_VEC3: 0x8b58,
	BOOL_VEC4: 0x8b59,
	FLOAT_MAT2: 0x8b5a,
	FLOAT_MAT3: 0x8b5b,
	FLOAT_MAT4: 0x8b5c,
	SAMPLER_2D: 0x8b5e,
	SAMPLER_CUBE: 0x8b60,

	// Vertex Arrays
	VERTEX_ATTRIB_ARRAY_ENABLED: 0x8622,
	VERTEX_ATTRIB_ARRAY_SIZE: 0x8623,
	VERTEX_ATTRIB_ARRAY_STRIDE: 0x8624,
	VERTEX_ATTRIB_ARRAY_TYPE: 0x8625,
	VERTEX_ATTRIB_ARRAY_NORMALIZED: 0x886a,
	VERTEX_ATTRIB_ARRAY_POINTER: 0x8645,
	VERTEX_ATTRIB_ARRAY_BUFFER_BINDING: 0x889f,

	// Read Format
	IMPLEMENTATION_COLOR_READ_TYPE: 0x8b9a,
	IMPLEMENTATION_COLOR_READ_FORMAT: 0x8b9b,

	// Shader Source / Precision
	COMPILE_STATUS: 0x8b81,
	LOW_FLOAT: 0x8df0,
	MEDIUM_FLOAT: 0x8df1,
	HIGH_FLOAT: 0x8df2,
	LOW_INT: 0x8df3,
	MEDIUM_INT: 0x8df4,
	HIGH_INT: 0x8df5,

	// Framebuffer / Renderbuffer
	FRAMEBUFFER: 0x8d40,
	RENDERBUFFER: 0x8d41,
	RGBA4: 0x8056,
	RGB5_A1: 0x8057,
	RGB565: 0x8d62,
	DEPTH_COMPONENT16: 0x81a5,
	STENCIL_INDEX8: 0x8d48,
	DEPTH_STENCIL: 0x84f9,
	RENDERBUFFER_WIDTH: 0x8d42,
	RENDERBUFFER_HEIGHT: 0x8d43,
	RENDERBUFFER_INTERNAL_FORMAT: 0x8d44,
	RENDERBUFFER_RED_SIZE: 0x8d50,
	RENDERBUFFER_GREEN_SIZE: 0x8d51,
	RENDERBUFFER_BLUE_SIZE: 0x8d52,
	RENDERBUFFER_ALPHA_SIZE: 0x8d53,
	RENDERBUFFER_DEPTH_SIZE: 0x8d54,
	RENDERBUFFER_STENCIL_SIZE: 0x8d55,
	FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE: 0x8cd0,
	FRAMEBUFFER_ATTACHMENT_OBJECT_NAME: 0x8cd1,
	FRAMEBUFFER_ATTACHMENT_TEXTURE_LEVEL: 0x8cd2,
	FRAMEBUFFER_ATTACHMENT_TEXTURE_CUBE_MAP_FACE: 0x8cd3,
	COLOR_ATTACHMENT0: 0x8ce0,
	DEPTH_ATTACHMENT: 0x8d00,
	STENCIL_ATTACHMENT: 0x8d20,
	DEPTH_STENCIL_ATTACHMENT: 0x821a,
	NONE: 0,
	FRAMEBUFFER_COMPLETE: 0x8cd5,
	FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
	FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT: 0x8cd7,
	FRAMEBUFFER_INCOMPLETE_DIMENSIONS: 0x8cd9,
	FRAMEBUFFER_UNSUPPORTED: 0x8cdd,
	FRAMEBUFFER_BINDING: 0x8ca6,
	RENDERBUFFER_BINDING: 0x8ca7,
	MAX_RENDERBUFFER_SIZE: 0x84e8,
	INVALID_FRAMEBUFFER_OPERATION: 0x0506,

	// WebGL-specific enums
	UNPACK_FLIP_Y_WEBGL: 0x9240,
	UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
	UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
	BROWSER_DEFAULT_WEBGL: 0x9244,
} as const;

export const GL2_CONSTANTS = {
	READ_BUFFER: 0x0c02,
	UNPACK_ROW_LENGTH: 0x0cf2,
	UNPACK_SKIP_ROWS: 0x0cf3,
	UNPACK_SKIP_PIXELS: 0x0cf4,
	PACK_ROW_LENGTH: 0x0d02,
	PACK_SKIP_ROWS: 0x0d03,
	PACK_SKIP_PIXELS: 0x0d04,
	COLOR: 0x1800,
	DEPTH: 0x1801,
	STENCIL: 0x1802,
	RED: 0x1903,
	RGB8: 0x8051,
	RGBA8: 0x8058,
	RGB10_A2: 0x8059,
	TEXTURE_BINDING_3D: 0x806a,
	UNPACK_SKIP_IMAGES: 0x806d,
	UNPACK_IMAGE_HEIGHT: 0x806e,
	TEXTURE_3D: 0x806f,
	TEXTURE_WRAP_R: 0x8072,
	MAX_3D_TEXTURE_SIZE: 0x8073,
	UNSIGNED_INT_2_10_10_10_REV: 0x8368,
	MAX_ELEMENTS_VERTICES: 0x80e8,
	MAX_ELEMENTS_INDICES: 0x80e9,
	TEXTURE_MIN_LOD: 0x813a,
	TEXTURE_MAX_LOD: 0x813b,
	TEXTURE_BASE_LEVEL: 0x813c,
	TEXTURE_MAX_LEVEL: 0x813d,
	MIN: 0x8007,
	MAX: 0x8008,
	DEPTH_COMPONENT24: 0x81a6,
	MAX_TEXTURE_LOD_BIAS: 0x84fd,
	TEXTURE_COMPARE_MODE: 0x884c,
	TEXTURE_COMPARE_FUNC: 0x884d,
	CURRENT_QUERY: 0x8865,
	QUERY_RESULT: 0x8866,
	QUERY_RESULT_AVAILABLE: 0x8867,
	STREAM_READ: 0x88e1,
	STREAM_COPY: 0x88e2,
	STATIC_READ: 0x88e5,
	STATIC_COPY: 0x88e6,
	DYNAMIC_READ: 0x88e9,
	DYNAMIC_COPY: 0x88ea,
	MAX_DRAW_BUFFERS: 0x8824,
	DRAW_BUFFER0: 0x8825,
	DRAW_BUFFER1: 0x8826,
	DRAW_BUFFER2: 0x8827,
	DRAW_BUFFER3: 0x8828,
	DRAW_BUFFER4: 0x8829,
	DRAW_BUFFER5: 0x882a,
	DRAW_BUFFER6: 0x882b,
	DRAW_BUFFER7: 0x882c,
	DRAW_BUFFER8: 0x882d,
	DRAW_BUFFER9: 0x882e,
	DRAW_BUFFER10: 0x882f,
	DRAW_BUFFER11: 0x8830,
	DRAW_BUFFER12: 0x8831,
	DRAW_BUFFER13: 0x8832,
	DRAW_BUFFER14: 0x8833,
	DRAW_BUFFER15: 0x8834,
	MAX_FRAGMENT_UNIFORM_COMPONENTS: 0x8b49,
	MAX_VERTEX_UNIFORM_COMPONENTS: 0x8b4a,
	SAMPLER_3D: 0x8b5f,
	SAMPLER_2D_SHADOW: 0x8b62,
	FRAGMENT_SHADER_DERIVATIVE_HINT: 0x8b8b,
	PIXEL_PACK_BUFFER: 0x88eb,
	PIXEL_UNPACK_BUFFER: 0x88ec,
	PIXEL_PACK_BUFFER_BINDING: 0x88ed,
	PIXEL_UNPACK_BUFFER_BINDING: 0x88ef,
	FLOAT_MAT2x3: 0x8b65,
	FLOAT_MAT2x4: 0x8b66,
	FLOAT_MAT3x2: 0x8b67,
	FLOAT_MAT3x4: 0x8b68,
	FLOAT_MAT4x2: 0x8b69,
	FLOAT_MAT4x3: 0x8b6a,
	SRGB: 0x8c40,
	SRGB8: 0x8c41,
	SRGB8_ALPHA8: 0x8c43,
	COMPARE_REF_TO_TEXTURE: 0x884e,
	RGBA32F: 0x8814,
	RGB32F: 0x8815,
	RGBA16F: 0x881a,
	RGB16F: 0x881b,
	VERTEX_ATTRIB_ARRAY_INTEGER: 0x88fd,
	MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
	MIN_PROGRAM_TEXEL_OFFSET: 0x8904,
	MAX_PROGRAM_TEXEL_OFFSET: 0x8905,
	MAX_VARYING_COMPONENTS: 0x8b4b,
	TEXTURE_2D_ARRAY: 0x8c1a,
	TEXTURE_BINDING_2D_ARRAY: 0x8c1d,
	R11F_G11F_B10F: 0x8c3a,
	UNSIGNED_INT_10F_11F_11F_REV: 0x8c3b,
	RGB9_E5: 0x8c3d,
	UNSIGNED_INT_5_9_9_9_REV: 0x8c3e,
	TRANSFORM_FEEDBACK_BUFFER_MODE: 0x8c7f,
	MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS: 0x8c80,
	TRANSFORM_FEEDBACK_VARYINGS: 0x8c83,
	TRANSFORM_FEEDBACK_BUFFER_START: 0x8c84,
	TRANSFORM_FEEDBACK_BUFFER_SIZE: 0x8c85,
	TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN: 0x8c88,
	RASTERIZER_DISCARD: 0x8c89,
	MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS: 0x8c8a,
	MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS: 0x8c8b,
	INTERLEAVED_ATTRIBS: 0x8c8c,
	SEPARATE_ATTRIBS: 0x8c8d,
	TRANSFORM_FEEDBACK_BUFFER: 0x8c8e,
	TRANSFORM_FEEDBACK_BUFFER_BINDING: 0x8c8f,
	RGBA32UI: 0x8d70,
	RGB32UI: 0x8d71,
	RGBA16UI: 0x8d76,
	RGB16UI: 0x8d77,
	RGBA8UI: 0x8d7c,
	RGB8UI: 0x8d7d,
	RGBA32I: 0x8d82,
	RGB32I: 0x8d83,
	RGBA16I: 0x8d88,
	RGB16I: 0x8d89,
	RGBA8I: 0x8d8e,
	RGB8I: 0x8d8f,
	RED_INTEGER: 0x8d94,
	RGB_INTEGER: 0x8d98,
	RGBA_INTEGER: 0x8d99,
	SAMPLER_2D_ARRAY: 0x8dc1,
	SAMPLER_2D_ARRAY_SHADOW: 0x8dc4,
	SAMPLER_CUBE_SHADOW: 0x8dc5,
	UNSIGNED_INT_VEC2: 0x8dc6,
	UNSIGNED_INT_VEC3: 0x8dc7,
	UNSIGNED_INT_VEC4: 0x8dc8,
	INT_SAMPLER_2D: 0x8dca,
	INT_SAMPLER_3D: 0x8dcb,
	INT_SAMPLER_CUBE: 0x8dcc,
	INT_SAMPLER_2D_ARRAY: 0x8dcf,
	UNSIGNED_INT_SAMPLER_2D: 0x8dd2,
	UNSIGNED_INT_SAMPLER_3D: 0x8dd3,
	UNSIGNED_INT_SAMPLER_CUBE: 0x8dd4,
	UNSIGNED_INT_SAMPLER_2D_ARRAY: 0x8dd7,
	DEPTH_COMPONENT32F: 0x8cac,
	DEPTH32F_STENCIL8: 0x8cad,
	FLOAT_32_UNSIGNED_INT_24_8_REV: 0x8dad,
	FRAMEBUFFER_ATTACHMENT_COLOR_ENCODING: 0x8210,
	FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE: 0x8211,
	FRAMEBUFFER_ATTACHMENT_RED_SIZE: 0x8212,
	FRAMEBUFFER_ATTACHMENT_GREEN_SIZE: 0x8213,
	FRAMEBUFFER_ATTACHMENT_BLUE_SIZE: 0x8214,
	FRAMEBUFFER_ATTACHMENT_ALPHA_SIZE: 0x8215,
	FRAMEBUFFER_ATTACHMENT_DEPTH_SIZE: 0x8216,
	FRAMEBUFFER_ATTACHMENT_STENCIL_SIZE: 0x8217,
	FRAMEBUFFER_DEFAULT: 0x8218,
	UNSIGNED_NORMALIZED: 0x8c17,
	DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
	READ_FRAMEBUFFER: 0x8ca8,
	DRAW_FRAMEBUFFER: 0x8ca9,
	READ_FRAMEBUFFER_BINDING: 0x8caa,
	RENDERBUFFER_SAMPLES: 0x8cab,
	FRAMEBUFFER_ATTACHMENT_TEXTURE_LAYER: 0x8cd4,
	MAX_COLOR_ATTACHMENTS: 0x8cdf,
	COLOR_ATTACHMENT1: 0x8ce1,
	COLOR_ATTACHMENT2: 0x8ce2,
	COLOR_ATTACHMENT3: 0x8ce3,
	COLOR_ATTACHMENT4: 0x8ce4,
	COLOR_ATTACHMENT5: 0x8ce5,
	COLOR_ATTACHMENT6: 0x8ce6,
	COLOR_ATTACHMENT7: 0x8ce7,
	FRAMEBUFFER_INCOMPLETE_MULTISAMPLE: 0x8d56,
	MAX_SAMPLES: 0x8d57,
	HALF_FLOAT: 0x140b,
	RG: 0x8227,
	RG_INTEGER: 0x8228,
	R8: 0x8229,
	RG8: 0x822b,
	R16F: 0x822d,
	R32F: 0x822e,
	RG16F: 0x822f,
	RG32F: 0x8230,
	R8I: 0x8231,
	R8UI: 0x8232,
	R16I: 0x8233,
	R16UI: 0x8234,
	R32I: 0x8235,
	R32UI: 0x8236,
	RG8I: 0x8237,
	RG8UI: 0x8238,
	RG16I: 0x8239,
	RG16UI: 0x823a,
	RG32I: 0x823b,
	RG32UI: 0x823c,
	VERTEX_ARRAY_BINDING: 0x85b5,
	R8_SNORM: 0x8f94,
	RG8_SNORM: 0x8f95,
	RGB8_SNORM: 0x8f96,
	RGBA8_SNORM: 0x8f97,
	SIGNED_NORMALIZED: 0x8f9c,
	COPY_READ_BUFFER: 0x8f36,
	COPY_WRITE_BUFFER: 0x8f37,
	COPY_READ_BUFFER_BINDING: 0x8f36,
	COPY_WRITE_BUFFER_BINDING: 0x8f37,
	UNIFORM_BUFFER: 0x8a11,
	UNIFORM_BUFFER_BINDING: 0x8a28,
	UNIFORM_BUFFER_START: 0x8a29,
	UNIFORM_BUFFER_SIZE: 0x8a2a,
	MAX_VERTEX_UNIFORM_BLOCKS: 0x8a2b,
	MAX_FRAGMENT_UNIFORM_BLOCKS: 0x8a2d,
	MAX_COMBINED_UNIFORM_BLOCKS: 0x8a2e,
	MAX_UNIFORM_BUFFER_BINDINGS: 0x8a2f,
	MAX_UNIFORM_BLOCK_SIZE: 0x8a30,
	MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS: 0x8a31,
	MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS: 0x8a33,
	UNIFORM_BUFFER_OFFSET_ALIGNMENT: 0x8a34,
	ACTIVE_UNIFORM_BLOCKS: 0x8a36,
	UNIFORM_TYPE: 0x8a37,
	UNIFORM_SIZE: 0x8a38,
	UNIFORM_BLOCK_INDEX: 0x8a3a,
	UNIFORM_OFFSET: 0x8a3b,
	UNIFORM_ARRAY_STRIDE: 0x8a3c,
	UNIFORM_MATRIX_STRIDE: 0x8a3d,
	UNIFORM_IS_ROW_MAJOR: 0x8a3e,
	UNIFORM_BLOCK_BINDING: 0x8a3f,
	UNIFORM_BLOCK_DATA_SIZE: 0x8a40,
	UNIFORM_BLOCK_ACTIVE_UNIFORMS: 0x8a42,
	UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES: 0x8a43,
	UNIFORM_BLOCK_REFERENCED_BY_VERTEX_SHADER: 0x8a44,
	UNIFORM_BLOCK_REFERENCED_BY_FRAGMENT_SHADER: 0x8a46,
	INVALID_INDEX: 0xffffffff,
	MAX_VERTEX_OUTPUT_COMPONENTS: 0x9122,
	MAX_FRAGMENT_INPUT_COMPONENTS: 0x9125,
	MAX_SERVER_WAIT_TIMEOUT: 0x9111,
	OBJECT_TYPE: 0x9112,
	SYNC_CONDITION: 0x9113,
	SYNC_STATUS: 0x9114,
	SYNC_FLAGS: 0x9115,
	SYNC_FENCE: 0x9116,
	SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
	UNSIGNALED: 0x9118,
	SIGNALED: 0x9119,
	ALREADY_SIGNALED: 0x911a,
	TIMEOUT_EXPIRED: 0x911b,
	CONDITION_SATISFIED: 0x911c,
	WAIT_FAILED: 0x911d,
	SYNC_FLUSH_COMMANDS_BIT: 0x00000001,
	VERTEX_ATTRIB_ARRAY_DIVISOR: 0x88fe,
	ANY_SAMPLES_PASSED: 0x8c2f,
	ANY_SAMPLES_PASSED_CONSERVATIVE: 0x8d6a,
	SAMPLER_BINDING: 0x8919,
	RGB10_A2UI: 0x906f,
	INT_2_10_10_10_REV: 0x8d9f,
	TRANSFORM_FEEDBACK: 0x8e22,
	TRANSFORM_FEEDBACK_PAUSED: 0x8e23,
	TRANSFORM_FEEDBACK_ACTIVE: 0x8e24,
	TRANSFORM_FEEDBACK_BINDING: 0x8e25,
	TEXTURE_IMMUTABLE_FORMAT: 0x912f,
	MAX_ELEMENT_INDEX: 0x8d6b,
	TEXTURE_IMMUTABLE_LEVELS: 0x82df,
	DEPTH24_STENCIL8: 0x88f0,
	TIMEOUT_IGNORED: -1,
} as const;

// ---------------------------------------------------------------------------
// WebGL Object Classes
// ---------------------------------------------------------------------------

export interface VirtualWebGLCanvasLike {
	width: number;
	height: number;
}

export interface VirtualWebGLContextAttributes {
	alpha: boolean;
	antialias: boolean;
	depth: boolean;
	desynchronized: boolean;
	failIfMajorPerformanceCaveat: boolean;
	powerPreference: 'default' | 'high-performance' | 'low-power';
	premultipliedAlpha: boolean;
	preserveDrawingBuffer: boolean;
	stencil: boolean;
	xrCompatible?: boolean;
}

export class VirtualWebGLObject {
	get [Symbol.toStringTag](): string {
		return 'WebGLObject';
	}
	readonly _id: number;
	readonly _context: VirtualWebGLRenderingContext;
	_deleted = false;
	_everBound = false;

	constructor(context: VirtualWebGLRenderingContext, id: number) {
		this._context = context;
		this._id = id;
	}
}

export class VirtualWebGLBuffer extends VirtualWebGLObject {
	get [Symbol.toStringTag](): string {
		return 'WebGLBuffer';
	}
	_target = 0;
	_usage: number = GL_CONSTANTS.STATIC_DRAW;
	_data: Uint8Array = EMPTY_BYTES;
}

export class VirtualWebGLRenderbuffer extends VirtualWebGLObject {
	get [Symbol.toStringTag](): string {
		return 'WebGLRenderbuffer';
	}
	_width = 0;
	_height = 0;
	_internalFormat: number = GL_CONSTANTS.RGBA4;
	_samples = 0;
	_pixels: Uint8Array = EMPTY_BYTES;
}

export interface VirtualWebGLTextureLevel {
	width: number;
	height: number;
	depth: number;
	internalFormat: number;
	format: number;
	type: number;
	pixels: Uint8Array;
}

export class VirtualWebGLTexture extends VirtualWebGLObject {
	get [Symbol.toStringTag](): string {
		return 'WebGLTexture';
	}
	_target = 0;
	_levels = new Map<number, VirtualWebGLTextureLevel>();
	_params = new Map<number, number>([
		[GL_CONSTANTS.TEXTURE_MIN_FILTER, GL_CONSTANTS.NEAREST_MIPMAP_LINEAR],
		[GL_CONSTANTS.TEXTURE_MAG_FILTER, GL_CONSTANTS.LINEAR],
		[GL_CONSTANTS.TEXTURE_WRAP_S, GL_CONSTANTS.REPEAT],
		[GL_CONSTANTS.TEXTURE_WRAP_T, GL_CONSTANTS.REPEAT],
		[GL2_CONSTANTS.TEXTURE_WRAP_R, GL_CONSTANTS.REPEAT],
		[GL2_CONSTANTS.TEXTURE_BASE_LEVEL, 0],
		[GL2_CONSTANTS.TEXTURE_MAX_LEVEL, 1000],
		[GL2_CONSTANTS.TEXTURE_MIN_LOD, -1000],
		[GL2_CONSTANTS.TEXTURE_MAX_LOD, 1000],
	]);
	_immutable = false;
	_immutableLevels = 0;
}

export interface VirtualWebGLFramebufferAttachment {
	objectType: number;
	object: VirtualWebGLTexture | VirtualWebGLRenderbuffer | null;
	textureLevel: number;
	cubeMapFace: number;
	textureLayer: number;
}

export class VirtualWebGLFramebuffer extends VirtualWebGLObject {
	get [Symbol.toStringTag](): string {
		return 'WebGLFramebuffer';
	}
	_attachments = new Map<number, VirtualWebGLFramebufferAttachment>();
	_drawBuffers: number[] = [GL_CONSTANTS.COLOR_ATTACHMENT0];
	_readBuffer: number = GL_CONSTANTS.COLOR_ATTACHMENT0;
}

export interface ParsedShaderSymbol {
	name: string;
	type: number;
	size: number;
	explicitLocation: number | null;
}

export class VirtualWebGLShader extends VirtualWebGLObject {
	get [Symbol.toStringTag](): string {
		return 'WebGLShader';
	}
	readonly _type: number;
	_source = '';
	_compileStatus = false;
	_infoLog = '';
	_attributes: ParsedShaderSymbol[] = [];
	_uniforms: ParsedShaderSymbol[] = [];
	_uniformBlocks: string[] = [];

	constructor(context: VirtualWebGLRenderingContext, id: number, type: number) {
		super(context, id);
		this._type = type;
	}
}

export class VirtualWebGLActiveInfo {
	get [Symbol.toStringTag](): string {
		return 'WebGLActiveInfo';
	}
	readonly name: string;
	readonly size: number;
	readonly type: number;

	constructor(name: string, size: number, type: number) {
		this.name = name;
		this.size = size;
		this.type = type;
	}
}

export class VirtualWebGLShaderPrecisionFormat {
	get [Symbol.toStringTag](): string {
		return 'WebGLShaderPrecisionFormat';
	}
	readonly rangeMin: number;
	readonly rangeMax: number;
	readonly precision: number;

	constructor(rangeMin: number, rangeMax: number, precision: number) {
		this.rangeMin = rangeMin;
		this.rangeMax = rangeMax;
		this.precision = precision;
	}
}

export class VirtualWebGLUniformLocation {
	get [Symbol.toStringTag](): string {
		return 'WebGLUniformLocation';
	}
	readonly _program: VirtualWebGLProgram;
	readonly _name: string;
	readonly _index: number;
	readonly _type: number;
	readonly _size: number;

	constructor(
		program: VirtualWebGLProgram,
		name: string,
		index: number,
		type: number,
		size: number,
	) {
		this._program = program;
		this._name = name;
		this._index = index;
		this._type = type;
		this._size = size;
	}
}

export class VirtualWebGLProgram extends VirtualWebGLObject {
	get [Symbol.toStringTag](): string {
		return 'WebGLProgram';
	}
	_shaders: VirtualWebGLShader[] = [];
	_linkStatus = false;
	_validateStatus = false;
	_infoLog = '';
	_boundAttribLocations = new Map<string, number>();
	_activeAttribs: VirtualWebGLActiveInfo[] = [];
	_attribLocations = new Map<string, number>();
	_activeUniforms: VirtualWebGLActiveInfo[] = [];
	_uniformLocations = new Map<string, VirtualWebGLUniformLocation>();
	_uniformValues = new Map<string, unknown>();
	_uniformBlocks: string[] = [];
	_uniformBlockBindings = new Map<number, number>();
	_fragDataLocations = new Map<string, number>();
	_transformFeedbackVaryings: string[] = [];
	_transformFeedbackBufferMode: number = GL2_CONSTANTS.INTERLEAVED_ATTRIBS;
}

export interface VertexAttribSlot {
	enabled: boolean;
	size: number;
	type: number;
	normalized: boolean;
	integer: boolean;
	stride: number;
	offset: number;
	buffer: VirtualWebGLBuffer | null;
	divisor: number;
}

export class VirtualWebGLVertexArrayObject extends VirtualWebGLObject {
	get [Symbol.toStringTag](): string {
		return 'WebGLVertexArrayObject';
	}
	_elementArrayBuffer: VirtualWebGLBuffer | null = null;
	_attribs: VertexAttribSlot[];

	constructor(
		context: VirtualWebGLRenderingContext,
		id: number,
		maxAttribs = 16,
	) {
		super(context, id);
		this._attribs = [];
		for (let i = 0; i < maxAttribs; i++) {
			this._attribs.push({
				enabled: false,
				size: 4,
				type: GL_CONSTANTS.FLOAT,
				normalized: false,
				integer: false,
				stride: 0,
				offset: 0,
				buffer: null,
				divisor: 0,
			});
		}
	}
}

export class VirtualWebGLQuery extends VirtualWebGLObject {
	get [Symbol.toStringTag](): string {
		return 'WebGLQuery';
	}
	_target = 0;
	_active = false;
	_result = 0;
	_available = true;
}

export class VirtualWebGLSampler extends VirtualWebGLObject {
	get [Symbol.toStringTag](): string {
		return 'WebGLSampler';
	}
	_params = new Map<number, number>([
		[GL_CONSTANTS.TEXTURE_MIN_FILTER, GL_CONSTANTS.NEAREST_MIPMAP_LINEAR],
		[GL_CONSTANTS.TEXTURE_MAG_FILTER, GL_CONSTANTS.LINEAR],
		[GL_CONSTANTS.TEXTURE_WRAP_S, GL_CONSTANTS.REPEAT],
		[GL_CONSTANTS.TEXTURE_WRAP_T, GL_CONSTANTS.REPEAT],
		[GL2_CONSTANTS.TEXTURE_WRAP_R, GL_CONSTANTS.REPEAT],
		[GL2_CONSTANTS.TEXTURE_MIN_LOD, -1000],
		[GL2_CONSTANTS.TEXTURE_MAX_LOD, 1000],
		[GL2_CONSTANTS.TEXTURE_COMPARE_MODE, GL_CONSTANTS.NONE],
		[GL2_CONSTANTS.TEXTURE_COMPARE_FUNC, GL_CONSTANTS.LEQUAL],
	]);
}

export class VirtualWebGLSync extends VirtualWebGLObject {
	get [Symbol.toStringTag](): string {
		return 'WebGLSync';
	}
	_condition: number;
	_flags: number;
	_status: number = GL2_CONSTANTS.SIGNALED;

	constructor(
		context: VirtualWebGLRenderingContext,
		id: number,
		condition: number,
		flags: number,
	) {
		super(context, id);
		this._condition = condition;
		this._flags = flags;
	}
}

export class VirtualWebGLTransformFeedback extends VirtualWebGLObject {
	get [Symbol.toStringTag](): string {
		return 'WebGLTransformFeedback';
	}
	_active = false;
	_paused = false;
	_primitiveMode = 0;
}

// ---------------------------------------------------------------------------
// Lightweight GLSL Declaration Parser
// ---------------------------------------------------------------------------

function glslTypeOf(name: string): number | undefined {
	switch (name) {
		case 'float':
			return GL_CONSTANTS.FLOAT;
		case 'vec2':
			return GL_CONSTANTS.FLOAT_VEC2;
		case 'vec3':
			return GL_CONSTANTS.FLOAT_VEC3;
		case 'vec4':
			return GL_CONSTANTS.FLOAT_VEC4;
		case 'int':
			return GL_CONSTANTS.INT;
		case 'ivec2':
			return GL_CONSTANTS.INT_VEC2;
		case 'ivec3':
			return GL_CONSTANTS.INT_VEC3;
		case 'ivec4':
			return GL_CONSTANTS.INT_VEC4;
		case 'uint':
			return GL_CONSTANTS.UNSIGNED_INT;
		case 'uvec2':
			return GL2_CONSTANTS.UNSIGNED_INT_VEC2;
		case 'uvec3':
			return GL2_CONSTANTS.UNSIGNED_INT_VEC3;
		case 'uvec4':
			return GL2_CONSTANTS.UNSIGNED_INT_VEC4;
		case 'bool':
			return GL_CONSTANTS.BOOL;
		case 'bvec2':
			return GL_CONSTANTS.BOOL_VEC2;
		case 'bvec3':
			return GL_CONSTANTS.BOOL_VEC3;
		case 'bvec4':
			return GL_CONSTANTS.BOOL_VEC4;
		case 'mat2':
			return GL_CONSTANTS.FLOAT_MAT2;
		case 'mat3':
			return GL_CONSTANTS.FLOAT_MAT3;
		case 'mat4':
			return GL_CONSTANTS.FLOAT_MAT4;
		case 'mat2x3':
			return GL2_CONSTANTS.FLOAT_MAT2x3;
		case 'mat2x4':
			return GL2_CONSTANTS.FLOAT_MAT2x4;
		case 'mat3x2':
			return GL2_CONSTANTS.FLOAT_MAT3x2;
		case 'mat3x4':
			return GL2_CONSTANTS.FLOAT_MAT3x4;
		case 'mat4x2':
			return GL2_CONSTANTS.FLOAT_MAT4x2;
		case 'mat4x3':
			return GL2_CONSTANTS.FLOAT_MAT4x3;
		case 'sampler2D':
			return GL_CONSTANTS.SAMPLER_2D;
		case 'samplerCube':
			return GL_CONSTANTS.SAMPLER_CUBE;
		case 'sampler3D':
			return GL2_CONSTANTS.SAMPLER_3D;
		case 'sampler2DArray':
			return GL2_CONSTANTS.SAMPLER_2D_ARRAY;
		case 'isampler2D':
			return GL2_CONSTANTS.INT_SAMPLER_2D;
		case 'usampler2D':
			return GL2_CONSTANTS.UNSIGNED_INT_SAMPLER_2D;
		default:
			return undefined;
	}
}

function stripBlockComments(src: string, first: number): string {
	let out = '';
	let pos = 0;
	let idx = first;
	while (idx !== -1) {
		const end = src.indexOf('*/', idx + 2);
		if (end === -1) break;
		out += src.slice(pos, idx);
		pos = end + 2;
		idx = src.indexOf('/*', pos);
	}
	return pos === 0 ? src : out + src.slice(pos);
}

function stripLineComments(src: string, first: number): string {
	let out = '';
	let pos = 0;
	let idx = first;
	while (idx !== -1) {
		out += src.slice(pos, idx);
		const nl = src.indexOf('\n', idx + 2);
		if (nl === -1) return out;
		pos = nl;
		idx = src.indexOf('//', pos);
	}
	return out + src.slice(pos);
}

function stripGlslComments(src: string): string {
	// Keep two-pass order so /* ... */ spanning out of a // comment is removed first.
	const bIdx = src.indexOf('/*');
	const s = bIdx === -1 ? src : stripBlockComments(src, bIdx);
	const lIdx = s.indexOf('//');
	return lIdx === -1 ? s : stripLineComments(s, lIdx);
}

function parseGlslDeclarations(
	src: string,
	shaderType: number,
): {
	ok: boolean;
	error: string;
	attributes: ParsedShaderSymbol[];
	uniforms: ParsedShaderSymbol[];
	uniformBlocks: string[];
} {
	const cleaned = stripGlslComments(src).trim();
	if (!cleaned) {
		return {
			ok: false,
			error: 'ERROR: 0:1: Empty shader source',
			attributes: [],
			uniforms: [],
			uniformBlocks: [],
		};
	}

	if (/^\s*#error\b/m.test(cleaned)) {
		return {
			ok: false,
			error: 'ERROR: #error directive encountered in shader',
			attributes: [],
			uniforms: [],
			uniformBlocks: [],
		};
	}

	let depth = 0;
	for (let i = 0; i < cleaned.length; i++) {
		const ch = cleaned[i];
		if (ch === '{') depth++;
		else if (ch === '}') {
			depth--;
			if (depth < 0) {
				return {
					ok: false,
					error: 'ERROR: Unbalanced closing brace in shader',
					attributes: [],
					uniforms: [],
					uniformBlocks: [],
				};
			}
		}
	}
	if (depth !== 0) {
		return {
			ok: false,
			error: 'ERROR: Unbalanced opening brace in shader',
			attributes: [],
			uniforms: [],
			uniformBlocks: [],
		};
	}

	if (!/\bvoid\s+main\s*\(/.test(cleaned)) {
		return {
			ok: false,
			error: 'ERROR: Shader is missing void main() entry point',
			attributes: [],
			uniforms: [],
			uniformBlocks: [],
		};
	}

	const attributes: ParsedShaderSymbol[] = [];
	const uniforms: ParsedShaderSymbol[] = [];
	const uniformBlocks: string[] = [];

	// Match uniform blocks: uniform BlockName { ... };
	const blockRe = /\buniform\s+([A-Za-z_]\w*)\s*\{[^}]*\}/g;
	let blockMatch: RegExpExecArray | null;
	while ((blockMatch = blockRe.exec(cleaned)) !== null) {
		uniformBlocks.push(blockMatch[1]);
	}

	// Match uniform declarations (optional precision qualifier)
	const uniformRe =
		/\buniform\s+(?:(?:lowp|mediump|highp)\s+)?([A-Za-z_]\w*)\s+([A-Za-z_]\w*)(?:\s*\[\s*(\d+)\s*\])?\s*;/g;
	let uMatch: RegExpExecArray | null;
	while ((uMatch = uniformRe.exec(cleaned)) !== null) {
		const type = glslTypeOf(uMatch[1]);
		if (type !== undefined) {
			const size = uMatch[3] ? Math.max(1, Number.parseInt(uMatch[3], 10)) : 1;
			uniforms.push({
				name: uMatch[2],
				type,
				size,
				explicitLocation: null,
			});
		}
	}

	if (shaderType === GL_CONSTANTS.VERTEX_SHADER) {
		const attribRe =
			/(?:layout\s*\(\s*location\s*=\s*(\d+)\s*\)\s*)?\b(?:attribute|in)\s+(?:(?:lowp|mediump|highp)\s+)?([A-Za-z_]\w*)\s+([A-Za-z_]\w*)(?:\s*\[\s*(\d+)\s*\])?\s*;/g;
		let aMatch: RegExpExecArray | null;
		while ((aMatch = attribRe.exec(cleaned)) !== null) {
			const type = glslTypeOf(aMatch[2]);
			if (type !== undefined) {
				const size = aMatch[4]
					? Math.max(1, Number.parseInt(aMatch[4], 10))
					: 1;
				const explicitLocation =
					aMatch[1] !== undefined ? Number.parseInt(aMatch[1], 10) : null;
				attributes.push({
					name: aMatch[3],
					type,
					size,
					explicitLocation,
				});
			}
		}
	}

	return { ok: true, error: '', attributes, uniforms, uniformBlocks };
}

function defaultUniformValue(type: number): unknown {
	switch (type) {
		case GL_CONSTANTS.FLOAT:
			return 0;
		case GL_CONSTANTS.INT:
		case GL_CONSTANTS.UNSIGNED_INT:
		case GL_CONSTANTS.SAMPLER_2D:
		case GL_CONSTANTS.SAMPLER_CUBE:
		case GL2_CONSTANTS.SAMPLER_3D:
		case GL2_CONSTANTS.SAMPLER_2D_ARRAY:
			return 0;
		case GL_CONSTANTS.BOOL:
			return false;
		case GL_CONSTANTS.FLOAT_VEC2:
			return new Float32Array(2);
		case GL_CONSTANTS.FLOAT_VEC3:
			return new Float32Array(3);
		case GL_CONSTANTS.FLOAT_VEC4:
			return new Float32Array(4);
		case GL_CONSTANTS.INT_VEC2:
			return new Int32Array(2);
		case GL_CONSTANTS.INT_VEC3:
			return new Int32Array(3);
		case GL_CONSTANTS.INT_VEC4:
			return new Int32Array(4);
		case GL2_CONSTANTS.UNSIGNED_INT_VEC2:
			return new Uint32Array(2);
		case GL2_CONSTANTS.UNSIGNED_INT_VEC3:
			return new Uint32Array(3);
		case GL2_CONSTANTS.UNSIGNED_INT_VEC4:
			return new Uint32Array(4);
		case GL_CONSTANTS.FLOAT_MAT2:
			return new Float32Array(4);
		case GL_CONSTANTS.FLOAT_MAT3:
			return new Float32Array(9);
		case GL_CONSTANTS.FLOAT_MAT4:
			return new Float32Array(16);
		case GL2_CONSTANTS.FLOAT_MAT2x3:
		case GL2_CONSTANTS.FLOAT_MAT3x2:
			return new Float32Array(6);
		case GL2_CONSTANTS.FLOAT_MAT2x4:
		case GL2_CONSTANTS.FLOAT_MAT4x2:
			return new Float32Array(8);
		case GL2_CONSTANTS.FLOAT_MAT3x4:
		case GL2_CONSTANTS.FLOAT_MAT4x3:
			return new Float32Array(12);
		default:
			return 0;
	}
}

function toUint8View(data: ArrayBufferView | ArrayBuffer): Uint8Array {
	if (data instanceof Uint8Array) {
		return data;
	}
	if (data instanceof ArrayBuffer) {
		return new Uint8Array(data);
	}
	return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function clampByte(v: number): number {
	return Number.isNaN(v) ? 0 : Math.max(0, Math.min(255, Math.round(v * 255)));
}

function clamp01(v: number): number {
	return Math.max(0, Math.min(1, Number(v) || 0));
}

// ---------------------------------------------------------------------------
// VirtualWebGLRenderingContext (WebGL 1.0)
// ---------------------------------------------------------------------------

const WEBGL1_EXTENSIONS = [
	'ANGLE_instanced_arrays',
	'EXT_blend_minmax',
	'EXT_color_buffer_half_float',
	'EXT_frag_depth',
	'EXT_sRGB',
	'EXT_shader_texture_lod',
	'EXT_texture_filter_anisotropic',
	'OES_element_index_uint',
	'OES_standard_derivatives',
	'OES_texture_float',
	'OES_texture_float_linear',
	'OES_texture_half_float',
	'OES_texture_half_float_linear',
	'OES_vertex_array_object',
	'WEBGL_color_buffer_float',
	'WEBGL_debug_renderer_info',
	'WEBGL_debug_shaders',
	'WEBGL_depth_texture',
	'WEBGL_draw_buffers',
	'WEBGL_lose_context',
];

export class VirtualWebGLRenderingContext {
	get [Symbol.toStringTag](): string {
		return 'WebGLRenderingContext';
	}
	readonly canvas: VirtualWebGLCanvasLike;
	drawingBufferColorSpace = 'srgb';
	unpackColorSpace = 'srgb';

	protected _nextObjectId = 1;
	protected _error: number = GL_CONSTANTS.NO_ERROR;
	protected _contextLost = false;
	protected _attributes: VirtualWebGLContextAttributes;
	protected _maxVertexAttribs = 16;
	protected _maxTextureUnits = 16;
	protected _drawCallCount = 0;

	// Default drawing buffer RGBA pixels (bottom-left origin, width * height * 4)
	protected _colorBuffer: Uint8Array;
	protected _depthBuffer: Float32Array;
	protected _stencilBuffer: Uint8Array;
	protected _bufferWidth: number;
	protected _bufferHeight: number;

	// Clear state
	protected _clearColor: [number, number, number, number] = [0, 0, 0, 0];
	protected _clearDepth = 1;
	protected _clearStencil = 0;

	// Viewport & scissor
	protected _viewport: [number, number, number, number];
	protected _scissor: [number, number, number, number];

	// Capabilities
	protected _capabilities = new Map<number, boolean>([
		[GL_CONSTANTS.BLEND, false],
		[GL_CONSTANTS.CULL_FACE, false],
		[GL_CONSTANTS.DEPTH_TEST, false],
		[GL_CONSTANTS.DITHER, true],
		[GL_CONSTANTS.POLYGON_OFFSET_FILL, false],
		[GL_CONSTANTS.SAMPLE_ALPHA_TO_COVERAGE, false],
		[GL_CONSTANTS.SAMPLE_COVERAGE, false],
		[GL_CONSTANTS.SCISSOR_TEST, false],
		[GL_CONSTANTS.STENCIL_TEST, false],
		[GL2_CONSTANTS.RASTERIZER_DISCARD, false],
	]);

	// Masks and pipeline state
	protected _colorMask: [boolean, boolean, boolean, boolean] = [
		true,
		true,
		true,
		true,
	];
	protected _depthMask = true;
	protected _depthFunc: number = GL_CONSTANTS.LESS;
	protected _depthRange: [number, number] = [0, 1];
	protected _cullFaceMode: number = GL_CONSTANTS.BACK;
	protected _frontFace: number = GL_CONSTANTS.CCW;
	protected _lineWidth = 1;
	protected _polygonOffsetFactor = 0;
	protected _polygonOffsetUnits = 0;
	protected _sampleCoverageValue = 1;
	protected _sampleCoverageInvert = false;
	protected _generateMipmapHint: number = GL_CONSTANTS.DONT_CARE;

	// Blend state
	protected _blendColor: [number, number, number, number] = [0, 0, 0, 0];
	protected _blendEquationRgb: number = GL_CONSTANTS.FUNC_ADD;
	protected _blendEquationAlpha: number = GL_CONSTANTS.FUNC_ADD;
	protected _blendSrcRgb: number = GL_CONSTANTS.ONE;
	protected _blendDstRgb: number = GL_CONSTANTS.ZERO;
	protected _blendSrcAlpha: number = GL_CONSTANTS.ONE;
	protected _blendDstAlpha: number = GL_CONSTANTS.ZERO;

	// Stencil state
	protected _stencilFuncFront: number = GL_CONSTANTS.ALWAYS;
	protected _stencilRefFront = 0;
	protected _stencilValueMaskFront = 0xffffffff;
	protected _stencilWriteMaskFront = 0xffffffff;
	protected _stencilFailFront: number = GL_CONSTANTS.KEEP;
	protected _stencilZFailFront: number = GL_CONSTANTS.KEEP;
	protected _stencilZPassFront: number = GL_CONSTANTS.KEEP;

	protected _stencilFuncBack: number = GL_CONSTANTS.ALWAYS;
	protected _stencilRefBack = 0;
	protected _stencilValueMaskBack = 0xffffffff;
	protected _stencilWriteMaskBack = 0xffffffff;
	protected _stencilFailBack: number = GL_CONSTANTS.KEEP;
	protected _stencilZFailBack: number = GL_CONSTANTS.KEEP;
	protected _stencilZPassBack: number = GL_CONSTANTS.KEEP;

	// Pixel store state
	protected _pixelStore = new Map<number, number | boolean>([
		[GL_CONSTANTS.PACK_ALIGNMENT, 4],
		[GL_CONSTANTS.UNPACK_ALIGNMENT, 4],
		[GL_CONSTANTS.UNPACK_FLIP_Y_WEBGL, false],
		[GL_CONSTANTS.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
		[
			GL_CONSTANTS.UNPACK_COLORSPACE_CONVERSION_WEBGL,
			GL_CONSTANTS.BROWSER_DEFAULT_WEBGL,
		],
		[GL2_CONSTANTS.PACK_ROW_LENGTH, 0],
		[GL2_CONSTANTS.PACK_SKIP_PIXELS, 0],
		[GL2_CONSTANTS.PACK_SKIP_ROWS, 0],
		[GL2_CONSTANTS.UNPACK_ROW_LENGTH, 0],
		[GL2_CONSTANTS.UNPACK_IMAGE_HEIGHT, 0],
		[GL2_CONSTANTS.UNPACK_SKIP_PIXELS, 0],
		[GL2_CONSTANTS.UNPACK_SKIP_ROWS, 0],
		[GL2_CONSTANTS.UNPACK_SKIP_IMAGES, 0],
	]);

	// Bindings
	protected _arrayBuffer: VirtualWebGLBuffer | null = null;
	protected _defaultVao: VirtualWebGLVertexArrayObject;
	protected _boundVao: VirtualWebGLVertexArrayObject;
	protected _genericVertexAttribs: Float32Array[];
	protected _currentProgram: VirtualWebGLProgram | null = null;
	protected _drawFramebuffer: VirtualWebGLFramebuffer | null = null;
	protected _readFramebuffer: VirtualWebGLFramebuffer | null = null;
	protected _boundRenderbuffer: VirtualWebGLRenderbuffer | null = null;
	protected _activeTextureUnit = 0;
	protected _textureUnits: Array<Map<number, VirtualWebGLTexture | null>> = [];
	protected _enabledExtensions = new Map<string, Record<string, unknown>>();

	// Track live objects
	protected _buffers = new Set<VirtualWebGLBuffer>();
	protected _framebuffers = new Set<VirtualWebGLFramebuffer>();
	protected _renderbuffers = new Set<VirtualWebGLRenderbuffer>();
	protected _programs = new Set<VirtualWebGLProgram>();
	protected _shaders = new Set<VirtualWebGLShader>();
	protected _textures = new Set<VirtualWebGLTexture>();
	protected _vaos = new Set<VirtualWebGLVertexArrayObject>();

	constructor(
		canvas?: VirtualWebGLCanvasLike,
		attributes?: Partial<VirtualWebGLContextAttributes>,
	) {
		this.canvas = canvas ?? { width: 300, height: 150 };
		this._attributes = {
			alpha: attributes?.alpha ?? true,
			antialias: attributes?.antialias ?? true,
			depth: attributes?.depth ?? true,
			desynchronized: attributes?.desynchronized ?? false,
			failIfMajorPerformanceCaveat:
				attributes?.failIfMajorPerformanceCaveat ?? false,
			powerPreference: attributes?.powerPreference ?? 'default',
			premultipliedAlpha: attributes?.premultipliedAlpha ?? true,
			preserveDrawingBuffer: attributes?.preserveDrawingBuffer ?? false,
			stencil: attributes?.stencil ?? false,
		};

		const rawInitW = Number(this.canvas.width);
		const rawInitH = Number(this.canvas.height);
		this._bufferWidth =
			Number.isFinite(rawInitW) && rawInitW > 0
				? Math.max(1, Math.floor(rawInitW))
				: 300;
		this._bufferHeight =
			Number.isFinite(rawInitH) && rawInitH > 0
				? Math.max(1, Math.floor(rawInitH))
				: 150;
		this._colorBuffer = new Uint8Array(
			this._bufferWidth * this._bufferHeight * 4,
		);
		this._depthBuffer = new Float32Array(
			this._bufferWidth * this._bufferHeight,
		);
		this._depthBuffer.fill(1);
		this._stencilBuffer = new Uint8Array(
			this._bufferWidth * this._bufferHeight,
		);

		this._viewport = [0, 0, this._bufferWidth, this._bufferHeight];
		this._scissor = [0, 0, this._bufferWidth, this._bufferHeight];

		this._defaultVao = new VirtualWebGLVertexArrayObject(
			this,
			0,
			this._maxVertexAttribs,
		);
		this._boundVao = this._defaultVao;

		this._genericVertexAttribs = [];
		for (let i = 0; i < this._maxVertexAttribs; i++) {
			const attrib = new Float32Array(4);
			attrib[3] = 1;
			this._genericVertexAttribs.push(attrib);
		}

		for (let i = 0; i < this._maxTextureUnits; i++) {
			this._textureUnits.push(
				new Map<number, VirtualWebGLTexture | null>([
					[GL_CONSTANTS.TEXTURE_2D, null],
					[GL_CONSTANTS.TEXTURE_CUBE_MAP, null],
					[GL2_CONSTANTS.TEXTURE_3D, null],
					[GL2_CONSTANTS.TEXTURE_2D_ARRAY, null],
				]),
			);
		}
	}

	get drawingBufferWidth(): number {
		this._syncCanvasSize();
		return this._bufferWidth;
	}

	get drawingBufferHeight(): number {
		this._syncCanvasSize();
		return this._bufferHeight;
	}

	get _drawCalls(): number {
		return this._drawCallCount;
	}

	protected _syncCanvasSize(): void {
		const rawW = Number(this.canvas.width);
		const rawH = Number(this.canvas.height);
		const w =
			Number.isFinite(rawW) && rawW > 0 ? Math.max(1, Math.floor(rawW)) : 1;
		const h =
			Number.isFinite(rawH) && rawH > 0 ? Math.max(1, Math.floor(rawH)) : 1;
		if (w !== this._bufferWidth || h !== this._bufferHeight) {
			this._bufferWidth = w;
			this._bufferHeight = h;
			this._colorBuffer = new Uint8Array(w * h * 4);
			this._depthBuffer = new Float32Array(w * h);
			this._depthBuffer.fill(1);
			this._stencilBuffer = new Uint8Array(w * h);
		}
	}

	protected _setError(err: number): void {
		if (this._error === GL_CONSTANTS.NO_ERROR) {
			this._error = err;
		}
	}

	getError(): number {
		if (this._contextLost) {
			return GL_CONSTANTS.CONTEXT_LOST_WEBGL;
		}
		const err = this._error;
		this._error = GL_CONSTANTS.NO_ERROR;
		return err;
	}

	isContextLost(): boolean {
		return this._contextLost;
	}

	getContextAttributes(): VirtualWebGLContextAttributes | null {
		if (this._contextLost) return null;
		return { ...this._attributes };
	}

	// --- Capabilities ---

	enable(cap: number): void {
		if (!this._capabilities.has(cap)) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		this._capabilities.set(cap, true);
	}

	disable(cap: number): void {
		if (!this._capabilities.has(cap)) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		this._capabilities.set(cap, false);
	}

	isEnabled(cap: number): boolean {
		const val = this._capabilities.get(cap);
		if (val === undefined) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return false;
		}
		return val;
	}

	// --- Viewport, Scissor, Clear, Masks ---

	viewport(x: number, y: number, width: number, height: number): void {
		if (
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(width) ||
			!Number.isFinite(height) ||
			width < 0 ||
			height < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const vp = this._viewport;
		vp[0] = Number.isFinite(x) ? Math.trunc(x) : 0;
		vp[1] = Number.isFinite(y) ? Math.trunc(y) : 0;
		vp[2] = Math.trunc(width);
		vp[3] = Math.trunc(height);
	}

	scissor(x: number, y: number, width: number, height: number): void {
		if (
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(width) ||
			!Number.isFinite(height) ||
			width < 0 ||
			height < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const sc = this._scissor;
		sc[0] = Number.isFinite(x) ? Math.trunc(x) : 0;
		sc[1] = Number.isFinite(y) ? Math.trunc(y) : 0;
		sc[2] = Math.trunc(width);
		sc[3] = Math.trunc(height);
	}

	clearColor(red: number, green: number, blue: number, alpha: number): void {
		const c = this._clearColor;
		c[0] = clamp01(red);
		c[1] = clamp01(green);
		c[2] = clamp01(blue);
		c[3] = clamp01(alpha);
	}

	clearDepth(depth: number): void {
		this._clearDepth = clamp01(depth);
	}

	clearStencil(s: number): void {
		this._clearStencil = Number.isFinite(s) ? Math.trunc(s) : 0;
	}

	colorMask(red: boolean, green: boolean, blue: boolean, alpha: boolean): void {
		const m = this._colorMask;
		m[0] = Boolean(red);
		m[1] = Boolean(green);
		m[2] = Boolean(blue);
		m[3] = Boolean(alpha);
	}

	depthMask(flag: boolean): void {
		this._depthMask = Boolean(flag);
	}

	depthFunc(func: number): void {
		this._depthFunc = func;
	}

	depthRange(zNear: number, zFar: number): void {
		if (!Number.isFinite(zNear) || !Number.isFinite(zFar)) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (zNear > zFar) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		const r = this._depthRange;
		r[0] = clamp01(zNear);
		r[1] = clamp01(zFar);
	}

	cullFace(mode: number): void {
		if (
			mode !== GL_CONSTANTS.FRONT &&
			mode !== GL_CONSTANTS.BACK &&
			mode !== GL_CONSTANTS.FRONT_AND_BACK
		) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		this._cullFaceMode = mode;
	}

	frontFace(mode: number): void {
		if (mode !== GL_CONSTANTS.CW && mode !== GL_CONSTANTS.CCW) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		this._frontFace = mode;
	}

	lineWidth(width: number): void {
		if (!Number.isFinite(width) || width <= 0) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		this._lineWidth = width;
	}

	polygonOffset(factor: number, units: number): void {
		if (!Number.isFinite(factor) || !Number.isFinite(units)) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		this._polygonOffsetFactor = factor;
		this._polygonOffsetUnits = units;
	}

	sampleCoverage(value: number, invert: boolean): void {
		this._sampleCoverageValue = clamp01(value);
		this._sampleCoverageInvert = Boolean(invert);
	}

	hint(target: number, mode: number): void {
		if (target === GL_CONSTANTS.GENERATE_MIPMAP_HINT) {
			this._generateMipmapHint = mode;
		}
	}

	blendColor(red: number, green: number, blue: number, alpha: number): void {
		const c = this._blendColor;
		c[0] = clamp01(red);
		c[1] = clamp01(green);
		c[2] = clamp01(blue);
		c[3] = clamp01(alpha);
	}

	blendEquation(mode: number): void {
		this._blendEquationRgb = mode;
		this._blendEquationAlpha = mode;
	}

	blendEquationSeparate(modeRGB: number, modeAlpha: number): void {
		this._blendEquationRgb = modeRGB;
		this._blendEquationAlpha = modeAlpha;
	}

	blendFunc(sfactor: number, dfactor: number): void {
		this._blendSrcRgb = sfactor;
		this._blendDstRgb = dfactor;
		this._blendSrcAlpha = sfactor;
		this._blendDstAlpha = dfactor;
	}

	blendFuncSeparate(
		srcRGB: number,
		dstRGB: number,
		srcAlpha: number,
		dstAlpha: number,
	): void {
		this._blendSrcRgb = srcRGB;
		this._blendDstRgb = dstRGB;
		this._blendSrcAlpha = srcAlpha;
		this._blendDstAlpha = dstAlpha;
	}

	stencilFunc(func: number, ref: number, mask: number): void {
		this.stencilFuncSeparate(GL_CONSTANTS.FRONT_AND_BACK, func, ref, mask);
	}

	stencilFuncSeparate(
		face: number,
		func: number,
		ref: number,
		mask: number,
	): void {
		if (
			face !== GL_CONSTANTS.FRONT &&
			face !== GL_CONSTANTS.BACK &&
			face !== GL_CONSTANTS.FRONT_AND_BACK
		) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (!Number.isFinite(ref)) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (face === GL_CONSTANTS.FRONT || face === GL_CONSTANTS.FRONT_AND_BACK) {
			this._stencilFuncFront = func;
			this._stencilRefFront = ref;
			this._stencilValueMaskFront = mask >>> 0;
		}
		if (face === GL_CONSTANTS.BACK || face === GL_CONSTANTS.FRONT_AND_BACK) {
			this._stencilFuncBack = func;
			this._stencilRefBack = ref;
			this._stencilValueMaskBack = mask >>> 0;
		}
	}

	stencilMask(mask: number): void {
		this.stencilMaskSeparate(GL_CONSTANTS.FRONT_AND_BACK, mask);
	}

	stencilMaskSeparate(face: number, mask: number): void {
		if (
			face !== GL_CONSTANTS.FRONT &&
			face !== GL_CONSTANTS.BACK &&
			face !== GL_CONSTANTS.FRONT_AND_BACK
		) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (face === GL_CONSTANTS.FRONT || face === GL_CONSTANTS.FRONT_AND_BACK) {
			this._stencilWriteMaskFront = mask >>> 0;
		}
		if (face === GL_CONSTANTS.BACK || face === GL_CONSTANTS.FRONT_AND_BACK) {
			this._stencilWriteMaskBack = mask >>> 0;
		}
	}

	stencilOp(fail: number, zfail: number, zpass: number): void {
		this.stencilOpSeparate(GL_CONSTANTS.FRONT_AND_BACK, fail, zfail, zpass);
	}

	stencilOpSeparate(
		face: number,
		fail: number,
		zfail: number,
		zpass: number,
	): void {
		if (
			face !== GL_CONSTANTS.FRONT &&
			face !== GL_CONSTANTS.BACK &&
			face !== GL_CONSTANTS.FRONT_AND_BACK
		) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (face === GL_CONSTANTS.FRONT || face === GL_CONSTANTS.FRONT_AND_BACK) {
			this._stencilFailFront = fail;
			this._stencilZFailFront = zfail;
			this._stencilZPassFront = zpass;
		}
		if (face === GL_CONSTANTS.BACK || face === GL_CONSTANTS.FRONT_AND_BACK) {
			this._stencilFailBack = fail;
			this._stencilZFailBack = zfail;
			this._stencilZPassBack = zpass;
		}
	}

	pixelStorei(pname: number, param: number | boolean): void {
		if (
			pname === GL_CONSTANTS.PACK_ALIGNMENT ||
			pname === GL_CONSTANTS.UNPACK_ALIGNMENT
		) {
			const v = Number(param);
			if (v !== 1 && v !== 2 && v !== 4 && v !== 8) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			this._pixelStore.set(pname, v);
			return;
		}
		this._pixelStore.set(pname, param);
	}

	protected _getActiveColorSurface(
		forRead = false,
	): { width: number; height: number; pixels: Uint8Array } | null {
		this._syncCanvasSize();
		const fb = forRead ? this._readFramebuffer : this._drawFramebuffer;
		if (!fb) {
			return {
				width: this._bufferWidth,
				height: this._bufferHeight,
				pixels: this._colorBuffer,
			};
		}
		const att = fb._attachments.get(GL_CONSTANTS.COLOR_ATTACHMENT0);
		if (!att || !att.object) return null;
		if (att.object instanceof VirtualWebGLTexture) {
			const lvl = att.object._levels.get(att.textureLevel);
			if (!lvl) return null;
			return {
				width: lvl.width,
				height: lvl.height,
				pixels: lvl.pixels,
			};
		}
		if (att.object instanceof VirtualWebGLRenderbuffer) {
			return {
				width: att.object._width,
				height: att.object._height,
				pixels: att.object._pixels,
			};
		}
		return null;
	}

	clear(mask: number): void {
		const validBits =
			GL_CONSTANTS.COLOR_BUFFER_BIT |
			GL_CONSTANTS.DEPTH_BUFFER_BIT |
			GL_CONSTANTS.STENCIL_BUFFER_BIT;
		if ((mask & ~validBits) !== 0) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (mask & GL_CONSTANTS.COLOR_BUFFER_BIT) {
			const surface = this._getActiveColorSurface(false);
			if (surface) {
				const r = clampByte(this._clearColor[0]);
				const g = clampByte(this._clearColor[1]);
				const b = clampByte(this._clearColor[2]);
				const a = clampByte(this._clearColor[3]);
				const [mr, mg, mb, ma] = this._colorMask;
				const scissorEnabled = Boolean(
					this._capabilities.get(GL_CONSTANTS.SCISSOR_TEST),
				);
				const x0 = scissorEnabled ? Math.max(0, this._scissor[0]) : 0;
				const y0 = scissorEnabled ? Math.max(0, this._scissor[1]) : 0;
				const x1 = scissorEnabled
					? Math.min(surface.width, this._scissor[0] + this._scissor[2])
					: surface.width;
				const y1 = scissorEnabled
					? Math.min(surface.height, this._scissor[1] + this._scissor[3])
					: surface.height;

				if (mr && mg && mb && ma) {
					const pixels = surface.pixels;
					if (IS_LITTLE_ENDIAN && (pixels.byteOffset & 3) === 0) {
						const packed = ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
						const u32 = new Uint32Array(
							pixels.buffer,
							pixels.byteOffset,
							pixels.byteLength >>> 2,
						);
						if (
							x0 === 0 &&
							x1 === surface.width &&
							y0 === 0 &&
							y1 === surface.height
						) {
							u32.fill(packed);
						} else if (x1 > x0 && y1 > y0) {
							const w = surface.width;
							for (let y = y0; y < y1; y++) {
								const rowStart = y * w;
								u32.fill(packed, rowStart + x0, rowStart + x1);
							}
						}
					} else {
						const w = surface.width;
						for (let y = y0; y < y1; y++) {
							let idx = (y * w + x0) * 4;
							for (let x = x0; x < x1; x++) {
								pixels[idx] = r;
								pixels[idx + 1] = g;
								pixels[idx + 2] = b;
								pixels[idx + 3] = a;
								idx += 4;
							}
						}
					}
				} else if (mr || mg || mb || ma) {
					const pixels = surface.pixels;
					const w = surface.width;
					if (IS_LITTLE_ENDIAN && (pixels.byteOffset & 3) === 0) {
						const writeMask =
							((ma ? 0xff000000 : 0) |
								(mb ? 0x00ff0000 : 0) |
								(mg ? 0x0000ff00 : 0) |
								(mr ? 0x000000ff : 0)) >>>
							0;
						const keepMask = ~writeMask >>> 0;
						const fillBits =
							((((a << 24) | (b << 16) | (g << 8) | r) >>> 0) & writeMask) >>>
							0;
						const u32 = new Uint32Array(
							pixels.buffer,
							pixels.byteOffset,
							pixels.byteLength >>> 2,
						);
						if (x0 === 0 && x1 === w && y0 === 0 && y1 === surface.height) {
							for (let i = 0; i < u32.length; i++) {
								u32[i] = (u32[i] & keepMask) | fillBits;
							}
						} else if (x1 > x0 && y1 > y0) {
							for (let y = y0; y < y1; y++) {
								const rowStart = y * w;
								const end = rowStart + x1;
								for (let i = rowStart + x0; i < end; i++) {
									u32[i] = (u32[i] & keepMask) | fillBits;
								}
							}
						}
					} else {
						for (let y = y0; y < y1; y++) {
							let idx = (y * w + x0) * 4;
							for (let x = x0; x < x1; x++) {
								if (mr) pixels[idx] = r;
								if (mg) pixels[idx + 1] = g;
								if (mb) pixels[idx + 2] = b;
								if (ma) pixels[idx + 3] = a;
								idx += 4;
							}
						}
					}
				}
			}
		}
		if (mask & GL_CONSTANTS.DEPTH_BUFFER_BIT && this._depthMask) {
			this._depthBuffer.fill(this._clearDepth);
		}
		if (mask & GL_CONSTANTS.STENCIL_BUFFER_BIT) {
			this._stencilBuffer.fill(this._clearStencil & 0xff);
		}
	}

	// --- Buffers ---

	createBuffer(): VirtualWebGLBuffer | null {
		if (this._contextLost) return null;
		const buf = new VirtualWebGLBuffer(this, this._nextObjectId++);
		this._buffers.add(buf);
		return buf;
	}

	deleteBuffer(buffer: VirtualWebGLBuffer | null): void {
		if (!buffer || buffer._context !== this || buffer._deleted) return;
		buffer._deleted = true;
		this._buffers.delete(buffer);
		if (this._arrayBuffer === buffer) this._arrayBuffer = null;
		if (this._boundVao._elementArrayBuffer === buffer) {
			this._boundVao._elementArrayBuffer = null;
		}
	}

	isBuffer(buffer: unknown): boolean {
		return (
			buffer instanceof VirtualWebGLBuffer &&
			buffer._context === this &&
			!buffer._deleted &&
			buffer._everBound
		);
	}

	protected _getBoundBuffer(target: number): VirtualWebGLBuffer | null {
		if (target === GL_CONSTANTS.ARRAY_BUFFER) return this._arrayBuffer;
		if (target === GL_CONSTANTS.ELEMENT_ARRAY_BUFFER) {
			return this._boundVao._elementArrayBuffer;
		}
		return null;
	}

	protected _isValidBufferTarget(target: number): boolean {
		return (
			target === GL_CONSTANTS.ARRAY_BUFFER ||
			target === GL_CONSTANTS.ELEMENT_ARRAY_BUFFER
		);
	}

	bindBuffer(target: number, buffer: VirtualWebGLBuffer | null): void {
		if (!this._isValidBufferTarget(target)) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (buffer !== null && (buffer._context !== this || buffer._deleted)) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (buffer) {
			buffer._everBound = true;
			buffer._target = target;
		}
		if (target === GL_CONSTANTS.ARRAY_BUFFER) {
			this._arrayBuffer = buffer;
		} else if (target === GL_CONSTANTS.ELEMENT_ARRAY_BUFFER) {
			this._boundVao._elementArrayBuffer = buffer;
		}
	}

	bufferData(
		target: number,
		sizeOrData: number | ArrayBuffer | ArrayBufferView | null,
		usage: number,
		srcOffset = 0,
		length = 0,
	): void {
		if (!this._isValidBufferTarget(target)) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		const buf = this._getBoundBuffer(target);
		if (!buf) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		buf._usage = usage;
		if (typeof sizeOrData === 'number') {
			if (!Number.isFinite(sizeOrData) || sizeOrData < 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			buf._data = new Uint8Array(Math.trunc(sizeOrData));
		} else if (sizeOrData === null) {
			buf._data = EMPTY_BYTES;
		} else if (ArrayBuffer.isView(sizeOrData)) {
			const elemBytes =
				'BYTES_PER_ELEMENT' in sizeOrData
					? Number(
							(sizeOrData as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT,
						)
					: 1;
			const startByte = srcOffset * elemBytes;
			const byteLen =
				length > 0 ? length * elemBytes : sizeOrData.byteLength - startByte;
			const len = Math.max(0, byteLen);
			const slice =
				srcOffset === 0 && length === 0 && sizeOrData instanceof Uint8Array
					? sizeOrData
					: new Uint8Array(
							sizeOrData.buffer,
							sizeOrData.byteOffset + startByte,
							len,
						);
			if (buf._data.byteLength === len) {
				buf._data.set(slice);
			} else {
				buf._data = new Uint8Array(slice);
			}
		} else if (buf._data.byteLength === sizeOrData.byteLength) {
			buf._data.set(new Uint8Array(sizeOrData));
		} else {
			buf._data = new Uint8Array(sizeOrData.slice(0));
		}
	}

	bufferSubData(
		target: number,
		dstByteOffset: number,
		srcData: ArrayBuffer | ArrayBufferView,
		srcOffset = 0,
		length = 0,
	): void {
		if (!this._isValidBufferTarget(target)) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		const buf = this._getBoundBuffer(target);
		if (!buf) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		let bytes: Uint8Array;
		if (ArrayBuffer.isView(srcData)) {
			const elemBytes =
				'BYTES_PER_ELEMENT' in srcData
					? Number((srcData as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT)
					: 1;
			if (
				!Number.isInteger(srcOffset) ||
				!Number.isInteger(length) ||
				srcOffset < 0 ||
				length < 0
			) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const startByte = srcOffset * elemBytes;
			const byteLen =
				length > 0 ? length * elemBytes : srcData.byteLength - startByte;
			if (byteLen < 0 || startByte + byteLen > srcData.byteLength) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			bytes =
				srcOffset === 0 && length === 0 && srcData instanceof Uint8Array
					? srcData
					: new Uint8Array(
							srcData.buffer,
							srcData.byteOffset + startByte,
							byteLen,
						);
		} else {
			bytes = new Uint8Array(srcData);
		}
		if (
			!Number.isFinite(dstByteOffset) ||
			dstByteOffset < 0 ||
			dstByteOffset + bytes.byteLength > buf._data.byteLength
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		buf._data.set(bytes, dstByteOffset);
	}

	getBufferParameter(target: number, pname: number): number | null {
		if (!this._isValidBufferTarget(target)) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return null;
		}
		const buf = this._getBoundBuffer(target);
		if (!buf) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return null;
		}
		if (pname === GL_CONSTANTS.BUFFER_SIZE) return buf._data.byteLength;
		if (pname === GL_CONSTANTS.BUFFER_USAGE) return buf._usage;
		this._setError(GL_CONSTANTS.INVALID_ENUM);
		return null;
	}

	// --- Shaders ---

	createShader(type: number): VirtualWebGLShader | null {
		if (this._contextLost) return null;
		if (
			type !== GL_CONSTANTS.VERTEX_SHADER &&
			type !== GL_CONSTANTS.FRAGMENT_SHADER
		) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return null;
		}
		const shader = new VirtualWebGLShader(this, this._nextObjectId++, type);
		this._shaders.add(shader);
		return shader;
	}

	deleteShader(shader: VirtualWebGLShader | null): void {
		if (!shader || shader._context !== this || shader._deleted) return;
		shader._deleted = true;
		this._shaders.delete(shader);
	}

	isShader(shader: unknown): boolean {
		return (
			shader instanceof VirtualWebGLShader &&
			shader._context === this &&
			!shader._deleted
		);
	}

	shaderSource(shader: VirtualWebGLShader | null, source: string): void {
		if (!shader || shader._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		shader._source = String(source);
	}

	getShaderSource(shader: VirtualWebGLShader | null): string | null {
		if (!shader || shader._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		return shader._source;
	}

	compileShader(shader: VirtualWebGLShader | null): void {
		if (!shader || shader._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const parsed = parseGlslDeclarations(shader._source, shader._type);
		shader._compileStatus = parsed.ok;
		shader._infoLog = parsed.error;
		shader._attributes = parsed.attributes;
		shader._uniforms = parsed.uniforms;
		shader._uniformBlocks = parsed.uniformBlocks;
	}

	getShaderParameter(
		shader: VirtualWebGLShader | null,
		pname: number,
	): number | boolean | null {
		if (!shader || shader._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		switch (pname) {
			case GL_CONSTANTS.SHADER_TYPE:
				return shader._type;
			case GL_CONSTANTS.DELETE_STATUS:
				return shader._deleted;
			case GL_CONSTANTS.COMPILE_STATUS:
				return shader._compileStatus;
			default:
				this._setError(GL_CONSTANTS.INVALID_ENUM);
				return null;
		}
	}

	getShaderInfoLog(shader: VirtualWebGLShader | null): string | null {
		if (!shader || shader._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		return shader._infoLog;
	}

	getShaderPrecisionFormat(
		shaderType: number,
		precisionType: number,
	): VirtualWebGLShaderPrecisionFormat | null {
		if (
			shaderType !== GL_CONSTANTS.VERTEX_SHADER &&
			shaderType !== GL_CONSTANTS.FRAGMENT_SHADER
		) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return null;
		}
		switch (precisionType) {
			case GL_CONSTANTS.LOW_FLOAT:
				return new VirtualWebGLShaderPrecisionFormat(15, 15, 10);
			case GL_CONSTANTS.MEDIUM_FLOAT:
				return new VirtualWebGLShaderPrecisionFormat(15, 15, 10);
			case GL_CONSTANTS.HIGH_FLOAT:
				return new VirtualWebGLShaderPrecisionFormat(127, 127, 23);
			case GL_CONSTANTS.LOW_INT:
				return new VirtualWebGLShaderPrecisionFormat(8, 7, 0);
			case GL_CONSTANTS.MEDIUM_INT:
				return new VirtualWebGLShaderPrecisionFormat(15, 15, 0);
			case GL_CONSTANTS.HIGH_INT:
				return new VirtualWebGLShaderPrecisionFormat(31, 30, 0);
			default:
				this._setError(GL_CONSTANTS.INVALID_ENUM);
				return null;
		}
	}

	// --- Programs ---

	createProgram(): VirtualWebGLProgram | null {
		if (this._contextLost) return null;
		const prog = new VirtualWebGLProgram(this, this._nextObjectId++);
		this._programs.add(prog);
		return prog;
	}

	deleteProgram(program: VirtualWebGLProgram | null): void {
		if (!program || program._context !== this || program._deleted) return;
		program._deleted = true;
		this._programs.delete(program);
		if (this._currentProgram === program) {
			this._currentProgram = null;
		}
	}

	isProgram(program: unknown): boolean {
		return (
			program instanceof VirtualWebGLProgram &&
			program._context === this &&
			!program._deleted
		);
	}

	attachShader(
		program: VirtualWebGLProgram | null,
		shader: VirtualWebGLShader | null,
	): void {
		if (
			!program ||
			!shader ||
			program._context !== this ||
			shader._context !== this
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const attached = program._shaders;
		const shaderType = shader._type;
		for (let i = 0; i < attached.length; i++) {
			const s = attached[i];
			if (s === shader || s._type === shaderType) {
				this._setError(GL_CONSTANTS.INVALID_OPERATION);
				return;
			}
		}
		attached.push(shader);
	}

	detachShader(
		program: VirtualWebGLProgram | null,
		shader: VirtualWebGLShader | null,
	): void {
		if (!program || !shader || program._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const idx = program._shaders.indexOf(shader);
		if (idx < 0) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		program._shaders.splice(idx, 1);
	}

	getAttachedShaders(
		program: VirtualWebGLProgram | null,
	): VirtualWebGLShader[] | null {
		if (!program || program._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		return [...program._shaders];
	}

	bindAttribLocation(
		program: VirtualWebGLProgram | null,
		index: number,
		name: string,
	): void {
		if (!program || program._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (index < 0 || index >= this._maxVertexAttribs) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (name.startsWith('gl_')) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		program._boundAttribLocations.set(name, Math.trunc(index));
	}

	linkProgram(program: VirtualWebGLProgram | null): void {
		if (!program || program._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const vs = program._shaders.find(
			(s) => s._type === GL_CONSTANTS.VERTEX_SHADER,
		);
		const fs = program._shaders.find(
			(s) => s._type === GL_CONSTANTS.FRAGMENT_SHADER,
		);
		if (!vs || !fs) {
			program._linkStatus = false;
			program._infoLog =
				'ERROR: Program requires both vertex and fragment shaders';
			return;
		}
		if (!vs._compileStatus || !fs._compileStatus) {
			program._linkStatus = false;
			program._infoLog =
				'ERROR: Attached shader failed to compile before linking';
			return;
		}

		program._linkStatus = true;
		program._infoLog = '';
		program._activeAttribs = [];
		program._attribLocations.clear();
		program._activeUniforms = [];
		program._uniformLocations.clear();
		program._uniformValues.clear();
		program._uniformBlocks = [];

		// Assign attribute locations
		const usedLocations = new Set<number>();
		for (const attr of vs._attributes) {
			const explicit =
				attr.explicitLocation ??
				program._boundAttribLocations.get(attr.name) ??
				null;
			if (explicit !== null) {
				usedLocations.add(explicit);
				program._attribLocations.set(attr.name, explicit);
			}
		}
		let nextLoc = 0;
		for (const attr of vs._attributes) {
			if (!program._attribLocations.has(attr.name)) {
				while (usedLocations.has(nextLoc)) nextLoc++;
				usedLocations.add(nextLoc);
				program._attribLocations.set(attr.name, nextLoc);
			}
			program._activeAttribs.push(
				new VirtualWebGLActiveInfo(attr.name, attr.size, attr.type),
			);
		}

		// Merge uniforms from vertex and fragment shaders
		const seenUniforms = new Set<string>();
		let uniformIdx = 0;
		for (const shader of [vs, fs]) {
			for (const u of shader._uniforms) {
				if (seenUniforms.has(u.name)) continue;
				seenUniforms.add(u.name);
				const info = new VirtualWebGLActiveInfo(u.name, u.size, u.type);
				program._activeUniforms.push(info);
				const loc = new VirtualWebGLUniformLocation(
					program,
					u.name,
					uniformIdx++,
					u.type,
					u.size,
				);
				program._uniformLocations.set(u.name, loc);
				program._uniformValues.set(u.name, defaultUniformValue(u.type));
			}
			for (const block of shader._uniformBlocks) {
				if (!program._uniformBlocks.includes(block)) {
					program._uniformBlocks.push(block);
				}
			}
		}
	}

	validateProgram(program: VirtualWebGLProgram | null): void {
		if (!program || program._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		program._validateStatus = program._linkStatus;
	}

	useProgram(program: VirtualWebGLProgram | null): void {
		if (program !== null) {
			if (program._context !== this || program._deleted) {
				this._setError(GL_CONSTANTS.INVALID_OPERATION);
				return;
			}
			if (!program._linkStatus) {
				this._setError(GL_CONSTANTS.INVALID_OPERATION);
				return;
			}
		}
		this._currentProgram = program;
	}

	getProgramParameter(
		program: VirtualWebGLProgram | null,
		pname: number,
	): number | boolean | null {
		if (!program || program._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		switch (pname) {
			case GL_CONSTANTS.DELETE_STATUS:
				return program._deleted;
			case GL_CONSTANTS.LINK_STATUS:
				return program._linkStatus;
			case GL_CONSTANTS.VALIDATE_STATUS:
				return program._validateStatus;
			case GL_CONSTANTS.ATTACHED_SHADERS:
				return program._shaders.length;
			case GL_CONSTANTS.ACTIVE_ATTRIBUTES:
				return program._activeAttribs.length;
			case GL_CONSTANTS.ACTIVE_UNIFORMS:
				return program._activeUniforms.length;
			case GL2_CONSTANTS.ACTIVE_UNIFORM_BLOCKS:
				return program._uniformBlocks.length;
			case GL2_CONSTANTS.TRANSFORM_FEEDBACK_VARYINGS:
				return program._transformFeedbackVaryings.length;
			case GL2_CONSTANTS.TRANSFORM_FEEDBACK_BUFFER_MODE:
				return program._transformFeedbackBufferMode;
			default:
				this._setError(GL_CONSTANTS.INVALID_ENUM);
				return null;
		}
	}

	getProgramInfoLog(program: VirtualWebGLProgram | null): string | null {
		if (!program || program._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		return program._infoLog;
	}

	getActiveAttrib(
		program: VirtualWebGLProgram | null,
		index: number,
	): VirtualWebGLActiveInfo | null {
		if (!program || program._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= program._activeAttribs.length
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		return program._activeAttribs[index];
	}

	getActiveUniform(
		program: VirtualWebGLProgram | null,
		index: number,
	): VirtualWebGLActiveInfo | null {
		if (!program || program._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= program._activeUniforms.length
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		return program._activeUniforms[index];
	}

	getAttribLocation(program: VirtualWebGLProgram | null, name: string): number {
		if (!program || program._context !== this || !program._linkStatus) {
			return -1;
		}
		return program._attribLocations.get(name) ?? -1;
	}

	getUniformLocation(
		program: VirtualWebGLProgram | null,
		name: string,
	): VirtualWebGLUniformLocation | null {
		if (!program || program._context !== this || !program._linkStatus) {
			return null;
		}
		const baseName = name.endsWith('[0]') ? name.slice(0, -3) : name;
		return program._uniformLocations.get(baseName) ?? null;
	}

	getUniform(
		program: VirtualWebGLProgram | null,
		location: VirtualWebGLUniformLocation | null,
	): unknown {
		if (
			!program ||
			!location ||
			program._context !== this ||
			location._program !== program
		) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return null;
		}
		return program._uniformValues.get(location._name) ?? null;
	}

	protected _validateUniformLocation(
		location: VirtualWebGLUniformLocation | null,
	): VirtualWebGLUniformLocation | null {
		if (location === null) return null;
		if (!this._currentProgram || location._program !== this._currentProgram) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return null;
		}
		return location;
	}

	uniform1f(location: VirtualWebGLUniformLocation | null, x: number): void {
		const loc = this._validateUniformLocation(location);
		if (loc) loc._program._uniformValues.set(loc._name, Number(x));
	}

	uniform1fv(
		location: VirtualWebGLUniformLocation | null,
		v: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (v.length === 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			loc._program._uniformValues.set(
				loc._name,
				loc._size === 1 ? Number(v[0] ?? 0) : new Float32Array(v),
			);
		}
	}

	uniform2f(
		location: VirtualWebGLUniformLocation | null,
		x: number,
		y: number,
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === 2) {
				cur[0] = x;
				cur[1] = y;
			} else {
				const arr = new Float32Array(2);
				arr[0] = x;
				arr[1] = y;
				map.set(loc._name, arr);
			}
		}
	}

	uniform2fv(
		location: VirtualWebGLUniformLocation | null,
		v: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (v.length === 0 || v.length % 2 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === v.length) {
				cur.set(v);
			} else {
				map.set(loc._name, new Float32Array(v));
			}
		}
	}

	uniform3f(
		location: VirtualWebGLUniformLocation | null,
		x: number,
		y: number,
		z: number,
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === 3) {
				cur[0] = x;
				cur[1] = y;
				cur[2] = z;
			} else {
				const arr = new Float32Array(3);
				arr[0] = x;
				arr[1] = y;
				arr[2] = z;
				map.set(loc._name, arr);
			}
		}
	}

	uniform3fv(
		location: VirtualWebGLUniformLocation | null,
		v: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (v.length === 0 || v.length % 3 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === v.length) {
				cur.set(v);
			} else {
				map.set(loc._name, new Float32Array(v));
			}
		}
	}

	uniform4f(
		location: VirtualWebGLUniformLocation | null,
		x: number,
		y: number,
		z: number,
		w: number,
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === 4) {
				cur[0] = x;
				cur[1] = y;
				cur[2] = z;
				cur[3] = w;
			} else {
				const arr = new Float32Array(4);
				arr[0] = x;
				arr[1] = y;
				arr[2] = z;
				arr[3] = w;
				map.set(loc._name, arr);
			}
		}
	}

	uniform4fv(
		location: VirtualWebGLUniformLocation | null,
		v: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (v.length === 0 || v.length % 4 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === v.length) {
				cur.set(v);
			} else {
				map.set(loc._name, new Float32Array(v));
			}
		}
	}

	uniform1i(location: VirtualWebGLUniformLocation | null, x: number): void {
		const loc = this._validateUniformLocation(location);
		if (loc) loc._program._uniformValues.set(loc._name, Math.trunc(x));
	}

	uniform1iv(
		location: VirtualWebGLUniformLocation | null,
		v: Int32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (v.length === 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			loc._program._uniformValues.set(
				loc._name,
				loc._size === 1 ? Math.trunc(v[0] ?? 0) : new Int32Array(v),
			);
		}
	}

	uniform2i(
		location: VirtualWebGLUniformLocation | null,
		x: number,
		y: number,
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Int32Array && cur.length === 2) {
				cur[0] = x;
				cur[1] = y;
			} else {
				const arr = new Int32Array(2);
				arr[0] = x;
				arr[1] = y;
				map.set(loc._name, arr);
			}
		}
	}

	uniform2iv(
		location: VirtualWebGLUniformLocation | null,
		v: Int32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (v.length === 0 || v.length % 2 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Int32Array && cur.length === v.length) {
				cur.set(v);
			} else {
				map.set(loc._name, new Int32Array(v));
			}
		}
	}

	uniform3i(
		location: VirtualWebGLUniformLocation | null,
		x: number,
		y: number,
		z: number,
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Int32Array && cur.length === 3) {
				cur[0] = x;
				cur[1] = y;
				cur[2] = z;
			} else {
				const arr = new Int32Array(3);
				arr[0] = x;
				arr[1] = y;
				arr[2] = z;
				map.set(loc._name, arr);
			}
		}
	}

	uniform3iv(
		location: VirtualWebGLUniformLocation | null,
		v: Int32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (v.length === 0 || v.length % 3 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Int32Array && cur.length === v.length) {
				cur.set(v);
			} else {
				map.set(loc._name, new Int32Array(v));
			}
		}
	}

	uniform4i(
		location: VirtualWebGLUniformLocation | null,
		x: number,
		y: number,
		z: number,
		w: number,
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Int32Array && cur.length === 4) {
				cur[0] = x;
				cur[1] = y;
				cur[2] = z;
				cur[3] = w;
			} else {
				const arr = new Int32Array(4);
				arr[0] = x;
				arr[1] = y;
				arr[2] = z;
				arr[3] = w;
				map.set(loc._name, arr);
			}
		}
	}

	uniform4iv(
		location: VirtualWebGLUniformLocation | null,
		v: Int32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (v.length === 0 || v.length % 4 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Int32Array && cur.length === v.length) {
				cur.set(v);
			} else {
				map.set(loc._name, new Int32Array(v));
			}
		}
	}

	uniformMatrix2fv(
		location: VirtualWebGLUniformLocation | null,
		_transpose: boolean,
		value: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (value.length === 0 || value.length % 4 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === value.length) {
				cur.set(value);
			} else {
				map.set(loc._name, new Float32Array(value));
			}
		}
	}

	uniformMatrix3fv(
		location: VirtualWebGLUniformLocation | null,
		_transpose: boolean,
		value: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (value.length === 0 || value.length % 9 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === value.length) {
				cur.set(value);
			} else {
				map.set(loc._name, new Float32Array(value));
			}
		}
	}

	uniformMatrix4fv(
		location: VirtualWebGLUniformLocation | null,
		_transpose: boolean,
		value: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (value.length === 0 || value.length % 16 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === value.length) {
				cur.set(value);
			} else {
				map.set(loc._name, new Float32Array(value));
			}
		}
	}

	// --- Vertex Attributes ---

	enableVertexAttribArray(index: number): void {
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= this._maxVertexAttribs
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		this._boundVao._attribs[index].enabled = true;
	}

	disableVertexAttribArray(index: number): void {
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= this._maxVertexAttribs
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		this._boundVao._attribs[index].enabled = false;
	}

	vertexAttribPointer(
		index: number,
		size: number,
		type: number,
		normalized: boolean,
		stride: number,
		offset: number,
	): void {
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= this._maxVertexAttribs ||
			!Number.isInteger(size) ||
			size < 1 ||
			size > 4 ||
			!Number.isInteger(stride) ||
			stride < 0 ||
			!Number.isInteger(offset) ||
			offset < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const slot = this._boundVao._attribs[index];
		slot.size = size;
		slot.type = type;
		slot.normalized = Boolean(normalized);
		slot.integer = false;
		slot.stride = stride;
		slot.offset = offset;
		slot.buffer = this._arrayBuffer;
	}

	vertexAttrib1f(index: number, x: number): void {
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= this._maxVertexAttribs
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const attr = this._genericVertexAttribs[index];
		attr[0] = x;
		attr[1] = 0;
		attr[2] = 0;
		attr[3] = 1;
	}

	vertexAttrib1fv(index: number, v: Float32Array | number[]): void {
		this.vertexAttrib1f(index, v[0] ?? 0);
	}

	vertexAttrib2f(index: number, x: number, y: number): void {
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= this._maxVertexAttribs
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const attr = this._genericVertexAttribs[index];
		attr[0] = x;
		attr[1] = y;
		attr[2] = 0;
		attr[3] = 1;
	}

	vertexAttrib2fv(index: number, v: Float32Array | number[]): void {
		this.vertexAttrib2f(index, v[0] ?? 0, v[1] ?? 0);
	}

	vertexAttrib3f(index: number, x: number, y: number, z: number): void {
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= this._maxVertexAttribs
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const attr = this._genericVertexAttribs[index];
		attr[0] = x;
		attr[1] = y;
		attr[2] = z;
		attr[3] = 1;
	}

	vertexAttrib3fv(index: number, v: Float32Array | number[]): void {
		this.vertexAttrib3f(index, v[0] ?? 0, v[1] ?? 0, v[2] ?? 0);
	}

	vertexAttrib4f(
		index: number,
		x: number,
		y: number,
		z: number,
		w: number,
	): void {
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= this._maxVertexAttribs
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const attr = this._genericVertexAttribs[index];
		attr[0] = x;
		attr[1] = y;
		attr[2] = z;
		attr[3] = w;
	}

	vertexAttrib4fv(index: number, v: Float32Array | number[]): void {
		this.vertexAttrib4f(index, v[0] ?? 0, v[1] ?? 0, v[2] ?? 0, v[3] ?? 1);
	}

	getVertexAttrib(index: number, pname: number): unknown {
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= this._maxVertexAttribs
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		const slot = this._boundVao._attribs[index];
		switch (pname) {
			case GL_CONSTANTS.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING:
				return slot.buffer;
			case GL_CONSTANTS.VERTEX_ATTRIB_ARRAY_ENABLED:
				return slot.enabled;
			case GL_CONSTANTS.VERTEX_ATTRIB_ARRAY_SIZE:
				return slot.size;
			case GL_CONSTANTS.VERTEX_ATTRIB_ARRAY_STRIDE:
				return slot.stride;
			case GL_CONSTANTS.VERTEX_ATTRIB_ARRAY_TYPE:
				return slot.type;
			case GL_CONSTANTS.VERTEX_ATTRIB_ARRAY_NORMALIZED:
				return slot.normalized;
			case GL2_CONSTANTS.VERTEX_ATTRIB_ARRAY_INTEGER:
				return slot.integer;
			case GL2_CONSTANTS.VERTEX_ATTRIB_ARRAY_DIVISOR:
				return slot.divisor;
			case GL_CONSTANTS.CURRENT_VERTEX_ATTRIB:
				return new Float32Array(this._genericVertexAttribs[index]);
			default:
				this._setError(GL_CONSTANTS.INVALID_ENUM);
				return null;
		}
	}

	getVertexAttribOffset(index: number, pname: number): number {
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= this._maxVertexAttribs ||
			pname !== GL_CONSTANTS.VERTEX_ATTRIB_ARRAY_POINTER
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return 0;
		}
		return this._boundVao._attribs[index].offset;
	}

	// --- Textures ---

	createTexture(): VirtualWebGLTexture | null {
		if (this._contextLost) return null;
		const tex = new VirtualWebGLTexture(this, this._nextObjectId++);
		this._textures.add(tex);
		return tex;
	}

	deleteTexture(texture: VirtualWebGLTexture | null): void {
		if (!texture || texture._context !== this || texture._deleted) return;
		texture._deleted = true;
		this._textures.delete(texture);
		for (const unit of this._textureUnits) {
			for (const [target, bound] of unit) {
				if (bound === texture) unit.set(target, null);
			}
		}
	}

	isTexture(texture: unknown): boolean {
		return (
			texture instanceof VirtualWebGLTexture &&
			texture._context === this &&
			!texture._deleted &&
			texture._everBound
		);
	}

	activeTexture(texture: number): void {
		const unit = texture - GL_CONSTANTS.TEXTURE0;
		if (unit < 0 || unit >= this._maxTextureUnits) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		this._activeTextureUnit = unit;
	}

	bindTexture(target: number, texture: VirtualWebGLTexture | null): void {
		const unit = this._textureUnits[this._activeTextureUnit];
		if (!unit.has(target)) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (texture !== null && (texture._context !== this || texture._deleted)) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (texture) {
			texture._everBound = true;
			texture._target = target;
		}
		unit.set(target, texture);
	}

	protected _getBoundTexture(target: number): VirtualWebGLTexture | null {
		const baseTarget =
			target >= GL_CONSTANTS.TEXTURE_CUBE_MAP_POSITIVE_X &&
			target <= GL_CONSTANTS.TEXTURE_CUBE_MAP_NEGATIVE_Z
				? GL_CONSTANTS.TEXTURE_CUBE_MAP
				: target;
		return this._textureUnits[this._activeTextureUnit].get(baseTarget) ?? null;
	}

	texImage2D(
		target: number,
		level: number,
		internalformat: number,
		widthOrFormat: number,
		heightOrType: number,
		borderOrSource?:
			| number
			| {
					width: number;
					height: number;
					data?: Uint8ClampedArray | Uint8Array;
			  },
		format?: number,
		type?: number,
		pixels?: ArrayBufferView | null,
	): void {
		const tex = this._getBoundTexture(target);
		if (!tex || tex._immutable) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		let w: number;
		let h: number;
		let fmt: number;
		let typ: number;
		let srcBytes: Uint8Array | null = null;

		if (typeof borderOrSource === 'object' && borderOrSource !== null) {
			// 6-argument overload: (target, level, internalformat, format, type, source)
			fmt = widthOrFormat;
			typ = heightOrType;
			if (
				!Number.isFinite(borderOrSource.width) ||
				!Number.isFinite(borderOrSource.height)
			) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			w = Math.max(0, Math.trunc(borderOrSource.width));
			h = Math.max(0, Math.trunc(borderOrSource.height));
			if (borderOrSource.data) {
				srcBytes = new Uint8Array(
					borderOrSource.data.buffer,
					borderOrSource.data.byteOffset,
					borderOrSource.data.byteLength,
				);
			}
		} else {
			// 9-argument overload: (target, level, internalformat, width, height, border, format, type, pixels)
			if (
				!Number.isFinite(widthOrFormat) ||
				!Number.isFinite(heightOrType) ||
				widthOrFormat < 0 ||
				heightOrType < 0
			) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			w = Math.trunc(widthOrFormat);
			h = Math.trunc(heightOrType);
			fmt = format ?? GL_CONSTANTS.RGBA;
			typ = type ?? GL_CONSTANTS.UNSIGNED_BYTE;
			if (pixels) {
				srcBytes = toUint8View(pixels);
			}
		}

		const byteLen = w * h * 4;
		const existing = tex._levels.get(level);
		const reuse =
			existing !== undefined && existing.pixels.byteLength === byteLen;
		const rgba = reuse ? existing.pixels : new Uint8Array(byteLen);
		if (srcBytes) {
			if (fmt === GL_CONSTANTS.RGBA && srcBytes.length >= byteLen) {
				rgba.set(
					srcBytes.length === byteLen
						? srcBytes
						: srcBytes.subarray(0, byteLen),
				);
			} else if (fmt === GL_CONSTANTS.RGB) {
				const pixelCount = w * h;
				const fullCount = Math.min(pixelCount, (srcBytes.length / 3) | 0);
				if (IS_LITTLE_ENDIAN && (rgba.byteOffset & 3) === 0) {
					const u32 = new Uint32Array(
						rgba.buffer,
						rgba.byteOffset,
						rgba.byteLength >>> 2,
					);
					let s = 0;
					for (let i = 0; i < fullCount; i++) {
						u32[i] =
							(0xff000000 |
								(srcBytes[s + 2] << 16) |
								(srcBytes[s + 1] << 8) |
								srcBytes[s]) >>>
							0;
						s += 3;
					}
				} else {
					let s = 0;
					let d = 0;
					for (let i = 0; i < fullCount; i++) {
						rgba[d] = srcBytes[s];
						rgba[d + 1] = srcBytes[s + 1];
						rgba[d + 2] = srcBytes[s + 2];
						rgba[d + 3] = 255;
						s += 3;
						d += 4;
					}
				}
				for (let i = fullCount; i < pixelCount; i++) {
					const s = i * 3;
					const d = i * 4;
					rgba[d] = srcBytes[s] ?? 0;
					rgba[d + 1] = srcBytes[s + 1] ?? 0;
					rgba[d + 2] = srcBytes[s + 2] ?? 0;
					rgba[d + 3] = 255;
				}
			} else {
				const copyLen = Math.min(byteLen, srcBytes.length);
				rgba.set(
					srcBytes.length === copyLen
						? srcBytes
						: srcBytes.subarray(0, copyLen),
				);
				if (reuse && copyLen < byteLen) {
					rgba.fill(0, copyLen);
				}
			}
			if (
				h > 1 &&
				Boolean(this._pixelStore.get(GL_CONSTANTS.UNPACK_FLIP_Y_WEBGL))
			) {
				const rowBytes = w * 4;
				const tmp = new Uint8Array(rowBytes);
				const half = h >>> 1;
				for (let y = 0; y < half; y++) {
					const topOff = y * rowBytes;
					const botOff = (h - 1 - y) * rowBytes;
					tmp.set(rgba.subarray(topOff, topOff + rowBytes));
					rgba.copyWithin(topOff, botOff, botOff + rowBytes);
					rgba.set(tmp, botOff);
				}
			}
		} else if (reuse) {
			rgba.fill(0);
		}

		if (reuse) {
			existing.width = w;
			existing.height = h;
			existing.depth = 1;
			existing.internalFormat = internalformat;
			existing.format = fmt;
			existing.type = typ;
		} else {
			tex._levels.set(level, {
				width: w,
				height: h,
				depth: 1,
				internalFormat: internalformat,
				format: fmt,
				type: typ,
				pixels: rgba,
			});
		}
	}

	texSubImage2D(
		target: number,
		level: number,
		xoffset: number,
		yoffset: number,
		widthOrFormat: number,
		heightOrType: number,
		formatOrSource?:
			| number
			| {
					width: number;
					height: number;
					data?: Uint8ClampedArray | Uint8Array;
			  },
		_type?: number,
		pixels?: ArrayBufferView | null,
	): void {
		const tex = this._getBoundTexture(target);
		if (!tex) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		const lvl = tex._levels.get(level);
		if (!lvl) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		let w: number;
		let h: number;
		let srcBytes: Uint8Array | null = null;
		if (typeof formatOrSource === 'object' && formatOrSource !== null) {
			w = formatOrSource.width;
			h = formatOrSource.height;
			if (formatOrSource.data) {
				srcBytes = new Uint8Array(
					formatOrSource.data.buffer,
					formatOrSource.data.byteOffset,
					formatOrSource.data.byteLength,
				);
			}
		} else {
			w = widthOrFormat;
			h = heightOrType;
			if (pixels) srcBytes = toUint8View(pixels);
		}
		if (
			!Number.isFinite(xoffset) ||
			!Number.isFinite(yoffset) ||
			!Number.isFinite(w) ||
			!Number.isFinite(h) ||
			xoffset < 0 ||
			yoffset < 0 ||
			w < 0 ||
			h < 0 ||
			xoffset + w > lvl.width ||
			yoffset + h > lvl.height
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (!srcBytes) return;
		const rowStart = Math.max(0, -yoffset);
		const rowEnd = Math.min(h, lvl.height - yoffset);
		const colStart = Math.max(0, -xoffset);
		const colEnd = Math.min(w, lvl.width - xoffset);
		if (rowEnd <= rowStart || colEnd <= colStart) return;
		const dstPx = lvl.pixels;
		const dstW = lvl.width;
		const flipY = Boolean(
			this._pixelStore.get(GL_CONSTANTS.UNPACK_FLIP_Y_WEBGL),
		);
		const fullNeeded = h * w * 4;
		if (srcBytes.length >= fullNeeded) {
			const copyBytes = (colEnd - colStart) * 4;
			const srcColOff = colStart * 4;
			const dstColOff = (xoffset + colStart) * 4;
			for (let row = rowStart; row < rowEnd; row++) {
				const srcRow = flipY ? h - 1 - row : row;
				const srcOff = srcRow * w * 4 + srcColOff;
				const dstOff = (yoffset + row) * dstW * 4 + dstColOff;
				dstPx.set(srcBytes.subarray(srcOff, srcOff + copyBytes), dstOff);
			}
			return;
		}
		for (let row = rowStart; row < rowEnd; row++) {
			const srcRow = flipY ? h - 1 - row : row;
			const dy = yoffset + row;
			for (let col = colStart; col < colEnd; col++) {
				const dx = xoffset + col;
				const srcIdx = (srcRow * w + col) * 4;
				const dstIdx = (dy * dstW + dx) * 4;
				dstPx[dstIdx] = srcBytes[srcIdx] ?? 0;
				dstPx[dstIdx + 1] = srcBytes[srcIdx + 1] ?? 0;
				dstPx[dstIdx + 2] = srcBytes[srcIdx + 2] ?? 0;
				dstPx[dstIdx + 3] = srcBytes[srcIdx + 3] ?? 255;
			}
		}
	}

	copyTexImage2D(
		target: number,
		level: number,
		internalformat: number,
		x: number,
		y: number,
		width: number,
		height: number,
		_border: number,
	): void {
		if (
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(width) ||
			!Number.isFinite(height) ||
			width < 0 ||
			height < 0 ||
			!Number.isInteger(level) ||
			level < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const w = Math.trunc(width);
		const h = Math.trunc(height);
		const tex = this._getBoundTexture(target);
		if (!tex) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		const byteLen = w * h * 4;
		const existing = tex._levels.get(level);
		const reuse =
			existing !== undefined && existing.pixels.byteLength === byteLen;
		const pixels = reuse ? existing.pixels : new Uint8Array(byteLen);
		this.readPixels(
			x,
			y,
			w,
			h,
			GL_CONSTANTS.RGBA,
			GL_CONSTANTS.UNSIGNED_BYTE,
			pixels,
		);
		if (reuse) {
			existing.width = w;
			existing.height = h;
			existing.depth = 1;
			existing.internalFormat = internalformat;
			existing.format = GL_CONSTANTS.RGBA;
			existing.type = GL_CONSTANTS.UNSIGNED_BYTE;
		} else {
			tex._levels.set(level, {
				width: w,
				height: h,
				depth: 1,
				internalFormat: internalformat,
				format: GL_CONSTANTS.RGBA,
				type: GL_CONSTANTS.UNSIGNED_BYTE,
				pixels,
			});
		}
	}

	copyTexSubImage2D(
		target: number,
		level: number,
		xoffset: number,
		yoffset: number,
		x: number,
		y: number,
		width: number,
		height: number,
	): void {
		if (
			!Number.isFinite(xoffset) ||
			!Number.isFinite(yoffset) ||
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(width) ||
			!Number.isFinite(height) ||
			width < 0 ||
			height < 0 ||
			xoffset < 0 ||
			yoffset < 0 ||
			!Number.isInteger(level) ||
			level < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const tex = this._getBoundTexture(target);
		if (!tex) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		const lvl = tex._levels.get(level);
		if (!lvl) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		const xoff = Math.trunc(xoffset);
		const yoff = Math.trunc(yoffset);
		const sx0 = Math.trunc(x);
		const sy0 = Math.trunc(y);
		const w = Math.trunc(width);
		const h = Math.trunc(height);
		if (xoff + w > lvl.width || yoff + h > lvl.height) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const surface = this._getActiveColorSurface(true);
		if (!surface) {
			this._setError(GL_CONSTANTS.INVALID_FRAMEBUFFER_OPERATION);
			return;
		}
		if (w === 0 || h === 0) return;

		const dst = lvl.pixels;
		const src =
			surface.pixels.buffer === dst.buffer
				? surface.pixels.slice()
				: surface.pixels;
		const sw = surface.width;
		const sh = surface.height;
		const srcStride = sw * 4;
		const dstStride = lvl.width * 4;
		const validX0 = Math.max(0, -sx0);
		const validX1 = Math.min(w, sw - sx0);
		const copyBytes = validX1 > validX0 ? (validX1 - validX0) * 4 : 0;

		for (let row = 0; row < h; row++) {
			const sy = sy0 + row;
			const dstRowOff = (yoff + row) * dstStride + xoff * 4;
			if (sy < 0 || sy >= sh || copyBytes === 0) {
				dst.fill(0, dstRowOff, dstRowOff + w * 4);
				continue;
			}
			if (validX0 > 0) {
				dst.fill(0, dstRowOff, dstRowOff + validX0 * 4);
			}
			const srcOff = sy * srcStride + (sx0 + validX0) * 4;
			dst.set(
				src.subarray(srcOff, srcOff + copyBytes),
				dstRowOff + validX0 * 4,
			);
			if (validX1 < w) {
				dst.fill(0, dstRowOff + validX1 * 4, dstRowOff + w * 4);
			}
		}
	}

	compressedTexImage2D(
		target: number,
		level: number,
		internalformat: number,
		width: number,
		height: number,
		_border: number,
		data: ArrayBufferView,
	): void {
		if (
			!Number.isInteger(level) ||
			level < 0 ||
			!Number.isFinite(width) ||
			!Number.isFinite(height) ||
			width < 0 ||
			height < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const tex = this._getBoundTexture(target);
		if (!tex) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (
			!Number.isInteger(width) ||
			!Number.isInteger(height) ||
			width < 0 ||
			height < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const bytes = toUint8View(data);
		const existing = tex._levels.get(level);
		if (
			existing !== undefined &&
			existing.pixels.byteLength === bytes.byteLength
		) {
			existing.pixels.set(bytes);
			existing.width = width;
			existing.height = height;
			existing.depth = 1;
			existing.internalFormat = internalformat;
			existing.format = internalformat;
			existing.type = GL_CONSTANTS.UNSIGNED_BYTE;
		} else {
			tex._levels.set(level, {
				width,
				height,
				depth: 1,
				internalFormat: internalformat,
				format: internalformat,
				type: GL_CONSTANTS.UNSIGNED_BYTE,
				pixels: new Uint8Array(bytes),
			});
		}
	}

	compressedTexSubImage2D(
		target: number,
		level: number,
		_xoffset: number,
		_yoffset: number,
		_width: number,
		_height: number,
		_format: number,
		_data: ArrayBufferView,
	): void {
		const tex = this._getBoundTexture(target);
		if (!tex || !tex._levels.has(level)) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
		}
	}

	texParameteri(target: number, pname: number, param: number): void {
		const tex = this._getBoundTexture(target);
		if (!tex) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		tex._params.set(pname, Math.trunc(param));
	}

	texParameterf(target: number, pname: number, param: number): void {
		const tex = this._getBoundTexture(target);
		if (!tex) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		const value = Number(param);
		if (!Number.isFinite(value)) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		tex._params.set(pname, value);
	}

	getTexParameter(target: number, pname: number): number | boolean | null {
		const tex = this._getBoundTexture(target);
		if (!tex) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return null;
		}
		if (pname === GL2_CONSTANTS.TEXTURE_IMMUTABLE_FORMAT) {
			return tex._immutable;
		}
		if (pname === GL2_CONSTANTS.TEXTURE_IMMUTABLE_LEVELS) {
			return tex._immutableLevels;
		}
		return tex._params.get(pname) ?? null;
	}

	generateMipmap(target: number): void {
		const tex = this._getBoundTexture(target);
		if (!tex) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		const base = tex._levels.get(0);
		if (!base || base.width <= 0 || base.height <= 0) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		let w = base.width;
		let h = base.height;
		let level = 1;
		while (w > 1 || h > 1) {
			w = Math.max(1, w >> 1);
			h = Math.max(1, h >> 1);
			tex._levels.set(level++, {
				width: w,
				height: h,
				depth: 1,
				internalFormat: base.internalFormat,
				format: base.format,
				type: base.type,
				pixels: new Uint8Array(w * h * 4),
			});
		}
	}

	// --- Framebuffers & Renderbuffers ---

	createFramebuffer(): VirtualWebGLFramebuffer | null {
		if (this._contextLost) return null;
		const fb = new VirtualWebGLFramebuffer(this, this._nextObjectId++);
		this._framebuffers.add(fb);
		return fb;
	}

	deleteFramebuffer(framebuffer: VirtualWebGLFramebuffer | null): void {
		if (!framebuffer || framebuffer._context !== this || framebuffer._deleted) {
			return;
		}
		framebuffer._deleted = true;
		this._framebuffers.delete(framebuffer);
		if (this._drawFramebuffer === framebuffer) this._drawFramebuffer = null;
		if (this._readFramebuffer === framebuffer) this._readFramebuffer = null;
	}

	isFramebuffer(framebuffer: unknown): boolean {
		return (
			framebuffer instanceof VirtualWebGLFramebuffer &&
			framebuffer._context === this &&
			!framebuffer._deleted &&
			framebuffer._everBound
		);
	}

	bindFramebuffer(
		target: number,
		framebuffer: VirtualWebGLFramebuffer | null,
	): void {
		if (
			target !== GL_CONSTANTS.FRAMEBUFFER &&
			target !== GL2_CONSTANTS.DRAW_FRAMEBUFFER &&
			target !== GL2_CONSTANTS.READ_FRAMEBUFFER
		) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (
			framebuffer !== null &&
			(framebuffer._context !== this || framebuffer._deleted)
		) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (framebuffer) framebuffer._everBound = true;
		if (target === GL_CONSTANTS.FRAMEBUFFER) {
			this._drawFramebuffer = framebuffer;
			this._readFramebuffer = framebuffer;
		} else if (target === GL2_CONSTANTS.DRAW_FRAMEBUFFER) {
			this._drawFramebuffer = framebuffer;
		} else {
			this._readFramebuffer = framebuffer;
		}
	}

	protected _getBoundFramebuffer(
		target: number,
	): VirtualWebGLFramebuffer | null {
		if (target === GL2_CONSTANTS.READ_FRAMEBUFFER) {
			return this._readFramebuffer;
		}
		return this._drawFramebuffer;
	}

	framebufferTexture2D(
		target: number,
		attachment: number,
		textarget: number,
		texture: VirtualWebGLTexture | null,
		level: number,
	): void {
		if (!Number.isInteger(level) || level < 0) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const fb = this._getBoundFramebuffer(target);
		if (!fb) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (texture === null) {
			fb._attachments.delete(attachment);
			return;
		}
		fb._attachments.set(attachment, {
			objectType: GL_CONSTANTS.TEXTURE,
			object: texture,
			textureLevel: level,
			cubeMapFace:
				textarget >= GL_CONSTANTS.TEXTURE_CUBE_MAP_POSITIVE_X &&
				textarget <= GL_CONSTANTS.TEXTURE_CUBE_MAP_NEGATIVE_Z
					? textarget
					: 0,
			textureLayer: 0,
		});
	}

	framebufferRenderbuffer(
		target: number,
		attachment: number,
		renderbuffertarget: number,
		renderbuffer: VirtualWebGLRenderbuffer | null,
	): void {
		if (renderbuffertarget !== GL_CONSTANTS.RENDERBUFFER) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		const fb = this._getBoundFramebuffer(target);
		if (!fb) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (renderbuffer === null) {
			fb._attachments.delete(attachment);
			return;
		}
		fb._attachments.set(attachment, {
			objectType: GL_CONSTANTS.RENDERBUFFER,
			object: renderbuffer,
			textureLevel: 0,
			cubeMapFace: 0,
			textureLayer: 0,
		});
	}

	checkFramebufferStatus(target: number): number {
		const fb = this._getBoundFramebuffer(target);
		if (!fb) return GL_CONSTANTS.FRAMEBUFFER_COMPLETE;
		if (fb._attachments.size === 0) {
			return GL_CONSTANTS.FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT;
		}
		for (const att of fb._attachments.values()) {
			if (!att.object || att.object._deleted) {
				return GL_CONSTANTS.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
			}
			if (att.object instanceof VirtualWebGLTexture) {
				const lvl = att.object._levels.get(att.textureLevel);
				if (!lvl || lvl.width <= 0 || lvl.height <= 0) {
					return GL_CONSTANTS.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
				}
			} else if (att.object._width <= 0 || att.object._height <= 0) {
				return GL_CONSTANTS.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
			}
		}
		return GL_CONSTANTS.FRAMEBUFFER_COMPLETE;
	}

	getFramebufferAttachmentParameter(
		target: number,
		attachment: number,
		pname: number,
	): unknown {
		const fb = this._getBoundFramebuffer(target);
		if (!fb) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return null;
		}
		const att = fb._attachments.get(attachment);
		if (!att) {
			if (pname === GL_CONSTANTS.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE) {
				return GL_CONSTANTS.NONE;
			}
			return null;
		}
		switch (pname) {
			case GL_CONSTANTS.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE:
				return att.objectType;
			case GL_CONSTANTS.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME:
				return att.object;
			case GL_CONSTANTS.FRAMEBUFFER_ATTACHMENT_TEXTURE_LEVEL:
				return att.textureLevel;
			case GL_CONSTANTS.FRAMEBUFFER_ATTACHMENT_TEXTURE_CUBE_MAP_FACE:
				return att.cubeMapFace;
			case GL2_CONSTANTS.FRAMEBUFFER_ATTACHMENT_TEXTURE_LAYER:
				return att.textureLayer;
			default:
				this._setError(GL_CONSTANTS.INVALID_ENUM);
				return null;
		}
	}

	createRenderbuffer(): VirtualWebGLRenderbuffer | null {
		if (this._contextLost) return null;
		const rb = new VirtualWebGLRenderbuffer(this, this._nextObjectId++);
		this._renderbuffers.add(rb);
		return rb;
	}

	deleteRenderbuffer(renderbuffer: VirtualWebGLRenderbuffer | null): void {
		if (
			!renderbuffer ||
			renderbuffer._context !== this ||
			renderbuffer._deleted
		) {
			return;
		}
		renderbuffer._deleted = true;
		this._renderbuffers.delete(renderbuffer);
		if (this._boundRenderbuffer === renderbuffer) {
			this._boundRenderbuffer = null;
		}
	}

	isRenderbuffer(renderbuffer: unknown): boolean {
		return (
			renderbuffer instanceof VirtualWebGLRenderbuffer &&
			renderbuffer._context === this &&
			!renderbuffer._deleted &&
			renderbuffer._everBound
		);
	}

	bindRenderbuffer(
		target: number,
		renderbuffer: VirtualWebGLRenderbuffer | null,
	): void {
		if (target !== GL_CONSTANTS.RENDERBUFFER) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (
			renderbuffer !== null &&
			(renderbuffer._context !== this || renderbuffer._deleted)
		) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (renderbuffer) renderbuffer._everBound = true;
		this._boundRenderbuffer = renderbuffer;
	}

	renderbufferStorage(
		target: number,
		internalformat: number,
		width: number,
		height: number,
	): void {
		if (target !== GL_CONSTANTS.RENDERBUFFER) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (!this._boundRenderbuffer) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (
			!Number.isFinite(width) ||
			!Number.isFinite(height) ||
			width < 0 ||
			height < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		this._boundRenderbuffer._internalFormat = internalformat;
		this._boundRenderbuffer._width = Math.trunc(width);
		this._boundRenderbuffer._height = Math.trunc(height);
		this._boundRenderbuffer._samples = 0;
		this._boundRenderbuffer._pixels = new Uint8Array(
			this._boundRenderbuffer._width * this._boundRenderbuffer._height * 4,
		);
	}

	getRenderbufferParameter(target: number, pname: number): number | null {
		if (target !== GL_CONSTANTS.RENDERBUFFER || !this._boundRenderbuffer) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return null;
		}
		const rb = this._boundRenderbuffer;
		switch (pname) {
			case GL_CONSTANTS.RENDERBUFFER_WIDTH:
				return rb._width;
			case GL_CONSTANTS.RENDERBUFFER_HEIGHT:
				return rb._height;
			case GL_CONSTANTS.RENDERBUFFER_INTERNAL_FORMAT:
				return rb._internalFormat;
			case GL2_CONSTANTS.RENDERBUFFER_SAMPLES:
				return rb._samples;
			case GL_CONSTANTS.RENDERBUFFER_RED_SIZE:
			case GL_CONSTANTS.RENDERBUFFER_GREEN_SIZE:
			case GL_CONSTANTS.RENDERBUFFER_BLUE_SIZE:
			case GL_CONSTANTS.RENDERBUFFER_ALPHA_SIZE:
				return 8;
			case GL_CONSTANTS.RENDERBUFFER_DEPTH_SIZE:
				return rb._internalFormat === GL_CONSTANTS.DEPTH_COMPONENT16 ? 16 : 24;
			case GL_CONSTANTS.RENDERBUFFER_STENCIL_SIZE:
				return 8;
			default:
				this._setError(GL_CONSTANTS.INVALID_ENUM);
				return null;
		}
	}

	// --- Drawing & Pixel Readback ---

	protected _isValidDrawMode(mode: number): boolean {
		return (
			mode === GL_CONSTANTS.POINTS ||
			mode === GL_CONSTANTS.LINES ||
			mode === GL_CONSTANTS.LINE_LOOP ||
			mode === GL_CONSTANTS.LINE_STRIP ||
			mode === GL_CONSTANTS.TRIANGLES ||
			mode === GL_CONSTANTS.TRIANGLE_STRIP ||
			mode === GL_CONSTANTS.TRIANGLE_FAN
		);
	}

	protected _resolveDrawColor(): [number, number, number, number] {
		const prog = this._currentProgram;
		if (prog) {
			let found: [number, number, number, number] | null = null;
			prog._uniformValues.forEach((val, name) => {
				if (
					!found &&
					val instanceof Float32Array &&
					val.length >= 3 &&
					DRAW_COLOR_RE.test(name)
				) {
					found = [
						clampByte(val[0]),
						clampByte(val[1]),
						clampByte(val[2]),
						clampByte(val.length >= 4 ? val[3] : 1),
					];
				}
			});
			if (found) return found;
		}
		return [255, 255, 255, 255];
	}

	protected _readVertexNdc(
		slot: VertexAttribSlot,
		vertexIndex: number,
	): [number, number] | null {
		if (!slot.enabled || !slot.buffer || slot.type !== GL_CONSTANTS.FLOAT) {
			return null;
		}
		const stride = slot.stride > 0 ? slot.stride : slot.size * 4;
		const bytePos = slot.offset + vertexIndex * stride;
		if (bytePos + Math.min(slot.size, 2) * 4 > slot.buffer._data.byteLength) {
			return null;
		}
		const data = slot.buffer._data;
		const x = readFloat32LE(data, bytePos);
		const y = slot.size >= 2 ? readFloat32LE(data, bytePos + 4) : 0;
		return [x, y];
	}

	protected _ndcToPixel(nx: number, ny: number): [number, number] {
		const [vx, vy, vw, vh] = this._viewport;
		return [vx + (nx * 0.5 + 0.5) * vw, vy + (ny * 0.5 + 0.5) * vh];
	}

	protected _rasterizeTriangle(
		surface: { width: number; height: number; pixels: Uint8Array },
		p0: [number, number],
		p1: [number, number],
		p2: [number, number],
		color: [number, number, number, number],
	): void {
		const scissorEnabled = Boolean(
			this._capabilities.get(GL_CONSTANTS.SCISSOR_TEST),
		);
		const clipX0 = scissorEnabled ? Math.max(0, this._scissor[0]) : 0;
		const clipY0 = scissorEnabled ? Math.max(0, this._scissor[1]) : 0;
		const clipX1 = scissorEnabled
			? Math.min(surface.width, this._scissor[0] + this._scissor[2])
			: surface.width;
		const clipY1 = scissorEnabled
			? Math.min(surface.height, this._scissor[1] + this._scissor[3])
			: surface.height;

		const minX = Math.max(clipX0, Math.floor(Math.min(p0[0], p1[0], p2[0])));
		const maxX = Math.min(clipX1 - 1, Math.ceil(Math.max(p0[0], p1[0], p2[0])));
		const minY = Math.max(clipY0, Math.floor(Math.min(p0[1], p1[1], p2[1])));
		const maxY = Math.min(clipY1 - 1, Math.ceil(Math.max(p0[1], p1[1], p2[1])));

		const area =
			(p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
		if (Math.abs(area) < 1e-6) return;
		if (maxX < minX || maxY < minY) return;
		const sign = area > 0 ? 1 : -1;
		const [mr, mg, mb, ma] = this._colorMask;
		const dx0 = (p1[0] - p0[0]) * sign;
		const dy0 = (p1[1] - p0[1]) * sign;
		const dx1 = (p2[0] - p1[0]) * sign;
		const dy1 = (p2[1] - p1[1]) * sign;
		const dx2 = (p0[0] - p2[0]) * sign;
		const dy2 = (p0[1] - p2[1]) * sign;
		const startPx = minX + 0.5;
		const startPy = minY + 0.5;
		let e0Row = dx0 * (startPy - p0[1]) - dy0 * (startPx - p0[0]);
		let e1Row = dx1 * (startPy - p1[1]) - dy1 * (startPx - p1[0]);
		let e2Row = dx2 * (startPy - p2[1]) - dy2 * (startPx - p2[0]);
		const w = surface.width;
		const pixels = surface.pixels;
		const c0 = color[0];
		const c1 = color[1];
		const c2 = color[2];
		const c3 = color[3];

		if (mr && mg && mb && ma) {
			if (IS_LITTLE_ENDIAN && (pixels.byteOffset & 3) === 0) {
				const packed = ((c3 << 24) | (c2 << 16) | (c1 << 8) | c0) >>> 0;
				const u32 = new Uint32Array(
					pixels.buffer,
					pixels.byteOffset,
					pixels.byteLength >>> 2,
				);
				for (let y = minY; y <= maxY; y++) {
					let e0 = e0Row;
					let e1 = e1Row;
					let e2 = e2Row;
					let rowIdx = y * w + minX;
					for (let x = minX; x <= maxX; x++) {
						if (e0 >= 0 && e1 >= 0 && e2 >= 0) {
							u32[rowIdx] = packed;
						}
						e0 -= dy0;
						e1 -= dy1;
						e2 -= dy2;
						rowIdx++;
					}
					e0Row += dx0;
					e1Row += dx1;
					e2Row += dx2;
				}
			} else {
				for (let y = minY; y <= maxY; y++) {
					let e0 = e0Row;
					let e1 = e1Row;
					let e2 = e2Row;
					let idx = (y * w + minX) * 4;
					for (let x = minX; x <= maxX; x++) {
						if (e0 >= 0 && e1 >= 0 && e2 >= 0) {
							pixels[idx] = c0;
							pixels[idx + 1] = c1;
							pixels[idx + 2] = c2;
							pixels[idx + 3] = c3;
						}
						e0 -= dy0;
						e1 -= dy1;
						e2 -= dy2;
						idx += 4;
					}
					e0Row += dx0;
					e1Row += dx1;
					e2Row += dx2;
				}
			}
		} else {
			for (let y = minY; y <= maxY; y++) {
				let e0 = e0Row;
				let e1 = e1Row;
				let e2 = e2Row;
				let idx = (y * w + minX) * 4;
				for (let x = minX; x <= maxX; x++) {
					if (e0 >= 0 && e1 >= 0 && e2 >= 0) {
						if (mr) pixels[idx] = c0;
						if (mg) pixels[idx + 1] = c1;
						if (mb) pixels[idx + 2] = c2;
						if (ma) pixels[idx + 3] = c3;
					}
					e0 -= dy0;
					e1 -= dy1;
					e2 -= dy2;
					idx += 4;
				}
				e0Row += dx0;
				e1Row += dx1;
				e2Row += dx2;
			}
		}
	}

	protected _rasterizeIndices(mode: number, indices: number[]): void {
		if (this._capabilities.get(GL2_CONSTANTS.RASTERIZER_DISCARD)) return;
		const surface = this._getActiveColorSurface(false);
		if (!surface) return;
		const slot0 = this._boundVao._attribs[0];
		if (!slot0.enabled || !slot0.buffer) return;
		const color = this._resolveDrawColor();

		if (mode === GL_CONSTANTS.TRIANGLES) {
			for (let i = 0; i + 2 < indices.length; i += 3) {
				const a = this._readVertexNdc(slot0, indices[i]);
				const b = this._readVertexNdc(slot0, indices[i + 1]);
				const c = this._readVertexNdc(slot0, indices[i + 2]);
				if (a && b && c) {
					this._rasterizeTriangle(
						surface,
						this._ndcToPixel(a[0], a[1]),
						this._ndcToPixel(b[0], b[1]),
						this._ndcToPixel(c[0], c[1]),
						color,
					);
				}
			}
		} else if (mode === GL_CONSTANTS.TRIANGLE_STRIP) {
			for (let i = 0; i + 2 < indices.length; i++) {
				const a = this._readVertexNdc(slot0, indices[i]);
				const b = this._readVertexNdc(slot0, indices[i + 1]);
				const c = this._readVertexNdc(slot0, indices[i + 2]);
				if (a && b && c) {
					this._rasterizeTriangle(
						surface,
						this._ndcToPixel(a[0], a[1]),
						this._ndcToPixel(b[0], b[1]),
						this._ndcToPixel(c[0], c[1]),
						color,
					);
				}
			}
		} else if (mode === GL_CONSTANTS.TRIANGLE_FAN) {
			const a =
				indices.length > 0 ? this._readVertexNdc(slot0, indices[0]) : null;
			if (!a) return;
			const pa = this._ndcToPixel(a[0], a[1]);
			for (let i = 1; i + 1 < indices.length; i++) {
				const b = this._readVertexNdc(slot0, indices[i]);
				const c = this._readVertexNdc(slot0, indices[i + 1]);
				if (b && c) {
					this._rasterizeTriangle(
						surface,
						pa,
						this._ndcToPixel(b[0], b[1]),
						this._ndcToPixel(c[0], c[1]),
						color,
					);
				}
			}
		} else if (mode === GL_CONSTANTS.POINTS) {
			const [mr, mg, mb, ma] = this._colorMask;
			for (const vi of indices) {
				const v = this._readVertexNdc(slot0, vi);
				if (!v) continue;
				const [px, py] = this._ndcToPixel(v[0], v[1]);
				const x = Math.floor(px);
				const y = Math.floor(py);
				if (x >= 0 && x < surface.width && y >= 0 && y < surface.height) {
					const idx = (y * surface.width + x) * 4;
					if (mr) surface.pixels[idx] = color[0];
					if (mg) surface.pixels[idx + 1] = color[1];
					if (mb) surface.pixels[idx + 2] = color[2];
					if (ma) surface.pixels[idx + 3] = color[3];
				}
			}
		}
	}

	private _drawTrianglesDirect(
		first: number,
		count: number,
		eboData: Uint8Array | null,
		elemSize: number,
		eboOffset: number,
		step = 3,
	): void {
		if (this._capabilities.get(GL2_CONSTANTS.RASTERIZER_DISCARD)) return;
		const surface = this._getActiveColorSurface(false);
		if (!surface) return;
		const slot0 = this._boundVao._attribs[0];
		if (!slot0.enabled || !slot0.buffer || slot0.type !== GL_CONSTANTS.FLOAT)
			return;
		const data = slot0.buffer._data;
		const dataLen = data.byteLength;
		const stride = slot0.stride > 0 ? slot0.stride : slot0.size * 4;
		const minReadBytes = Math.min(slot0.size, 2) * 4;
		const hasY = slot0.size >= 2;
		const slotOffset = slot0.offset;
		const useF32 =
			IS_LITTLE_ENDIAN &&
			(data.byteOffset & 3) === 0 &&
			(slotOffset & 3) === 0 &&
			(stride & 3) === 0;
		const f32 = useF32
			? new Float32Array(data.buffer, data.byteOffset, dataLen >>> 2)
			: null;
		const baseF32 = slotOffset >>> 2;
		const strideF32 = stride >>> 2;

		const [vx, vy, vw, vh] = this._viewport;
		const halfVw = 0.5 * vw;
		const halfVh = 0.5 * vh;
		const scissorEnabled = Boolean(
			this._capabilities.get(GL_CONSTANTS.SCISSOR_TEST),
		);
		const w = surface.width;
		const h = surface.height;
		const clipX0 = scissorEnabled ? Math.max(0, this._scissor[0]) : 0;
		const clipY0 = scissorEnabled ? Math.max(0, this._scissor[1]) : 0;
		const clipX1 = scissorEnabled
			? Math.min(w, this._scissor[0] + this._scissor[2])
			: w;
		const clipY1 = scissorEnabled
			? Math.min(h, this._scissor[1] + this._scissor[3])
			: h;
		const color = this._resolveDrawColor();
		const c0 = color[0];
		const c1 = color[1];
		const c2 = color[2];
		const c3 = color[3];
		const [mr, mg, mb, ma] = this._colorMask;
		const allMask = mr && mg && mb && ma;
		const pixels = surface.pixels;
		const useU32 = allMask && IS_LITTLE_ENDIAN && (pixels.byteOffset & 3) === 0;
		const u32 = useU32
			? new Uint32Array(
					pixels.buffer,
					pixels.byteOffset,
					pixels.byteLength >>> 2,
				)
			: null;
		const packed = ((c3 << 24) | (c2 << 16) | (c1 << 8) | c0) >>> 0;

		const eboLen = eboData ? eboData.byteLength : 0;
		const triCount = step === 3 ? (count / 3) | 0 : Math.max(0, count - 2);
		for (let t = 0; t < triCount; t++) {
			let i0: number;
			let i1: number;
			let i2: number;
			if (eboData) {
				const p0 = step === 0 ? eboOffset : eboOffset + t * step * elemSize;
				const p1 = step === 0 ? eboOffset + (t + 1) * elemSize : p0 + elemSize;
				const p2 = p1 + elemSize;
				if (p2 + elemSize > eboLen) break;
				if (elemSize === 1) {
					i0 = eboData[p0];
					i1 = eboData[p1];
					i2 = eboData[p2];
				} else if (elemSize === 2) {
					i0 = eboData[p0] | (eboData[p0 + 1] << 8);
					i1 = eboData[p1] | (eboData[p1 + 1] << 8);
					i2 = eboData[p2] | (eboData[p2 + 1] << 8);
				} else {
					i0 =
						(eboData[p0] |
							(eboData[p0 + 1] << 8) |
							(eboData[p0 + 2] << 16) |
							(eboData[p0 + 3] << 24)) >>>
						0;
					i1 =
						(eboData[p1] |
							(eboData[p1 + 1] << 8) |
							(eboData[p1 + 2] << 16) |
							(eboData[p1 + 3] << 24)) >>>
						0;
					i2 =
						(eboData[p2] |
							(eboData[p2 + 1] << 8) |
							(eboData[p2 + 2] << 16) |
							(eboData[p2 + 3] << 24)) >>>
						0;
				}
			} else {
				i0 = step === 0 ? first : first + t * step;
				i1 = step === 0 ? first + t + 1 : i0 + 1;
				i2 = i1 + 1;
			}
			const b0 = slotOffset + i0 * stride;
			const b1 = slotOffset + i1 * stride;
			const b2 = slotOffset + i2 * stride;
			if (
				b0 + minReadBytes > dataLen ||
				b1 + minReadBytes > dataLen ||
				b2 + minReadBytes > dataLen
			) {
				continue;
			}
			let ax: number;
			let ay: number;
			let bx: number;
			let by: number;
			let cx: number;
			let cy: number;
			if (f32) {
				const fi0 = baseF32 + i0 * strideF32;
				const fi1 = baseF32 + i1 * strideF32;
				const fi2 = baseF32 + i2 * strideF32;
				ax = f32[fi0];
				ay = hasY ? f32[fi0 + 1] : 0;
				bx = f32[fi1];
				by = hasY ? f32[fi1 + 1] : 0;
				cx = f32[fi2];
				cy = hasY ? f32[fi2 + 1] : 0;
			} else {
				ax = readFloat32LE(data, b0);
				ay = hasY ? readFloat32LE(data, b0 + 4) : 0;
				bx = readFloat32LE(data, b1);
				by = hasY ? readFloat32LE(data, b1 + 4) : 0;
				cx = readFloat32LE(data, b2);
				cy = hasY ? readFloat32LE(data, b2 + 4) : 0;
			}
			const p0x = vx + (ax + 1) * halfVw;
			const p0y = vy + (ay + 1) * halfVh;
			const p1x = vx + (bx + 1) * halfVw;
			const p1y = vy + (by + 1) * halfVh;
			const p2x = vx + (cx + 1) * halfVw;
			const p2y = vy + (cy + 1) * halfVh;

			const area = (p1x - p0x) * (p2y - p0y) - (p2x - p0x) * (p1y - p0y);
			if (Math.abs(area) < 1e-6) continue;
			const minX = Math.max(clipX0, Math.floor(Math.min(p0x, p1x, p2x)));
			const maxX = Math.min(clipX1 - 1, Math.ceil(Math.max(p0x, p1x, p2x)));
			const minY = Math.max(clipY0, Math.floor(Math.min(p0y, p1y, p2y)));
			const maxY = Math.min(clipY1 - 1, Math.ceil(Math.max(p0y, p1y, p2y)));
			if (maxX < minX || maxY < minY) continue;

			const sign = area > 0 ? 1 : -1;
			const dx0 = (p1x - p0x) * sign;
			const dy0 = (p1y - p0y) * sign;
			const dx1 = (p2x - p1x) * sign;
			const dy1 = (p2y - p1y) * sign;
			const dx2 = (p0x - p2x) * sign;
			const dy2 = (p0y - p2y) * sign;
			const startPx = minX + 0.5;
			const startPy = minY + 0.5;
			let e0Row = dx0 * (startPy - p0y) - dy0 * (startPx - p0x);
			let e1Row = dx1 * (startPy - p1y) - dy1 * (startPx - p1x);
			let e2Row = dx2 * (startPy - p2y) - dy2 * (startPx - p2x);

			if (u32) {
				const maxK = maxX - minX;
				if (maxK >= 8) {
					const invDy0 = dy0 !== 0 ? 1 / dy0 : 0;
					const invDy1 = dy1 !== 0 ? 1 / dy1 : 0;
					const invDy2 = dy2 !== 0 ? 1 / dy2 : 0;
					let rowBase = minY * w + minX;
					for (let y = minY; y <= maxY; y++) {
						let k0 = 0;
						let k1 = maxK;
						if (dy0 === 0) {
							if (e0Row < 0) k1 = -1;
						} else if (dy0 > 0) {
							const hi = Math.floor(e0Row * invDy0);
							if (hi < k1) k1 = hi;
						} else {
							const lo = Math.ceil(e0Row * invDy0);
							if (lo > k0) k0 = lo;
						}
						if (k0 <= k1) {
							if (dy1 === 0) {
								if (e1Row < 0) k1 = -1;
							} else if (dy1 > 0) {
								const hi = Math.floor(e1Row * invDy1);
								if (hi < k1) k1 = hi;
							} else {
								const lo = Math.ceil(e1Row * invDy1);
								if (lo > k0) k0 = lo;
							}
						}
						if (k0 <= k1) {
							if (dy2 === 0) {
								if (e2Row < 0) k1 = -1;
							} else if (dy2 > 0) {
								const hi = Math.floor(e2Row * invDy2);
								if (hi < k1) k1 = hi;
							} else {
								const lo = Math.ceil(e2Row * invDy2);
								if (lo > k0) k0 = lo;
							}
						}
						if (k0 <= k1) {
							// Guard 1-ULP rounding against exact incremental edge evaluation.
							if (
								k0 > 0 &&
								e0Row - (k0 - 1) * dy0 >= 0 &&
								e1Row - (k0 - 1) * dy1 >= 0 &&
								e2Row - (k0 - 1) * dy2 >= 0
							) {
								k0--;
							}
							while (
								k0 <= k1 &&
								(e0Row - k0 * dy0 < 0 ||
									e1Row - k0 * dy1 < 0 ||
									e2Row - k0 * dy2 < 0)
							) {
								k0++;
							}
							if (k0 <= k1) {
								if (
									k1 < maxK &&
									e0Row - (k1 + 1) * dy0 >= 0 &&
									e1Row - (k1 + 1) * dy1 >= 0 &&
									e2Row - (k1 + 1) * dy2 >= 0
								) {
									k1++;
								}
								while (
									k1 >= k0 &&
									(e0Row - k1 * dy0 < 0 ||
										e1Row - k1 * dy1 < 0 ||
										e2Row - k1 * dy2 < 0)
								) {
									k1--;
								}
								if (k0 <= k1) {
									u32.fill(packed, rowBase + k0, rowBase + k1 + 1);
								}
							}
						}
						e0Row += dx0;
						e1Row += dx1;
						e2Row += dx2;
						rowBase += w;
					}
				} else {
					for (let y = minY; y <= maxY; y++) {
						let e0 = e0Row;
						let e1 = e1Row;
						let e2 = e2Row;
						let rowIdx = y * w + minX;
						for (let x = minX; x <= maxX; x++) {
							if (e0 >= 0 && e1 >= 0 && e2 >= 0) {
								u32[rowIdx] = packed;
							}
							e0 -= dy0;
							e1 -= dy1;
							e2 -= dy2;
							rowIdx++;
						}
						e0Row += dx0;
						e1Row += dx1;
						e2Row += dx2;
					}
				}
			} else if (allMask) {
				for (let y = minY; y <= maxY; y++) {
					let e0 = e0Row;
					let e1 = e1Row;
					let e2 = e2Row;
					let idx = (y * w + minX) * 4;
					for (let x = minX; x <= maxX; x++) {
						if (e0 >= 0 && e1 >= 0 && e2 >= 0) {
							pixels[idx] = c0;
							pixels[idx + 1] = c1;
							pixels[idx + 2] = c2;
							pixels[idx + 3] = c3;
						}
						e0 -= dy0;
						e1 -= dy1;
						e2 -= dy2;
						idx += 4;
					}
					e0Row += dx0;
					e1Row += dx1;
					e2Row += dx2;
				}
			} else {
				for (let y = minY; y <= maxY; y++) {
					let e0 = e0Row;
					let e1 = e1Row;
					let e2 = e2Row;
					let idx = (y * w + minX) * 4;
					for (let x = minX; x <= maxX; x++) {
						if (e0 >= 0 && e1 >= 0 && e2 >= 0) {
							if (mr) pixels[idx] = c0;
							if (mg) pixels[idx + 1] = c1;
							if (mb) pixels[idx + 2] = c2;
							if (ma) pixels[idx + 3] = c3;
						}
						e0 -= dy0;
						e1 -= dy1;
						e2 -= dy2;
						idx += 4;
					}
					e0Row += dx0;
					e1Row += dx1;
					e2Row += dx2;
				}
			}
		}
	}

	private _drawPointsDirect(
		first: number,
		count: number,
		eboData: Uint8Array | null,
		elemSize: number,
		eboOffset: number,
	): void {
		if (this._capabilities.get(GL2_CONSTANTS.RASTERIZER_DISCARD)) return;
		const surface = this._getActiveColorSurface(false);
		if (!surface) return;
		const slot0 = this._boundVao._attribs[0];
		if (!slot0.enabled || !slot0.buffer || slot0.type !== GL_CONSTANTS.FLOAT)
			return;
		const data = slot0.buffer._data;
		const dataLen = data.byteLength;
		const stride = slot0.stride > 0 ? slot0.stride : slot0.size * 4;
		const minReadBytes = Math.min(slot0.size, 2) * 4;
		const hasY = slot0.size >= 2;
		const slotOffset = slot0.offset;
		const useF32 =
			IS_LITTLE_ENDIAN &&
			(data.byteOffset & 3) === 0 &&
			(slotOffset & 3) === 0 &&
			(stride & 3) === 0;
		const f32 = useF32
			? new Float32Array(data.buffer, data.byteOffset, dataLen >>> 2)
			: null;
		const baseF32 = slotOffset >>> 2;
		const strideF32 = stride >>> 2;
		const [vx, vy, vw, vh] = this._viewport;
		const halfVw = 0.5 * vw;
		const halfVh = 0.5 * vh;
		const w = surface.width;
		const h = surface.height;
		const color = this._resolveDrawColor();
		const c0 = color[0];
		const c1 = color[1];
		const c2 = color[2];
		const c3 = color[3];
		const [mr, mg, mb, ma] = this._colorMask;
		const allMask = mr && mg && mb && ma;
		const pixels = surface.pixels;
		const useU32 = allMask && IS_LITTLE_ENDIAN && (pixels.byteOffset & 3) === 0;
		const u32 = useU32
			? new Uint32Array(
					pixels.buffer,
					pixels.byteOffset,
					pixels.byteLength >>> 2,
				)
			: null;
		const packed = ((c3 << 24) | (c2 << 16) | (c1 << 8) | c0) >>> 0;
		const eboLen = eboData ? eboData.byteLength : 0;
		for (let i = 0; i < count; i++) {
			let vi: number;
			if (eboData) {
				const p = eboOffset + i * elemSize;
				if (p + elemSize > eboLen) break;
				if (elemSize === 1) vi = eboData[p];
				else if (elemSize === 2) vi = eboData[p] | (eboData[p + 1] << 8);
				else
					vi =
						(eboData[p] |
							(eboData[p + 1] << 8) |
							(eboData[p + 2] << 16) |
							(eboData[p + 3] << 24)) >>>
						0;
			} else {
				vi = first + i;
			}
			const b = slotOffset + vi * stride;
			if (b + minReadBytes > dataLen) continue;
			let ax: number;
			let ay: number;
			if (f32) {
				const fi = baseF32 + vi * strideF32;
				ax = f32[fi];
				ay = hasY ? f32[fi + 1] : 0;
			} else {
				ax = readFloat32LE(data, b);
				ay = hasY ? readFloat32LE(data, b + 4) : 0;
			}
			const x = Math.floor(vx + (ax + 1) * halfVw);
			const y = Math.floor(vy + (ay + 1) * halfVh);
			if (x >= 0 && x < w && y >= 0 && y < h) {
				if (u32) {
					u32[y * w + x] = packed;
				} else {
					const idx = (y * w + x) * 4;
					if (mr) pixels[idx] = c0;
					if (mg) pixels[idx + 1] = c1;
					if (mb) pixels[idx + 2] = c2;
					if (ma) pixels[idx + 3] = c3;
				}
			}
		}
	}

	drawArrays(mode: number, first: number, count: number): void {
		if (!this._isValidDrawMode(mode)) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (
			!Number.isInteger(first) ||
			!Number.isInteger(count) ||
			first < 0 ||
			count < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (!this._currentProgram) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (
			this.checkFramebufferStatus(GL_CONSTANTS.FRAMEBUFFER) !==
			GL_CONSTANTS.FRAMEBUFFER_COMPLETE
		) {
			this._setError(GL_CONSTANTS.INVALID_FRAMEBUFFER_OPERATION);
			return;
		}
		this._drawCallCount++;
		if (count === 0) return;
		if (
			mode === GL_CONSTANTS.TRIANGLES ||
			mode === GL_CONSTANTS.TRIANGLE_STRIP ||
			mode === GL_CONSTANTS.TRIANGLE_FAN
		) {
			this._drawTrianglesDirect(
				first,
				count,
				null,
				0,
				0,
				mode === GL_CONSTANTS.TRIANGLES
					? 3
					: mode === GL_CONSTANTS.TRIANGLE_STRIP
						? 1
						: 0,
			);
			return;
		}
		if (mode === GL_CONSTANTS.POINTS) {
			this._drawPointsDirect(first, count, null, 0, 0);
			return;
		}
		const indices: number[] = [];
		for (let i = 0; i < count; i++) indices.push(first + i);
		this._rasterizeIndices(mode, indices);
	}

	drawElements(
		mode: number,
		count: number,
		type: number,
		offset: number,
	): void {
		if (!this._isValidDrawMode(mode)) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (
			type !== GL_CONSTANTS.UNSIGNED_BYTE &&
			type !== GL_CONSTANTS.UNSIGNED_SHORT &&
			type !== GL_CONSTANTS.UNSIGNED_INT
		) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (
			!Number.isInteger(count) ||
			!Number.isInteger(offset) ||
			count < 0 ||
			offset < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const ebo = this._boundVao._elementArrayBuffer;
		if (!this._currentProgram || !ebo) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (
			this.checkFramebufferStatus(GL_CONSTANTS.FRAMEBUFFER) !==
			GL_CONSTANTS.FRAMEBUFFER_COMPLETE
		) {
			this._setError(GL_CONSTANTS.INVALID_FRAMEBUFFER_OPERATION);
			return;
		}
		this._drawCallCount++;
		if (count === 0) return;
		const eboData = ebo._data;
		const elemSize =
			type === GL_CONSTANTS.UNSIGNED_BYTE
				? 1
				: type === GL_CONSTANTS.UNSIGNED_SHORT
					? 2
					: 4;
		if (mode === GL_CONSTANTS.POINTS) {
			this._drawPointsDirect(0, count, eboData, elemSize, offset);
			return;
		}
		if (
			mode === GL_CONSTANTS.TRIANGLES ||
			mode === GL_CONSTANTS.TRIANGLE_STRIP ||
			mode === GL_CONSTANTS.TRIANGLE_FAN
		) {
			this._drawTrianglesDirect(
				0,
				count,
				eboData,
				elemSize,
				offset,
				mode === GL_CONSTANTS.TRIANGLES
					? 3
					: mode === GL_CONSTANTS.TRIANGLE_STRIP
						? 1
						: 0,
			);
			return;
		}
		const indices: number[] = [];
		for (let i = 0; i < count; i++) {
			const pos = offset + i * elemSize;
			if (pos + elemSize > eboData.byteLength) break;
			if (elemSize === 1) indices.push(eboData[pos]);
			else if (elemSize === 2)
				indices.push(eboData[pos] | (eboData[pos + 1] << 8));
			else
				indices.push(
					(eboData[pos] |
						(eboData[pos + 1] << 8) |
						(eboData[pos + 2] << 16) |
						(eboData[pos + 3] << 24)) >>>
						0,
				);
		}
		this._rasterizeIndices(mode, indices);
	}

	readPixels(
		x: number,
		y: number,
		width: number,
		height: number,
		format: number,
		type: number,
		pixels: ArrayBufferView | null,
	): void {
		if (
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			!Number.isFinite(width) ||
			!Number.isFinite(height) ||
			width < 0 ||
			height < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (!pixels) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (
			format !== GL_CONSTANTS.RGBA &&
			format !== GL_CONSTANTS.RGB &&
			format !== GL_CONSTANTS.ALPHA
		) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (type !== GL_CONSTANTS.UNSIGNED_BYTE && type !== GL_CONSTANTS.FLOAT) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		const surface = this._getActiveColorSurface(true);
		if (!surface) {
			this._setError(GL_CONSTANTS.INVALID_FRAMEBUFFER_OPERATION);
			return;
		}
		const channels =
			format === GL_CONSTANTS.RGBA ? 4 : format === GL_CONSTANTS.RGB ? 3 : 1;
		const isFloat =
			type === GL_CONSTANTS.FLOAT && pixels instanceof Float32Array;
		const outBytes = isFloat ? null : toUint8View(pixels);
		const outFloats = isFloat ? (pixels as Float32Array) : null;

		if (outBytes && format === GL_CONSTANTS.RGBA) {
			const src = surface.pixels;
			const sw = surface.width;
			const sh = surface.height;
			const rowBytes = width * 4;
			const sxStart = Math.max(0, x);
			const sxEnd = Math.min(sw, x + width);
			const syStart = Math.max(0, y);
			const syEnd = Math.min(sh, y + height);
			const copyW = sxEnd - sxStart;
			const hasFullCoverage =
				copyW === width && syStart === y && syEnd === y + height;

			if (!hasFullCoverage) {
				outBytes.fill(0, 0, Math.min(outBytes.length, height * rowBytes));
			}
			if (copyW > 0 && syEnd > syStart) {
				const copyBytes = copyW * 4;
				const dstXOff = (sxStart - x) * 4;
				const srcXOff = sxStart * 4;
				for (let sy = syStart; sy < syEnd; sy++) {
					const row = sy - y;
					const srcOff = sy * sw * 4 + srcXOff;
					const dstOff = row * rowBytes + dstXOff;
					if (dstOff + copyBytes > outBytes.length) break;
					outBytes.set(src.subarray(srcOff, srcOff + copyBytes), dstOff);
				}
			}
			return;
		}

		if (outBytes && format === GL_CONSTANTS.RGB) {
			const src = surface.pixels;
			const sw = surface.width;
			const sh = surface.height;
			const rowBytes = width * 3;
			const sxStart = Math.max(0, x);
			const sxEnd = Math.min(sw, x + width);
			const syStart = Math.max(0, y);
			const syEnd = Math.min(sh, y + height);
			const copyW = sxEnd - sxStart;
			const hasFullCoverage =
				copyW === width && syStart === y && syEnd === y + height;
			if (!hasFullCoverage) {
				outBytes.fill(0, 0, Math.min(outBytes.length, height * rowBytes));
			}
			if (copyW > 0 && syEnd > syStart) {
				const copyBytes = copyW * 3;
				const dstXOff = (sxStart - x) * 3;
				for (let sy = syStart; sy < syEnd; sy++) {
					let d = (sy - y) * rowBytes + dstXOff;
					if (d + copyBytes > outBytes.length) break;
					let s = (sy * sw + sxStart) * 4;
					for (let i = 0; i < copyW; i++) {
						outBytes[d] = src[s];
						outBytes[d + 1] = src[s + 1];
						outBytes[d + 2] = src[s + 2];
						s += 4;
						d += 3;
					}
				}
			}
			return;
		}

		if (outBytes && format === GL_CONSTANTS.ALPHA) {
			const src = surface.pixels;
			const sw = surface.width;
			const sh = surface.height;
			const sxStart = Math.max(0, x);
			const sxEnd = Math.min(sw, x + width);
			const syStart = Math.max(0, y);
			const syEnd = Math.min(sh, y + height);
			const copyW = sxEnd - sxStart;
			const hasFullCoverage =
				copyW === width && syStart === y && syEnd === y + height;
			if (!hasFullCoverage) {
				outBytes.fill(0, 0, Math.min(outBytes.length, height * width));
			}
			if (copyW > 0 && syEnd > syStart) {
				const dstXOff = sxStart - x;
				for (let sy = syStart; sy < syEnd; sy++) {
					let d = (sy - y) * width + dstXOff;
					if (d + copyW > outBytes.length) break;
					let s = (sy * sw + sxStart) * 4 + 3;
					for (let i = 0; i < copyW; i++) {
						outBytes[d++] = src[s];
						s += 4;
					}
				}
			}
			return;
		}

		if (outFloats) {
			const src = surface.pixels;
			const sw = surface.width;
			const sh = surface.height;
			const rowElems = width * channels;
			const sxStart = Math.max(0, x);
			const sxEnd = Math.min(sw, x + width);
			const syStart = Math.max(0, y);
			const syEnd = Math.min(sh, y + height);
			const copyW = sxEnd - sxStart;
			const hasFullCoverage =
				copyW === width && syStart === y && syEnd === y + height;
			if (!hasFullCoverage) {
				outFloats.fill(0, 0, Math.min(outFloats.length, height * rowElems));
			}
			if (copyW > 0 && syEnd > syStart) {
				const copyElems = copyW * channels;
				const dstXOff = (sxStart - x) * channels;
				const inv255 = 1 / 255;
				if (format === GL_CONSTANTS.RGBA) {
					for (let sy = syStart; sy < syEnd; sy++) {
						let d = (sy - y) * rowElems + dstXOff;
						if (d + copyElems > outFloats.length) break;
						let s = (sy * sw + sxStart) * 4;
						for (let i = 0; i < copyW; i++) {
							outFloats[d] = src[s] * inv255;
							outFloats[d + 1] = src[s + 1] * inv255;
							outFloats[d + 2] = src[s + 2] * inv255;
							outFloats[d + 3] = src[s + 3] * inv255;
							s += 4;
							d += 4;
						}
					}
				} else if (format === GL_CONSTANTS.RGB) {
					for (let sy = syStart; sy < syEnd; sy++) {
						let d = (sy - y) * rowElems + dstXOff;
						if (d + copyElems > outFloats.length) break;
						let s = (sy * sw + sxStart) * 4;
						for (let i = 0; i < copyW; i++) {
							outFloats[d] = src[s] * inv255;
							outFloats[d + 1] = src[s + 1] * inv255;
							outFloats[d + 2] = src[s + 2] * inv255;
							s += 4;
							d += 3;
						}
					}
				} else {
					for (let sy = syStart; sy < syEnd; sy++) {
						let d = (sy - y) * rowElems + dstXOff;
						if (d + copyElems > outFloats.length) break;
						let s = (sy * sw + sxStart) * 4 + 3;
						for (let i = 0; i < copyW; i++) {
							outFloats[d++] = src[s] * inv255;
							s += 4;
						}
					}
				}
			}
			return;
		}
	}

	// --- Parameters, Extensions, Sync ---

	getParameter(pname: number): unknown {
		switch (pname) {
			case GL_CONSTANTS.VERSION:
				return 'WebGL 1.0 (OpenGL ES 2.0 Chromium)';
			case GL_CONSTANTS.SHADING_LANGUAGE_VERSION:
				return 'WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)';
			case GL_CONSTANTS.VENDOR:
				return 'WebKit';
			case GL_CONSTANTS.RENDERER:
				return 'WebKit WebGL';
			case GL_CONSTANTS.VIEWPORT:
				return new Int32Array(this._viewport);
			case GL_CONSTANTS.SCISSOR_BOX:
				return new Int32Array(this._scissor);
			case GL_CONSTANTS.COLOR_CLEAR_VALUE:
				return new Float32Array(this._clearColor);
			case GL_CONSTANTS.DEPTH_CLEAR_VALUE:
				return this._clearDepth;
			case GL_CONSTANTS.STENCIL_CLEAR_VALUE:
				return this._clearStencil;
			case GL_CONSTANTS.COLOR_WRITEMASK:
				return [...this._colorMask];
			case GL_CONSTANTS.DEPTH_WRITEMASK:
				return this._depthMask;
			case GL_CONSTANTS.DEPTH_FUNC:
				return this._depthFunc;
			case GL_CONSTANTS.DEPTH_RANGE:
				return new Float32Array(this._depthRange);
			case GL_CONSTANTS.CULL_FACE_MODE:
				return this._cullFaceMode;
			case GL_CONSTANTS.FRONT_FACE:
				return this._frontFace;
			case GL_CONSTANTS.LINE_WIDTH:
				return this._lineWidth;
			case GL_CONSTANTS.ALIASED_LINE_WIDTH_RANGE: {
				const out = new Float32Array(2);
				out[0] = 1;
				out[1] = 1;
				return out;
			}
			case GL_CONSTANTS.ALIASED_POINT_SIZE_RANGE: {
				const out = new Float32Array(2);
				out[0] = 1;
				out[1] = 64;
				return out;
			}
			case GL_CONSTANTS.POLYGON_OFFSET_FACTOR:
				return this._polygonOffsetFactor;
			case GL_CONSTANTS.POLYGON_OFFSET_UNITS:
				return this._polygonOffsetUnits;
			case GL_CONSTANTS.SAMPLE_COVERAGE_VALUE:
				return this._sampleCoverageValue;
			case GL_CONSTANTS.SAMPLE_COVERAGE_INVERT:
				return this._sampleCoverageInvert;
			case GL_CONSTANTS.GENERATE_MIPMAP_HINT:
				return this._generateMipmapHint;
			case GL_CONSTANTS.BLEND_COLOR:
				return new Float32Array(this._blendColor);
			case GL_CONSTANTS.BLEND_EQUATION_RGB:
				return this._blendEquationRgb;
			case GL_CONSTANTS.BLEND_EQUATION_ALPHA:
				return this._blendEquationAlpha;
			case GL_CONSTANTS.BLEND_SRC_RGB:
				return this._blendSrcRgb;
			case GL_CONSTANTS.BLEND_DST_RGB:
				return this._blendDstRgb;
			case GL_CONSTANTS.BLEND_SRC_ALPHA:
				return this._blendSrcAlpha;
			case GL_CONSTANTS.BLEND_DST_ALPHA:
				return this._blendDstAlpha;
			case GL_CONSTANTS.STENCIL_FUNC:
				return this._stencilFuncFront;
			case GL_CONSTANTS.STENCIL_REF:
				return this._stencilRefFront;
			case GL_CONSTANTS.STENCIL_VALUE_MASK:
				return this._stencilValueMaskFront;
			case GL_CONSTANTS.STENCIL_WRITEMASK:
				return this._stencilWriteMaskFront;
			case GL_CONSTANTS.STENCIL_FAIL:
				return this._stencilFailFront;
			case GL_CONSTANTS.STENCIL_PASS_DEPTH_FAIL:
				return this._stencilZFailFront;
			case GL_CONSTANTS.STENCIL_PASS_DEPTH_PASS:
				return this._stencilZPassFront;
			case GL_CONSTANTS.STENCIL_BACK_FUNC:
				return this._stencilFuncBack;
			case GL_CONSTANTS.STENCIL_BACK_REF:
				return this._stencilRefBack;
			case GL_CONSTANTS.STENCIL_BACK_VALUE_MASK:
				return this._stencilValueMaskBack;
			case GL_CONSTANTS.STENCIL_BACK_WRITEMASK:
				return this._stencilWriteMaskBack;
			case GL_CONSTANTS.STENCIL_BACK_FAIL:
				return this._stencilFailBack;
			case GL_CONSTANTS.STENCIL_BACK_PASS_DEPTH_FAIL:
				return this._stencilZFailBack;
			case GL_CONSTANTS.STENCIL_BACK_PASS_DEPTH_PASS:
				return this._stencilZPassBack;
			case GL_CONSTANTS.CURRENT_PROGRAM:
				return this._currentProgram;
			case GL_CONSTANTS.ARRAY_BUFFER_BINDING:
				return this._arrayBuffer;
			case GL_CONSTANTS.ELEMENT_ARRAY_BUFFER_BINDING:
				return this._boundVao._elementArrayBuffer;
			case GL_CONSTANTS.FRAMEBUFFER_BINDING:
				return this._drawFramebuffer;
			case GL_CONSTANTS.RENDERBUFFER_BINDING:
				return this._boundRenderbuffer;
			case GL_CONSTANTS.ACTIVE_TEXTURE:
				return GL_CONSTANTS.TEXTURE0 + this._activeTextureUnit;
			case GL_CONSTANTS.TEXTURE_BINDING_2D:
				return this._getBoundTexture(GL_CONSTANTS.TEXTURE_2D);
			case GL_CONSTANTS.TEXTURE_BINDING_CUBE_MAP:
				return this._getBoundTexture(GL_CONSTANTS.TEXTURE_CUBE_MAP);
			case GL_CONSTANTS.MAX_TEXTURE_SIZE:
				return 4096;
			case GL_CONSTANTS.MAX_CUBE_MAP_TEXTURE_SIZE:
				return 4096;
			case GL_CONSTANTS.MAX_RENDERBUFFER_SIZE:
				return 4096;
			case GL_CONSTANTS.MAX_VIEWPORT_DIMS: {
				const out = new Int32Array(2);
				out[0] = 4096;
				out[1] = 4096;
				return out;
			}
			case GL_CONSTANTS.MAX_VERTEX_ATTRIBS:
				return this._maxVertexAttribs;
			case GL_CONSTANTS.MAX_TEXTURE_IMAGE_UNITS:
				return this._maxTextureUnits;
			case GL_CONSTANTS.MAX_VERTEX_TEXTURE_IMAGE_UNITS:
				return this._maxTextureUnits;
			case GL_CONSTANTS.MAX_COMBINED_TEXTURE_IMAGE_UNITS:
				return this._maxTextureUnits * 2;
			case GL_CONSTANTS.MAX_VERTEX_UNIFORM_VECTORS:
				return 256;
			case GL_CONSTANTS.MAX_FRAGMENT_UNIFORM_VECTORS:
				return 256;
			case GL_CONSTANTS.MAX_VARYING_VECTORS:
				return 16;
			case GL_CONSTANTS.SUBPIXEL_BITS:
				return 4;
			case GL_CONSTANTS.RED_BITS:
			case GL_CONSTANTS.GREEN_BITS:
			case GL_CONSTANTS.BLUE_BITS:
				return 8;
			case GL_CONSTANTS.ALPHA_BITS:
				return this._attributes.alpha ? 8 : 0;
			case GL_CONSTANTS.DEPTH_BITS:
				return this._attributes.depth ? 24 : 0;
			case GL_CONSTANTS.STENCIL_BITS:
				return this._attributes.stencil ? 8 : 0;
			case GL_CONSTANTS.SAMPLES:
				return this._attributes.antialias ? 4 : 0;
			case GL_CONSTANTS.SAMPLE_BUFFERS:
				return this._attributes.antialias ? 1 : 0;
			case GL_CONSTANTS.COMPRESSED_TEXTURE_FORMATS:
				return new Uint32Array(0);
			case GL_CONSTANTS.IMPLEMENTATION_COLOR_READ_FORMAT:
				return GL_CONSTANTS.RGBA;
			case GL_CONSTANTS.IMPLEMENTATION_COLOR_READ_TYPE:
				return GL_CONSTANTS.UNSIGNED_BYTE;
			case 0x9245: // UNMASKED_VENDOR_WEBGL
				return 'Google Inc. (Intel)';
			case 0x9246: // UNMASKED_RENDERER_WEBGL
				return 'ANGLE (Intel, Mesa Intel(R) UHD Graphics, OpenGL 4.6)';
			default:
				if (this._capabilities.has(pname)) {
					return this._capabilities.get(pname);
				}
				if (this._pixelStore.has(pname)) {
					return this._pixelStore.get(pname);
				}
				this._setError(GL_CONSTANTS.INVALID_ENUM);
				return null;
		}
	}

	getSupportedExtensions(): string[] | null {
		if (this._contextLost) return null;
		return [...WEBGL1_EXTENSIONS];
	}

	getExtension(name: string): Record<string, unknown> | null {
		if (this._contextLost) return null;
		const supported = this.getSupportedExtensions();
		if (!supported || !supported.includes(name)) return null;
		const existing = this._enabledExtensions.get(name);
		if (existing) return existing;

		let ext: Record<string, unknown>;
		if (name === 'WEBGL_lose_context') {
			ext = {
				loseContext: () => {
					this._contextLost = true;
				},
				restoreContext: () => {
					this._contextLost = false;
					this._error = GL_CONSTANTS.NO_ERROR;
				},
			};
		} else if (name === 'WEBGL_debug_renderer_info') {
			ext = {
				UNMASKED_VENDOR_WEBGL: 0x9245,
				UNMASKED_RENDERER_WEBGL: 0x9246,
			};
		} else if (name === 'OES_vertex_array_object') {
			ext = {
				VERTEX_ARRAY_BINDING_OES: GL2_CONSTANTS.VERTEX_ARRAY_BINDING,
				createVertexArrayOES: () => {
					const vao = new VirtualWebGLVertexArrayObject(
						this,
						this._nextObjectId++,
						this._maxVertexAttribs,
					);
					this._vaos.add(vao);
					return vao;
				},
				deleteVertexArrayOES: (vao: VirtualWebGLVertexArrayObject | null) => {
					if (!vao || vao._context !== this || vao._deleted) return;
					vao._deleted = true;
					this._vaos.delete(vao);
					if (this._boundVao === vao) {
						this._boundVao = this._defaultVao;
					}
				},
				isVertexArrayOES: (vao: unknown) =>
					vao instanceof VirtualWebGLVertexArrayObject &&
					vao._context === this &&
					!vao._deleted &&
					vao._everBound,
				bindVertexArrayOES: (vao: VirtualWebGLVertexArrayObject | null) => {
					if (vao) {
						vao._everBound = true;
						this._boundVao = vao;
					} else {
						this._boundVao = this._defaultVao;
					}
				},
			};
		} else if (name === 'ANGLE_instanced_arrays') {
			ext = {
				VERTEX_ATTRIB_ARRAY_DIVISOR_ANGLE:
					GL2_CONSTANTS.VERTEX_ATTRIB_ARRAY_DIVISOR,
				vertexAttribDivisorANGLE: (index: number, divisor: number) => {
					if (
						!Number.isInteger(index) ||
						index < 0 ||
						index >= this._maxVertexAttribs
					) {
						this._setError(GL_CONSTANTS.INVALID_VALUE);
						return;
					}
					this._boundVao._attribs[index].divisor = Number.isFinite(divisor)
						? Math.max(0, Math.trunc(divisor))
						: 0;
				},
				drawArraysInstancedANGLE: (
					mode: number,
					first: number,
					count: number,
					primcount: number,
				) => {
					if (!Number.isInteger(primcount) || primcount < 0) {
						this._setError(GL_CONSTANTS.INVALID_VALUE);
						return;
					}
					if (primcount > 0) this.drawArrays(mode, first, count);
				},
				drawElementsInstancedANGLE: (
					mode: number,
					count: number,
					type: number,
					offset: number,
					primcount: number,
				) => {
					if (!Number.isInteger(primcount) || primcount < 0) {
						this._setError(GL_CONSTANTS.INVALID_VALUE);
						return;
					}
					if (primcount > 0) {
						this.drawElements(mode, count, type, offset);
					}
				},
			};
		} else if (name === 'EXT_texture_filter_anisotropic') {
			ext = {
				TEXTURE_MAX_ANISOTROPY_EXT: 0x84fe,
				MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff,
			};
		} else if (name === 'WEBGL_draw_buffers') {
			ext = {
				COLOR_ATTACHMENT0_WEBGL: GL_CONSTANTS.COLOR_ATTACHMENT0,
				MAX_COLOR_ATTACHMENTS_WEBGL: GL2_CONSTANTS.MAX_COLOR_ATTACHMENTS,
				MAX_DRAW_BUFFERS_WEBGL: GL2_CONSTANTS.MAX_DRAW_BUFFERS,
				drawBuffersWEBGL: (buffers: number[]) => {
					if (this._drawFramebuffer) {
						this._drawFramebuffer._drawBuffers = [...buffers];
					}
				},
			};
		} else {
			ext = {};
		}

		this._enabledExtensions.set(name, ext);
		return ext;
	}

	flush(): void {
		// No-op in synchronous virtual state machine.
	}

	finish(): void {
		// No-op in synchronous virtual state machine.
	}

	async makeXRCompatible(): Promise<void> {
		this._attributes.xrCompatible = true;
	}

	declare readonly DEPTH_BUFFER_BIT: number;
	declare readonly STENCIL_BUFFER_BIT: number;
	declare readonly COLOR_BUFFER_BIT: number;
	declare readonly POINTS: number;
	declare readonly LINES: number;
	declare readonly LINE_LOOP: number;
	declare readonly LINE_STRIP: number;
	declare readonly TRIANGLES: number;
	declare readonly TRIANGLE_STRIP: number;
	declare readonly TRIANGLE_FAN: number;
	declare readonly ZERO: number;
	declare readonly ONE: number;
	declare readonly SRC_COLOR: number;
	declare readonly ONE_MINUS_SRC_COLOR: number;
	declare readonly SRC_ALPHA: number;
	declare readonly ONE_MINUS_SRC_ALPHA: number;
	declare readonly DST_ALPHA: number;
	declare readonly ONE_MINUS_DST_ALPHA: number;
	declare readonly DST_COLOR: number;
	declare readonly ONE_MINUS_DST_COLOR: number;
	declare readonly SRC_ALPHA_SATURATE: number;
	declare readonly FUNC_ADD: number;
	declare readonly BLEND_EQUATION: number;
	declare readonly BLEND_EQUATION_RGB: number;
	declare readonly BLEND_EQUATION_ALPHA: number;
	declare readonly FUNC_SUBTRACT: number;
	declare readonly FUNC_REVERSE_SUBTRACT: number;
	declare readonly BLEND_DST_RGB: number;
	declare readonly BLEND_SRC_RGB: number;
	declare readonly BLEND_DST_ALPHA: number;
	declare readonly BLEND_SRC_ALPHA: number;
	declare readonly CONSTANT_COLOR: number;
	declare readonly ONE_MINUS_CONSTANT_COLOR: number;
	declare readonly CONSTANT_ALPHA: number;
	declare readonly ONE_MINUS_CONSTANT_ALPHA: number;
	declare readonly BLEND_COLOR: number;
	declare readonly ARRAY_BUFFER: number;
	declare readonly ELEMENT_ARRAY_BUFFER: number;
	declare readonly ARRAY_BUFFER_BINDING: number;
	declare readonly ELEMENT_ARRAY_BUFFER_BINDING: number;
	declare readonly STREAM_DRAW: number;
	declare readonly STATIC_DRAW: number;
	declare readonly DYNAMIC_DRAW: number;
	declare readonly BUFFER_SIZE: number;
	declare readonly BUFFER_USAGE: number;
	declare readonly CURRENT_VERTEX_ATTRIB: number;
	declare readonly FRONT: number;
	declare readonly BACK: number;
	declare readonly FRONT_AND_BACK: number;
	declare readonly CULL_FACE: number;
	declare readonly BLEND: number;
	declare readonly DITHER: number;
	declare readonly STENCIL_TEST: number;
	declare readonly DEPTH_TEST: number;
	declare readonly SCISSOR_TEST: number;
	declare readonly POLYGON_OFFSET_FILL: number;
	declare readonly SAMPLE_ALPHA_TO_COVERAGE: number;
	declare readonly SAMPLE_COVERAGE: number;
	declare readonly NO_ERROR: number;
	declare readonly INVALID_ENUM: number;
	declare readonly INVALID_VALUE: number;
	declare readonly INVALID_OPERATION: number;
	declare readonly OUT_OF_MEMORY: number;
	declare readonly CONTEXT_LOST_WEBGL: number;
	declare readonly CW: number;
	declare readonly CCW: number;
	declare readonly LINE_WIDTH: number;
	declare readonly ALIASED_POINT_SIZE_RANGE: number;
	declare readonly ALIASED_LINE_WIDTH_RANGE: number;
	declare readonly CULL_FACE_MODE: number;
	declare readonly FRONT_FACE: number;
	declare readonly DEPTH_RANGE: number;
	declare readonly DEPTH_WRITEMASK: number;
	declare readonly DEPTH_CLEAR_VALUE: number;
	declare readonly DEPTH_FUNC: number;
	declare readonly VIEWPORT: number;
	declare readonly SCISSOR_BOX: number;
	declare readonly COLOR_CLEAR_VALUE: number;
	declare readonly COLOR_WRITEMASK: number;
	declare readonly UNPACK_ALIGNMENT: number;
	declare readonly PACK_ALIGNMENT: number;
	declare readonly MAX_TEXTURE_SIZE: number;
	declare readonly MAX_VIEWPORT_DIMS: number;
	declare readonly TEXTURE_BINDING_2D: number;
	declare readonly BYTE: number;
	declare readonly UNSIGNED_BYTE: number;
	declare readonly SHORT: number;
	declare readonly UNSIGNED_SHORT: number;
	declare readonly INT: number;
	declare readonly UNSIGNED_INT: number;
	declare readonly FLOAT: number;
	declare readonly DEPTH_COMPONENT: number;
	declare readonly ALPHA: number;
	declare readonly RGB: number;
	declare readonly RGBA: number;
	declare readonly LUMINANCE: number;
	declare readonly LUMINANCE_ALPHA: number;
	declare readonly FRAGMENT_SHADER: number;
	declare readonly VERTEX_SHADER: number;
	declare readonly MAX_VERTEX_ATTRIBS: number;
	declare readonly SHADER_TYPE: number;
	declare readonly DELETE_STATUS: number;
	declare readonly LINK_STATUS: number;
	declare readonly VALIDATE_STATUS: number;
	declare readonly ATTACHED_SHADERS: number;
	declare readonly ACTIVE_UNIFORMS: number;
	declare readonly ACTIVE_ATTRIBUTES: number;
	declare readonly SHADING_LANGUAGE_VERSION: number;
	declare readonly CURRENT_PROGRAM: number;
	declare readonly NEVER: number;
	declare readonly LESS: number;
	declare readonly EQUAL: number;
	declare readonly LEQUAL: number;
	declare readonly GREATER: number;
	declare readonly NOTEQUAL: number;
	declare readonly GEQUAL: number;
	declare readonly ALWAYS: number;
	declare readonly KEEP: number;
	declare readonly REPLACE: number;
	declare readonly INCR: number;
	declare readonly DECR: number;
	declare readonly INVERT: number;
	declare readonly INCR_WRAP: number;
	declare readonly DECR_WRAP: number;
	declare readonly VENDOR: number;
	declare readonly RENDERER: number;
	declare readonly VERSION: number;
	declare readonly NEAREST: number;
	declare readonly LINEAR: number;
	declare readonly NEAREST_MIPMAP_NEAREST: number;
	declare readonly LINEAR_MIPMAP_NEAREST: number;
	declare readonly NEAREST_MIPMAP_LINEAR: number;
	declare readonly LINEAR_MIPMAP_LINEAR: number;
	declare readonly TEXTURE_MAG_FILTER: number;
	declare readonly TEXTURE_MIN_FILTER: number;
	declare readonly TEXTURE_WRAP_S: number;
	declare readonly TEXTURE_WRAP_T: number;
	declare readonly TEXTURE_2D: number;
	declare readonly TEXTURE: number;
	declare readonly TEXTURE_CUBE_MAP: number;
	declare readonly TEXTURE_BINDING_CUBE_MAP: number;
	declare readonly TEXTURE0: number;
	declare readonly TEXTURE1: number;
	declare readonly TEXTURE2: number;
	declare readonly TEXTURE3: number;
	declare readonly ACTIVE_TEXTURE: number;
	declare readonly REPEAT: number;
	declare readonly CLAMP_TO_EDGE: number;
	declare readonly MIRRORED_REPEAT: number;
	declare readonly FLOAT_VEC2: number;
	declare readonly FLOAT_VEC3: number;
	declare readonly FLOAT_VEC4: number;
	declare readonly INT_VEC2: number;
	declare readonly INT_VEC3: number;
	declare readonly INT_VEC4: number;
	declare readonly BOOL: number;
	declare readonly FLOAT_MAT2: number;
	declare readonly FLOAT_MAT3: number;
	declare readonly FLOAT_MAT4: number;
	declare readonly SAMPLER_2D: number;
	declare readonly SAMPLER_CUBE: number;
	declare readonly VERTEX_ATTRIB_ARRAY_ENABLED: number;
	declare readonly VERTEX_ATTRIB_ARRAY_SIZE: number;
	declare readonly VERTEX_ATTRIB_ARRAY_STRIDE: number;
	declare readonly VERTEX_ATTRIB_ARRAY_TYPE: number;
	declare readonly VERTEX_ATTRIB_ARRAY_NORMALIZED: number;
	declare readonly VERTEX_ATTRIB_ARRAY_POINTER: number;
	declare readonly VERTEX_ATTRIB_ARRAY_BUFFER_BINDING: number;
	declare readonly COMPILE_STATUS: number;
	declare readonly LOW_FLOAT: number;
	declare readonly MEDIUM_FLOAT: number;
	declare readonly HIGH_FLOAT: number;
	declare readonly LOW_INT: number;
	declare readonly MEDIUM_INT: number;
	declare readonly HIGH_INT: number;
	declare readonly FRAMEBUFFER: number;
	declare readonly RENDERBUFFER: number;
	declare readonly RGBA4: number;
	declare readonly RGB5_A1: number;
	declare readonly RGB565: number;
	declare readonly DEPTH_COMPONENT16: number;
	declare readonly STENCIL_INDEX8: number;
	declare readonly DEPTH_STENCIL: number;
	declare readonly RENDERBUFFER_WIDTH: number;
	declare readonly RENDERBUFFER_HEIGHT: number;
	declare readonly RENDERBUFFER_INTERNAL_FORMAT: number;
	declare readonly FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE: number;
	declare readonly FRAMEBUFFER_ATTACHMENT_OBJECT_NAME: number;
	declare readonly FRAMEBUFFER_ATTACHMENT_TEXTURE_LEVEL: number;
	declare readonly COLOR_ATTACHMENT0: number;
	declare readonly DEPTH_ATTACHMENT: number;
	declare readonly STENCIL_ATTACHMENT: number;
	declare readonly DEPTH_STENCIL_ATTACHMENT: number;
	declare readonly NONE: number;
	declare readonly FRAMEBUFFER_COMPLETE: number;
	declare readonly FRAMEBUFFER_INCOMPLETE_ATTACHMENT: number;
	declare readonly FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT: number;
	declare readonly FRAMEBUFFER_BINDING: number;
	declare readonly RENDERBUFFER_BINDING: number;
	declare readonly MAX_RENDERBUFFER_SIZE: number;
	declare readonly INVALID_FRAMEBUFFER_OPERATION: number;
	declare readonly UNPACK_FLIP_Y_WEBGL: number;
	declare readonly UNPACK_PREMULTIPLY_ALPHA_WEBGL: number;
	declare readonly UNPACK_COLORSPACE_CONVERSION_WEBGL: number;
	declare readonly BROWSER_DEFAULT_WEBGL: number;
}

// Attach WebGL1 constants to both class and prototype so gl.ARRAY_BUFFER and
// VirtualWebGLRenderingContext.ARRAY_BUFFER both resolve.
Object.assign(VirtualWebGLRenderingContext, GL_CONSTANTS);
Object.assign(VirtualWebGLRenderingContext.prototype, GL_CONSTANTS);

// ---------------------------------------------------------------------------
// VirtualWebGL2RenderingContext (WebGL 2.0)
// ---------------------------------------------------------------------------

const WEBGL2_EXTENSIONS = [
	'EXT_color_buffer_float',
	'EXT_color_buffer_half_float',
	'EXT_float_blend',
	'EXT_texture_filter_anisotropic',
	'OES_texture_float_linear',
	'WEBGL_debug_renderer_info',
	'WEBGL_debug_shaders',
	'WEBGL_lose_context',
];

interface IndexedBufferBinding {
	buffer: VirtualWebGLBuffer | null;
	offset: number;
	size: number;
}

export class VirtualWebGL2RenderingContext extends VirtualWebGLRenderingContext {
	get [Symbol.toStringTag](): string {
		return 'WebGL2RenderingContext';
	}
	protected _copyReadBuffer: VirtualWebGLBuffer | null = null;
	protected _copyWriteBuffer: VirtualWebGLBuffer | null = null;
	protected _pixelPackBuffer: VirtualWebGLBuffer | null = null;
	protected _pixelUnpackBuffer: VirtualWebGLBuffer | null = null;
	protected _transformFeedbackBuffer: VirtualWebGLBuffer | null = null;
	protected _uniformBuffer: VirtualWebGLBuffer | null = null;

	protected _uniformBufferBindings = new Map<number, IndexedBufferBinding>();
	protected _transformFeedbackBufferBindings = new Map<
		number,
		IndexedBufferBinding
	>();

	protected _queries = new Set<VirtualWebGLQuery>();
	protected _activeQueries = new Map<number, VirtualWebGLQuery | null>();
	protected _samplers = new Set<VirtualWebGLSampler>();
	protected _boundSamplers: Array<VirtualWebGLSampler | null> = [];
	protected _syncs = new Set<VirtualWebGLSync>();
	protected _transformFeedbacks = new Set<VirtualWebGLTransformFeedback>();
	protected _boundTransformFeedback: VirtualWebGLTransformFeedback | null =
		null;
	protected _readBufferMode: number = GL_CONSTANTS.BACK;

	constructor(
		canvas?: VirtualWebGLCanvasLike,
		attributes?: Partial<VirtualWebGLContextAttributes>,
	) {
		super(canvas, attributes);
		for (let i = 0; i < this._maxTextureUnits; i++) {
			this._boundSamplers.push(null);
		}
	}

	protected override _isValidBufferTarget(target: number): boolean {
		return (
			super._isValidBufferTarget(target) ||
			target === GL2_CONSTANTS.COPY_READ_BUFFER ||
			target === GL2_CONSTANTS.COPY_WRITE_BUFFER ||
			target === GL2_CONSTANTS.PIXEL_PACK_BUFFER ||
			target === GL2_CONSTANTS.PIXEL_UNPACK_BUFFER ||
			target === GL2_CONSTANTS.TRANSFORM_FEEDBACK_BUFFER ||
			target === GL2_CONSTANTS.UNIFORM_BUFFER
		);
	}

	protected override _getBoundBuffer(
		target: number,
	): VirtualWebGLBuffer | null {
		switch (target) {
			case GL2_CONSTANTS.COPY_READ_BUFFER:
				return this._copyReadBuffer;
			case GL2_CONSTANTS.COPY_WRITE_BUFFER:
				return this._copyWriteBuffer;
			case GL2_CONSTANTS.PIXEL_PACK_BUFFER:
				return this._pixelPackBuffer;
			case GL2_CONSTANTS.PIXEL_UNPACK_BUFFER:
				return this._pixelUnpackBuffer;
			case GL2_CONSTANTS.TRANSFORM_FEEDBACK_BUFFER:
				return this._transformFeedbackBuffer;
			case GL2_CONSTANTS.UNIFORM_BUFFER:
				return this._uniformBuffer;
			default:
				return super._getBoundBuffer(target);
		}
	}

	override deleteBuffer(buffer: VirtualWebGLBuffer | null): void {
		super.deleteBuffer(buffer);
		if (!buffer || buffer._context !== this) return;
		if (this._copyReadBuffer === buffer) this._copyReadBuffer = null;
		if (this._copyWriteBuffer === buffer) this._copyWriteBuffer = null;
		if (this._pixelPackBuffer === buffer) this._pixelPackBuffer = null;
		if (this._pixelUnpackBuffer === buffer) this._pixelUnpackBuffer = null;
		if (this._transformFeedbackBuffer === buffer) {
			this._transformFeedbackBuffer = null;
		}
		if (this._uniformBuffer === buffer) this._uniformBuffer = null;
		for (const [index, binding] of this._uniformBufferBindings) {
			if (binding.buffer === buffer) {
				this._uniformBufferBindings.set(index, {
					buffer: null,
					offset: 0,
					size: 0,
				});
			}
		}
		for (const [index, binding] of this._transformFeedbackBufferBindings) {
			if (binding.buffer === buffer) {
				this._transformFeedbackBufferBindings.set(index, {
					buffer: null,
					offset: 0,
					size: 0,
				});
			}
		}
	}

	override bindBuffer(target: number, buffer: VirtualWebGLBuffer | null): void {
		if (!this._isValidBufferTarget(target)) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (buffer !== null && (buffer._context !== this || buffer._deleted)) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (buffer) {
			buffer._everBound = true;
			buffer._target = target;
		}
		switch (target) {
			case GL2_CONSTANTS.COPY_READ_BUFFER:
				this._copyReadBuffer = buffer;
				return;
			case GL2_CONSTANTS.COPY_WRITE_BUFFER:
				this._copyWriteBuffer = buffer;
				return;
			case GL2_CONSTANTS.PIXEL_PACK_BUFFER:
				this._pixelPackBuffer = buffer;
				return;
			case GL2_CONSTANTS.PIXEL_UNPACK_BUFFER:
				this._pixelUnpackBuffer = buffer;
				return;
			case GL2_CONSTANTS.TRANSFORM_FEEDBACK_BUFFER:
				this._transformFeedbackBuffer = buffer;
				return;
			case GL2_CONSTANTS.UNIFORM_BUFFER:
				this._uniformBuffer = buffer;
				return;
			default:
				super.bindBuffer(target, buffer);
		}
	}

	override getParameter(pname: number): unknown {
		switch (pname) {
			case GL_CONSTANTS.VERSION:
				return 'WebGL 2.0 (OpenGL ES 3.0 Chromium)';
			case GL_CONSTANTS.SHADING_LANGUAGE_VERSION:
				return 'WebGL GLSL ES 3.00 (OpenGL ES GLSL ES 3.0 Chromium)';
			case GL2_CONSTANTS.VERTEX_ARRAY_BINDING:
				return this._boundVao === this._defaultVao ? null : this._boundVao;
			case GL2_CONSTANTS.READ_FRAMEBUFFER_BINDING:
				return this._readFramebuffer;
			case GL2_CONSTANTS.COPY_READ_BUFFER_BINDING:
				return this._copyReadBuffer;
			case GL2_CONSTANTS.COPY_WRITE_BUFFER_BINDING:
				return this._copyWriteBuffer;
			case GL2_CONSTANTS.PIXEL_PACK_BUFFER_BINDING:
				return this._pixelPackBuffer;
			case GL2_CONSTANTS.PIXEL_UNPACK_BUFFER_BINDING:
				return this._pixelUnpackBuffer;
			case GL2_CONSTANTS.UNIFORM_BUFFER_BINDING:
				return this._uniformBuffer;
			case GL2_CONSTANTS.TRANSFORM_FEEDBACK_BUFFER_BINDING:
				return this._transformFeedbackBuffer;
			case GL2_CONSTANTS.TRANSFORM_FEEDBACK_BINDING:
				return this._boundTransformFeedback;
			case GL2_CONSTANTS.SAMPLER_BINDING:
				return this._boundSamplers[this._activeTextureUnit] ?? null;
			case GL2_CONSTANTS.TEXTURE_BINDING_3D:
				return this._getBoundTexture(GL2_CONSTANTS.TEXTURE_3D);
			case GL2_CONSTANTS.TEXTURE_BINDING_2D_ARRAY:
				return this._getBoundTexture(GL2_CONSTANTS.TEXTURE_2D_ARRAY);
			case GL2_CONSTANTS.READ_BUFFER:
				return this._readFramebuffer
					? this._readFramebuffer._readBuffer
					: this._readBufferMode;
			case GL2_CONSTANTS.MAX_3D_TEXTURE_SIZE:
				return 2048;
			case GL2_CONSTANTS.MAX_ARRAY_TEXTURE_LAYERS:
				return 2048;
			case GL2_CONSTANTS.MAX_COLOR_ATTACHMENTS:
				return 8;
			case GL2_CONSTANTS.MAX_DRAW_BUFFERS:
				return 8;
			case GL2_CONSTANTS.MAX_SAMPLES:
				return 4;
			case GL2_CONSTANTS.MAX_UNIFORM_BUFFER_BINDINGS:
				return 36;
			case GL2_CONSTANTS.MAX_UNIFORM_BLOCK_SIZE:
				return 65536;
			case GL2_CONSTANTS.UNIFORM_BUFFER_OFFSET_ALIGNMENT:
				return 256;
			case GL2_CONSTANTS.MAX_VERTEX_UNIFORM_BLOCKS:
			case GL2_CONSTANTS.MAX_FRAGMENT_UNIFORM_BLOCKS:
				return 12;
			case GL2_CONSTANTS.MAX_COMBINED_UNIFORM_BLOCKS:
				return 24;
			case GL2_CONSTANTS.MAX_ELEMENT_INDEX:
				return 0xffffffff;
			default:
				if (
					pname >= GL2_CONSTANTS.DRAW_BUFFER0 &&
					pname < GL2_CONSTANTS.DRAW_BUFFER0 + 16
				) {
					const idx = pname - GL2_CONSTANTS.DRAW_BUFFER0;
					if (this._drawFramebuffer) {
						return this._drawFramebuffer._drawBuffers[idx] ?? GL_CONSTANTS.NONE;
					}
					return idx === 0 ? GL_CONSTANTS.BACK : GL_CONSTANTS.NONE;
				}
				return super.getParameter(pname);
		}
	}

	override getSupportedExtensions(): string[] | null {
		if (this._contextLost) return null;
		return [...WEBGL2_EXTENSIONS];
	}

	// --- Vertex Array Objects ---

	createVertexArray(): VirtualWebGLVertexArrayObject | null {
		if (this._contextLost) return null;
		const vao = new VirtualWebGLVertexArrayObject(
			this,
			this._nextObjectId++,
			this._maxVertexAttribs,
		);
		this._vaos.add(vao);
		return vao;
	}

	deleteVertexArray(vao: VirtualWebGLVertexArrayObject | null): void {
		if (!vao || vao._context !== this || vao._deleted) return;
		vao._deleted = true;
		this._vaos.delete(vao);
		if (this._boundVao === vao) {
			this._boundVao = this._defaultVao;
		}
	}

	isVertexArray(vao: unknown): boolean {
		return (
			vao instanceof VirtualWebGLVertexArrayObject &&
			vao._context === this &&
			!vao._deleted &&
			vao._everBound
		);
	}

	bindVertexArray(vao: VirtualWebGLVertexArrayObject | null): void {
		if (vao !== null && (vao._context !== this || vao._deleted)) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (vao) {
			vao._everBound = true;
			this._boundVao = vao;
		} else {
			this._boundVao = this._defaultVao;
		}
	}

	// --- WebGL2 Buffer Ops ---

	copyBufferSubData(
		readTarget: number,
		writeTarget: number,
		readOffset: number,
		writeOffset: number,
		size: number,
	): void {
		const src = this._getBoundBuffer(readTarget);
		const dst = this._getBoundBuffer(writeTarget);
		if (!src || !dst) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (
			!Number.isInteger(readOffset) ||
			!Number.isInteger(writeOffset) ||
			!Number.isInteger(size) ||
			readOffset < 0 ||
			writeOffset < 0 ||
			size < 0 ||
			readOffset + size > src._data.byteLength ||
			writeOffset + size > dst._data.byteLength
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		dst._data.set(
			src._data.subarray(readOffset, readOffset + size),
			writeOffset,
		);
	}

	getBufferSubData(
		target: number,
		srcByteOffset: number,
		dstBuffer: ArrayBufferView,
		dstOffset = 0,
		length = 0,
	): void {
		const buf = this._getBoundBuffer(target);
		if (!buf) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (
			!Number.isInteger(srcByteOffset) ||
			!Number.isInteger(dstOffset) ||
			!Number.isInteger(length) ||
			srcByteOffset < 0 ||
			dstOffset < 0 ||
			length < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const elemBytes =
			'BYTES_PER_ELEMENT' in dstBuffer
				? Number((dstBuffer as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT)
				: 1;
		const dstByteStart = dstOffset * elemBytes;
		const copyBytes =
			length > 0 ? length * elemBytes : dstBuffer.byteLength - dstByteStart;
		if (
			copyBytes < 0 ||
			srcByteOffset + copyBytes > buf._data.byteLength ||
			dstByteStart + copyBytes > dstBuffer.byteLength
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const dstView = new Uint8Array(
			dstBuffer.buffer,
			dstBuffer.byteOffset + dstByteStart,
			copyBytes,
		);
		dstView.set(buf._data.subarray(srcByteOffset, srcByteOffset + copyBytes));
	}

	bindBufferBase(
		target: number,
		index: number,
		buffer: VirtualWebGLBuffer | null,
	): void {
		const map =
			target === GL2_CONSTANTS.UNIFORM_BUFFER
				? this._uniformBufferBindings
				: target === GL2_CONSTANTS.TRANSFORM_FEEDBACK_BUFFER
					? this._transformFeedbackBufferBindings
					: null;
		if (!map) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (!Number.isInteger(index) || index < 0) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		this.bindBuffer(target, buffer);
		map.set(index, {
			buffer,
			offset: 0,
			size: buffer ? buffer._data.byteLength : 0,
		});
	}

	bindBufferRange(
		target: number,
		index: number,
		buffer: VirtualWebGLBuffer | null,
		offset: number,
		size: number,
	): void {
		const map =
			target === GL2_CONSTANTS.UNIFORM_BUFFER
				? this._uniformBufferBindings
				: target === GL2_CONSTANTS.TRANSFORM_FEEDBACK_BUFFER
					? this._transformFeedbackBufferBindings
					: null;
		if (!map) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (
			!Number.isInteger(index) ||
			!Number.isInteger(offset) ||
			!Number.isInteger(size) ||
			index < 0 ||
			offset < 0 ||
			size < 0 ||
			(buffer !== null && size === 0)
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		this.bindBuffer(target, buffer);
		map.set(index, { buffer, offset, size });
	}

	getIndexedParameter(target: number, index: number): unknown {
		switch (target) {
			case GL2_CONSTANTS.UNIFORM_BUFFER_BINDING:
				return this._uniformBufferBindings.get(index)?.buffer ?? null;
			case GL2_CONSTANTS.UNIFORM_BUFFER_START:
				return this._uniformBufferBindings.get(index)?.offset ?? 0;
			case GL2_CONSTANTS.UNIFORM_BUFFER_SIZE:
				return this._uniformBufferBindings.get(index)?.size ?? 0;
			case GL2_CONSTANTS.TRANSFORM_FEEDBACK_BUFFER_BINDING:
				return this._transformFeedbackBufferBindings.get(index)?.buffer ?? null;
			case GL2_CONSTANTS.TRANSFORM_FEEDBACK_BUFFER_START:
				return this._transformFeedbackBufferBindings.get(index)?.offset ?? 0;
			case GL2_CONSTANTS.TRANSFORM_FEEDBACK_BUFFER_SIZE:
				return this._transformFeedbackBufferBindings.get(index)?.size ?? 0;
			default:
				this._setError(GL_CONSTANTS.INVALID_ENUM);
				return null;
		}
	}

	// --- WebGL2 Framebuffer & Renderbuffer Ops ---

	blitFramebuffer(
		srcX0: number,
		srcY0: number,
		srcX1: number,
		srcY1: number,
		dstX0: number,
		dstY0: number,
		dstX1: number,
		dstY1: number,
		mask: number,
		_filter: number,
	): void {
		if (
			!Number.isFinite(srcX0) ||
			!Number.isFinite(srcY0) ||
			!Number.isFinite(srcX1) ||
			!Number.isFinite(srcY1) ||
			!Number.isFinite(dstX0) ||
			!Number.isFinite(dstY0) ||
			!Number.isFinite(dstX1) ||
			!Number.isFinite(dstY1)
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (!(mask & GL_CONSTANTS.COLOR_BUFFER_BIT)) return;
		const src = this._getActiveColorSurface(true);
		const dst = this._getActiveColorSurface(false);
		if (!src || !dst) return;
		const dstW = Math.abs(dstX1 - dstX0);
		const dstH = Math.abs(dstY1 - dstY0);
		if (dstW === 0 || dstH === 0) return;
		const srcW = srcX1 - srcX0;
		const srcH = srcY1 - srcY0;
		if (srcW === dstW && srcH === dstH && dstX1 > dstX0 && dstY1 > dstY0) {
			const xStart = Math.max(0, -srcX0, -dstX0);
			const xEnd = Math.min(dstW, src.width - srcX0, dst.width - dstX0);
			const yStart = Math.max(0, -srcY0, -dstY0);
			const yEnd = Math.min(dstH, src.height - srcY0, dst.height - dstY0);
			if (xEnd <= xStart || yEnd <= yStart) return;
			const copyBytes = (xEnd - xStart) * 4;
			const srcPx = src.pixels;
			const dstPx = dst.pixels;
			const srcStride = src.width * 4;
			const dstStride = dst.width * 4;
			const srcBaseX = (srcX0 + xStart) * 4;
			const dstBaseX = (dstX0 + xStart) * 4;
			if (srcPx === dstPx) {
				if (dstY0 > srcY0) {
					for (let j = yEnd - 1; j >= yStart; j--) {
						const srcOff = (srcY0 + j) * srcStride + srcBaseX;
						const dstOff = (dstY0 + j) * dstStride + dstBaseX;
						dstPx.copyWithin(dstOff, srcOff, srcOff + copyBytes);
					}
				} else {
					for (let j = yStart; j < yEnd; j++) {
						const srcOff = (srcY0 + j) * srcStride + srcBaseX;
						const dstOff = (dstY0 + j) * dstStride + dstBaseX;
						dstPx.copyWithin(dstOff, srcOff, srcOff + copyBytes);
					}
				}
			} else {
				for (let j = yStart; j < yEnd; j++) {
					const srcOff = (srcY0 + j) * srcStride + srcBaseX;
					const dstOff = (dstY0 + j) * dstStride + dstBaseX;
					dstPx.set(srcPx.subarray(srcOff, srcOff + copyBytes), dstOff);
				}
			}
			return;
		}
		const stepX = dstX1 >= dstX0 ? 1 : -1;
		const stepY = dstY1 >= dstY0 ? 1 : -1;
		const srcWBound = src.width;
		const srcHBound = src.height;
		const dstWBound = dst.width;
		const dstHBound = dst.height;
		const srcPx = src.pixels;
		const dstPx = dst.pixels;
		const sxLut = new Int32Array(dstW);
		for (let i = 0; i < dstW; i++) {
			const dx = dstX0 + i * stepX;
			const sx = Math.floor(srcX0 + ((i + 0.5) / dstW) * srcW);
			sxLut[i] =
				dx < 0 || dx >= dstWBound || sx < 0 || sx >= srcWBound ? -1 : sx;
		}
		if (
			srcPx !== dstPx &&
			IS_LITTLE_ENDIAN &&
			(srcPx.byteOffset & 3) === 0 &&
			(dstPx.byteOffset & 3) === 0
		) {
			const srcU32 = new Uint32Array(
				srcPx.buffer,
				srcPx.byteOffset,
				srcPx.byteLength >>> 2,
			);
			const dstU32 = new Uint32Array(
				dstPx.buffer,
				dstPx.byteOffset,
				dstPx.byteLength >>> 2,
			);
			for (let j = 0; j < dstH; j++) {
				const dy = dstY0 + j * stepY;
				const sy = Math.floor(srcY0 + ((j + 0.5) / dstH) * srcH);
				if (dy < 0 || dy >= dstHBound || sy < 0 || sy >= srcHBound) {
					continue;
				}
				const srcRow = sy * srcWBound;
				const dstRow = dy * dstWBound;
				for (let i = 0; i < dstW; i++) {
					const sx = sxLut[i];
					if (sx < 0) continue;
					const dx = dstX0 + i * stepX;
					dstU32[dstRow + dx] = srcU32[srcRow + sx];
				}
			}
			return;
		}
		for (let j = 0; j < dstH; j++) {
			const dy = dstY0 + j * stepY;
			const sy = Math.floor(srcY0 + ((j + 0.5) / dstH) * srcH);
			if (dy < 0 || dy >= dstHBound || sy < 0 || sy >= srcHBound) {
				continue;
			}
			const srcRow = sy * srcWBound;
			const dstRow = dy * dstWBound;
			for (let i = 0; i < dstW; i++) {
				const sx = sxLut[i];
				if (sx < 0) continue;
				const dx = dstX0 + i * stepX;
				const sIdx = (srcRow + sx) * 4;
				const dIdx = (dstRow + dx) * 4;
				dstPx[dIdx] = srcPx[sIdx];
				dstPx[dIdx + 1] = srcPx[sIdx + 1];
				dstPx[dIdx + 2] = srcPx[sIdx + 2];
				dstPx[dIdx + 3] = srcPx[sIdx + 3];
			}
		}
	}

	framebufferTextureLayer(
		target: number,
		attachment: number,
		texture: VirtualWebGLTexture | null,
		level: number,
		layer: number,
	): void {
		const fb = this._getBoundFramebuffer(target);
		if (!fb) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (!texture) {
			fb._attachments.delete(attachment);
			return;
		}
		fb._attachments.set(attachment, {
			objectType: GL_CONSTANTS.TEXTURE,
			object: texture,
			textureLevel: level,
			cubeMapFace: 0,
			textureLayer: layer,
		});
	}

	invalidateFramebuffer(_target: number, _attachments: number[]): void {
		// Hint only; no-op in virtual state machine.
	}

	invalidateSubFramebuffer(
		_target: number,
		_attachments: number[],
		_x: number,
		_y: number,
		_width: number,
		_height: number,
	): void {
		// Hint only; no-op in virtual state machine.
	}

	readBuffer(src: number): void {
		if (this._readFramebuffer) {
			this._readFramebuffer._readBuffer = src;
		} else {
			this._readBufferMode = src;
		}
	}

	drawBuffers(buffers: number[]): void {
		if (this._drawFramebuffer) {
			this._drawFramebuffer._drawBuffers = [...buffers];
		}
	}

	renderbufferStorageMultisample(
		target: number,
		samples: number,
		internalformat: number,
		width: number,
		height: number,
	): void {
		if (!Number.isInteger(samples) || samples < 0) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		this.renderbufferStorage(target, internalformat, width, height);
		if (this._boundRenderbuffer) {
			this._boundRenderbuffer._samples = samples;
		}
	}

	getInternalformatParameter(
		_target: number,
		_internalformat: number,
		pname: number,
	): Int32Array | null {
		if (pname === GL_CONSTANTS.SAMPLES) {
			const out = new Int32Array(3);
			out[0] = 4;
			out[1] = 2;
			out[2] = 1;
			return out;
		}
		this._setError(GL_CONSTANTS.INVALID_ENUM);
		return null;
	}

	clearBufferfv(
		buffer: number,
		_drawbuffer: number,
		values: Float32Array | number[],
		srcOffset = 0,
	): void {
		if (!Number.isInteger(srcOffset) || srcOffset < 0) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (buffer === GL2_CONSTANTS.COLOR) {
			const prev = this._clearColor;
			const r = prev[0];
			const g = prev[1];
			const b = prev[2];
			const a = prev[3];
			this.clearColor(
				values[srcOffset] ?? 0,
				values[srcOffset + 1] ?? 0,
				values[srcOffset + 2] ?? 0,
				values[srcOffset + 3] ?? 1,
			);
			this.clear(GL_CONSTANTS.COLOR_BUFFER_BIT);
			prev[0] = r;
			prev[1] = g;
			prev[2] = b;
			prev[3] = a;
		} else if (buffer === GL2_CONSTANTS.DEPTH) {
			this._depthBuffer.fill(clamp01(values[srcOffset] ?? 1));
		}
	}

	clearBufferiv(
		buffer: number,
		_drawbuffer: number,
		values: Int32Array | number[],
		srcOffset = 0,
	): void {
		if (!Number.isInteger(srcOffset) || srcOffset < 0) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (buffer === GL2_CONSTANTS.STENCIL) {
			this._stencilBuffer.fill((values[srcOffset] ?? 0) & 0xff);
		}
	}

	clearBufferuiv(
		_buffer: number,
		_drawbuffer: number,
		_values: Uint32Array | number[],
		srcOffset = 0,
	): void {
		if (!Number.isInteger(srcOffset) || srcOffset < 0) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		// Integer color attachment clear no-op.
	}

	clearBufferfi(
		_buffer: number,
		_drawbuffer: number,
		depth: number,
		stencil: number,
	): void {
		this._depthBuffer.fill(clamp01(depth));
		this._stencilBuffer.fill(stencil & 0xff);
	}

	// --- WebGL2 Textures ---

	texStorage2D(
		target: number,
		levels: number,
		internalformat: number,
		width: number,
		height: number,
	): void {
		if (
			!Number.isInteger(levels) ||
			!Number.isInteger(width) ||
			!Number.isInteger(height) ||
			levels <= 0 ||
			width <= 0 ||
			height <= 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const tex = this._getBoundTexture(target);
		if (!tex || tex._immutable) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		tex._immutable = true;
		tex._immutableLevels = levels;
		let w = width;
		let h = height;
		for (let i = 0; i < levels; i++) {
			tex._levels.set(i, {
				width: w,
				height: h,
				depth: 1,
				internalFormat: internalformat,
				format: GL_CONSTANTS.RGBA,
				type: GL_CONSTANTS.UNSIGNED_BYTE,
				pixels: new Uint8Array(w * h * 4),
			});
			w = Math.max(1, w >> 1);
			h = Math.max(1, h >> 1);
		}
	}

	texStorage3D(
		target: number,
		levels: number,
		internalformat: number,
		width: number,
		height: number,
		depth: number,
	): void {
		if (
			!Number.isInteger(levels) ||
			!Number.isInteger(width) ||
			!Number.isInteger(height) ||
			!Number.isInteger(depth) ||
			levels <= 0 ||
			width <= 0 ||
			height <= 0 ||
			depth <= 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const tex = this._getBoundTexture(target);
		if (!tex || tex._immutable) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		tex._immutable = true;
		tex._immutableLevels = levels;
		let w = width;
		let h = height;
		let d = depth;
		for (let i = 0; i < levels; i++) {
			tex._levels.set(i, {
				width: w,
				height: h,
				depth: d,
				internalFormat: internalformat,
				format: GL_CONSTANTS.RGBA,
				type: GL_CONSTANTS.UNSIGNED_BYTE,
				pixels: new Uint8Array(w * h * d * 4),
			});
			w = Math.max(1, w >> 1);
			h = Math.max(1, h >> 1);
			if (target === GL2_CONSTANTS.TEXTURE_3D) {
				d = Math.max(1, d >> 1);
			}
		}
	}

	texImage3D(
		target: number,
		level: number,
		internalformat: number,
		width: number,
		height: number,
		depth: number,
		_border: number,
		format: number,
		type: number,
		source?: ArrayBufferView | null,
	): void {
		if (
			!Number.isInteger(level) ||
			!Number.isInteger(width) ||
			!Number.isInteger(height) ||
			!Number.isInteger(depth) ||
			width < 0 ||
			height < 0 ||
			depth < 0 ||
			level < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const tex = this._getBoundTexture(target);
		if (!tex || tex._immutable) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		const byteLen = width * height * depth * 4;
		const existing = tex._levels.get(level);
		const reuse =
			existing !== undefined && existing.pixels.byteLength === byteLen;
		const rgba = reuse ? existing.pixels : new Uint8Array(byteLen);
		if (source) {
			const bytes = toUint8View(source);
			const copyLen = Math.min(bytes.length, byteLen);
			rgba.set(bytes.length === copyLen ? bytes : bytes.subarray(0, copyLen));
			if (reuse && copyLen < byteLen) {
				rgba.fill(0, copyLen);
			}
		} else if (reuse) {
			rgba.fill(0);
		}
		if (reuse) {
			existing.width = width;
			existing.height = height;
			existing.depth = depth;
			existing.internalFormat = internalformat;
			existing.format = format;
			existing.type = type;
		} else {
			tex._levels.set(level, {
				width,
				height,
				depth,
				internalFormat: internalformat,
				format,
				type,
				pixels: rgba,
			});
		}
	}

	texSubImage3D(
		target: number,
		level: number,
		_xoffset: number,
		_yoffset: number,
		_zoffset: number,
		_width: number,
		_height: number,
		_depth: number,
		_format: number,
		_type: number,
		_source?: ArrayBufferView | null,
	): void {
		const tex = this._getBoundTexture(target);
		if (!tex || !tex._levels.has(level)) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
		}
	}

	copyTexSubImage3D(
		target: number,
		level: number,
		_xoffset: number,
		_yoffset: number,
		_zoffset: number,
		_x: number,
		_y: number,
		_width: number,
		_height: number,
	): void {
		const tex = this._getBoundTexture(target);
		if (!tex || !tex._levels.has(level)) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
		}
	}

	compressedTexImage3D(
		target: number,
		level: number,
		internalformat: number,
		width: number,
		height: number,
		depth: number,
		_border: number,
		srcData: ArrayBufferView,
	): void {
		const tex = this._getBoundTexture(target);
		if (!tex) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		if (
			!Number.isInteger(level) ||
			!Number.isInteger(width) ||
			!Number.isInteger(height) ||
			!Number.isInteger(depth) ||
			level < 0 ||
			width < 0 ||
			height < 0 ||
			depth < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		const bytes = toUint8View(srcData);
		const existing = tex._levels.get(level);
		if (
			existing !== undefined &&
			existing.pixels.byteLength === bytes.byteLength
		) {
			existing.pixels.set(bytes);
			existing.width = width;
			existing.height = height;
			existing.depth = depth;
			existing.internalFormat = internalformat;
			existing.format = internalformat;
			existing.type = GL_CONSTANTS.UNSIGNED_BYTE;
		} else {
			tex._levels.set(level, {
				width,
				height,
				depth,
				internalFormat: internalformat,
				format: internalformat,
				type: GL_CONSTANTS.UNSIGNED_BYTE,
				pixels: new Uint8Array(bytes),
			});
		}
	}

	compressedTexSubImage3D(
		target: number,
		level: number,
		_xoffset: number,
		_yoffset: number,
		_zoffset: number,
		_width: number,
		_height: number,
		_depth: number,
		_format: number,
		_srcData: ArrayBufferView,
	): void {
		const tex = this._getBoundTexture(target);
		if (!tex || !tex._levels.has(level)) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
		}
	}

	// --- WebGL2 Uniforms & Uniform Blocks ---

	uniform1ui(location: VirtualWebGLUniformLocation | null, v0: number): void {
		const loc = this._validateUniformLocation(location);
		if (loc) loc._program._uniformValues.set(loc._name, v0 >>> 0);
	}

	uniform1uiv(
		location: VirtualWebGLUniformLocation | null,
		v: Uint32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (v.length === 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			loc._program._uniformValues.set(
				loc._name,
				loc._size === 1 ? (v[0] ?? 0) >>> 0 : new Uint32Array(v),
			);
		}
	}

	uniform2ui(
		location: VirtualWebGLUniformLocation | null,
		v0: number,
		v1: number,
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Uint32Array && cur.length === 2) {
				cur[0] = v0;
				cur[1] = v1;
			} else {
				const arr = new Uint32Array(2);
				arr[0] = v0;
				arr[1] = v1;
				map.set(loc._name, arr);
			}
		}
	}

	uniform2uiv(
		location: VirtualWebGLUniformLocation | null,
		v: Uint32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (v.length === 0 || v.length % 2 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Uint32Array && cur.length === v.length) {
				cur.set(v);
			} else {
				map.set(loc._name, new Uint32Array(v));
			}
		}
	}

	uniform3ui(
		location: VirtualWebGLUniformLocation | null,
		v0: number,
		v1: number,
		v2: number,
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Uint32Array && cur.length === 3) {
				cur[0] = v0;
				cur[1] = v1;
				cur[2] = v2;
			} else {
				const arr = new Uint32Array(3);
				arr[0] = v0;
				arr[1] = v1;
				arr[2] = v2;
				map.set(loc._name, arr);
			}
		}
	}

	uniform3uiv(
		location: VirtualWebGLUniformLocation | null,
		v: Uint32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (v.length === 0 || v.length % 3 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Uint32Array && cur.length === v.length) {
				cur.set(v);
			} else {
				map.set(loc._name, new Uint32Array(v));
			}
		}
	}

	uniform4ui(
		location: VirtualWebGLUniformLocation | null,
		v0: number,
		v1: number,
		v2: number,
		v3: number,
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Uint32Array && cur.length === 4) {
				cur[0] = v0;
				cur[1] = v1;
				cur[2] = v2;
				cur[3] = v3;
			} else {
				const arr = new Uint32Array(4);
				arr[0] = v0;
				arr[1] = v1;
				arr[2] = v2;
				arr[3] = v3;
				map.set(loc._name, arr);
			}
		}
	}

	uniform4uiv(
		location: VirtualWebGLUniformLocation | null,
		v: Uint32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (v.length === 0 || v.length % 4 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Uint32Array && cur.length === v.length) {
				cur.set(v);
			} else {
				map.set(loc._name, new Uint32Array(v));
			}
		}
	}

	uniformMatrix2x3fv(
		location: VirtualWebGLUniformLocation | null,
		_transpose: boolean,
		value: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (value.length === 0 || value.length % 6 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === value.length) {
				cur.set(value);
			} else {
				map.set(loc._name, new Float32Array(value));
			}
		}
	}

	uniformMatrix3x2fv(
		location: VirtualWebGLUniformLocation | null,
		_transpose: boolean,
		value: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (value.length === 0 || value.length % 6 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === value.length) {
				cur.set(value);
			} else {
				map.set(loc._name, new Float32Array(value));
			}
		}
	}

	uniformMatrix2x4fv(
		location: VirtualWebGLUniformLocation | null,
		_transpose: boolean,
		value: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (value.length === 0 || value.length % 8 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === value.length) {
				cur.set(value);
			} else {
				map.set(loc._name, new Float32Array(value));
			}
		}
	}

	uniformMatrix4x2fv(
		location: VirtualWebGLUniformLocation | null,
		_transpose: boolean,
		value: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (value.length === 0 || value.length % 8 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === value.length) {
				cur.set(value);
			} else {
				map.set(loc._name, new Float32Array(value));
			}
		}
	}

	uniformMatrix3x4fv(
		location: VirtualWebGLUniformLocation | null,
		_transpose: boolean,
		value: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (value.length === 0 || value.length % 12 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === value.length) {
				cur.set(value);
			} else {
				map.set(loc._name, new Float32Array(value));
			}
		}
	}

	uniformMatrix4x3fv(
		location: VirtualWebGLUniformLocation | null,
		_transpose: boolean,
		value: Float32Array | number[],
	): void {
		const loc = this._validateUniformLocation(location);
		if (loc) {
			if (value.length === 0 || value.length % 12 !== 0) {
				this._setError(GL_CONSTANTS.INVALID_VALUE);
				return;
			}
			const map = loc._program._uniformValues;
			const cur = map.get(loc._name);
			if (cur instanceof Float32Array && cur.length === value.length) {
				cur.set(value);
			} else {
				map.set(loc._name, new Float32Array(value));
			}
		}
	}

	getFragDataLocation(
		program: VirtualWebGLProgram | null,
		name: string,
	): number {
		if (!program || program._context !== this || !program._linkStatus) {
			return -1;
		}
		return program._fragDataLocations.get(name) ?? -1;
	}

	getUniformIndices(
		program: VirtualWebGLProgram | null,
		uniformNames: string[],
	): number[] | null {
		if (!program || program._context !== this || !program._linkStatus) {
			return null;
		}
		return uniformNames.map((name) => {
			const idx = program._activeUniforms.findIndex((u) => u.name === name);
			return idx >= 0 ? idx : GL2_CONSTANTS.INVALID_INDEX;
		});
	}

	getActiveUniforms(
		program: VirtualWebGLProgram | null,
		uniformIndices: number[],
		pname: number,
	): unknown[] | null {
		if (!program || program._context !== this || !program._linkStatus) {
			return null;
		}
		return uniformIndices.map((idx) => {
			const info = program._activeUniforms[idx];
			if (!info) return -1;
			switch (pname) {
				case GL2_CONSTANTS.UNIFORM_TYPE:
					return info.type;
				case GL2_CONSTANTS.UNIFORM_SIZE:
					return info.size;
				case GL2_CONSTANTS.UNIFORM_BLOCK_INDEX:
					return -1;
				case GL2_CONSTANTS.UNIFORM_OFFSET:
					return -1;
				case GL2_CONSTANTS.UNIFORM_ARRAY_STRIDE:
					return 0;
				case GL2_CONSTANTS.UNIFORM_MATRIX_STRIDE:
					return 0;
				case GL2_CONSTANTS.UNIFORM_IS_ROW_MAJOR:
					return false;
				default:
					return -1;
			}
		});
	}

	getUniformBlockIndex(
		program: VirtualWebGLProgram | null,
		uniformBlockName: string,
	): number {
		if (!program || program._context !== this || !program._linkStatus) {
			return GL2_CONSTANTS.INVALID_INDEX;
		}
		const idx = program._uniformBlocks.indexOf(uniformBlockName);
		return idx >= 0 ? idx : GL2_CONSTANTS.INVALID_INDEX;
	}

	getActiveUniformBlockName(
		program: VirtualWebGLProgram | null,
		uniformBlockIndex: number,
	): string | null {
		if (!program || program._context !== this || !program._linkStatus) {
			return null;
		}
		return program._uniformBlocks[uniformBlockIndex] ?? null;
	}

	getActiveUniformBlockParameter(
		program: VirtualWebGLProgram | null,
		uniformBlockIndex: number,
		pname: number,
	): unknown {
		if (
			!program ||
			program._context !== this ||
			uniformBlockIndex < 0 ||
			uniformBlockIndex >= program._uniformBlocks.length
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		switch (pname) {
			case GL2_CONSTANTS.UNIFORM_BLOCK_BINDING:
				return program._uniformBlockBindings.get(uniformBlockIndex) ?? 0;
			case GL2_CONSTANTS.UNIFORM_BLOCK_DATA_SIZE:
				return 64;
			case GL2_CONSTANTS.UNIFORM_BLOCK_ACTIVE_UNIFORMS:
				return 0;
			case GL2_CONSTANTS.UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES:
				return new Uint32Array(0);
			case GL2_CONSTANTS.UNIFORM_BLOCK_REFERENCED_BY_VERTEX_SHADER:
			case GL2_CONSTANTS.UNIFORM_BLOCK_REFERENCED_BY_FRAGMENT_SHADER:
				return true;
			default:
				this._setError(GL_CONSTANTS.INVALID_ENUM);
				return null;
		}
	}

	uniformBlockBinding(
		program: VirtualWebGLProgram | null,
		uniformBlockIndex: number,
		uniformBlockBinding: number,
	): void {
		if (
			!program ||
			program._context !== this ||
			!Number.isInteger(uniformBlockIndex) ||
			uniformBlockIndex < 0 ||
			!Number.isInteger(uniformBlockBinding) ||
			uniformBlockBinding < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		program._uniformBlockBindings.set(uniformBlockIndex, uniformBlockBinding);
	}

	// --- WebGL2 Vertex Attribs & Instanced Drawing ---

	vertexAttribI4i(
		index: number,
		x: number,
		y: number,
		z: number,
		w: number,
	): void {
		this.vertexAttrib4f(
			index,
			Math.trunc(x),
			Math.trunc(y),
			Math.trunc(z),
			Math.trunc(w),
		);
	}

	vertexAttribI4iv(index: number, values: Int32Array | number[]): void {
		this.vertexAttribI4i(
			index,
			values[0] ?? 0,
			values[1] ?? 0,
			values[2] ?? 0,
			values[3] ?? 1,
		);
	}

	vertexAttribI4ui(
		index: number,
		x: number,
		y: number,
		z: number,
		w: number,
	): void {
		this.vertexAttrib4f(index, x >>> 0, y >>> 0, z >>> 0, w >>> 0);
	}

	vertexAttribI4uiv(index: number, values: Uint32Array | number[]): void {
		this.vertexAttribI4ui(
			index,
			values[0] ?? 0,
			values[1] ?? 0,
			values[2] ?? 0,
			values[3] ?? 1,
		);
	}

	vertexAttribIPointer(
		index: number,
		size: number,
		type: number,
		stride: number,
		offset: number,
	): void {
		this.vertexAttribPointer(index, size, type, false, stride, offset);
		if (index >= 0 && index < this._maxVertexAttribs) {
			this._boundVao._attribs[index].integer = true;
		}
	}

	vertexAttribDivisor(index: number, divisor: number): void {
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			index >= this._maxVertexAttribs
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		this._boundVao._attribs[index].divisor = Number.isFinite(divisor)
			? Math.max(0, Math.trunc(divisor))
			: 0;
	}

	drawArraysInstanced(
		mode: number,
		first: number,
		count: number,
		instanceCount: number,
	): void {
		if (!Number.isInteger(instanceCount) || instanceCount < 0) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (instanceCount === 0) {
			this._drawCallCount++;
			return;
		}
		this.drawArrays(mode, first, count);
	}

	drawElementsInstanced(
		mode: number,
		count: number,
		type: number,
		offset: number,
		instanceCount: number,
	): void {
		if (!Number.isInteger(instanceCount) || instanceCount < 0) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (instanceCount === 0) {
			this._drawCallCount++;
			return;
		}
		this.drawElements(mode, count, type, offset);
	}

	drawRangeElements(
		mode: number,
		start: number,
		end: number,
		count: number,
		type: number,
		offset: number,
	): void {
		if (
			!Number.isInteger(start) ||
			!Number.isInteger(end) ||
			start < 0 ||
			end < start
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		this.drawElements(mode, count, type, offset);
	}

	// --- Queries ---

	createQuery(): VirtualWebGLQuery | null {
		if (this._contextLost) return null;
		const q = new VirtualWebGLQuery(this, this._nextObjectId++);
		this._queries.add(q);
		return q;
	}

	deleteQuery(query: VirtualWebGLQuery | null): void {
		if (!query || query._context !== this || query._deleted) return;
		query._deleted = true;
		this._queries.delete(query);
		for (const [target, active] of this._activeQueries) {
			if (active === query) {
				this._activeQueries.set(target, null);
			}
		}
	}

	isQuery(query: unknown): boolean {
		return (
			query instanceof VirtualWebGLQuery &&
			query._context === this &&
			!query._deleted &&
			query._everBound
		);
	}

	beginQuery(target: number, query: VirtualWebGLQuery | null): void {
		if (!query || query._context !== this || query._deleted) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		query._everBound = true;
		query._target = target;
		query._active = true;
		query._available = false;
		this._activeQueries.set(target, query);
	}

	endQuery(target: number): void {
		const q = this._activeQueries.get(target);
		if (!q) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		q._active = false;
		q._available = true;
		q._result = 1;
		this._activeQueries.set(target, null);
	}

	getQuery(target: number, pname: number): VirtualWebGLQuery | null {
		if (pname === GL2_CONSTANTS.CURRENT_QUERY) {
			return this._activeQueries.get(target) ?? null;
		}
		this._setError(GL_CONSTANTS.INVALID_ENUM);
		return null;
	}

	getQueryParameter(
		query: VirtualWebGLQuery | null,
		pname: number,
	): number | boolean | null {
		if (!query || query._context !== this || query._deleted) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return null;
		}
		if (pname === GL2_CONSTANTS.QUERY_RESULT) return query._result;
		if (pname === GL2_CONSTANTS.QUERY_RESULT_AVAILABLE) {
			return query._available;
		}
		this._setError(GL_CONSTANTS.INVALID_ENUM);
		return null;
	}

	// --- Samplers ---

	createSampler(): VirtualWebGLSampler | null {
		if (this._contextLost) return null;
		const s = new VirtualWebGLSampler(this, this._nextObjectId++);
		this._samplers.add(s);
		return s;
	}

	deleteSampler(sampler: VirtualWebGLSampler | null): void {
		if (!sampler || sampler._context !== this || sampler._deleted) return;
		sampler._deleted = true;
		this._samplers.delete(sampler);
		for (let i = 0; i < this._boundSamplers.length; i++) {
			if (this._boundSamplers[i] === sampler) {
				this._boundSamplers[i] = null;
			}
		}
	}

	isSampler(sampler: unknown): boolean {
		return (
			sampler instanceof VirtualWebGLSampler &&
			sampler._context === this &&
			!sampler._deleted
		);
	}

	bindSampler(unit: number, sampler: VirtualWebGLSampler | null): void {
		if (unit < 0 || unit >= this._maxTextureUnits) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		if (sampler) sampler._everBound = true;
		this._boundSamplers[unit] = sampler;
	}

	samplerParameteri(
		sampler: VirtualWebGLSampler | null,
		pname: number,
		param: number,
	): void {
		if (!sampler || sampler._context !== this || sampler._deleted) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		sampler._params.set(pname, Math.trunc(param));
	}

	samplerParameterf(
		sampler: VirtualWebGLSampler | null,
		pname: number,
		param: number,
	): void {
		if (!sampler || sampler._context !== this || sampler._deleted) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return;
		}
		const value = Number(param);
		if (!Number.isFinite(value)) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		sampler._params.set(pname, value);
	}

	getSamplerParameter(
		sampler: VirtualWebGLSampler | null,
		pname: number,
	): number | null {
		if (!sampler || sampler._context !== this || sampler._deleted) {
			this._setError(GL_CONSTANTS.INVALID_OPERATION);
			return null;
		}
		return sampler._params.get(pname) ?? null;
	}

	// --- Sync Objects ---

	fenceSync(condition: number, flags: number): VirtualWebGLSync | null {
		if (this._contextLost) return null;
		if (condition !== GL2_CONSTANTS.SYNC_GPU_COMMANDS_COMPLETE) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return null;
		}
		if (flags !== 0) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		const sync = new VirtualWebGLSync(
			this,
			this._nextObjectId++,
			condition,
			flags,
		);
		this._syncs.add(sync);
		return sync;
	}

	isSync(sync: unknown): boolean {
		return (
			sync instanceof VirtualWebGLSync &&
			sync._context === this &&
			!sync._deleted
		);
	}

	deleteSync(sync: VirtualWebGLSync | null): void {
		if (!sync || sync._context !== this || sync._deleted) return;
		sync._deleted = true;
		this._syncs.delete(sync);
	}

	clientWaitSync(
		sync: VirtualWebGLSync | null,
		_flags: number,
		timeout: number,
	): number {
		if (
			!sync ||
			sync._context !== this ||
			sync._deleted ||
			!Number.isFinite(timeout) ||
			timeout < 0
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return GL2_CONSTANTS.WAIT_FAILED;
		}
		return GL2_CONSTANTS.ALREADY_SIGNALED;
	}

	waitSync(
		sync: VirtualWebGLSync | null,
		_flags: number,
		_timeout: number,
	): void {
		if (!sync || sync._context !== this || sync._deleted) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
		}
	}

	getSyncParameter(
		sync: VirtualWebGLSync | null,
		pname: number,
	): number | null {
		if (!sync || sync._context !== this || sync._deleted) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		switch (pname) {
			case GL2_CONSTANTS.OBJECT_TYPE:
				return GL2_CONSTANTS.SYNC_FENCE;
			case GL2_CONSTANTS.SYNC_STATUS:
				return sync._status;
			case GL2_CONSTANTS.SYNC_CONDITION:
				return sync._condition;
			case GL2_CONSTANTS.SYNC_FLAGS:
				return sync._flags;
			default:
				this._setError(GL_CONSTANTS.INVALID_ENUM);
				return null;
		}
	}

	// --- Transform Feedback ---

	createTransformFeedback(): VirtualWebGLTransformFeedback | null {
		if (this._contextLost) return null;
		const tf = new VirtualWebGLTransformFeedback(this, this._nextObjectId++);
		this._transformFeedbacks.add(tf);
		return tf;
	}

	deleteTransformFeedback(tf: VirtualWebGLTransformFeedback | null): void {
		if (!tf || tf._context !== this || tf._deleted) return;
		tf._deleted = true;
		this._transformFeedbacks.delete(tf);
		if (this._boundTransformFeedback === tf) {
			this._boundTransformFeedback = null;
		}
	}

	isTransformFeedback(tf: unknown): boolean {
		return (
			tf instanceof VirtualWebGLTransformFeedback &&
			tf._context === this &&
			!tf._deleted &&
			tf._everBound
		);
	}

	bindTransformFeedback(
		target: number,
		tf: VirtualWebGLTransformFeedback | null,
	): void {
		if (target !== GL2_CONSTANTS.TRANSFORM_FEEDBACK) {
			this._setError(GL_CONSTANTS.INVALID_ENUM);
			return;
		}
		if (tf) tf._everBound = true;
		this._boundTransformFeedback = tf;
	}

	beginTransformFeedback(primitiveMode: number): void {
		if (this._boundTransformFeedback) {
			this._boundTransformFeedback._active = true;
			this._boundTransformFeedback._paused = false;
			this._boundTransformFeedback._primitiveMode = primitiveMode;
		}
	}

	endTransformFeedback(): void {
		if (this._boundTransformFeedback) {
			this._boundTransformFeedback._active = false;
			this._boundTransformFeedback._paused = false;
		}
	}

	pauseTransformFeedback(): void {
		if (this._boundTransformFeedback && this._boundTransformFeedback._active) {
			this._boundTransformFeedback._paused = true;
		}
	}

	resumeTransformFeedback(): void {
		if (this._boundTransformFeedback && this._boundTransformFeedback._active) {
			this._boundTransformFeedback._paused = false;
		}
	}

	transformFeedbackVaryings(
		program: VirtualWebGLProgram | null,
		varyings: string[],
		bufferMode: number,
	): void {
		if (!program || program._context !== this) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return;
		}
		program._transformFeedbackVaryings = [...varyings];
		program._transformFeedbackBufferMode = bufferMode;
	}

	getTransformFeedbackVarying(
		program: VirtualWebGLProgram | null,
		index: number,
	): VirtualWebGLActiveInfo | null {
		if (
			!program ||
			program._context !== this ||
			index < 0 ||
			index >= program._transformFeedbackVaryings.length
		) {
			this._setError(GL_CONSTANTS.INVALID_VALUE);
			return null;
		}
		return new VirtualWebGLActiveInfo(
			program._transformFeedbackVaryings[index],
			1,
			GL_CONSTANTS.FLOAT_VEC4,
		);
	}

	declare readonly READ_BUFFER: number;
	declare readonly UNPACK_ROW_LENGTH: number;
	declare readonly UNPACK_SKIP_ROWS: number;
	declare readonly UNPACK_SKIP_PIXELS: number;
	declare readonly PACK_ROW_LENGTH: number;
	declare readonly PACK_SKIP_ROWS: number;
	declare readonly PACK_SKIP_PIXELS: number;
	declare readonly COLOR: number;
	declare readonly DEPTH: number;
	declare readonly STENCIL: number;
	declare readonly RED: number;
	declare readonly RGB8: number;
	declare readonly RGBA8: number;
	declare readonly TEXTURE_BINDING_3D: number;
	declare readonly TEXTURE_3D: number;
	declare readonly TEXTURE_WRAP_R: number;
	declare readonly MAX_3D_TEXTURE_SIZE: number;
	declare readonly CURRENT_QUERY: number;
	declare readonly QUERY_RESULT: number;
	declare readonly QUERY_RESULT_AVAILABLE: number;
	declare readonly STREAM_READ: number;
	declare readonly STREAM_COPY: number;
	declare readonly STATIC_READ: number;
	declare readonly STATIC_COPY: number;
	declare readonly DYNAMIC_READ: number;
	declare readonly DYNAMIC_COPY: number;
	declare readonly MAX_DRAW_BUFFERS: number;
	declare readonly DRAW_BUFFER0: number;
	declare readonly DRAW_BUFFER1: number;
	declare readonly DRAW_BUFFER2: number;
	declare readonly DRAW_BUFFER3: number;
	declare readonly DRAW_BUFFER4: number;
	declare readonly DRAW_BUFFER5: number;
	declare readonly DRAW_BUFFER6: number;
	declare readonly DRAW_BUFFER7: number;
	declare readonly DRAW_BUFFER8: number;
	declare readonly DRAW_BUFFER9: number;
	declare readonly DRAW_BUFFER10: number;
	declare readonly DRAW_BUFFER11: number;
	declare readonly DRAW_BUFFER12: number;
	declare readonly DRAW_BUFFER13: number;
	declare readonly DRAW_BUFFER14: number;
	declare readonly DRAW_BUFFER15: number;
	declare readonly PIXEL_PACK_BUFFER: number;
	declare readonly PIXEL_UNPACK_BUFFER: number;
	declare readonly PIXEL_PACK_BUFFER_BINDING: number;
	declare readonly PIXEL_UNPACK_BUFFER_BINDING: number;
	declare readonly RGBA32F: number;
	declare readonly VERTEX_ATTRIB_ARRAY_INTEGER: number;
	declare readonly MAX_ARRAY_TEXTURE_LAYERS: number;
	declare readonly TEXTURE_2D_ARRAY: number;
	declare readonly TEXTURE_BINDING_2D_ARRAY: number;
	declare readonly TRANSFORM_FEEDBACK_BUFFER: number;
	declare readonly TRANSFORM_FEEDBACK_BUFFER_BINDING: number;
	declare readonly INTERLEAVED_ATTRIBS: number;
	declare readonly SEPARATE_ATTRIBS: number;
	declare readonly RASTERIZER_DISCARD: number;
	declare readonly DRAW_FRAMEBUFFER_BINDING: number;
	declare readonly READ_FRAMEBUFFER: number;
	declare readonly DRAW_FRAMEBUFFER: number;
	declare readonly READ_FRAMEBUFFER_BINDING: number;
	declare readonly RENDERBUFFER_SAMPLES: number;
	declare readonly MAX_COLOR_ATTACHMENTS: number;
	declare readonly COLOR_ATTACHMENT1: number;
	declare readonly MAX_SAMPLES: number;
	declare readonly HALF_FLOAT: number;
	declare readonly R8: number;
	declare readonly RG8: number;
	declare readonly VERTEX_ARRAY_BINDING: number;
	declare readonly COPY_READ_BUFFER: number;
	declare readonly COPY_WRITE_BUFFER: number;
	declare readonly UNIFORM_BUFFER: number;
	declare readonly UNIFORM_BUFFER_BINDING: number;
	declare readonly UNIFORM_BUFFER_START: number;
	declare readonly UNIFORM_BUFFER_SIZE: number;
	declare readonly ACTIVE_UNIFORM_BLOCKS: number;
	declare readonly UNIFORM_TYPE: number;
	declare readonly UNIFORM_SIZE: number;
	declare readonly UNIFORM_BLOCK_INDEX: number;
	declare readonly UNIFORM_BLOCK_BINDING: number;
	declare readonly UNIFORM_BLOCK_DATA_SIZE: number;
	declare readonly INVALID_INDEX: number;
	declare readonly OBJECT_TYPE: number;
	declare readonly SYNC_CONDITION: number;
	declare readonly SYNC_STATUS: number;
	declare readonly SYNC_FLAGS: number;
	declare readonly SYNC_FENCE: number;
	declare readonly SYNC_GPU_COMMANDS_COMPLETE: number;
	declare readonly UNSIGNALED: number;
	declare readonly SIGNALED: number;
	declare readonly ALREADY_SIGNALED: number;
	declare readonly CONDITION_SATISFIED: number;
	declare readonly WAIT_FAILED: number;
	declare readonly VERTEX_ATTRIB_ARRAY_DIVISOR: number;
	declare readonly ANY_SAMPLES_PASSED: number;
	declare readonly SAMPLER_BINDING: number;
	declare readonly TRANSFORM_FEEDBACK: number;
	declare readonly TRANSFORM_FEEDBACK_BINDING: number;
	declare readonly DEPTH24_STENCIL8: number;
	declare readonly TIMEOUT_IGNORED: number;
}

Object.assign(VirtualWebGL2RenderingContext, GL_CONSTANTS, GL2_CONSTANTS);
Object.assign(
	VirtualWebGL2RenderingContext.prototype,
	GL_CONSTANTS,
	GL2_CONSTANTS,
);

// ---------------------------------------------------------------------------
// SVG Value Types: SVGLength, SVGAnimatedLength, SVGTransform, SVGPointList
// ---------------------------------------------------------------------------

const SVG_LENGTH_UNITS: Record<number, { suffix: string; toPx: number }> = {
	0: { suffix: '', toPx: 1 },
	1: { suffix: '', toPx: 1 },
	2: { suffix: '%', toPx: 1 },
	3: { suffix: 'em', toPx: 16 },
	4: { suffix: 'ex', toPx: 8 },
	5: { suffix: 'px', toPx: 1 },
	6: { suffix: 'cm', toPx: 96 / 2.54 },
	7: { suffix: 'mm', toPx: 96 / 25.4 },
	8: { suffix: 'in', toPx: 96 },
	9: { suffix: 'pt', toPx: 96 / 72 },
	10: { suffix: 'pc', toPx: 16 },
};

const SVG_UNIT_BY_SUFFIX: Record<string, number> = {
	'': 1,
	'%': 2,
	em: 3,
	ex: 4,
	px: 5,
	cm: 6,
	mm: 7,
	in: 8,
	pt: 9,
	pc: 10,
};

function svgUnitFromSuffix(rawSuffix: string): number {
	switch (rawSuffix) {
		case '':
			return 1;
		case '%':
			return 2;
		case 'em':
			return 3;
		case 'ex':
			return 4;
		case 'px':
			return 5;
		case 'cm':
			return 6;
		case 'mm':
			return 7;
		case 'in':
			return 8;
		case 'pt':
			return 9;
		case 'pc':
			return 10;
	}
	if (rawSuffix.length === 2) {
		const low = rawSuffix.toLowerCase();
		if (Object.prototype.hasOwnProperty.call(SVG_UNIT_BY_SUFFIX, low)) {
			return SVG_UNIT_BY_SUFFIX[low];
		}
	}
	return 1;
}

export class VirtualSVGLength {
	get [Symbol.toStringTag](): string {
		return 'SVGLength';
	}
	static readonly SVG_LENGTHTYPE_UNKNOWN = 0;
	static readonly SVG_LENGTHTYPE_NUMBER = 1;
	static readonly SVG_LENGTHTYPE_PERCENTAGE = 2;
	static readonly SVG_LENGTHTYPE_EMS = 3;
	static readonly SVG_LENGTHTYPE_EXS = 4;
	static readonly SVG_LENGTHTYPE_PX = 5;
	static readonly SVG_LENGTHTYPE_CM = 6;
	static readonly SVG_LENGTHTYPE_MM = 7;
	static readonly SVG_LENGTHTYPE_IN = 8;
	static readonly SVG_LENGTHTYPE_PT = 9;
	static readonly SVG_LENGTHTYPE_PC = 10;

	readonly SVG_LENGTHTYPE_UNKNOWN = 0;
	readonly SVG_LENGTHTYPE_NUMBER = 1;
	readonly SVG_LENGTHTYPE_PERCENTAGE = 2;
	readonly SVG_LENGTHTYPE_EMS = 3;
	readonly SVG_LENGTHTYPE_EXS = 4;
	readonly SVG_LENGTHTYPE_PX = 5;
	readonly SVG_LENGTHTYPE_CM = 6;
	readonly SVG_LENGTHTYPE_MM = 7;
	readonly SVG_LENGTHTYPE_IN = 8;
	readonly SVG_LENGTHTYPE_PT = 9;
	readonly SVG_LENGTHTYPE_PC = 10;

	private _unitType: number = VirtualSVGLength.SVG_LENGTHTYPE_NUMBER;
	private _valueInSpecifiedUnits = 0;
	private readonly _onChange?: (serialized: string) => void;

	constructor(
		initialValue: number | string = 0,
		onChange?: (serialized: string) => void,
	) {
		this._onChange = onChange;
		if (typeof initialValue === 'string') {
			this._parseSilent(initialValue);
		} else {
			const n = Number(initialValue);
			this._valueInSpecifiedUnits = Number.isFinite(n) ? n : 0;
			this._unitType = VirtualSVGLength.SVG_LENGTHTYPE_NUMBER;
		}
	}

	private _parseSilent(raw: string): void {
		const trimmed = raw.trim();
		const m =
			/^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(%|em|ex|px|cm|mm|in|pt|pc)?$/i.exec(
				trimmed,
			);
		if (!m) {
			this._unitType = VirtualSVGLength.SVG_LENGTHTYPE_NUMBER;
			this._valueInSpecifiedUnits = 0;
			return;
		}
		const n = Number(m[1]);
		if (!Number.isFinite(n)) {
			this._unitType = VirtualSVGLength.SVG_LENGTHTYPE_NUMBER;
			this._valueInSpecifiedUnits = 0;
			return;
		}
		this._valueInSpecifiedUnits = n;
		const rawSuffix = m[2];
		this._unitType = rawSuffix
			? svgUnitFromSuffix(rawSuffix)
			: VirtualSVGLength.SVG_LENGTHTYPE_NUMBER;
	}

	private _notify(): void {
		if (this._onChange) {
			this._onChange(this.valueAsString);
		}
	}

	get unitType(): number {
		return this._unitType;
	}

	get valueInSpecifiedUnits(): number {
		return this._valueInSpecifiedUnits;
	}

	set valueInSpecifiedUnits(v: number) {
		const n = Number(v);
		if (!Number.isFinite(n)) {
			throw new TypeError('SVGLength value must be finite');
		}
		this._valueInSpecifiedUnits = n;
		this._notify();
	}

	get value(): number {
		const factor = SVG_LENGTH_UNITS[this._unitType]?.toPx ?? 1;
		return this._valueInSpecifiedUnits * factor;
	}

	set value(v: number) {
		const n = Number(v);
		if (!Number.isFinite(n)) {
			throw new TypeError('SVGLength value must be finite');
		}
		const factor = SVG_LENGTH_UNITS[this._unitType]?.toPx ?? 1;
		this._valueInSpecifiedUnits = factor !== 0 ? n / factor : n;
		this._notify();
	}

	get valueAsString(): string {
		const suffix = SVG_LENGTH_UNITS[this._unitType]?.suffix ?? '';
		return `${this._valueInSpecifiedUnits}${suffix}`;
	}

	set valueAsString(raw: string) {
		const trimmed = String(raw).trim();
		const m =
			/^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(%|em|ex|px|cm|mm|in|pt|pc)?$/i.exec(
				trimmed,
			);
		if (!m) {
			throw new VirtualDOMException(
				`Invalid SVGLength string: ${trimmed}`,
				'SyntaxError',
			);
		}
		const n = Number(m[1]);
		if (!Number.isFinite(n)) {
			throw new VirtualDOMException(
				`Invalid SVGLength string: ${trimmed}`,
				'SyntaxError',
			);
		}
		this._valueInSpecifiedUnits = n;
		const rawSuffix = m[2];
		this._unitType = rawSuffix
			? svgUnitFromSuffix(rawSuffix)
			: VirtualSVGLength.SVG_LENGTHTYPE_NUMBER;
		this._notify();
	}

	newValueSpecifiedUnits(
		unitType: number,
		valueInSpecifiedUnits: number,
	): void {
		const rawUnit = Number(unitType);
		const unit = rawUnit;
		if (!Number.isInteger(rawUnit) || rawUnit < 1 || rawUnit > 10) {
			throw new VirtualDOMException(
				`Invalid SVGLength unitType: ${rawUnit}`,
				'NotSupportedError',
			);
		}
		const val = Number(valueInSpecifiedUnits);
		if (!Number.isFinite(val)) {
			throw new TypeError('SVGLength value must be finite');
		}
		this._unitType = unit;
		this._valueInSpecifiedUnits = val;
		this._notify();
	}

	convertToSpecifiedUnits(unitType: number): void {
		const rawUnit = Number(unitType);
		const unit = rawUnit;
		if (!Number.isInteger(rawUnit) || rawUnit < 1 || rawUnit > 10) {
			throw new VirtualDOMException(
				`Invalid SVGLength unitType: ${rawUnit}`,
				'NotSupportedError',
			);
		}
		const px = this.value;
		const nextFactor = SVG_LENGTH_UNITS[unit]?.toPx ?? 1;
		this._unitType = unit;
		this._valueInSpecifiedUnits = nextFactor !== 0 ? px / nextFactor : px;
		this._notify();
	}
}

export class VirtualSVGAnimatedLength {
	get [Symbol.toStringTag](): string {
		return 'SVGAnimatedLength';
	}
	readonly baseVal: VirtualSVGLength;
	readonly animVal: VirtualSVGLength;

	constructor(
		initialValue: number | string = 0,
		onChange?: (serialized: string) => void,
	) {
		this.baseVal = new VirtualSVGLength(initialValue, onChange);
		this.animVal = this.baseVal;
	}
}

export class VirtualSVGNumber {
	get [Symbol.toStringTag](): string {
		return 'SVGNumber';
	}
	value: number;

	constructor(value = 0) {
		this.value = Number(value) || 0;
	}
}

export class VirtualSVGAnimatedNumber {
	get [Symbol.toStringTag](): string {
		return 'SVGAnimatedNumber';
	}
	private _value: number;
	private readonly _onChange?: (value: number) => void;

	constructor(initial = 0, onChange?: (value: number) => void) {
		this._value = Number.isFinite(initial) ? initial : 0;
		this._onChange = onChange;
	}

	get baseVal(): number {
		return this._value;
	}

	set baseVal(v: number) {
		const n = Number(v);
		this._value = Number.isFinite(n) ? n : 0;
		if (this._onChange) this._onChange(this._value);
	}

	get animVal(): number {
		return this._value;
	}
}

export class VirtualSVGAnimatedString {
	get [Symbol.toStringTag](): string {
		return 'SVGAnimatedString';
	}
	private _value: string;
	private readonly _onChange?: (value: string) => void;

	constructor(initial = '', onChange?: (value: string) => void) {
		this._value = String(initial);
		this._onChange = onChange;
	}

	get baseVal(): string {
		return this._value;
	}

	set baseVal(v: string) {
		this._value = String(v);
		if (this._onChange) this._onChange(this._value);
	}

	get animVal(): string {
		return this._value;
	}
}

export class VirtualSVGAnimatedRect {
	get [Symbol.toStringTag](): string {
		return 'SVGAnimatedRect';
	}
	readonly baseVal: VirtualDOMRect;
	readonly animVal: VirtualDOMRect;

	constructor(rect: VirtualDOMRect) {
		this.baseVal = rect;
		this.animVal = rect;
	}
}

export class VirtualSVGAngle {
	get [Symbol.toStringTag](): string {
		return 'SVGAngle';
	}
	static readonly SVG_ANGLETYPE_UNKNOWN = 0;
	static readonly SVG_ANGLETYPE_UNSPECIFIED = 1;
	static readonly SVG_ANGLETYPE_DEG = 2;
	static readonly SVG_ANGLETYPE_RAD = 3;
	static readonly SVG_ANGLETYPE_GRAD = 4;

	unitType: number = VirtualSVGAngle.SVG_ANGLETYPE_UNSPECIFIED;
	valueInSpecifiedUnits = 0;

	get value(): number {
		if (this.unitType === VirtualSVGAngle.SVG_ANGLETYPE_RAD) {
			return (this.valueInSpecifiedUnits * 180) / Math.PI;
		}
		if (this.unitType === VirtualSVGAngle.SVG_ANGLETYPE_GRAD) {
			return this.valueInSpecifiedUnits * 0.9;
		}
		return this.valueInSpecifiedUnits;
	}

	set value(deg: number) {
		const n = Number(deg);
		if (!Number.isFinite(n)) {
			throw new TypeError('SVGAngle value must be finite');
		}
		if (this.unitType === VirtualSVGAngle.SVG_ANGLETYPE_RAD) {
			this.valueInSpecifiedUnits = (n * Math.PI) / 180;
		} else if (this.unitType === VirtualSVGAngle.SVG_ANGLETYPE_GRAD) {
			this.valueInSpecifiedUnits = n / 0.9;
		} else {
			this.valueInSpecifiedUnits = n;
		}
	}

	get valueAsString(): string {
		const suffix =
			this.unitType === VirtualSVGAngle.SVG_ANGLETYPE_DEG
				? 'deg'
				: this.unitType === VirtualSVGAngle.SVG_ANGLETYPE_RAD
					? 'rad'
					: this.unitType === VirtualSVGAngle.SVG_ANGLETYPE_GRAD
						? 'grad'
						: '';
		return `${this.valueInSpecifiedUnits}${suffix}`;
	}

	set valueAsString(raw: string) {
		const trimmed = String(raw).trim();
		const m =
			/^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(deg|rad|grad|turn)?$/i.exec(
				trimmed,
			);
		if (!m) {
			throw new VirtualDOMException(
				`Invalid SVGAngle string: ${trimmed}`,
				'SyntaxError',
			);
		}
		const n = Number(m[1]);
		if (!Number.isFinite(n)) {
			throw new VirtualDOMException(
				`Invalid SVGAngle string: ${trimmed}`,
				'SyntaxError',
			);
		}
		const rawSuffix = m[2] ?? '';
		const suffix =
			rawSuffix === '' ||
			rawSuffix === 'deg' ||
			rawSuffix === 'rad' ||
			rawSuffix === 'grad' ||
			rawSuffix === 'turn'
				? rawSuffix
				: rawSuffix.toLowerCase();
		if (suffix === 'deg') {
			this.unitType = VirtualSVGAngle.SVG_ANGLETYPE_DEG;
			this.valueInSpecifiedUnits = n;
		} else if (suffix === 'rad') {
			this.unitType = VirtualSVGAngle.SVG_ANGLETYPE_RAD;
			this.valueInSpecifiedUnits = n;
		} else if (suffix === 'grad') {
			this.unitType = VirtualSVGAngle.SVG_ANGLETYPE_GRAD;
			this.valueInSpecifiedUnits = n;
		} else if (suffix === 'turn') {
			this.unitType = VirtualSVGAngle.SVG_ANGLETYPE_DEG;
			this.valueInSpecifiedUnits = n * 360;
		} else {
			this.unitType = VirtualSVGAngle.SVG_ANGLETYPE_UNSPECIFIED;
			this.valueInSpecifiedUnits = n;
		}
	}

	newValueSpecifiedUnits(
		unitType: number,
		valueInSpecifiedUnits: number,
	): void {
		const rawUnit = Number(unitType);
		const unit = rawUnit;
		if (!Number.isInteger(rawUnit) || rawUnit < 1 || rawUnit > 4) {
			throw new VirtualDOMException(
				`Invalid SVGAngle unitType: ${rawUnit}`,
				'NotSupportedError',
			);
		}
		const val = Number(valueInSpecifiedUnits);
		if (!Number.isFinite(val)) {
			throw new TypeError('SVGAngle value must be finite');
		}
		this.unitType = unit;
		this.valueInSpecifiedUnits = val;
	}

	convertToSpecifiedUnits(unitType: number): void {
		const rawUnit = Number(unitType);
		const unit = rawUnit;
		if (!Number.isInteger(rawUnit) || rawUnit < 1 || rawUnit > 4) {
			throw new VirtualDOMException(
				`Invalid SVGAngle unitType: ${rawUnit}`,
				'NotSupportedError',
			);
		}
		const deg = this.value;
		this.unitType = unit;
		this.value = deg;
	}
}

export class VirtualSVGPreserveAspectRatio {
	get [Symbol.toStringTag](): string {
		return 'SVGPreserveAspectRatio';
	}
	static readonly SVG_PRESERVEASPECTRATIO_UNKNOWN = 0;
	static readonly SVG_PRESERVEASPECTRATIO_NONE = 1;
	static readonly SVG_PRESERVEASPECTRATIO_XMINYMIN = 2;
	static readonly SVG_PRESERVEASPECTRATIO_XMIDYMIN = 3;
	static readonly SVG_PRESERVEASPECTRATIO_XMAXYMIN = 4;
	static readonly SVG_PRESERVEASPECTRATIO_XMINYMID = 5;
	static readonly SVG_PRESERVEASPECTRATIO_XMIDYMID = 6;
	static readonly SVG_PRESERVEASPECTRATIO_XMAXYMID = 7;
	static readonly SVG_PRESERVEASPECTRATIO_XMINYMAX = 8;
	static readonly SVG_PRESERVEASPECTRATIO_XMIDYMAX = 9;
	static readonly SVG_PRESERVEASPECTRATIO_XMAXYMAX = 10;

	static readonly SVG_MEETORSLICE_UNKNOWN = 0;
	static readonly SVG_MEETORSLICE_MEET = 1;
	static readonly SVG_MEETORSLICE_SLICE = 2;

	private _align: number =
		VirtualSVGPreserveAspectRatio.SVG_PRESERVEASPECTRATIO_XMIDYMID;
	private _meetOrSlice: number =
		VirtualSVGPreserveAspectRatio.SVG_MEETORSLICE_MEET;

	get align(): number {
		return this._align;
	}

	set align(value: number) {
		const v = Number(value);
		if (!Number.isInteger(v) || v < 1 || v > 10) {
			throw new TypeError(
				`Failed to set the 'align' property on 'SVGPreserveAspectRatio': The value provided (${value}) is invalid.`,
			);
		}
		this._align = v;
	}

	get meetOrSlice(): number {
		return this._meetOrSlice;
	}

	set meetOrSlice(value: number) {
		const v = Number(value);
		if (!Number.isInteger(v) || v < 1 || v > 2) {
			throw new TypeError(
				`Failed to set the 'meetOrSlice' property on 'SVGPreserveAspectRatio': The value provided (${value}) is invalid.`,
			);
		}
		this._meetOrSlice = v;
	}
}

export class VirtualSVGAnimatedPreserveAspectRatio {
	get [Symbol.toStringTag](): string {
		return 'SVGAnimatedPreserveAspectRatio';
	}
	readonly baseVal: VirtualSVGPreserveAspectRatio;
	readonly animVal: VirtualSVGPreserveAspectRatio;

	constructor(par = new VirtualSVGPreserveAspectRatio()) {
		this.baseVal = par;
		this.animVal = par;
	}
}

export class VirtualSVGTransform {
	get [Symbol.toStringTag](): string {
		return 'SVGTransform';
	}
	static readonly SVG_TRANSFORM_UNKNOWN = 0;
	static readonly SVG_TRANSFORM_MATRIX = 1;
	static readonly SVG_TRANSFORM_TRANSLATE = 2;
	static readonly SVG_TRANSFORM_SCALE = 3;
	static readonly SVG_TRANSFORM_ROTATE = 4;
	static readonly SVG_TRANSFORM_SKEWX = 5;
	static readonly SVG_TRANSFORM_SKEWY = 6;

	private _type: number = VirtualSVGTransform.SVG_TRANSFORM_MATRIX;
	private _matrix: VirtualDOMMatrix = new VirtualDOMMatrix();
	private _angle = 0;

	get type(): number {
		return this._type;
	}

	get matrix(): VirtualDOMMatrix {
		return this._matrix;
	}

	get angle(): number {
		return this._angle;
	}

	setMatrix(matrix: VirtualDOMMatrixReadOnly): void {
		this._type = VirtualSVGTransform.SVG_TRANSFORM_MATRIX;
		this._matrix = VirtualDOMMatrix.fromMatrix(matrix);
		this._angle = 0;
	}

	setTranslate(tx: number, ty: number): void {
		this._type = VirtualSVGTransform.SVG_TRANSFORM_TRANSLATE;
		this._matrix = new VirtualDOMMatrix().translate(tx, ty);
		this._angle = 0;
	}

	setScale(sx: number, sy: number): void {
		this._type = VirtualSVGTransform.SVG_TRANSFORM_SCALE;
		this._matrix = new VirtualDOMMatrix().scale(sx, sy);
		this._angle = 0;
	}

	setRotate(angle: number, cx = 0, cy = 0): void {
		const deg = Number(angle);
		const ox = Number(cx);
		const oy = Number(cy);
		if (!Number.isFinite(deg) || !Number.isFinite(ox) || !Number.isFinite(oy)) {
			return;
		}
		this._type = VirtualSVGTransform.SVG_TRANSFORM_ROTATE;
		this._angle = deg;
		if (ox !== 0 || oy !== 0) {
			this._matrix = new VirtualDOMMatrix()
				.translate(ox, oy)
				.rotate(deg)
				.translate(-ox, -oy);
		} else {
			this._matrix = new VirtualDOMMatrix().rotate(deg);
		}
	}

	setSkewX(angle: number): void {
		const deg = Number(angle);
		if (!Number.isFinite(deg)) return;
		this._type = VirtualSVGTransform.SVG_TRANSFORM_SKEWX;
		this._angle = deg;
		this._matrix = new VirtualDOMMatrix().skewX(deg);
	}

	setSkewY(angle: number): void {
		const deg = Number(angle);
		if (!Number.isFinite(deg)) return;
		this._type = VirtualSVGTransform.SVG_TRANSFORM_SKEWY;
		this._angle = deg;
		this._matrix = new VirtualDOMMatrix().skewY(deg);
	}

	toAttributeString(): string {
		const m = this._matrix;
		return `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`;
	}
}

export class VirtualSVGTransformList {
	get [Symbol.toStringTag](): string {
		return 'SVGTransformList';
	}
	private _items: VirtualSVGTransform[] = [];
	private readonly _onChange?: () => void;

	constructor(items: VirtualSVGTransform[] = [], onChange?: () => void) {
		this._items = [...items];
		this._onChange = onChange;
	}

	get numberOfItems(): number {
		return this._items.length;
	}

	get length(): number {
		return this._items.length;
	}

	clear(): void {
		this._items.length = 0;
		this._onChange?.();
	}

	initialize(newItem: VirtualSVGTransform): VirtualSVGTransform {
		this._items = [newItem];
		this._onChange?.();
		return newItem;
	}

	getItem(index: number): VirtualSVGTransform {
		const raw = Number(index);
		const idx = raw;
		if (!Number.isInteger(raw) || raw < 0 || raw >= this._items.length) {
			throw new VirtualDOMException(
				`Index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		return this._items[idx];
	}

	insertItemBefore(
		newItem: VirtualSVGTransform,
		index: number,
	): VirtualSVGTransform {
		const raw = Number(index);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : 0;
		const clamped = Math.max(0, Math.min(idx, this._items.length));
		this._items.splice(clamped, 0, newItem);
		this._onChange?.();
		return newItem;
	}

	replaceItem(
		newItem: VirtualSVGTransform,
		index: number,
	): VirtualSVGTransform {
		const raw = Number(index);
		const idx = raw;
		if (!Number.isInteger(raw) || raw < 0 || raw >= this._items.length) {
			throw new VirtualDOMException(
				`Index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		this._items[idx] = newItem;
		this._onChange?.();
		return newItem;
	}

	removeItem(index: number): VirtualSVGTransform {
		const raw = Number(index);
		const idx = raw;
		if (!Number.isInteger(raw) || raw < 0 || raw >= this._items.length) {
			throw new VirtualDOMException(
				`Index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		const [removed] = this._items.splice(idx, 1);
		this._onChange?.();
		return removed;
	}

	appendItem(newItem: VirtualSVGTransform): VirtualSVGTransform {
		this._items.push(newItem);
		this._onChange?.();
		return newItem;
	}

	createSVGTransformFromMatrix(
		matrix: VirtualDOMMatrixReadOnly,
	): VirtualSVGTransform {
		const t = new VirtualSVGTransform();
		t.setMatrix(matrix);
		return t;
	}

	consolidate(): VirtualSVGTransform | null {
		if (this._items.length === 0) return null;
		let combined = new VirtualDOMMatrix();
		for (const item of this._items) {
			combined = combined.multiply(item.matrix);
		}
		const consolidated = new VirtualSVGTransform();
		consolidated.setMatrix(combined);
		this._items = [consolidated];
		this._onChange?.();
		return consolidated;
	}

	toMatrix(): VirtualDOMMatrix {
		let combined = new VirtualDOMMatrix();
		for (const item of this._items) {
			combined = combined.multiply(item.matrix);
		}
		return combined;
	}

	toAttributeString(): string {
		const items = this._items;
		if (items.length === 0) return '';
		let out = items[0].toAttributeString();
		for (let i = 1; i < items.length; i++) {
			out += ` ${items[i].toAttributeString()}`;
		}
		return out;
	}
}

export class VirtualSVGAnimatedTransformList {
	get [Symbol.toStringTag](): string {
		return 'SVGAnimatedTransformList';
	}
	readonly baseVal: VirtualSVGTransformList;
	readonly animVal: VirtualSVGTransformList;

	constructor(list: VirtualSVGTransformList) {
		this.baseVal = list;
		this.animVal = list;
	}
}

export class VirtualSVGPointList {
	get [Symbol.toStringTag](): string {
		return 'SVGPointList';
	}
	private _items: VirtualDOMPoint[] = [];
	private readonly _onChange?: () => void;

	constructor(points: VirtualDOMPoint[] = [], onChange?: () => void) {
		this._items = [...points];
		this._onChange = onChange;
	}

	get numberOfItems(): number {
		return this._items.length;
	}

	get length(): number {
		return this._items.length;
	}

	clear(): void {
		this._items.length = 0;
		this._onChange?.();
	}

	initialize(newItem: VirtualDOMPoint): VirtualDOMPoint {
		this._items = [newItem];
		this._onChange?.();
		return newItem;
	}

	getItem(index: number): VirtualDOMPoint {
		const raw = Number(index);
		const idx = raw;
		if (!Number.isInteger(raw) || raw < 0 || raw >= this._items.length) {
			throw new VirtualDOMException(
				`Index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		return this._items[idx];
	}

	insertItemBefore(newItem: VirtualDOMPoint, index: number): VirtualDOMPoint {
		const raw = Number(index);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : 0;
		const clamped = Math.max(0, Math.min(idx, this._items.length));
		this._items.splice(clamped, 0, newItem);
		this._onChange?.();
		return newItem;
	}

	replaceItem(newItem: VirtualDOMPoint, index: number): VirtualDOMPoint {
		const raw = Number(index);
		const idx = raw;
		if (!Number.isInteger(raw) || raw < 0 || raw >= this._items.length) {
			throw new VirtualDOMException(
				`Index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		this._items[idx] = newItem;
		this._onChange?.();
		return newItem;
	}

	removeItem(index: number): VirtualDOMPoint {
		const raw = Number(index);
		const idx = raw;
		if (!Number.isInteger(raw) || raw < 0 || raw >= this._items.length) {
			throw new VirtualDOMException(
				`Index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		const [removed] = this._items.splice(idx, 1);
		this._onChange?.();
		return removed;
	}

	appendItem(newItem: VirtualDOMPoint): VirtualDOMPoint {
		this._items.push(newItem);
		this._onChange?.();
		return newItem;
	}

	toArray(): VirtualDOMPoint[] {
		return [...this._items];
	}

	toAttributeString(): string {
		const items = this._items;
		if (items.length === 0) return '';
		let out = `${items[0].x},${items[0].y}`;
		for (let i = 1; i < items.length; i++) {
			const p = items[i];
			out += ` ${p.x},${p.y}`;
		}
		return out;
	}
}

// ---------------------------------------------------------------------------
// SVG Transform & Path Parsing Helpers
// ---------------------------------------------------------------------------

function readSvgNumbers(s: string, start: number, end: number): number[] {
	const nums: number[] = [];
	let pos = start;
	while (pos < end) {
		while (pos < end) {
			const c = s.charCodeAt(pos);
			if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 44) {
				pos++;
			} else {
				break;
			}
		}
		if (pos >= end) break;
		const ns = pos;
		let neg = false;
		const first = s.charCodeAt(pos);
		if (first === 43 || first === 45) {
			neg = first === 45;
			pos++;
		}
		let val = 0;
		let intDigits = 0;
		let c: number;
		while (pos < end && (c = s.charCodeAt(pos)) >= 48 && c <= 57) {
			val = val * 10 + (c - 48);
			intDigits++;
			pos++;
		}
		let fracDigits = 0;
		let fracScale = 1;
		if (pos < end && s.charCodeAt(pos) === 46) {
			pos++;
			while (pos < end && (c = s.charCodeAt(pos)) >= 48 && c <= 57) {
				val = val * 10 + (c - 48);
				fracScale *= 10;
				fracDigits++;
				pos++;
			}
		}
		const totalDigits = intDigits + fracDigits;
		if (totalDigits === 0) {
			pos++;
			continue;
		}
		let hasExp = false;
		if (pos < end && (s.charCodeAt(pos) === 101 || s.charCodeAt(pos) === 69)) {
			const expStart = pos++;
			if (pos < end && (s.charCodeAt(pos) === 43 || s.charCodeAt(pos) === 45)) {
				pos++;
			}
			while (pos < end && (c = s.charCodeAt(pos)) >= 48 && c <= 57) {
				hasExp = true;
				pos++;
			}
			if (!hasExp) pos = expStart;
		}
		if (!hasExp && totalDigits <= 15) {
			const out = fracDigits > 0 ? val / fracScale : val;
			nums.push(neg ? -out : out);
		} else {
			nums.push(Number(s.slice(ns, pos)));
		}
	}
	return nums;
}

function parseSvgTransformAttribute(raw: string | null): VirtualSVGTransform[] {
	if (!raw) return [];
	const result: VirtualSVGTransform[] = [];
	let pos = 0;
	const len = raw.length;
	while (pos < len) {
		while (pos < len) {
			const c = raw.charCodeAt(pos);
			if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) break;
			pos++;
		}
		if (pos >= len) break;
		const nameStart = pos;
		while (pos < len) {
			const c = raw.charCodeAt(pos);
			if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) pos++;
			else break;
		}
		const nameEnd = pos;
		while (pos < len) {
			const c = raw.charCodeAt(pos);
			if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12) pos++;
			else break;
		}
		if (pos >= len || raw.charCodeAt(pos) !== 40) continue;
		const close = raw.indexOf(')', pos + 1);
		if (close < 0) break;
		const nlen = nameEnd - nameStart;
		const nums = readSvgNumbers(raw, pos + 1, close);
		pos = close + 1;
		const t = new VirtualSVGTransform();
		const c0 = nlen > 0 ? raw.charCodeAt(nameStart) | 32 : 0;
		if (nlen === 9) {
			if (
				c0 === 116 &&
				(raw.charCodeAt(nameStart + 1) | 32) === 114 &&
				(raw.charCodeAt(nameStart + 2) | 32) === 97 &&
				(raw.charCodeAt(nameStart + 3) | 32) === 110 &&
				(raw.charCodeAt(nameStart + 4) | 32) === 115 &&
				(raw.charCodeAt(nameStart + 5) | 32) === 108 &&
				(raw.charCodeAt(nameStart + 6) | 32) === 97 &&
				(raw.charCodeAt(nameStart + 7) | 32) === 116 &&
				(raw.charCodeAt(nameStart + 8) | 32) === 101
			) {
				t.setTranslate(nums[0] ?? 0, nums[1] ?? 0);
				result.push(t);
			}
		} else if (nlen === 5) {
			if (
				c0 === 115 &&
				(raw.charCodeAt(nameStart + 1) | 32) === 99 &&
				(raw.charCodeAt(nameStart + 2) | 32) === 97 &&
				(raw.charCodeAt(nameStart + 3) | 32) === 108 &&
				(raw.charCodeAt(nameStart + 4) | 32) === 101
			) {
				t.setScale(nums[0] ?? 1, nums[1] ?? nums[0] ?? 1);
				result.push(t);
			} else if (
				c0 === 115 &&
				(raw.charCodeAt(nameStart + 1) | 32) === 107 &&
				(raw.charCodeAt(nameStart + 2) | 32) === 101 &&
				(raw.charCodeAt(nameStart + 3) | 32) === 119
			) {
				const c4 = raw.charCodeAt(nameStart + 4) | 32;
				if (c4 === 120) {
					t.setSkewX(nums[0] ?? 0);
					result.push(t);
				} else if (c4 === 121) {
					t.setSkewY(nums[0] ?? 0);
					result.push(t);
				}
			}
		} else if (nlen === 6) {
			if (
				c0 === 114 &&
				(raw.charCodeAt(nameStart + 1) | 32) === 111 &&
				(raw.charCodeAt(nameStart + 2) | 32) === 116 &&
				(raw.charCodeAt(nameStart + 3) | 32) === 97 &&
				(raw.charCodeAt(nameStart + 4) | 32) === 116 &&
				(raw.charCodeAt(nameStart + 5) | 32) === 101
			) {
				t.setRotate(nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0);
				result.push(t);
			} else if (
				c0 === 109 &&
				(raw.charCodeAt(nameStart + 1) | 32) === 97 &&
				(raw.charCodeAt(nameStart + 2) | 32) === 116 &&
				(raw.charCodeAt(nameStart + 3) | 32) === 114 &&
				(raw.charCodeAt(nameStart + 4) | 32) === 105 &&
				(raw.charCodeAt(nameStart + 5) | 32) === 120
			) {
				if (nums.length >= 6) {
					t.setMatrix(
						VirtualDOMMatrix.fromMatrix({
							a: nums[0],
							b: nums[1],
							c: nums[2],
							d: nums[3],
							e: nums[4],
							f: nums[5],
						}),
					);
					result.push(t);
				}
			}
		}
	}
	return result;
}

interface Subpath {
	points: Array<[number, number]>;
	closed: boolean;
}

function appendCubicBezier(
	pts: Array<[number, number]>,
	x0: number,
	y0: number,
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	x3: number,
	y3: number,
	steps = 32,
): void {
	for (let i = 1; i <= steps; i++) {
		const t = i / steps;
		const mt = 1 - t;
		const x =
			mt * mt * mt * x0 +
			3 * mt * mt * t * x1 +
			3 * mt * t * t * x2 +
			t * t * t * x3;
		const y =
			mt * mt * mt * y0 +
			3 * mt * mt * t * y1 +
			3 * mt * t * t * y2 +
			t * t * t * y3;
		pts.push([x, y]);
	}
}

function appendQuadBezier(
	pts: Array<[number, number]>,
	x0: number,
	y0: number,
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	steps = 24,
): void {
	for (let i = 1; i <= steps; i++) {
		const t = i / steps;
		const mt = 1 - t;
		const x = mt * mt * x0 + 2 * mt * t * x1 + t * t * x2;
		const y = mt * mt * y0 + 2 * mt * t * y1 + t * t * y2;
		pts.push([x, y]);
	}
}

function appendEllipticalArc(
	pts: Array<[number, number]>,
	x1: number,
	y1: number,
	rxIn: number,
	ryIn: number,
	xAxisRotationDeg: number,
	largeArcFlag: number,
	sweepFlag: number,
	x2: number,
	y2: number,
	steps = 32,
): void {
	if (x1 === x2 && y1 === y2) return;
	let rx = Math.abs(rxIn);
	let ry = Math.abs(ryIn);
	if (rx === 0 || ry === 0) {
		pts.push([x2, y2]);
		return;
	}

	const phi = (xAxisRotationDeg * Math.PI) / 180;
	const cosPhi = Math.cos(phi);
	const sinPhi = Math.sin(phi);

	const dx2 = (x1 - x2) / 2;
	const dy2 = (y1 - y2) / 2;
	const x1p = cosPhi * dx2 + sinPhi * dy2;
	const y1p = -sinPhi * dx2 + cosPhi * dy2;

	const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
	if (lambda > 1) {
		const scale = Math.sqrt(lambda);
		rx *= scale;
		ry *= scale;
	}

	const rx2 = rx * rx;
	const ry2 = ry * ry;
	const x1p2 = x1p * x1p;
	const y1p2 = y1p * y1p;
	const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
	const den = rx2 * y1p2 + ry2 * x1p2;
	const coef =
		(largeArcFlag === sweepFlag ? -1 : 1) * Math.sqrt(den > 0 ? num / den : 0);
	const cxp = coef * ((rx * y1p) / ry);
	const cyp = coef * (-(ry * x1p) / rx);

	const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
	const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

	const vecAngle = (ux: number, uy: number, vx: number, vy: number): number => {
		const dot = ux * vx + uy * vy;
		const len = Math.sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy));
		const cos = len > 0 ? Math.max(-1, Math.min(1, dot / len)) : 1;
		const sign = ux * vy - uy * vx < 0 ? -1 : 1;
		return sign * Math.acos(cos);
	};

	const theta1 = vecAngle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
	let dTheta = vecAngle(
		(x1p - cxp) / rx,
		(y1p - cyp) / ry,
		(-x1p - cxp) / rx,
		(-y1p - cyp) / ry,
	);
	if (!sweepFlag && dTheta > 0) dTheta -= 2 * Math.PI;
	if (sweepFlag && dTheta < 0) dTheta += 2 * Math.PI;

	for (let i = 1; i <= steps; i++) {
		const theta = theta1 + (dTheta * i) / steps;
		const cosT = Math.cos(theta);
		const sinT = Math.sin(theta);
		const x = cosPhi * rx * cosT - sinPhi * ry * sinT + cx;
		const y = sinPhi * rx * cosT + cosPhi * ry * sinT + cy;
		pts.push([x, y]);
	}
}

function parseSvgPathData(d: string): Subpath[] {
	const subpaths: Subpath[] = [];
	let current: Subpath | null = null;

	let pos = 0;
	const len = d.length;
	const skipSep = (): void => {
		while (pos < len) {
			const c = d.charCodeAt(pos);
			if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 44) {
				pos++;
			} else {
				break;
			}
		}
	};
	const isCmdChar = (c: number): boolean =>
		(c >= 65 && c <= 90) || (c >= 97 && c <= 122);
	const readNum = (): number | null => {
		while (pos < len) {
			const ch = d.charCodeAt(pos);
			if (
				ch === 32 ||
				ch === 9 ||
				ch === 10 ||
				ch === 13 ||
				ch === 12 ||
				ch === 44
			) {
				pos++;
			} else {
				break;
			}
		}
		if (pos >= len) return null;
		const start = pos;
		let neg = false;
		const first = d.charCodeAt(pos);
		if (first === 43 || first === 45) {
			neg = first === 45;
			pos++;
			if (pos >= len) return null;
		}
		let c: number;
		let val = 0;
		let intDigits = 0;
		while (pos < len && (c = d.charCodeAt(pos)) >= 48 && c <= 57) {
			val = val * 10 + (c - 48);
			intDigits++;
			pos++;
		}
		let fracDigits = 0;
		let fracScale = 1;
		if (pos < len && d.charCodeAt(pos) === 46) {
			pos++;
			while (pos < len && (c = d.charCodeAt(pos)) >= 48 && c <= 57) {
				val = val * 10 + (c - 48);
				fracScale *= 10;
				fracDigits++;
				pos++;
			}
		}
		const totalDigits = intDigits + fracDigits;
		if (totalDigits === 0) {
			pos = start;
			return null;
		}
		let hasExp = false;
		if (pos < len && (d.charCodeAt(pos) === 101 || d.charCodeAt(pos) === 69)) {
			const expStart = pos;
			pos++;
			if (pos < len && (d.charCodeAt(pos) === 43 || d.charCodeAt(pos) === 45)) {
				pos++;
			}
			while (pos < len && (c = d.charCodeAt(pos)) >= 48 && c <= 57) {
				hasExp = true;
				pos++;
			}
			if (!hasExp) pos = expStart;
		}
		if (!hasExp && totalDigits <= 15) {
			const out = fracDigits > 0 ? val / fracScale : val;
			return neg ? -out : out;
		}
		const n = Number(d.slice(start, pos));
		return Number.isFinite(n) ? n : 0;
	};
	const readFlag = (): number | null => {
		skipSep();
		if (pos >= len) return null;
		const c = d.charCodeAt(pos);
		if (c === 48 || c === 49) {
			pos++;
			return c - 48;
		}
		return null;
	};
	const nextNum = (): number => readNum() ?? 0;

	let cmd = 0;
	let curX = 0;
	let curY = 0;
	let startX = 0;
	let startY = 0;
	let lastCtrlX = 0;
	let lastCtrlY = 0;
	let prevCmd = 0;

	while (pos < len) {
		skipSep();
		if (pos >= len) break;
		const nextCh = d.charCodeAt(pos);
		if (isCmdChar(nextCh)) {
			cmd = nextCh;
			pos++;
		} else if (!cmd) {
			break;
		}

		const rel = cmd >= 97;
		const upper = cmd & ~32;

		switch (upper) {
			case 77: {
				const rawX = readNum();
				if (rawX === null) {
					cmd = 0;
					break;
				}
				const x = rawX + (rel ? curX : 0);
				const y = nextNum() + (rel ? curY : 0);
				curX = x;
				curY = y;
				startX = x;
				startY = y;
				current = { points: [[x, y]], closed: false };
				subpaths.push(current);
				cmd = rel ? 108 : 76;
				prevCmd = upper;
				break;
			}
			case 76: {
				const rawX = readNum();
				if (rawX === null) {
					cmd = 0;
					break;
				}
				const x = rawX + (rel ? curX : 0);
				const y = nextNum() + (rel ? curY : 0);
				curX = x;
				curY = y;
				if (!current) {
					current = { points: [[0, 0]], closed: false };
					subpaths.push(current);
				}
				current.points.push([x, y]);
				prevCmd = upper;
				break;
			}
			case 72: {
				const rawX = readNum();
				if (rawX === null) {
					cmd = 0;
					break;
				}
				const x = rawX + (rel ? curX : 0);
				curX = x;
				if (!current) {
					current = { points: [[0, curY]], closed: false };
					subpaths.push(current);
				}
				current.points.push([curX, curY]);
				prevCmd = upper;
				break;
			}
			case 86: {
				const rawY = readNum();
				if (rawY === null) {
					cmd = 0;
					break;
				}
				const y = rawY + (rel ? curY : 0);
				curY = y;
				if (!current) {
					current = { points: [[curX, 0]], closed: false };
					subpaths.push(current);
				}
				current.points.push([curX, curY]);
				prevCmd = upper;
				break;
			}
			case 67: {
				const rawX1 = readNum();
				if (rawX1 === null) {
					cmd = 0;
					break;
				}
				const x1 = rawX1 + (rel ? curX : 0);
				const y1 = nextNum() + (rel ? curY : 0);
				const x2 = nextNum() + (rel ? curX : 0);
				const y2 = nextNum() + (rel ? curY : 0);
				const x = nextNum() + (rel ? curX : 0);
				const y = nextNum() + (rel ? curY : 0);
				if (!current) {
					current = { points: [[curX, curY]], closed: false };
					subpaths.push(current);
				}
				appendCubicBezier(current.points, curX, curY, x1, y1, x2, y2, x, y);
				lastCtrlX = x2;
				lastCtrlY = y2;
				curX = x;
				curY = y;
				prevCmd = upper;
				break;
			}
			case 83: {
				const rawX2 = readNum();
				if (rawX2 === null) {
					cmd = 0;
					break;
				}
				const x1 =
					prevCmd === 67 || prevCmd === 83 ? 2 * curX - lastCtrlX : curX;
				const y1 =
					prevCmd === 67 || prevCmd === 83 ? 2 * curY - lastCtrlY : curY;
				const x2 = rawX2 + (rel ? curX : 0);
				const y2 = nextNum() + (rel ? curY : 0);
				const x = nextNum() + (rel ? curX : 0);
				const y = nextNum() + (rel ? curY : 0);
				if (!current) {
					current = { points: [[curX, curY]], closed: false };
					subpaths.push(current);
				}
				appendCubicBezier(current.points, curX, curY, x1, y1, x2, y2, x, y);
				lastCtrlX = x2;
				lastCtrlY = y2;
				curX = x;
				curY = y;
				prevCmd = upper;
				break;
			}
			case 81: {
				const rawX1 = readNum();
				if (rawX1 === null) {
					cmd = 0;
					break;
				}
				const x1 = rawX1 + (rel ? curX : 0);
				const y1 = nextNum() + (rel ? curY : 0);
				const x = nextNum() + (rel ? curX : 0);
				const y = nextNum() + (rel ? curY : 0);
				if (!current) {
					current = { points: [[curX, curY]], closed: false };
					subpaths.push(current);
				}
				appendQuadBezier(current.points, curX, curY, x1, y1, x, y);
				lastCtrlX = x1;
				lastCtrlY = y1;
				curX = x;
				curY = y;
				prevCmd = upper;
				break;
			}
			case 84: {
				const rawX = readNum();
				if (rawX === null) {
					cmd = 0;
					break;
				}
				const x1 =
					prevCmd === 81 || prevCmd === 84 ? 2 * curX - lastCtrlX : curX;
				const y1 =
					prevCmd === 81 || prevCmd === 84 ? 2 * curY - lastCtrlY : curY;
				const x = rawX + (rel ? curX : 0);
				const y = nextNum() + (rel ? curY : 0);
				if (!current) {
					current = { points: [[curX, curY]], closed: false };
					subpaths.push(current);
				}
				appendQuadBezier(current.points, curX, curY, x1, y1, x, y);
				lastCtrlX = x1;
				lastCtrlY = y1;
				curX = x;
				curY = y;
				prevCmd = upper;
				break;
			}
			case 65: {
				const rx = readNum();
				if (rx === null) {
					cmd = 0;
					break;
				}
				const ry = nextNum();
				const rot = nextNum();
				const largeArc = readFlag() ?? 0;
				const sweep = readFlag() ?? 0;
				const x = nextNum() + (rel ? curX : 0);
				const y = nextNum() + (rel ? curY : 0);
				if (!current) {
					current = { points: [[curX, curY]], closed: false };
					subpaths.push(current);
				}
				appendEllipticalArc(
					current.points,
					curX,
					curY,
					rx,
					ry,
					rot,
					largeArc,
					sweep,
					x,
					y,
				);
				curX = x;
				curY = y;
				prevCmd = upper;
				break;
			}
			case 90: {
				if (current && current.points.length > 0) {
					if (curX !== startX || curY !== startY) {
						current.points.push([startX, startY]);
					}
					current.closed = true;
				}
				curX = startX;
				curY = startY;
				prevCmd = upper;
				cmd = 0;
				break;
			}
			default:
				cmd = 0;
				break;
		}
	}

	return subpaths;
}

function subpathsTotalLength(subpaths: Subpath[]): number {
	let total = 0;
	for (let s = 0; s < subpaths.length; s++) {
		const pts = subpaths[s].points;
		for (let i = 1; i < pts.length; i++) {
			const p0 = pts[i - 1];
			const p1 = pts[i];
			const dx = p1[0] - p0[0];
			const dy = p1[1] - p0[1];
			total += Math.sqrt(dx * dx + dy * dy);
		}
	}
	return total;
}

function subpathsPointAtLength(
	subpaths: Subpath[],
	distance: number,
): VirtualDOMPoint {
	let firstPoint: [number, number] | null = null;
	let lastPoint: [number, number] | null = null;
	for (let s = 0; s < subpaths.length; s++) {
		const pts = subpaths[s].points;
		if (pts.length > 0) {
			if (!firstPoint) firstPoint = pts[0];
			lastPoint = pts[pts.length - 1];
		}
	}
	if (!firstPoint || !lastPoint) return new VirtualDOMPoint(0, 0);
	if (distance <= 0) return new VirtualDOMPoint(firstPoint[0], firstPoint[1]);

	let remaining = distance;
	for (let s = 0; s < subpaths.length; s++) {
		const pts = subpaths[s].points;
		for (let i = 1; i < pts.length; i++) {
			const p0 = pts[i - 1];
			const p1 = pts[i];
			const x0 = p0[0];
			const y0 = p0[1];
			const dx = p1[0] - x0;
			const dy = p1[1] - y0;
			const segLen = Math.sqrt(dx * dx + dy * dy);
			if (segLen > 0 && remaining <= segLen) {
				const t = remaining / segLen;
				return new VirtualDOMPoint(x0 + dx * t, y0 + dy * t);
			}
			remaining -= segLen;
		}
	}
	return new VirtualDOMPoint(lastPoint[0], lastPoint[1]);
}

function subpathsBBox(subpaths: Subpath[]): VirtualDOMRect {
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (let s = 0; s < subpaths.length; s++) {
		const pts = subpaths[s].points;
		for (let i = 0; i < pts.length; i++) {
			const pt = pts[i];
			const x = pt[0];
			const y = pt[1];
			if (x < minX) minX = x;
			if (y < minY) minY = y;
			if (x > maxX) maxX = x;
			if (y > maxY) maxY = y;
		}
	}
	if (!Number.isFinite(minX)) return new VirtualDOMRect(0, 0, 0, 0);
	return new VirtualDOMRect(minX, minY, maxX - minX, maxY - minY);
}

function pointInSubpathsFill(
	subpaths: Subpath[],
	px: number,
	py: number,
): boolean {
	let inside = false;
	for (let s = 0; s < subpaths.length; s++) {
		const pts = subpaths[s].points;
		if (pts.length < 3) continue;
		for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
			const pi = pts[i];
			const pj = pts[j];
			const xi = pi[0];
			const yi = pi[1];
			const xj = pj[0];
			const yj = pj[1];
			const intersect =
				yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
			if (intersect) inside = !inside;
		}
	}
	return inside;
}

function distanceSqToSegment(
	px: number,
	py: number,
	x0: number,
	y0: number,
	x1: number,
	y1: number,
): number {
	const dx = x1 - x0;
	const dy = y1 - y0;
	const lenSq = dx * dx + dy * dy;
	if (lenSq === 0) {
		const ex = px - x0;
		const ey = py - y0;
		return ex * ex + ey * ey;
	}
	let t = ((px - x0) * dx + (py - y0) * dy) / lenSq;
	if (t < 0) t = 0;
	else if (t > 1) t = 1;
	const ex = px - (x0 + t * dx);
	const ey = py - (y0 + t * dy);
	return ex * ex + ey * ey;
}

function pointInSubpathsStroke(
	subpaths: Subpath[],
	px: number,
	py: number,
	strokeWidth: number,
): boolean {
	const half = Math.max(0, strokeWidth) / 2;
	const limit = half + 1e-9;
	const limitSq = limit * limit;
	for (let s = 0; s < subpaths.length; s++) {
		const pts = subpaths[s].points;
		for (let i = 1; i < pts.length; i++) {
			const p0 = pts[i - 1];
			const p1 = pts[i];
			if (distanceSqToSegment(px, py, p0[0], p0[1], p1[0], p1[1]) <= limitSq) {
				return true;
			}
		}
	}
	return false;
}

function parseLengthAttr(
	el: VirtualElement,
	attr: string,
	fallback = 0,
): VirtualSVGAnimatedLength {
	const raw = el.getAttribute(attr);
	return new VirtualSVGAnimatedLength(raw !== null ? raw : fallback, (val) => {
		el.setAttribute(attr, val);
	});
}

function parseStrokeWidth(el: VirtualElement): number {
	const raw = el.getAttribute('stroke-width');
	if (raw === null) return 1;
	const n = Number.parseFloat(raw);
	return Number.isFinite(n) && n >= 0 ? n : 1;
}

function transformRect(
	rect: VirtualDOMRect,
	matrix: VirtualDOMMatrixReadOnly,
): VirtualDOMRect {
	const corners = [
		matrix.transformPoint({ x: rect.x, y: rect.y }),
		matrix.transformPoint({ x: rect.x + rect.width, y: rect.y }),
		matrix.transformPoint({ x: rect.x, y: rect.y + rect.height }),
		matrix.transformPoint({
			x: rect.x + rect.width,
			y: rect.y + rect.height,
		}),
	];
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const c of corners) {
		if (c.x < minX) minX = c.x;
		if (c.y < minY) minY = c.y;
		if (c.x > maxX) maxX = c.x;
		if (c.y > maxY) maxY = c.y;
	}
	return new VirtualDOMRect(minX, minY, maxX - minX, maxY - minY);
}

// ---------------------------------------------------------------------------
// SVG DOM Element Subclasses (extending VirtualSVGElement)
// ---------------------------------------------------------------------------

export class VirtualSVGGraphicsElement extends VirtualSVGElement {
	get [Symbol.toStringTag](): string {
		return 'SVGGraphicsElement';
	}
	get transform(): VirtualSVGAnimatedTransformList {
		const list = new VirtualSVGTransformList(
			parseSvgTransformAttribute(this.getAttribute('transform')),
			() => {
				this.setAttribute('transform', list.toAttributeString());
			},
		);
		return new VirtualSVGAnimatedTransformList(list);
	}

	get requiredExtensions(): string[] {
		const raw = this.getAttribute('requiredExtensions');
		if (!raw) return [];
		const out: string[] = [];
		const len = raw.length;
		let i = 0;
		while (i < len) {
			while (i < len) {
				const c = raw.charCodeAt(i);
				if (
					c !== 32 &&
					c !== 9 &&
					c !== 10 &&
					c !== 13 &&
					c !== 12 &&
					c !== 11
				) {
					break;
				}
				i++;
			}
			if (i >= len) break;
			let e = i;
			while (e < len) {
				const c = raw.charCodeAt(e);
				if (
					c === 32 ||
					c === 9 ||
					c === 10 ||
					c === 13 ||
					c === 12 ||
					c === 11
				) {
					break;
				}
				e++;
			}
			out.push(raw.slice(i, e));
			i = e;
		}
		return out;
	}

	get systemLanguage(): string[] {
		const raw = this.getAttribute('systemLanguage');
		if (!raw) return [];
		const out: string[] = [];
		const len = raw.length;
		let pos = 0;
		while (pos < len) {
			let comma = raw.indexOf(',', pos);
			if (comma === -1) comma = len;
			let s = pos;
			let e = comma;
			while (s < e) {
				const c = raw.charCodeAt(s);
				if (
					c !== 32 &&
					c !== 9 &&
					c !== 10 &&
					c !== 13 &&
					c !== 12 &&
					c !== 11
				) {
					break;
				}
				s++;
			}
			while (e > s) {
				const c = raw.charCodeAt(e - 1);
				if (
					c !== 32 &&
					c !== 9 &&
					c !== 10 &&
					c !== 13 &&
					c !== 12 &&
					c !== 11
				) {
					break;
				}
				e--;
			}
			if (s < e) out.push(raw.slice(s, e));
			pos = comma + 1;
		}
		return out;
	}

	protected _getLocalTransformMatrix(): VirtualDOMMatrix {
		const items = parseSvgTransformAttribute(this.getAttribute('transform'));
		let mat = new VirtualDOMMatrix();
		for (const item of items) {
			mat = mat.multiply(item.matrix);
		}
		return mat;
	}

	getBBox(): VirtualDOMRect {
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const child of this.childNodes) {
			if (child instanceof VirtualSVGGraphicsElement) {
				const childBox = child.getBBox();
				if (
					childBox.width === 0 &&
					childBox.height === 0 &&
					childBox.x === 0 &&
					childBox.y === 0 &&
					child.childNodes.length === 0 &&
					!(child instanceof VirtualSVGGeometryElement)
				) {
					continue;
				}
				const localMat = child._getLocalTransformMatrix();
				const transformed = localMat.isIdentity
					? childBox
					: transformRect(childBox, localMat);
				if (transformed.x < minX) minX = transformed.x;
				if (transformed.y < minY) minY = transformed.y;
				if (transformed.x + transformed.width > maxX) {
					maxX = transformed.x + transformed.width;
				}
				if (transformed.y + transformed.height > maxY) {
					maxY = transformed.y + transformed.height;
				}
			}
		}
		if (!Number.isFinite(minX)) return new VirtualDOMRect(0, 0, 0, 0);
		return new VirtualDOMRect(minX, minY, maxX - minX, maxY - minY);
	}

	getCTM(): VirtualDOMMatrix | null {
		const chain: VirtualDOMMatrix[] = [this._getLocalTransformMatrix()];
		let cur: VirtualElement | null = this.parentElement;
		while (cur instanceof VirtualSVGGraphicsElement) {
			chain.push(cur._getLocalTransformMatrix());
			if (cur instanceof VirtualSVGSVGElement) {
				chain.push(cur._getViewBoxTransformMatrix());
				break;
			}
			cur = cur.parentElement;
		}
		let mat = new VirtualDOMMatrix();
		for (let i = chain.length - 1; i >= 0; i--) {
			mat = mat.multiply(chain[i]);
		}
		return mat;
	}

	getScreenCTM(): VirtualDOMMatrix | null {
		const chain: VirtualDOMMatrix[] = [this._getLocalTransformMatrix()];
		if (this instanceof VirtualSVGSVGElement) {
			chain.push(this._getViewBoxTransformMatrix());
		}
		let cur: VirtualElement | null = this.parentElement;
		while (cur instanceof VirtualSVGGraphicsElement) {
			chain.push(cur._getLocalTransformMatrix());
			if (cur instanceof VirtualSVGSVGElement) {
				chain.push(cur._getViewBoxTransformMatrix());
			}
			cur = cur.parentElement;
		}
		let mat = new VirtualDOMMatrix();
		for (let i = chain.length - 1; i >= 0; i--) {
			mat = mat.multiply(chain[i]);
		}
		return mat;
	}
}

export class VirtualSVGGeometryElement extends VirtualSVGGraphicsElement {
	get [Symbol.toStringTag](): string {
		return 'SVGGeometryElement';
	}
	get pathLength(): VirtualSVGAnimatedNumber {
		const raw = this.getAttribute('pathLength');
		const num = raw !== null ? Number.parseFloat(raw) : 0;
		return new VirtualSVGAnimatedNumber(
			Number.isFinite(num) ? num : 0,
			(val) => {
				this.setAttribute('pathLength', String(val));
			},
		);
	}

	protected _getGeometrySubpaths(): Subpath[] {
		return [];
	}

	getTotalLength(): number {
		return subpathsTotalLength(this._getGeometrySubpaths());
	}

	getPointAtLength(distance: number): VirtualDOMPoint {
		return subpathsPointAtLength(
			this._getGeometrySubpaths(),
			Number(distance) || 0,
		);
	}

	isPointInFill(point: VirtualDOMPointInit | null = {}): boolean {
		const p = point ?? {};
		const px = Number(p.x ?? 0);
		const py = Number(p.y ?? 0);
		return pointInSubpathsFill(this._getGeometrySubpaths(), px, py);
	}

	isPointInStroke(point: VirtualDOMPointInit | null = {}): boolean {
		const p = point ?? {};
		const px = Number(p.x ?? 0);
		const py = Number(p.y ?? 0);
		return pointInSubpathsStroke(
			this._getGeometrySubpaths(),
			px,
			py,
			parseStrokeWidth(this),
		);
	}

	override getBBox(): VirtualDOMRect {
		return subpathsBBox(this._getGeometrySubpaths());
	}
}

function isSvgViewBoxSep(c: number): boolean {
	return (
		c === 32 ||
		c === 44 ||
		c === 9 ||
		c === 10 ||
		c === 13 ||
		c === 12 ||
		c === 11
	);
}

function parseSvgViewBox(raw: string): [number, number, number, number] | null {
	const len = raw.length;
	let i = 0;
	let x = 0;
	let y = 0;
	let w = 0;
	let h = 0;
	let count = 0;
	while (i < len) {
		while (i < len && isSvgViewBoxSep(raw.charCodeAt(i))) i++;
		if (i >= len) break;
		let e = i;
		let neg = false;
		const first = raw.charCodeAt(e);
		if (first === 43 || first === 45) {
			neg = first === 45;
			e++;
		}
		let c: number;
		let val = 0;
		let intDigits = 0;
		while (e < len && (c = raw.charCodeAt(e)) >= 48 && c <= 57) {
			val = val * 10 + (c - 48);
			intDigits++;
			e++;
		}
		let fracDigits = 0;
		let fracScale = 1;
		if (e < len && raw.charCodeAt(e) === 46) {
			e++;
			while (e < len && (c = raw.charCodeAt(e)) >= 48 && c <= 57) {
				val = val * 10 + (c - 48);
				fracScale *= 10;
				fracDigits++;
				e++;
			}
		}
		const totalDigits = intDigits + fracDigits;
		let num: number;
		if (
			totalDigits > 0 &&
			totalDigits <= 15 &&
			(e >= len || isSvgViewBoxSep(raw.charCodeAt(e)))
		) {
			const out = fracDigits > 0 ? val / fracScale : val;
			num = neg ? -out : out;
		} else {
			while (e < len && !isSvgViewBoxSep(raw.charCodeAt(e))) e++;
			num = Number(raw.slice(i, e));
			if (!Number.isFinite(num)) return null;
		}
		if (count === 0) x = num;
		else if (count === 1) y = num;
		else if (count === 2) w = num;
		else if (count === 3) h = num;
		count++;
		i = e;
	}
	return count >= 4 ? [x, y, w, h] : null;
}

export class VirtualSVGSVGElement extends VirtualSVGGraphicsElement {
	get [Symbol.toStringTag](): string {
		return 'SVGSVGElement';
	}
	private _currentScale?: number;
	private _currentTranslate?: VirtualDOMPoint;
	private _animationsPaused?: boolean;
	private _currentTime?: number;

	constructor(ownerDocument: VirtualDocument, nodeId: number, tagName = 'svg') {
		super(ownerDocument, nodeId, tagName);
	}

	get currentScale(): number {
		return this._currentScale ?? 1;
	}

	set currentScale(value: number) {
		const n = Number(value);
		if (Number.isFinite(n)) this._currentScale = n;
	}

	get currentTranslate(): VirtualDOMPoint {
		if (!this._currentTranslate) {
			this._currentTranslate = new VirtualDOMPoint(0, 0);
		}
		return this._currentTranslate;
	}

	get x(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'x', 0);
	}

	get y(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'y', 0);
	}

	get width(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'width', 300);
	}

	get height(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'height', 150);
	}

	get viewBox(): VirtualSVGAnimatedRect {
		const raw = this.getAttribute('viewBox');
		let x = 0;
		let y = 0;
		let w = 0;
		let h = 0;
		if (raw) {
			const parsed = parseSvgViewBox(raw);
			if (parsed) {
				[x, y, w, h] = parsed;
			}
		}
		return new VirtualSVGAnimatedRect(new VirtualDOMRect(x, y, w, h));
	}

	get preserveAspectRatio(): VirtualSVGAnimatedPreserveAspectRatio {
		return new VirtualSVGAnimatedPreserveAspectRatio();
	}

	_getViewBoxTransformMatrix(): VirtualDOMMatrix {
		const raw = this.getAttribute('viewBox');
		if (!raw) return new VirtualDOMMatrix();
		const parsed = parseSvgViewBox(raw);
		if (!parsed) {
			return new VirtualDOMMatrix();
		}
		const [vx, vy, vw, vh] = parsed;
		if (vw <= 0 || vh <= 0) return new VirtualDOMMatrix();
		const viewportW = this.width.baseVal.value;
		const viewportH = this.height.baseVal.value;
		const sx = viewportW / vw;
		const sy = viewportH / vh;
		const scale = Math.min(sx, sy);
		const tx = (viewportW - vw * scale) / 2 - vx * scale;
		const ty = (viewportH - vh * scale) / 2 - vy * scale;
		if (
			!Number.isFinite(scale) ||
			!Number.isFinite(tx) ||
			!Number.isFinite(ty)
		) {
			return new VirtualDOMMatrix();
		}
		return new VirtualDOMMatrix().translate(tx, ty).scale(scale, scale);
	}

	createSVGNumber(): VirtualSVGNumber {
		return new VirtualSVGNumber(0);
	}

	createSVGLength(): VirtualSVGLength {
		return new VirtualSVGLength(0);
	}

	createSVGAngle(): VirtualSVGAngle {
		return new VirtualSVGAngle();
	}

	createSVGPoint(): VirtualDOMPoint {
		return new VirtualDOMPoint(0, 0);
	}

	createSVGMatrix(): VirtualDOMMatrix {
		return new VirtualDOMMatrix();
	}

	createSVGRect(): VirtualDOMRect {
		return new VirtualDOMRect(0, 0, 0, 0);
	}

	createSVGTransform(): VirtualSVGTransform {
		return new VirtualSVGTransform();
	}

	createSVGTransformFromMatrix(
		matrix: VirtualDOMMatrixReadOnly,
	): VirtualSVGTransform {
		const t = new VirtualSVGTransform();
		t.setMatrix(matrix);
		return t;
	}

	pauseAnimations(): void {
		this._animationsPaused = true;
	}

	unpauseAnimations(): void {
		this._animationsPaused = false;
	}

	animationsPaused(): boolean {
		return Boolean(this._animationsPaused);
	}

	getCurrentTime(): number {
		return this._currentTime ?? 0;
	}

	setCurrentTime(seconds: number): void {
		const n = Number(seconds);
		this._currentTime = Number.isFinite(n) ? n : 0;
	}

	deselectAll(): void {
		// No-op in headless virtual DOM.
	}

	getElementById(elementId: string): VirtualElement | null {
		const walk = (el: VirtualElement): VirtualElement | null => {
			for (const child of el.childNodes) {
				if (child instanceof VirtualElement) {
					if (child.id === elementId) return child;
					const found = walk(child);
					if (found) return found;
				}
			}
			return null;
		};
		return walk(this);
	}

	checkIntersection(
		element: VirtualSVGGraphicsElement,
		rect: VirtualDOMRect,
	): boolean {
		const box = element.getBBox();
		return !(
			box.x + box.width < rect.x ||
			rect.x + rect.width < box.x ||
			box.y + box.height < rect.y ||
			rect.y + rect.height < box.y
		);
	}

	checkEnclosure(
		element: VirtualSVGGraphicsElement,
		rect: VirtualDOMRect,
	): boolean {
		const box = element.getBBox();
		return (
			box.x >= rect.x &&
			box.y >= rect.y &&
			box.x + box.width <= rect.x + rect.width &&
			box.y + box.height <= rect.y + rect.height
		);
	}

	getIntersectionList(
		rect: VirtualDOMRect,
		referenceElement: VirtualElement | null = null,
	): VirtualSVGGraphicsElement[] {
		const root: VirtualElement = referenceElement ?? this;
		const out: VirtualSVGGraphicsElement[] = [];
		const walk = (el: VirtualElement): void => {
			for (const child of el.childNodes) {
				if (child instanceof VirtualSVGGraphicsElement) {
					if (
						child instanceof VirtualSVGGeometryElement &&
						this.checkIntersection(child, rect)
					) {
						out.push(child);
					}
					walk(child);
				}
			}
		};
		walk(root);
		return out;
	}

	getEnclosureList(
		rect: VirtualDOMRect,
		referenceElement: VirtualElement | null = null,
	): VirtualSVGGraphicsElement[] {
		const root: VirtualElement = referenceElement ?? this;
		const out: VirtualSVGGraphicsElement[] = [];
		const walk = (el: VirtualElement): void => {
			for (const child of el.childNodes) {
				if (child instanceof VirtualSVGGraphicsElement) {
					if (
						child instanceof VirtualSVGGeometryElement &&
						this.checkEnclosure(child, rect)
					) {
						out.push(child);
					}
					walk(child);
				}
			}
		};
		walk(root);
		return out;
	}
}

export class VirtualSVGPathElement extends VirtualSVGGeometryElement {
	get [Symbol.toStringTag](): string {
		return 'SVGPathElement';
	}
	private _cachedD: string | null = null;
	private _cachedSubpaths: Subpath[] = [];

	constructor(
		ownerDocument: VirtualDocument,
		nodeId: number,
		tagName = 'path',
	) {
		super(ownerDocument, nodeId, tagName);
	}

	protected override _getGeometrySubpaths(): Subpath[] {
		const d = this.getAttribute('d');
		if (!d) {
			this._cachedD = null;
			this._cachedSubpaths = [];
			return [];
		}
		if (d === this._cachedD) return this._cachedSubpaths;
		const parsed = parseSvgPathData(d);
		this._cachedD = d;
		this._cachedSubpaths = parsed;
		return parsed;
	}
}

export class VirtualSVGCircleElement extends VirtualSVGGeometryElement {
	get [Symbol.toStringTag](): string {
		return 'SVGCircleElement';
	}
	constructor(
		ownerDocument: VirtualDocument,
		nodeId: number,
		tagName = 'circle',
	) {
		super(ownerDocument, nodeId, tagName);
	}

	get cx(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'cx', 0);
	}

	get cy(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'cy', 0);
	}

	get r(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'r', 0);
	}

	override getTotalLength(): number {
		const radius = this.r.baseVal.value;
		return radius > 0 ? 2 * Math.PI * radius : 0;
	}

	override getPointAtLength(distance: number): VirtualDOMPoint {
		const cx = this.cx.baseVal.value;
		const cy = this.cy.baseVal.value;
		const r = this.r.baseVal.value;
		if (r <= 0) return new VirtualDOMPoint(cx, cy);
		const total = 2 * Math.PI * r;
		const clamped = Math.max(0, Math.min(total, Number(distance) || 0));
		const angle = (clamped / total) * 2 * Math.PI;
		return new VirtualDOMPoint(
			cx + r * Math.cos(angle),
			cy + r * Math.sin(angle),
		);
	}

	override isPointInFill(point: VirtualDOMPointInit | null = {}): boolean {
		const p = point ?? {};
		const r = this.r.baseVal.value;
		if (r <= 0) return false;
		const dx = Number(p.x ?? 0) - this.cx.baseVal.value;
		const dy = Number(p.y ?? 0) - this.cy.baseVal.value;
		return dx * dx + dy * dy <= r * r;
	}

	override isPointInStroke(point: VirtualDOMPointInit | null = {}): boolean {
		const p = point ?? {};
		const r = this.r.baseVal.value;
		if (r <= 0) return false;
		const dx = Number(p.x ?? 0) - this.cx.baseVal.value;
		const dy = Number(p.y ?? 0) - this.cy.baseVal.value;
		const dist = Math.sqrt(dx * dx + dy * dy);
		return Math.abs(dist - r) <= parseStrokeWidth(this) / 2 + 1e-9;
	}

	override getBBox(): VirtualDOMRect {
		const cx = this.cx.baseVal.value;
		const cy = this.cy.baseVal.value;
		const r = Math.max(0, this.r.baseVal.value);
		return new VirtualDOMRect(cx - r, cy - r, r * 2, r * 2);
	}
}

export class VirtualSVGRectElement extends VirtualSVGGeometryElement {
	get [Symbol.toStringTag](): string {
		return 'SVGRectElement';
	}
	constructor(
		ownerDocument: VirtualDocument,
		nodeId: number,
		tagName = 'rect',
	) {
		super(ownerDocument, nodeId, tagName);
	}

	get x(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'x', 0);
	}

	get y(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'y', 0);
	}

	get width(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'width', 0);
	}

	get height(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'height', 0);
	}

	get rx(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'rx', 0);
	}

	get ry(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'ry', 0);
	}

	private _resolvedRadii(w: number, h: number): [number, number] {
		const hasRx = this.hasAttribute('rx');
		const hasRy = this.hasAttribute('ry');
		let rx = hasRx ? Math.max(0, this.rx.baseVal.value) : 0;
		let ry = hasRy ? Math.max(0, this.ry.baseVal.value) : 0;
		if (hasRx && !hasRy) ry = rx;
		if (hasRy && !hasRx) rx = ry;
		return [Math.min(rx, w / 2), Math.min(ry, h / 2)];
	}

	protected override _getGeometrySubpaths(): Subpath[] {
		const x = this.x.baseVal.value;
		const y = this.y.baseVal.value;
		const w = this.width.baseVal.value;
		const h = this.height.baseVal.value;
		if (w <= 0 || h <= 0) return [];
		const [rx, ry] = this._resolvedRadii(w, h);
		if (rx === 0 && ry === 0) {
			return [
				{
					points: [
						[x, y],
						[x + w, y],
						[x + w, y + h],
						[x, y + h],
						[x, y],
					],
					closed: true,
				},
			];
		}
		const d =
			`M ${x + rx} ${y} ` +
			`H ${x + w - rx} ` +
			`A ${rx} ${ry} 0 0 1 ${x + w} ${y + ry} ` +
			`V ${y + h - ry} ` +
			`A ${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h} ` +
			`H ${x + rx} ` +
			`A ${rx} ${ry} 0 0 1 ${x} ${y + h - ry} ` +
			`V ${y + ry} ` +
			`A ${rx} ${ry} 0 0 1 ${x + rx} ${y} Z`;
		return parseSvgPathData(d);
	}

	override getBBox(): VirtualDOMRect {
		const x = this.x.baseVal.value;
		const y = this.y.baseVal.value;
		const w = Math.max(0, this.width.baseVal.value);
		const h = Math.max(0, this.height.baseVal.value);
		return new VirtualDOMRect(x, y, w, h);
	}
}

export class VirtualSVGLineElement extends VirtualSVGGeometryElement {
	get [Symbol.toStringTag](): string {
		return 'SVGLineElement';
	}
	constructor(
		ownerDocument: VirtualDocument,
		nodeId: number,
		tagName = 'line',
	) {
		super(ownerDocument, nodeId, tagName);
	}

	get x1(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'x1', 0);
	}

	get y1(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'y1', 0);
	}

	get x2(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'x2', 0);
	}

	get y2(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'y2', 0);
	}

	protected override _getGeometrySubpaths(): Subpath[] {
		return [
			{
				points: [
					[this.x1.baseVal.value, this.y1.baseVal.value],
					[this.x2.baseVal.value, this.y2.baseVal.value],
				],
				closed: false,
			},
		];
	}

	override isPointInFill(_point: VirtualDOMPointInit = {}): boolean {
		return false;
	}
}

export class VirtualSVGPolygonElement extends VirtualSVGGeometryElement {
	get [Symbol.toStringTag](): string {
		return 'SVGPolygonElement';
	}
	constructor(
		ownerDocument: VirtualDocument,
		nodeId: number,
		tagName = 'polygon',
	) {
		super(ownerDocument, nodeId, tagName);
	}

	private _parsePoints(): VirtualDOMPoint[] {
		const raw = this.getAttribute('points');
		if (!raw) return [];
		const nums = readSvgNumbers(raw, 0, raw.length);
		const pts: VirtualDOMPoint[] = [];
		for (let i = 0; i + 1 < nums.length; i += 2) {
			pts.push(new VirtualDOMPoint(nums[i], nums[i + 1]));
		}
		return pts;
	}

	get points(): VirtualSVGPointList {
		const list = new VirtualSVGPointList(this._parsePoints(), () => {
			this.setAttribute('points', list.toAttributeString());
		});
		return list;
	}

	get animatedPoints(): VirtualSVGPointList {
		return this.points;
	}

	protected override _getGeometrySubpaths(): Subpath[] {
		const pts = this._parsePoints();
		const len = pts.length;
		if (len === 0) return [];
		const coords = new Array<[number, number]>(len >= 2 ? len + 1 : len);
		for (let i = 0; i < len; i++) {
			const p = pts[i];
			coords[i] = [p.x, p.y];
		}
		if (len >= 2) {
			coords[len] = [pts[0].x, pts[0].y];
		}
		return [{ points: coords, closed: true }];
	}
}

export class VirtualSVGGElement extends VirtualSVGGraphicsElement {
	get [Symbol.toStringTag](): string {
		return 'SVGGElement';
	}
	constructor(ownerDocument: VirtualDocument, nodeId: number, tagName = 'g') {
		super(ownerDocument, nodeId, tagName);
	}
}

export class VirtualSVGDefsElement extends VirtualSVGGraphicsElement {
	get [Symbol.toStringTag](): string {
		return 'SVGDefsElement';
	}
	constructor(
		ownerDocument: VirtualDocument,
		nodeId: number,
		tagName = 'defs',
	) {
		super(ownerDocument, nodeId, tagName);
	}
}

export class VirtualSVGUseElement extends VirtualSVGGraphicsElement {
	get [Symbol.toStringTag](): string {
		return 'SVGUseElement';
	}
	constructor(ownerDocument: VirtualDocument, nodeId: number, tagName = 'use') {
		super(ownerDocument, nodeId, tagName);
	}

	get x(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'x', 0);
	}

	get y(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'y', 0);
	}

	get width(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'width', 0);
	}

	get height(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'height', 0);
	}

	get href(): VirtualSVGAnimatedString {
		const raw =
			this.getAttribute('href') ?? this.getAttribute('xlink:href') ?? '';
		return new VirtualSVGAnimatedString(raw, (val) => {
			this.setAttribute('href', val);
		});
	}

	override getBBox(): VirtualDOMRect {
		const ox = this.x.baseVal.value;
		const oy = this.y.baseVal.value;
		const ref = this.href.baseVal;
		if (
			ref.startsWith('#') &&
			this.ownerSVGElement instanceof VirtualSVGSVGElement
		) {
			const target = this.ownerSVGElement.getElementById(ref.slice(1));
			if (target instanceof VirtualSVGGraphicsElement) {
				const tbox = target.getBBox();
				return new VirtualDOMRect(
					tbox.x + ox,
					tbox.y + oy,
					tbox.width,
					tbox.height,
				);
			}
		}
		return new VirtualDOMRect(
			ox,
			oy,
			Math.max(0, this.width.baseVal.value),
			Math.max(0, this.height.baseVal.value),
		);
	}
}

export class VirtualSVGTextElement extends VirtualSVGGraphicsElement {
	get [Symbol.toStringTag](): string {
		return 'SVGTextElement';
	}
	static readonly LENGTHADJUST_UNKNOWN = 0;
	static readonly LENGTHADJUST_SPACING = 1;
	static readonly LENGTHADJUST_SPACINGANDGLYPHS = 2;

	constructor(
		ownerDocument: VirtualDocument,
		nodeId: number,
		tagName = 'text',
	) {
		super(ownerDocument, nodeId, tagName);
	}

	private _fontSizePx(): number {
		const raw = this.getAttribute('font-size');
		if (!raw) return 16;
		const n = Number.parseFloat(raw);
		return Number.isFinite(n) && n > 0 ? n : 16;
	}

	private _charAdvance(): number {
		return this._fontSizePx() * 0.6;
	}

	get x(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'x', 0);
	}

	get y(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'y', 0);
	}

	get dx(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'dx', 0);
	}

	get dy(): VirtualSVGAnimatedLength {
		return parseLengthAttr(this, 'dy', 0);
	}

	get rotate(): VirtualSVGAnimatedNumber {
		const raw = this.getAttribute('rotate');
		const n = raw !== null ? Number.parseFloat(raw) : 0;
		return new VirtualSVGAnimatedNumber(Number.isFinite(n) ? n : 0, (v) => {
			this.setAttribute('rotate', String(v));
		});
	}

	get textLength(): VirtualSVGAnimatedLength {
		const raw = this.getAttribute('textLength');
		if (raw !== null) return parseLengthAttr(this, 'textLength', 0);
		return new VirtualSVGAnimatedLength(this.getComputedTextLength());
	}

	get lengthAdjust(): number {
		const raw = this.getAttribute('lengthAdjust');
		if (raw === 'spacingAndGlyphs') {
			return VirtualSVGTextElement.LENGTHADJUST_SPACINGANDGLYPHS;
		}
		return VirtualSVGTextElement.LENGTHADJUST_SPACING;
	}

	getNumberOfChars(): number {
		return (this.textContent ?? '').length;
	}

	getComputedTextLength(): number {
		return this.getNumberOfChars() * this._charAdvance();
	}

	getSubStringLength(charnum: number, nchars: number): number {
		const total = this.getNumberOfChars();
		const rawStart = Number(charnum);
		const rawCount = Number(nchars);
		const start = Number.isFinite(rawStart) ? Math.trunc(rawStart) : NaN;
		const countReq = Number.isFinite(rawCount) ? Math.trunc(rawCount) : NaN;
		if (
			!Number.isFinite(start) ||
			!Number.isFinite(countReq) ||
			start < 0 ||
			start > total ||
			countReq < 0
		) {
			throw new VirtualDOMException(
				'Invalid character index',
				'IndexSizeError',
			);
		}
		const count = Math.min(countReq, total - start);
		return count * this._charAdvance();
	}

	getStartPositionOfChar(charnum: number): VirtualDOMPoint {
		const total = this.getNumberOfChars();
		const raw = Number(charnum);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
		if (!Number.isFinite(idx) || idx < 0 || idx >= total) {
			throw new VirtualDOMException(
				'Invalid character index',
				'IndexSizeError',
			);
		}
		return new VirtualDOMPoint(
			this.x.baseVal.value + this.dx.baseVal.value + idx * this._charAdvance(),
			this.y.baseVal.value + this.dy.baseVal.value,
		);
	}

	getEndPositionOfChar(charnum: number): VirtualDOMPoint {
		const start = this.getStartPositionOfChar(charnum);
		return new VirtualDOMPoint(start.x + this._charAdvance(), start.y);
	}

	getExtentOfChar(charnum: number): VirtualDOMRect {
		const start = this.getStartPositionOfChar(charnum);
		const fs = this._fontSizePx();
		return new VirtualDOMRect(
			start.x,
			start.y - fs * 0.8,
			this._charAdvance(),
			fs,
		);
	}

	getRotationOfChar(charnum: number): number {
		const total = this.getNumberOfChars();
		const raw = Number(charnum);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
		if (!Number.isFinite(idx) || idx < 0 || idx >= total) {
			throw new VirtualDOMException(
				'Invalid character index',
				'IndexSizeError',
			);
		}
		return this.rotate.baseVal;
	}

	getCharNumAtPosition(point: VirtualDOMPointInit | null = {}): number {
		const p = point ?? {};
		const px = Number(p.x ?? 0);
		const py = Number(p.y ?? 0);
		const total = this.getNumberOfChars();
		for (let i = 0; i < total; i++) {
			const ext = this.getExtentOfChar(i);
			if (
				px >= ext.x &&
				px <= ext.x + ext.width &&
				py >= ext.y &&
				py <= ext.y + ext.height
			) {
				return i;
			}
		}
		return -1;
	}

	override getBBox(): VirtualDOMRect {
		const fs = this._fontSizePx();
		const width = this.getComputedTextLength();
		const x = this.x.baseVal.value + this.dx.baseVal.value;
		const y = this.y.baseVal.value + this.dy.baseVal.value - fs * 0.8;
		return new VirtualDOMRect(x, y, width, fs);
	}
}

export function createSvgElementForTag(
	doc: VirtualDocument,
	tagName: string,
	nodeId: number,
): VirtualSVGElement {
	switch (tagName) {
		case 'svg':
			return new VirtualSVGSVGElement(doc, nodeId, tagName);
		case 'path':
			return new VirtualSVGPathElement(doc, nodeId, tagName);
		case 'circle':
			return new VirtualSVGCircleElement(doc, nodeId, tagName);
		case 'rect':
			return new VirtualSVGRectElement(doc, nodeId, tagName);
		case 'line':
			return new VirtualSVGLineElement(doc, nodeId, tagName);
		case 'polygon':
			return new VirtualSVGPolygonElement(doc, nodeId, tagName);
		case 'g':
			return new VirtualSVGGElement(doc, nodeId, tagName);
		case 'defs':
			return new VirtualSVGDefsElement(doc, nodeId, tagName);
		case 'use':
			return new VirtualSVGUseElement(doc, nodeId, tagName);
		case 'text':
			return new VirtualSVGTextElement(doc, nodeId, tagName);
		default:
			break;
	}
	const lower = tagName.toLowerCase();
	switch (lower) {
		case 'svg':
			return new VirtualSVGSVGElement(doc, nodeId, lower);
		case 'path':
			return new VirtualSVGPathElement(doc, nodeId, lower);
		case 'circle':
			return new VirtualSVGCircleElement(doc, nodeId, lower);
		case 'rect':
			return new VirtualSVGRectElement(doc, nodeId, lower);
		case 'line':
			return new VirtualSVGLineElement(doc, nodeId, lower);
		case 'polygon':
			return new VirtualSVGPolygonElement(doc, nodeId, lower);
		case 'g':
			return new VirtualSVGGElement(doc, nodeId, lower);
		case 'defs':
			return new VirtualSVGDefsElement(doc, nodeId, lower);
		case 'use':
			return new VirtualSVGUseElement(doc, nodeId, lower);
		case 'text':
			return new VirtualSVGTextElement(doc, nodeId, lower);
		default:
			return new VirtualSVGElement(doc, nodeId, lower);
	}
}
