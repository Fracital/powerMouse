#ifndef RW_GL_H
#define RW_GL_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Command stream header: 4-byte magic ("RWGL" LE), 2-byte version, 2-byte reserved. */
#define RW_GL_CMD_MAGIC   0x5257474Cu
#define RW_GL_CMD_VERSION 1u
#define RW_GL_CMD_HDR_LEN 8u

/* Context creation flags. */
#define RW_GL_FLAG_ALPHA                   (1u << 0)
#define RW_GL_FLAG_DEPTH                   (1u << 1)
#define RW_GL_FLAG_STENCIL                 (1u << 2)
#define RW_GL_FLAG_ANTIALIAS               (1u << 3)
#define RW_GL_FLAG_PREMULTIPLIED_ALPHA     (1u << 4)
#define RW_GL_FLAG_PRESERVE_DRAWING_BUFFER (1u << 5)

/* Binary command stream opcodes (1-byte opcode + little-endian payload). */
typedef enum rw_gl_cmd_op {
	/* State */
	RW_GL_OP_VIEWPORT                = 0x01,
	RW_GL_OP_SCISSOR                 = 0x02,
	RW_GL_OP_CLEAR_COLOR             = 0x03,
	RW_GL_OP_CLEAR_DEPTH             = 0x04,
	RW_GL_OP_CLEAR_STENCIL           = 0x05,
	RW_GL_OP_CLEAR                   = 0x06,
	RW_GL_OP_ENABLE                  = 0x07,
	RW_GL_OP_DISABLE                 = 0x08,
	RW_GL_OP_COLOR_MASK              = 0x09,
	RW_GL_OP_DEPTH_MASK              = 0x0A,
	RW_GL_OP_DEPTH_FUNC              = 0x0B,
	RW_GL_OP_DEPTH_RANGE             = 0x0C,
	RW_GL_OP_CULL_FACE               = 0x0D,
	RW_GL_OP_FRONT_FACE              = 0x0E,
	RW_GL_OP_BLEND_FUNC              = 0x0F,
	RW_GL_OP_BLEND_FUNC_SEPARATE     = 0x10,
	RW_GL_OP_BLEND_EQUATION          = 0x11,
	RW_GL_OP_BLEND_EQUATION_SEPARATE = 0x12,
	RW_GL_OP_BLEND_COLOR             = 0x13,
	RW_GL_OP_STENCIL_FUNC            = 0x14,
	RW_GL_OP_STENCIL_FUNC_SEPARATE   = 0x15,
	RW_GL_OP_STENCIL_OP              = 0x16,
	RW_GL_OP_STENCIL_OP_SEPARATE     = 0x17,
	RW_GL_OP_STENCIL_MASK            = 0x18,
	RW_GL_OP_STENCIL_MASK_SEPARATE   = 0x19,
	RW_GL_OP_PIXEL_STOREI            = 0x1A,
	RW_GL_OP_LINE_WIDTH              = 0x1B,
	RW_GL_OP_POLYGON_OFFSET          = 0x1C,
	RW_GL_OP_FLUSH                   = 0x1D,
	RW_GL_OP_FINISH                  = 0x1E,

	/* Buffers */
	RW_GL_OP_CREATE_BUFFER           = 0x20,
	RW_GL_OP_DELETE_BUFFER           = 0x21,
	RW_GL_OP_BIND_BUFFER             = 0x22,
	RW_GL_OP_BUFFER_DATA             = 0x23,
	RW_GL_OP_BUFFER_SUB_DATA         = 0x24,
	RW_GL_OP_BIND_BUFFER_BASE        = 0x25,
	RW_GL_OP_BIND_BUFFER_RANGE       = 0x26,

	/* Shaders & Programs */
	RW_GL_OP_CREATE_SHADER           = 0x30,
	RW_GL_OP_DELETE_SHADER           = 0x31,
	RW_GL_OP_SHADER_SOURCE           = 0x32,
	RW_GL_OP_COMPILE_SHADER          = 0x33,
	RW_GL_OP_CREATE_PROGRAM          = 0x34,
	RW_GL_OP_DELETE_PROGRAM          = 0x35,
	RW_GL_OP_ATTACH_SHADER           = 0x36,
	RW_GL_OP_DETACH_SHADER           = 0x37,
	RW_GL_OP_LINK_PROGRAM            = 0x38,
	RW_GL_OP_USE_PROGRAM             = 0x39,
	RW_GL_OP_BIND_ATTRIB_LOCATION    = 0x3A,
	RW_GL_OP_UNIFORM_BLOCK_BINDING   = 0x3B,

	/* Uniforms */
	RW_GL_OP_UNIFORM_1I              = 0x40,
	RW_GL_OP_UNIFORM_2I              = 0x41,
	RW_GL_OP_UNIFORM_3I              = 0x42,
	RW_GL_OP_UNIFORM_4I              = 0x43,
	RW_GL_OP_UNIFORM_1F              = 0x44,
	RW_GL_OP_UNIFORM_2F              = 0x45,
	RW_GL_OP_UNIFORM_3F              = 0x46,
	RW_GL_OP_UNIFORM_4F              = 0x47,
	RW_GL_OP_UNIFORM_FV              = 0x48,
	RW_GL_OP_UNIFORM_IV              = 0x49,
	RW_GL_OP_UNIFORM_MATRIX_FV       = 0x4A,
	RW_GL_OP_UNIFORM_1UI             = 0x4B,
	RW_GL_OP_UNIFORM_2UI             = 0x4C,
	RW_GL_OP_UNIFORM_3UI             = 0x4D,
	RW_GL_OP_UNIFORM_4UI             = 0x4E,
	RW_GL_OP_UNIFORM_UIV             = 0x4F,

	/* Vertex Arrays & Attributes */
	RW_GL_OP_CREATE_VAO              = 0x50,
	RW_GL_OP_DELETE_VAO              = 0x51,
	RW_GL_OP_BIND_VAO                = 0x52,
	RW_GL_OP_ENABLE_VERTEX_ATTRIB    = 0x53,
	RW_GL_OP_DISABLE_VERTEX_ATTRIB   = 0x54,
	RW_GL_OP_VERTEX_ATTRIB_POINTER   = 0x55,
	RW_GL_OP_VERTEX_ATTRIB_IPOINTER  = 0x56,
	RW_GL_OP_VERTEX_ATTRIB_DIVISOR   = 0x57,
	RW_GL_OP_VERTEX_ATTRIB_4F        = 0x58,

	/* Textures & Samplers */
	RW_GL_OP_CREATE_TEXTURE          = 0x60,
	RW_GL_OP_DELETE_TEXTURE          = 0x61,
	RW_GL_OP_ACTIVE_TEXTURE          = 0x62,
	RW_GL_OP_BIND_TEXTURE            = 0x63,
	RW_GL_OP_TEX_IMAGE_2D            = 0x64,
	RW_GL_OP_TEX_SUB_IMAGE_2D        = 0x65,
	RW_GL_OP_TEX_PARAMETERI          = 0x66,
	RW_GL_OP_TEX_PARAMETERF          = 0x67,
	RW_GL_OP_GENERATE_MIPMAP         = 0x68,
	RW_GL_OP_TEX_STORAGE_2D          = 0x69,
	RW_GL_OP_CREATE_SAMPLER          = 0x6A,
	RW_GL_OP_DELETE_SAMPLER          = 0x6B,
	RW_GL_OP_BIND_SAMPLER            = 0x6C,
	RW_GL_OP_SAMPLER_PARAMETERI      = 0x6D,
	RW_GL_OP_SAMPLER_PARAMETERF      = 0x6E,

	/* Framebuffers & Renderbuffers */
	RW_GL_OP_CREATE_FRAMEBUFFER      = 0x70,
	RW_GL_OP_DELETE_FRAMEBUFFER      = 0x71,
	RW_GL_OP_BIND_FRAMEBUFFER        = 0x72,
	RW_GL_OP_FRAMEBUFFER_TEXTURE_2D  = 0x73,
	RW_GL_OP_CREATE_RENDERBUFFER     = 0x74,
	RW_GL_OP_DELETE_RENDERBUFFER     = 0x75,
	RW_GL_OP_BIND_RENDERBUFFER       = 0x76,
	RW_GL_OP_RENDERBUFFER_STORAGE    = 0x77,
	RW_GL_OP_FRAMEBUFFER_RENDERBUFFER = 0x78,
	RW_GL_OP_DRAW_BUFFERS            = 0x79,
	RW_GL_OP_BLIT_FRAMEBUFFER        = 0x7A,
	RW_GL_OP_READ_BUFFER             = 0x7B,
	RW_GL_OP_RENDERBUFFER_STORAGE_MULTISAMPLE = 0x7C,
	RW_GL_OP_FRAMEBUFFER_TEXTURE_LAYER = 0x7D,

	/* Draw calls & WebGL2 buffer clears */
	RW_GL_OP_DRAW_ARRAYS             = 0x80,
	RW_GL_OP_DRAW_ELEMENTS           = 0x81,
	RW_GL_OP_DRAW_ARRAYS_INSTANCED   = 0x82,
	RW_GL_OP_DRAW_ELEMENTS_INSTANCED = 0x83,
	RW_GL_OP_DRAW_RANGE_ELEMENTS     = 0x84,
	RW_GL_OP_CLEAR_BUFFER_FV         = 0x85,
	RW_GL_OP_CLEAR_BUFFER_IV         = 0x86,
	RW_GL_OP_CLEAR_BUFFER_UIV        = 0x87,
	RW_GL_OP_CLEAR_BUFFER_FI         = 0x88,
} rw_gl_cmd_op;

/* Synchronous query opcodes for rw_gl_query(). */
typedef enum rw_gl_query_op {
	RW_GL_Q_GET_PARAMETER            = 1,
	RW_GL_Q_GET_ERROR                = 2,
	RW_GL_Q_GET_SHADER_PARAMETER     = 3,
	RW_GL_Q_GET_SHADER_INFO_LOG      = 4,
	RW_GL_Q_GET_PROGRAM_PARAMETER    = 5,
	RW_GL_Q_GET_PROGRAM_INFO_LOG     = 6,
	RW_GL_Q_GET_ATTRIB_LOCATION      = 7,
	RW_GL_Q_GET_UNIFORM_LOCATION     = 8,
	RW_GL_Q_CHECK_FRAMEBUFFER_STATUS = 9,
	RW_GL_Q_GET_SUPPORTED_EXTENSIONS = 10,
	RW_GL_Q_READ_PIXELS              = 11,
	RW_GL_Q_GET_ACTIVE_ATTRIB        = 12,
	RW_GL_Q_GET_ACTIVE_UNIFORM       = 13,
	RW_GL_Q_GET_UNIFORM_BLOCK_INDEX  = 14,
	RW_GL_Q_GET_BUFFER_PARAMETER     = 15,
	RW_GL_Q_GET_RENDERER_INFO        = 16,
} rw_gl_query_op;

typedef struct rw_gl_mgr rw_gl_mgr;

/* Create/destroy a GL manager (one per worker session; EGL initializes lazily). */
rw_gl_mgr *rw_gl_mgr_create(void);
void rw_gl_mgr_destroy(rw_gl_mgr *mgr);

/* Create a WebGL (version=1) or WebGL2 (version=2) context with an offscreen FBO.
 * Returns a positive ctx_id on success, or -1 on failure. */
int32_t rw_gl_create_ctx(rw_gl_mgr *mgr, int version, int width, int height, uint32_t flags);

/* Resize a context's offscreen color texture and depth/stencil renderbuffer. */
int rw_gl_resize(rw_gl_mgr *mgr, int32_t ctx_id, int width, int height);

/* Destroy a context and all GL resources owned by it. */
void rw_gl_destroy_ctx(rw_gl_mgr *mgr, int32_t ctx_id);

/* Execute a batched binary command stream against ctx_id. Returns 0 on success. */
int rw_gl_exec_batch(rw_gl_mgr *mgr, int32_t ctx_id, const uint8_t *cmd_buf, size_t len);

/* Execute a synchronous query. Args is a UTF-8 JSON object/array string.
 * On success, *out_json is malloc'd (caller frees) and *out_len is its byte length. */
int rw_gl_query(rw_gl_mgr *mgr,
                int32_t ctx_id,
                uint32_t query_op,
                const uint8_t *args,
                size_t args_len,
                char **out_json,
                size_t *out_len);

/* Read back the context's offscreen FBO, Y-flip to top-left DOM origin, and
 * upload RGBA pixels straight to rw_render_set_canvas_pixels(). */
int rw_gl_present_to_render(rw_gl_mgr *mgr, int32_t ctx_id, void *render_ctx, uint64_t node_id);

/* Read back the context's offscreen FBO as top-left RGBA bytes.
 * Caller must free(*out_rgba). */
int rw_gl_readback(rw_gl_mgr *mgr,
                   int32_t ctx_id,
                   uint8_t **out_rgba,
                   int *out_w,
                   int *out_h);

#ifdef __cplusplus
}
#endif

#endif /* RW_GL_H */
