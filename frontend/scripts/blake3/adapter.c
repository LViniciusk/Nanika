// Upstream BLAKE3 1.8.2, unkeyed 256-bit mode. Emscripten maps SSE4.1 to Wasm SIMD128.
// Set the tree width to match the four parallel lanes in blake3_sse41.c.
#include "blake3_impl.h"
#undef MAX_SIMD_DEGREE
#define MAX_SIMD_DEGREE 4
#include "blake3_sse41.c"
#define blake3_compress_in_place blake3_compress_in_place_sse41
#define blake3_compress_xof blake3_compress_xof_sse41
#define blake3_hash_many blake3_hash_many_sse41
#define blake3_simd_degree() 4
void blake3_xof_many(const uint32_t cv[8], const uint8_t block[64], uint8_t len, uint64_t counter, uint8_t flags, uint8_t out[64], size_t n) {
  for (size_t i = 0; i < n; i++)
    blake3_compress_xof_sse41(cv, block, len, counter + i, flags, out + i * 64);
}
#include "blake3.c"
#define EXPORT(name) __attribute__((export_name(#name)))
static uint8_t bytes[2 << 20];
static blake3_hasher state;
EXPORT(input) uint8_t *input(void) { return bytes; }
EXPORT(reset) void reset(void) { blake3_hasher_init(&state); }
// Each job starts on a 2 MiB boundary. Only the last job can be short.
// Preserve the two child CVs so finalize can set ROOT on the actual root.
EXPORT(subtree) void subtree(uint32_t index, uint32_t len) {
  if (!len || len > sizeof(bytes)) __builtin_trap();
  uint64_t chunk = (uint64_t)index * (sizeof(bytes) / BLAKE3_CHUNK_LEN);
  uint8_t pair[64] = {0};
  if (len > BLAKE3_CHUNK_LEN) {
    compress_subtree_to_parent_node(bytes, len, IV, chunk, 0, pair, false);
  } else {
    blake3_chunk_state leaf;
    chunk_state_init(&leaf, IV, 0);
    leaf.chunk_counter = chunk;
    chunk_state_update(&leaf, bytes, len);
    output_t output = chunk_state_output(&leaf);
    output_chaining_value(&output, pair);
  }
  memcpy(bytes, pair, sizeof(pair));
}
// Replay the upstream hasher push order, including an uneven last subtree.
// The browser supplies only inputs longer than a BLAKE3 chunk (1 KiB).
EXPORT(append) void append(uint32_t len) {
  if (!len || len > sizeof(bytes)) __builtin_trap();
  uint64_t chunk = state.chunk.chunk_counter;
  hasher_push_cv(&state, bytes, chunk);
  if (len > BLAKE3_CHUNK_LEN) {
    hasher_push_cv(&state, bytes+32, chunk + left_subtree_len(len) / BLAKE3_CHUNK_LEN);
  }
  state.chunk.chunk_counter += sizeof(bytes) / BLAKE3_CHUNK_LEN;
}
EXPORT(finish) void finish(void) {
  if (state.cv_stack_len < 2) __builtin_trap();
  blake3_hasher_finalize(&state,bytes,32);
}
