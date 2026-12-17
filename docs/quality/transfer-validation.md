# Transfer validation on ARM64

## Scope

The baseline is the local integration tree at `19ba175` on 2026-12-17, including the pending changes to Google upload pipelining and progress. Both versions ran on the same Linux ARM64 host with Node 22, Vitest and jsdom. These measurements isolate client work. They exclude network latency, UI rendering, disk throughput, authentication, and server processing.

From `frontend/`, run `npm ci` and `npm run bench:transfer`. This prints the individual samples and medians for the current implementation. For the HTTP scenario run `npm run test:unit -- file-transfer-google-recovery.spec.ts`. Run these separately from load tests. Timings are observations, not hard CI thresholds.

## Measurements

Each time below is the median of three samples, in milliseconds. The queue was empty at the start of each sample. The hashing and encryption probes discarded one warm-up pass. The input was a 64 MiB zero-filled Node Blob. Encryption used an empty envelope and metadata and produced the final 4,194,620 bytes of the NANI stream, beginning at encrypted offset 60 MiB. The old implementation generated the whole stream and sliced it. The new implementation starts at the first intersecting authenticated chunk. Both hash the entire input to check its identity before resuming.

| Operation | Baseline (ms) | Updated (ms) |
| --- | ---: | ---: |
| Queue 500 pending uploads | 5 | 5 |
| Queue 1,000 | 234 | 19 |
| Queue 2,000 | 1,192 | 24 |
| Queue 5,000 | 8,145 | 53 |
| Full digest, BLAKE2b-256 WASM → BLAKE3-256 WASM | 178 | 210 |
| Encrypt remaining suffix | 497 | 61 |
| Digest and encryption together | 677 | 272 |

The combined times are medians of paired samples. The original pairs were (183, 497), (178, 499), (178, 488). Updated pairs were (210, 62), (215, 61), (210, 61). The queue previously repeated work on the entire history after passing the pruning threshold. It now prunes once per batch. In a separate run with the checked-in harness during backend validation, 5,000 insertions took 60 ms and digest plus encryption took 287 ms.

The BLAKE3 implementation in WebAssembly was 18% slower on this input than the previous libsodium BLAKE2b implementation. The earlier JavaScript BLAKE3 implementation took 2,315 ms in a separate probe. Do not infer a speedup for fresh uploads from the faster resume. Finish or restart pending BLAKE2b uploads at the cutover. See the [file format and compatibility notes](../architecture/my-drive-format.md).

## Google Drive simulation

The transport mock acknowledged 32 MiB of a 34,603,257-byte encrypted object, then returned HTTP 429 for the final request. The totals are sums of PUT body sizes submitted to the mock.

| Metric | Baseline | Updated |
| --- | ---: | ---: |
| PUTs containing data | 4 | 3 |
| Submitted bytes | 69,206,514 | 35,652,082 |
| Resent bytes from the acknowledged prefix | 33,554,432 | 0 |

The client reports confirmed progress per frame. The frame budget per tab is 128 MiB by default, 48 MiB with reported device memory up to 4 GiB, 8 MiB up to 2 GiB and 4 MiB for reported 2G/3G connections. Previously three simultaneous folder transfers could each hold an active and a speculative 32 MiB frame, totaling 192 MiB. These limits describe frame payloads. Actual browser memory, video playback, Google network throughput and latency were not measured.

## Verification scope

- Frontend suite passed 1,552 tests across 87 files. The 107 tests for the Drive page ran again after the final change to deduplicate paginated recovery entries.
- Backend suite passed 313 cases with 15,247 assertions. The test database was isolated PostgreSQL 15. The release Compose file specifies PostgreSQL 19.
- All 75 Python checks passed. Deployment script tests simulated Docker and HTTP for both profiles. Compose configuration was also resolved independently for each profile.
- A disposable two-project Compose rehearsal restored a named volume and database. A wrong deployment secret was rejected before restore. The restored NANI fixture matched the original bytes, and PyNaCl verified and decrypted its metadata and content under the test key. This fixture did not require a real user account.
- No production deployments, remote image pushes or live Google Drive transfers were performed.

## Parallel BLAKE3 in Chromium

This follow-up measures browser file input separately from the Node probes above. Run `npm ci`, `npx playwright install chromium` and `npm run bench:digest` in `frontend/`. The script creates temporary files, opens them through a browser file picker, checks sequential and parallel BLAKE3 output for exact equality and removes the fixtures. It also exercises the local upload client with a simulated API. Only the benchmark uses the historical BLAKE2b control.

The comparison below ran on 2026-12-17 in headless Chromium on Linux ARM64 with four logical processors and three hash workers. Files were written just before measuring and may be cached by the OS. Timings are milliseconds, medians of three runs after one warm-up. The last column shows the median maximum delay beyond a 5 ms main-thread timer interval. This estimates scheduling delay, not frame rate.

| File | Hash implementation | First run | Warm median | Timer delay |
| --- | --- | ---: | ---: | ---: |
| 64 MiB | BLAKE2b libsodium | 252 | 243 | 9 |
| 64 MiB | Sequential BLAKE3 hash-wasm | 274 | 273 | 11 |
| 64 MiB | Parallel BLAKE3 SIMD | 194 | 124 | 2 |
| 256 MiB | BLAKE2b libsodium | 1,003 | 989 | 29 |
| 256 MiB | Sequential BLAKE3 hash-wasm | 1,075 | 1,084 | 26 |
| 256 MiB | Parallel BLAKE3 SIMD | 597 | 524 | 3 |

A second run with the combined script measured 118 ms and 562 ms for parallel BLAKE3. Worker startup has a cost. A separate 8 MiB in-memory probe in the Vite development server took 88 ms on first parallel use versus 47 ms sequentially. The warm medians were 22 and 32 ms respectively.

The upload comparison used the previous local implementation and the optimized client, each with the same 64 MiB in-memory file, a simulated 100 ms response to file creation and immediate acknowledgements for all 17 frames. The final reconstructed container decrypted to the original bytes. No server, network, disk persistence, media decoding or Google latency is included here.

| Client timing | Previous (ms) | Updated (ms) |
| --- | ---: | ---: |
| Start to first request containing file data | 387 | 254 |
| Initialization response to first file data | 34 | 3 |
| Start to last acknowledgement | 947 | 810 |

Hashing overlaps thumbnail generation. The recovery envelope contains the wrapped content digest and is authenticated by each data chunk. Encryption therefore begins after the complete digest is available. The prefix and first chunk are prepared during file creation. The remaining content is read on demand. This preserves the NANI format and the full-file check on resume.

The 25 KiB SIMD asset is built from the pinned BLAKE3 C source. Rebuild with `bash frontend/scripts/blake3/build.sh` from the repository root. The verified toolchain was Clang/LLD 18.1.3 and the Emscripten 3.1.6 compatibility headers. Normal application builds use the checked-in asset. The rebuild produced an identical binary. See [the adapter](../../frontend/scripts/blake3/adapter.c) and [cross-implementation tests](../../frontend/src/shared/crypto/blake3-simd.spec.ts).

## Catalog and download follow-up on 2026-12-17

These comparisons use the local integration working tree just before the catalog and download changes. It already included the earlier upload optimizations. They are single runs on the same ARM64 host. Run `npm run bench:catalog` and `npm run bench:kasumi` in `frontend/` after installing dependencies with `npm ci`.

### Catalog

| Client operation | Before | After |
| --- | ---: | ---: |
| 100 name checks with 1,000 siblings | 43 ms | 2 ms |
| 1,000 checks | 311 ms | 2 ms |
| 10,000 checks | 3,100 ms | 12 ms |
| Tree requests for 10,000 completions | 10,100 | 20 |
| Publication and reconciliation, wall time | 972 ms | 40 ms |
| Publication and reconciliation, process CPU | 933 ms | 44 ms |

The sibling workload uses already decrypted names. Each size follows the previous one with the same siblings, so the last two measurements reuse the index. Changing folders or replacing entries invalidates the corresponding lookup.

For the request comparison the real Drive state ran against an in-process API stub with 10,000 file records outside the visible folder. The baseline called `refreshUploadedFile` for every ID and paged through the entire catalog in groups of 100. The updated state published batches of 500 and reconciled once at 500 records per page. This measures completed upload notifications, excluding the actual upload, encryption and HTTP. The separate checked-in benchmark also drives the 200 ms publication timer and the queue. Its repeat produced 20 calls and 100 ms of wall time. A growing catalog still costs one call per page at reconciliation.

### Kasumi

| Synthetic workload | Before | After |
| --- | ---: | ---: |
| 256 MiB wall time | 17.06 s | 1.28 s |
| 256 MiB process CPU | 17.32 s | 1.39 s |
| 256 MiB sampled peak process RSS | 863 MiB | 155 MiB |
| 4 GiB wall time | Unmeasured | 18.82 s |
| 4 GiB process CPU | Unmeasured | 20.81 s |
| 4 GiB sampled peak process RSS | Unmeasured | 153 MiB |

The 256 MiB control reproduces the old in-memory algorithm in a separate Node process. It checks each 4 MiB block with the former JS BLAKE3 function, assembles and verifies the output, then copies it into a Blob. The new code checks each block and the complete stream against independent python-blake3 vectors for zero-filled input, validates offsets and writes to a counting sink. RSS includes Vitest and was sampled at block boundaries and after Blob construction. The earlier algorithm was not run at 4 GiB to avoid multiple full-size allocations.

The 4 GiB run processed 1,024 blocks and had at most 16 MiB of outstanding plaintext. One valid block up to 32 MiB can exceed this window. Node uses the WASM fallback. The benchmark excludes browser worker startup, real Kasumi objects, Google requests, decryption, rendering and disk writes. It does not establish a change in network throughput, first frame or seek latency.

### Runtime and release limits

- At this baseline, Drive and chunked Kasumi downloads above 128 MiB required a native file picker. The browser streaming follow-up below adds a second destination.
- Pubshare now reads pages of at most 500 entries and still assembles a complete client catalog for search and moves. Deploy the UI and API together. The first request returns only the first page.
- Regression checks passed for 1,571 frontend tests, 313 native tests on disposable PostgreSQL, and 79 Python checks. Both Vite profiles built successfully. The public bundle check scanned 38 JS files. Registry promotion and deployment failures were tested using mocks. No production release or live Google operation was performed.

A final repeat with the checked-in Kasumi harness took 1.29 s for 256 MiB and 18.49 s for 4 GiB. The separate transfer harness reported medians of 58 ms for 5,000 queue insertions, 171 ms for the 64 MiB digest and 44 ms for the encrypted suffix. The paired digest and suffix median was 216 ms.

## Browser streaming and playback follow-up on 2026-12-17

The 128 MiB threshold for individual downloads limits buffering in memory. In a secure context, Drive, large shared files, chunked Kasumi files and Pubshare can write to a native file picker or stream to the browser download manager through a service worker scoped to `/__nanika_download__/`. If both are unavailable, larger downloads fail before buffering. Cancelling the native picker stops the transfer. ZIP limits are unchanged.

The worker serves single-use attachment URLs, requests each block on demand and does not store plaintext. Kasumi verifies each block before writing and verifies the entire file before closing the stream. The browser manages incomplete files on cancellation or failure. Keep the source tab open until the transfer ends.

The per-tab scheduler prioritizes playback across six slots. Background concurrency adapts to the device and network. Drive reuses up to 32 MiB of encrypted ranges from the most recent private video in memory. Shared links bypass that cache. Kasumi coalesces simultaneous reads and caches authenticated ciphertext from playback in IndexedDB. Reads expire after 15 minutes. Writes enforce a 64 MiB and 64 record cap and evict expired entries. A cache hit still requires decryption and digest verification.

### Reproduction

From `frontend/` with dependencies and Playwright browsers installed, run each command separately. The last command requires at least 10 GiB of free temporary space.

```sh
npm run bench:download -- chromium
npm run bench:download -- firefox
npm run bench:download -- webkit
npm run bench:download -- chromium 2560
```

The default workload disables the native picker and downloads 33 blocks of 4 MiB, first generated directly and then decrypted from a local encrypted fixture. The stress workload generates 2,560 blocks without assembling an input file. An initial Chromium stress run completed in 235.33 s with the expected SHA-256, UTF-8 filename and 10,737,418,240 bytes on disk. Peak sampled page JS heap was 6.9 MiB. This excludes native buffers, worker memory and other browser processes. The run preceded the final cancellation cleanup.

The final Linux Playwright runs verified the size, SHA-256 and suggested filename `ação-😀.bin` of both 132 MiB files. The times include browser setup for the transfer and any fixture construction and end when the file is available on disk. Local SHA-256 validation runs afterward. WebKit ran under Xvfb. Results do not cover Safari on Apple devices.

| Engine | Generated (ms) | Encrypted fixture (ms) | Decryption worker | Cancel pending write and reject replay (HTTP 410) |
| --- | ---: | ---: | --- | --- |
| Chromium | 915 | 4,259 | Pass | Pass |
| Firefox | 1,900 | 3,180 | Pass | Pass |
| WebKit | 274 | 2,717 | Pass | Pass |

All three engines also verified cache reuse after reload, vault separation and deletion. An earlier Chromium run under load stalled after the two files passed verification. The final cancellation check aborts an outstanding write and verifies rejection of both that write and stream close. A fresh tab checks the replay response when navigation commits, avoiding a Firefox timeout waiting for document load.

The Chromium repeat alongside 194 transfer-related tests and TypeScript checks completed both downloads in 2,659 ms and 5,735 ms respectively. Hash, cache, cancellation and replay checks all passed under this workload.

The frontend suite passed 1,581 tests in 96 files. Both deployment builds include the scoped worker. The public bundle check passed for 38 assets. Type checking, Steiger and formatting passed. ESLint reported eight existing warnings and no errors.

### Playback comparison

The local profile in `tools/performance/video_playback_bench.mjs` used Chromium 156 on ARM64, a 72 s MP4 (40,704,590 bytes), 5 ms simulated latency and 48 MiB/s. The baseline is the integration working tree immediately before this streaming follow-up. The candidate ran after the baseline without the disk stress test or competing browser benchmarks. Each cell shows the median of two runs before and after. RSS measures the increase from the browser baseline.

| Scenario | First frame (ms) | Seek to frame (ms) | Peak RSS increase (MiB) |
| --- | ---: | ---: | ---: |
| Drive local | 357.5 → 374.5 | 631.5 → 629.5 | 263.77 → 264.48 |
| Drive Google fixture | 344 → 337 | 629 → 639.5 | 268.53 → 275.69 |
| Kasumi fixture | 342.5 → 347 | 263.5 → 244.5 | 260.23 → 244.01 |
| Pubshare | 83 → 80 | 91 → 39 | 163.46 → 163.75 |

All 16 runs started, sought to 59 s and resumed with zero measured rebuffering. Local Drive startup increased by 17 ms. The small sample and run-to-run variation preclude a general speedup claim. For example, the two baseline Pubshare seeks took 139 ms and 43 ms. Earlier measurements overlapping other workloads showed larger startup delays. The local fixtures bypass live Google and vault synchronization. The Kasumi player fixture does not measure the vault session's IndexedDB hit rate. Requests to Google from the development environment timed out.

## Large single folders on 2026-12-17

Run `npm run bench:explorer` from `frontend/` with Playwright Chromium installed. The harness mounts the actual Vue explorer and Drive state. It creates in-memory file entries with readable names, sorts them and measures layout at 1280 × 720. The baseline was the integration working tree immediately before virtualization. The original 200-card batches accumulated in the DOM. Both implementations were asked to jump to the end until the last file was on screen, waiting three animation frames per jump. Times include those waits. Each row is a single observation on Linux ARM64.

| Files | Initial render (ms) | Jumps to last file | Time to last file (ms) | Mounted cards at end | Document elements at end | JS heap after GC (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 125 → 66 | 5 → 1 | 582 → 50 | 1,000 → 55 | 8,022 → 462 | 17.4 → 7.6 |
| 10,000 | 135 → 73 | 50 → 1 | 15,519 → 67 | 10,000 → 53 | 80,022 → 446 | 107.9 → 8.5 |
| 50,000 | 105 | 1 | 50 | 55 | 462 | 12.8 |

The 50,000-file row covers the candidate only. The 10,000-file test also switches between grid and list at 1280, 768, 390 and 320 px. It checks viewport coverage at the start, midpoint and end, scrolls back, then tests selection across offscreen items with 153 folders above the files, search and reversed sorting. The measurements exclude network, thumbnails and file decryption. Page JS heap excludes decoded images and other native memory.

### Encrypted catalog and validation

The second phase of `tools/performance/client_browser_bench.mjs` uses the Vue application, a test vault, encrypted metadata and mocked HTTP responses. Set `NANIKA_P7_GRID_FILES=10000` and `NANIKA_P7_GRID_FOLDERS=0` with the benchmark's frontend and CDP URLs. It checks each distinct item key as the viewport moves, including the final row. At 1440 × 900, all 10,000 names decrypted and all 10,000 items appeared during traversal. Initial load and decryption took 619 ms. Full traversal took 10.02 s including waits. The initial window contained 56 items and the peak was 77. JS heap rose from 8.32 to 11.96 MiB.

Virtualization bounds DOM work. The Drive still receives all catalog metadata for cross-folder operations, search and client-side sorting. A full 10,000-file refresh uses 20 requests of 500 records. Opening with the 100-record preview uses 21 requests. The client processes each page as it arrives and retains the complete mapped catalog. The Pubshare client also processes pages incrementally and cancels superseded requests. Kasumi still needs its synchronized manifest. The tests did not measure Google network latency or a live vault with 10,000 media files.

Thumbnail requests follow the rendered window and nearby rows. The private Drive limits new work to four simultaneous foreground loads and bounds speculative inspection even if no media files are found. Kasumi caps lookahead into direct child folders, revalidates cached encrypted chunks before extracting a prefix and aborts offscreen work. Pubshare caps the thumbnail map at 400 entries and stops obsolete video frame extraction. The large-folder unit tests exercise these queues with mocks.

With `NANIKA_P7_PUBSHARE_IMAGES=10000`, the third phase serves a paged Pubshare catalog with a thumbnail for each image. Chromium requested 28 thumbnails initially and 28 more on a direct jump to the final image at 1280 × 800. It loaded zero original files during those jumps. The benchmark checks that the first and last images actually decode. The request counts depend on the viewport and layout. Video fallback when a thumbnail is missing has a separate concurrency limit.

In the standard eight-image Pubshare fixture, 50 viewer open/close cycles took 300 ms at p50 and 371 ms at p95. All 260 temporary object URLs were revoked. The measured heap after GC grew by 2.54 MiB and the document retained 29 more nodes. This checks URL cleanup over the sampled cycles. It does not establish a long-term memory bound.

The frontend suite passed 1,589 tests across 96 files. Both public and self-hosted builds passed and the public bundle check covered 38 assets. TypeScript, Steiger and Prettier passed. ESLint reported eight existing warnings and zero errors.
