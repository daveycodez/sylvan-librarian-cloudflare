//! Thin wasm-bindgen boundary over `card_engine`'s pure-Rust core API.
//!
//! No engine logic lives here: every export marshals JS values in, calls
//! `card_engine::{BufferStore, StoreBuilder-adjacent}` APIs, and marshals JSON
//! strings out.
//!
//! Store loading is CHUNKED by design. A Worker isolate has ~128MB and the
//! store is ~70MB, so the JS side must never hold a full copy of the store
//! while wasm holds another. The intended flow is:
//!
//! ```js
//! begin_store_load(totalLen);          // preallocates the aligned buffer
//! for await (const chunk of r2Body) {  // ~1MB chunks straight off the R2 stream
//!   store_load_chunk(chunk);
//! }
//! finish_store_load();                 // validates + atomically swaps in
//! ```
//!
//! `finish_store_load` swaps atomically: on any error the previously active
//! store (if any) stays live. For a hot swap under memory pressure, the JS
//! glue may call `unload_store()` first (accepting a brief unavailability
//! window) so the old ~70MB is returned to the allocator before the new
//! buffer grows; without it the swap transiently needs both stores in linear
//! memory.

use flate2::write::MultiGzDecoder;
use std::cell::RefCell;
use std::io::Write;
use wasm_bindgen::prelude::*;

use card_engine::{AlignedVec, BufferStore, EngineError, EngineErrorKind, QueryOptions};

pub mod names;
pub mod printed;

thread_local! {
    /// The active store. Worker isolates are single-threaded, so a
    /// thread_local RefCell is a plain module-level slot.
    static STORE: RefCell<Option<BufferStore>> = const { RefCell::new(None) };
    /// An in-progress chunked load: (buffer, expected total length).
    static LOADING: RefCell<Option<(AlignedVec, usize)>> = const { RefCell::new(None) };
    /// An in-progress GZIPPED load: the inflater, writing straight into the store buffer.
    static GZ_LOADING: RefCell<Option<MultiGzDecoder<StoreSink>>> = const { RefCell::new(None) };
    /// The buffer a GZIPPED load inflates into. Held HERE rather than inside the decoder so that
    /// the decoder can be dropped in any state — mid-stream, corrupt, never finished — and the
    /// buffer is still reachable to recycle. See `abandon_loads`.
    static GZ_BUF: RefCell<Option<AlignedVec>> = const { RefCell::new(None) };
    /// The buffer of the last store this instance let go of, kept for the next load to refill.
    /// See `store_buffer`.
    static SPARE: RefCell<Option<AlignedVec>> = const { RefCell::new(None) };
    /// An in-progress LZ4 load (the Durable Object's local cache, backlog r3): the store buffer
    /// the frames decode into, plus any frame split across two crossings.
    static LZ4_LOADING: RefCell<Option<Lz4Load>> = const { RefCell::new(None) };
    /// The corpus-wide card names `/cards/autocomplete` answers from (backlog n8, names.rs) —
    /// independent of the store: a different blob, loaded on this object's first autocomplete.
    static NAMES: RefCell<Option<names::NameList>> = const { RefCell::new(None) };
    /// The corpus-wide foreign printed names the fuzzy plan's printed tier reads (backlog x24,
    /// printed.rs) — another blob, loaded only when a plan first reaches that tier.
    static PRINTED: RefCell<Option<printed::PrintedList>> = const { RefCell::new(None) };
}

/// Prefix of every error that means THIS INSTANCE can no longer be trusted. The wasm target is
/// panic=abort: a trap never runs Rust's drops, so a `RefCell` borrow taken by the call that
/// trapped (`with_store`'s shared borrow of the store, the gzip sink's borrow of its buffer) stays
/// counted forever. Queries still work — shared borrows nest — but every `borrow_mut` after it
/// panicked, which is another trap, so the next publish's unload trapped, every later load
/// allocated a fresh store buffer and trapped again at install, and linear memory climbed a
/// partition per attempt until the isolate died. Every slot access below is a CHECKED borrow that
/// answers with this prefix instead; the JS shim (src/engine/wasm-shim.ts) drops the instance
/// on seeing it, and the next call instantiates a fresh one.
pub const POISONED_PREFIX: &str = "engine poisoned: ";

fn poisoned(slot: &str) -> String {
    format!("{POISONED_PREFIX}the {slot} slot is still borrowed by a call that trapped")
}

/// `f` over the slot mutably, or the poisoned error if a trapped call still holds a borrow of it.
fn with_mut<S, T>(
    key: &'static std::thread::LocalKey<RefCell<S>>,
    name: &str,
    f: impl FnOnce(&mut S) -> T,
) -> Result<T, String> {
    key.with(|cell| match cell.try_borrow_mut() {
        Ok(mut guard) => Ok(f(&mut guard)),
        Err(_) => Err(poisoned(name)),
    })
}

/// The buffer a load of `total` bytes fills: the spare, when it is big enough, else a new one.
///
/// A freed store-sized buffer cannot be reused by the allocator for the next store-sized request
/// (see `BufferStore::into_bytes` for the measurement: unload + reload doubled linear memory to
/// ~80MB), and linear memory never shrinks. Refilling the SAME allocation keeps an object at one
/// store's worth for its whole life, across every publish swap. A fresh buffer is sized with ~3%
/// of headroom so the next generation of the same partition — which drifts by a fraction of that
/// night to night — still fits it; a bigger jump (a content-generation change) simply allocates
/// once more.
fn store_buffer(total: usize) -> Result<AlignedVec, String> {
    if let Some(mut spare) = with_mut(&SPARE, "spare", |s| s.take())?
        && spare.capacity() >= total
    {
        spare.clear();
        return Ok(spare);
    }
    Ok(AlignedVec::with_capacity(total + total / 32))
}

/// Keep `buf` as the spare, unless the spare already there is the bigger one. Every path that
/// gives up on a store-sized buffer goes through here rather than dropping it: a dropped
/// store-sized block is not reusable by the allocator (see `store_buffer`), so each failed load
/// used to grow linear memory by a whole partition — a partition whose chunks had been swept
/// turned a 503-per-request outage into an isolate reset loop after two or three requests.
fn recycle(buf: AlignedVec) -> Result<(), String> {
    with_mut(&SPARE, "spare", |slot| match slot.as_ref() {
        Some(spare) if spare.capacity() >= buf.capacity() => {}
        _ => *slot = Some(buf),
    })
}

/// Give up on every in-progress load, recycling its buffer. Called before a new load begins —
/// a load the JS side abandoned mid-stream (a KV chunk that errored, an isolate reset between
/// pieces) never reached `finish`, and its buffer is exactly what the next load should refill —
/// and on every error path inside a load.
fn abandon_loads() -> Result<(), String> {
    if let Some((buf, _)) = with_mut(&LOADING, "load", |l| l.take())? {
        recycle(buf)?;
    }
    with_mut(&GZ_LOADING, "gzip decoder", |g| *g = None)?;
    if let Some(buf) = with_mut(&GZ_BUF, "gzip buffer", |b| b.take())? {
        recycle(buf)?;
    }
    if let Some(load) = with_mut(&LZ4_LOADING, "lz4 load", |l| l.take())? {
        recycle(load.buf)?;
    }
    Ok(())
}

/// Install `store` as the active one, keeping the outgoing store's buffer as the spare.
fn install(store: BufferStore) -> Result<(), String> {
    if let Some(old) = with_mut(&STORE, "store", |s| s.replace(store))? {
        with_mut(&SPARE, "spare", |s| *s = Some(old.into_bytes()))?;
    }
    Ok(())
}

/// The preallocated store buffer (`GZ_BUF`) as an inflate SINK: decompressed bytes land in their
/// final, aligned place, and a stream that inflates past the declared length is refused mid-write
/// rather than growing the buffer.
struct StoreSink {
    total: usize,
}

impl Write for StoreSink {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        GZ_BUF.with(|b| {
            let Ok(mut slot) = b.try_borrow_mut() else {
                return Err(std::io::Error::other(poisoned("gzip buffer")));
            };
            let Some(buf) = slot.as_mut() else {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "store_load_gzip_chunk: no load buffer (load already abandoned)",
                ));
            };
            if buf.len() + data.len() > self.total {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!(
                        "store_load_gzip_chunk: inflates past the declared total ({} + {} > {})",
                        buf.len(),
                        data.len(),
                        self.total
                    ),
                ));
            }
            buf.extend_from_slice(data);
            Ok(data.len())
        })
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Panics must be loud, not silent isolate deaths: route the panic message to
/// console.error before the trap. Installed once at module instantiation.
#[wasm_bindgen(start)]
pub fn __init_panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        console_error(&format!("sylvan-engine-wasm panic: {info}"));
    }));
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console, js_name = error)]
    fn console_error(s: &str);
}

/// The prefix on a regex the engine REFUSED — one it could not compile, or one that ran out of
/// its backtracking budget mid-match. `src/engine/types.ts` holds the other end
/// (`UNSUPPORTED_REGEX_ERROR_PREFIX`) and turns it into a 400.
///
/// The kind has to be written into the message because the message is all that crosses: a
/// `JsError` is a string, and so is everything the Durable Object transport carries after it.
/// Without it the caller cannot tell "your pattern is the problem" from "the engine broke", and
/// answered both with a 500 — which is what `o:/\p{Foo}/` got.
const UNSUPPORTED_REGEX_ERROR_PREFIX: &str = "unsupported_regex";

fn js_err(e: EngineError) -> JsError {
    match e.kind {
        EngineErrorKind::UnsupportedRegex => JsError::new(&format!("{UNSUPPORTED_REGEX_ERROR_PREFIX}: {e}")),
        _ => JsError::new(&e.to_string()),
    }
}

// ─── Store loading ───────────────────────────────────────────────────────────

/// One-shot load for callers that already hold the whole archive (tests,
/// small stores). Copies `bytes` into an aligned buffer; prefer the chunked
/// API for production-size stores to avoid a second full-size JS-side copy.
#[wasm_bindgen]
pub fn init_store(bytes: &[u8]) -> Result<(), JsError> {
    let store = BufferStore::from_bytes(bytes).map_err(js_err)?;
    with_mut(&STORE, "store", |s| *s = Some(store)).map_err(|e| JsError::new(&e))?;
    with_mut(&LOADING, "load", |l| *l = None).map_err(|e| JsError::new(&e))?;
    Ok(())
}

/// Start a chunked store load: preallocate the full aligned buffer up front
/// (one allocation, no growth reallocs while chunks stream in). Any previous
/// in-progress load is discarded; the ACTIVE store is untouched until
/// `finish_store_load` succeeds.
#[wasm_bindgen]
pub fn begin_store_load(total_len: u32) -> Result<(), JsError> {
    let total = total_len as usize;
    if total == 0 {
        return Err(JsError::new("begin_store_load: total_len must be non-zero"));
    }
    let js = |e: String| JsError::new(&e);
    abandon_loads().map_err(js)?;
    let buf = store_buffer(total).map_err(js)?;
    with_mut(&LOADING, "load", |l| *l = Some((buf, total))).map_err(js)?;
    Ok(())
}

/// Append one chunk of the archive (wasm-bindgen copies the chunk into linear
/// memory; stream ~1MB chunks so the JS side never holds the whole store).
#[wasm_bindgen]
pub fn store_load_chunk(chunk: &[u8]) -> Result<(), JsError> {
    store_load_chunk_inner(chunk).map_err(|e| JsError::new(&e))
}

fn store_load_chunk_inner(chunk: &[u8]) -> Result<(), String> {
    let overflow = LOADING.with(|l| {
        let Ok(mut slot) = l.try_borrow_mut() else {
            return Err(poisoned("load"));
        };
        let Some((buf, total)) = slot.as_mut() else {
            return Err("store_load_chunk called without begin_store_load".to_string());
        };
        if buf.len() + chunk.len() > *total {
            return Ok(Some(format!(
                "store_load_chunk: overflow ({} + {} > declared total {})",
                buf.len(),
                chunk.len(),
                total
            )));
        }
        buf.extend_from_slice(chunk);
        Ok(None)
    })?;
    if let Some(msg) = overflow {
        abandon_loads()?; // abort the load, keeping its buffer; the active store is untouched
        return Err(msg);
    }
    Ok(())
}

/// Validate the streamed archive and atomically swap it in as the active
/// store. On any error the in-progress buffer is RECYCLED as the spare (see
/// `recycle`) and the previously active store (if any) keeps serving.
#[wasm_bindgen]
pub fn finish_store_load() -> Result<(), JsError> {
    finish_store_load_inner().map_err(|e| JsError::new(&e))
}

fn finish_store_load_inner() -> Result<(), String> {
    let (buf, total) = with_mut(&LOADING, "load", |l| l.take())?
        .ok_or_else(|| "finish_store_load called without begin_store_load".to_string())?;
    if buf.len() != total {
        let msg = format!("finish_store_load: incomplete load ({} of declared {} bytes)", buf.len(), total);
        recycle(buf)?;
        return Err(msg);
    }
    match BufferStore::try_from_aligned(buf) {
        Ok(store) => install(store),
        Err((e, buf)) => {
            recycle(buf)?;
            Err(e.to_string())
        }
    }
}

/// Start a load whose bytes arrive GZIPPED — one or more concatenated gzip members, which is how
/// a partition's stored chunks sit in KV and in the Durable Object's cache.
///
/// The JS side used to decompress with `DecompressionStream` and cross the result in: in workerd
/// that is ~10,000 4KB pieces per partition, each resolved through the streams machinery, and it
/// measured 306-752ms of Durable Object CPU for a 14.3MB -> 40.8MB partition (a benchmark Worker,
/// one stage per invocation, 2026-09-22) — most of every cold wake, against 6-18ms to read the
/// same bytes out of KV and 29-85ms to copy them into wasm. Inflating here takes the compressed
/// bytes in whatever pieces the source delivers and writes the output directly into the
/// preallocated store buffer: no JS-side decompressed bytes at all, and one crossing per
/// compressed piece. Memory is unchanged — the buffer is the same one `begin_store_load` makes,
/// and the inflater's own state is its 32KB window.
///
/// Same atomic contract as the uncompressed path: the active store is untouched until
/// `finish_store_load_gzip` succeeds.
#[wasm_bindgen]
pub fn begin_store_load_gzip(total_len: u32) -> Result<(), JsError> {
    let total = total_len as usize;
    if total == 0 {
        return Err(JsError::new("begin_store_load_gzip: total_len must be non-zero"));
    }
    let js = |e: String| JsError::new(&e);
    abandon_loads().map_err(js)?;
    let buf = store_buffer(total).map_err(js)?;
    with_mut(&GZ_BUF, "gzip buffer", |b| *b = Some(buf)).map_err(js)?;
    with_mut(&GZ_LOADING, "gzip decoder", |g| *g = Some(MultiGzDecoder::new(StoreSink { total }))).map_err(js)?;
    Ok(())
}

/// Inflate one piece of the compressed stream into the store buffer. Pieces may split gzip members
/// (and their headers) anywhere.
#[wasm_bindgen]
pub fn store_load_gzip_chunk(chunk: &[u8]) -> Result<(), JsError> {
    store_load_gzip_chunk_inner(chunk).map_err(|e| JsError::new(&e))
}

fn store_load_gzip_chunk_inner(chunk: &[u8]) -> Result<(), String> {
    let failed = GZ_LOADING.with(|g| {
        let Ok(mut slot) = g.try_borrow_mut() else {
            return Err(poisoned("gzip decoder"));
        };
        let Some(decoder) = slot.as_mut() else {
            return Err("store_load_gzip_chunk called without begin_store_load_gzip".to_string());
        };
        Ok(decoder.write_all(chunk).err().map(|e| format!("store_load_gzip_chunk: {e}")))
    })?;
    if let Some(msg) = failed {
        abandon_loads()?; // abort the load, keeping its buffer; the active store is untouched
        return Err(msg);
    }
    Ok(())
}

/// Finish a gzipped load: the last member must be complete (its CRC and length trailer verified by
/// the decoder), the output exactly the declared length, and the header this build's. Then the
/// store swaps in atomically, exactly as `finish_store_load` does. On any error the buffer is
/// RECYCLED as the spare, never dropped.
#[wasm_bindgen]
pub fn finish_store_load_gzip() -> Result<(), JsError> {
    finish_store_load_gzip_inner().map_err(|e| JsError::new(&e))
}

fn finish_store_load_gzip_inner() -> Result<(), String> {
    let decoder = with_mut(&GZ_LOADING, "gzip decoder", |g| g.take())?
        .ok_or_else(|| "finish_store_load_gzip called without begin_store_load_gzip".to_string())?;
    let total = decoder.get_ref().total;
    if let Err(e) = decoder.finish() {
        abandon_loads()?;
        return Err(format!("finish_store_load_gzip: truncated or corrupt gzip stream: {e}"));
    }
    let Some(buf) = with_mut(&GZ_BUF, "gzip buffer", |b| b.take())? else {
        return Err("finish_store_load_gzip: no load buffer (load already abandoned)".to_string());
    };
    if buf.len() != total {
        let msg = format!("finish_store_load_gzip: incomplete load ({} of declared {} bytes)", buf.len(), total);
        recycle(buf)?;
        return Err(msg);
    }
    match BufferStore::try_from_aligned(buf) {
        Ok(store) => install(store),
        Err((e, buf)) => {
            recycle(buf)?;
            Err(e.to_string())
        }
    }
}

// ─── The LZ4 local cache (backlog r3) ────────────────────────────────────────
//
// KV keeps gzip; what changes is the copy a Durable Object keeps in its OWN SQLite, which every
// wake of a hibernated object materialises. The gzip inflate above measured 211-329ms per ~44MB
// partition in workerd (2026-09-24, fresh isolates, ~84% of a wake); LZ4 blocks decoded the same
// partition in 66ms at x1.46 the bytes. The store is ENCODED here too, from the archive this
// instance already holds (`store_lz4_frame`), after a load that inflated gzip — so no second
// store-sized buffer ever exists on either side.
//
// The stream is frames, one per LZ4_BLOCK_BYTES of raw archive:
//
//   [raw_len u32 LE][comp_len u32 LE][checksum(compressed) u32 LE][LZ4 block, comp_len bytes]
//
// Independent blocks (no dictionary carried between frames), so a frame decodes straight into its
// place in the store buffer. The per-frame checksum is what gzip's CRC was: the check that turns a
// readable-and-wrong cached copy into a refused load. The format's version lives in the cache
// key's family tag (`:lz4v1`), not in the bytes — an unknown tag is a cache miss on the JS side.
//
// THE CHECKSUM IS xxh3 (its low 32 bits) in every frame the encoder writes now, marked by
// LZ4_FRAME_XXH3 in `raw_len`; a frame without the bit carries xxh32, as every frame did before, and
// still reads. xxh3 runs its simd128 path over the ~20MB a wake checks — see LZ4_FRAME_XXH3 for the
// measurement and for why a reader that predates the bit refuses a marked frame instead of misreading it.

/// Raw bytes per LZ4 frame. 1MB keeps every crossing and the one buffered partial frame small;
/// the ratio barely depends on it (21.38MB at 1MB blocks against 21.35MB at 4MB, 2026-09-24).
pub const LZ4_BLOCK_BYTES: usize = 1 << 20;
/// `raw_len`, `comp_len`, `checksum`.
const LZ4_FRAME_HEADER: usize = 12;

/// The `raw_len` bit that says the frame's checksum is xxh3 (`xxh3_64`, its low 32 bits) rather
/// than xxh32. The encoder sets it on every frame; the reader accepts either.
///
/// WHY xxh3: the cache is read on every wake of every object, and checking its ~20MB of frames was
/// ~2.4ms of xxh32; xxh3 runs its simd128 path. A whole LZ4 load of a 39.9MB partition (2026-10-23)
/// measured 18.3ms -> 16.7ms in V8 and 18ms -> 16ms in local workerd.
///
/// WHY A BIT, AND THIS ONE: a reader from before it masks nothing, so to it a marked frame declares
/// over 2GB of raw bytes, which `check_frame_header` refuses (`raw > LZ4_BLOCK_BYTES`) before a byte
/// is decoded — the load fails clean, the object drops its cached copy (store.ts
/// `localCompressedArchive`'s invalidate), and its next load reads KV and caches xxh32 frames this
/// reader accepts too. A rollback therefore costs one failed load per object, never a misread. No
/// cache-key change: a key change would make every object pay a KV reload on deploy, where with the
/// bit the frames it already holds keep loading until the next publish rewrites them.
const LZ4_FRAME_XXH3: u32 = 1 << 31;

struct Lz4Load {
    buf: AlignedVec,
    total: usize,
    /// A frame the last crossing cut short, header included; at most one frame long.
    pending: Vec<u8>,
}

/// A checksum kind and its value, as a frame header declares them.
#[derive(Clone, Copy)]
struct FrameSum {
    xxh3: bool,
    value: u32,
}

impl FrameSum {
    fn of(xxh3: bool, block: &[u8]) -> FrameSum {
        let value = if xxh3 { xxhash_rust::xxh3::xxh3_64(block) as u32 } else { xxhash_rust::xxh32::xxh32(block, 0) };
        FrameSum { xxh3, value }
    }
}

/// `(raw_len, comp_len, checksum)` of a frame header, the checksum kind taken off `raw_len`.
fn frame_header(bytes: &[u8]) -> (usize, usize, FrameSum) {
    let word = |at: usize| u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]]);
    let raw = word(0);
    ((raw & !LZ4_FRAME_XXH3) as usize, word(4) as usize, FrameSum { xxh3: raw & LZ4_FRAME_XXH3 != 0, value: word(8) })
}

/// A frame header that could not have been written by `store_lz4_frame`: refused before its
/// length is trusted for anything, including how many bytes to buffer.
fn check_frame_header(raw: usize, comp: usize) -> Result<(), String> {
    if raw == 0 || raw > LZ4_BLOCK_BYTES {
        return Err(format!("store_load_lz4_chunk: frame declares {raw} raw bytes (max {LZ4_BLOCK_BYTES})"));
    }
    if comp == 0 || comp > lz4_flex::block::get_maximum_output_size(raw) {
        return Err(format!("store_load_lz4_chunk: frame declares {comp} compressed bytes for {raw} raw"));
    }
    Ok(())
}

/// Verify one whole frame and decode it into its place at the end of the store buffer.
fn decode_frame(load: &mut Lz4Load, raw: usize, sum: FrameSum, block: &[u8]) -> Result<(), String> {
    if FrameSum::of(sum.xxh3, block).value != sum.value {
        return Err("store_load_lz4_chunk: frame checksum mismatch (corrupt cached copy)".to_string());
    }
    let at = load.buf.len();
    if at + raw > load.total {
        return Err(format!(
            "store_load_lz4_chunk: decodes past the declared total ({at} + {raw} > {})",
            load.total
        ));
    }
    load.buf.resize(at + raw, 0);
    match lz4_flex::block::decompress_into(block, &mut load.buf[at..]) {
        Ok(n) if n == raw => Ok(()),
        Ok(n) => Err(format!("store_load_lz4_chunk: frame decoded to {n} bytes, header says {raw}")),
        Err(e) => Err(format!("store_load_lz4_chunk: {e}")),
    }
}

/// Take one crossing's bytes: finish a buffered partial frame, decode every whole frame in place
/// (no copy), and buffer the tail.
fn lz4_feed(load: &mut Lz4Load, mut input: &[u8]) -> Result<(), String> {
    if !load.pending.is_empty() {
        if load.pending.len() < LZ4_FRAME_HEADER {
            let take = (LZ4_FRAME_HEADER - load.pending.len()).min(input.len());
            load.pending.extend_from_slice(&input[..take]);
            input = &input[take..];
            if load.pending.len() < LZ4_FRAME_HEADER {
                return Ok(());
            }
        }
        let (raw, comp, sum) = frame_header(&load.pending);
        check_frame_header(raw, comp)?;
        let need = LZ4_FRAME_HEADER + comp;
        let take = (need - load.pending.len()).min(input.len());
        load.pending.extend_from_slice(&input[..take]);
        input = &input[take..];
        if load.pending.len() < need {
            return Ok(());
        }
        let mut frame = std::mem::take(&mut load.pending);
        decode_frame(load, raw, sum, &frame[LZ4_FRAME_HEADER..])?;
        // Keep the allocation for the next straddling frame.
        frame.clear();
        load.pending = frame;
    }
    while input.len() >= LZ4_FRAME_HEADER {
        let (raw, comp, sum) = frame_header(input);
        check_frame_header(raw, comp)?;
        if input.len() < LZ4_FRAME_HEADER + comp {
            break;
        }
        decode_frame(load, raw, sum, &input[LZ4_FRAME_HEADER..LZ4_FRAME_HEADER + comp])?;
        input = &input[LZ4_FRAME_HEADER + comp..];
    }
    load.pending.extend_from_slice(input);
    Ok(())
}

/// Start a load whose bytes are the LZ4 frame stream a Durable Object cached (see the section
/// comment). Same atomic contract and the same buffer as the other two load paths: the active
/// store is untouched until `finish_store_load_lz4` succeeds, and a failed load's buffer is
/// recycled as the spare.
#[wasm_bindgen]
pub fn begin_store_load_lz4(total_len: u32) -> Result<(), JsError> {
    let total = total_len as usize;
    if total == 0 {
        return Err(JsError::new("begin_store_load_lz4: total_len must be non-zero"));
    }
    let js = |e: String| JsError::new(&e);
    abandon_loads().map_err(js)?;
    let buf = store_buffer(total).map_err(js)?;
    // Sized once for the largest frame the encoder can write, so buffering a straddling frame
    // never doubles its way past it: linear memory never shrinks, and every byte of slack here
    // is paid for the instance's life.
    let pending = Vec::with_capacity(LZ4_FRAME_HEADER + lz4_flex::block::get_maximum_output_size(LZ4_BLOCK_BYTES));
    with_mut(&LZ4_LOADING, "lz4 load", |l| *l = Some(Lz4Load { buf, total, pending })).map_err(js)?;
    Ok(())
}

/// Decode one piece of the frame stream. Pieces may split frames (and their headers) anywhere.
#[wasm_bindgen]
pub fn store_load_lz4_chunk(chunk: &[u8]) -> Result<(), JsError> {
    store_load_lz4_chunk_inner(chunk).map_err(|e| JsError::new(&e))
}

fn store_load_lz4_chunk_inner(chunk: &[u8]) -> Result<(), String> {
    let failed = LZ4_LOADING.with(|l| {
        let Ok(mut slot) = l.try_borrow_mut() else {
            return Err(poisoned("lz4 load"));
        };
        let Some(load) = slot.as_mut() else {
            return Err("store_load_lz4_chunk called without begin_store_load_lz4".to_string());
        };
        Ok(lz4_feed(load, chunk).err())
    })?;
    if let Some(msg) = failed {
        abandon_loads()?; // abort the load, keeping its buffer; the active store is untouched
        return Err(msg);
    }
    Ok(())
}

/// Finish an LZ4 load: no partial frame left over, the output exactly the declared length, and
/// the header this build's. Then the store swaps in atomically, as the other two paths do.
#[wasm_bindgen]
pub fn finish_store_load_lz4() -> Result<(), JsError> {
    finish_store_load_lz4_inner().map_err(|e| JsError::new(&e))
}

fn finish_store_load_lz4_inner() -> Result<(), String> {
    let load = with_mut(&LZ4_LOADING, "lz4 load", |l| l.take())?
        .ok_or_else(|| "finish_store_load_lz4 called without begin_store_load_lz4".to_string())?;
    let Lz4Load { buf, total, pending } = load;
    if !pending.is_empty() || buf.len() != total {
        let msg = format!(
            "finish_store_load_lz4: incomplete load ({} of declared {} bytes, {} bytes of a frame left over)",
            buf.len(),
            total,
            pending.len()
        );
        recycle(buf)?;
        return Err(msg);
    }
    match BufferStore::try_from_aligned(buf) {
        Ok(store) => install(store),
        Err((e, buf)) => {
            recycle(buf)?;
            Err(e.to_string())
        }
    }
}

/// Frame `index` of the ACTIVE store's LZ4 encoding, or an empty array past the last one.
///
/// The encoder half of the cache: after a load that inflated gzip, the Durable Object walks
/// `index = 0, 1, …` and writes each frame into its cache, so the archive is encoded from the
/// bytes already in linear memory — one frame (~0.5MB) resident on the JS side at a time. The JS
/// walk is synchronous, so nothing can swap the store out between two frames of one encoding.
#[wasm_bindgen]
pub fn store_lz4_frame(index: u32) -> Result<Vec<u8>, JsError> {
    with_store(|store| Ok(lz4_frame_of(store.bytes(), index as usize)))
}

fn lz4_frame_of(bytes: &[u8], index: usize) -> Vec<u8> {
    let start = index.saturating_mul(LZ4_BLOCK_BYTES);
    if start >= bytes.len() {
        return Vec::new();
    }
    let block = &bytes[start..bytes.len().min(start + LZ4_BLOCK_BYTES)];
    let mut out = vec![0u8; LZ4_FRAME_HEADER + lz4_flex::block::get_maximum_output_size(block.len())];
    // Infallible: the output is sized by the crate's own bound for this input.
    let comp = lz4_flex::block::compress_into(block, &mut out[LZ4_FRAME_HEADER..]).unwrap_or(0);
    out.truncate(LZ4_FRAME_HEADER + comp);
    let sum = FrameSum::of(true, &out[LZ4_FRAME_HEADER..]);
    out[0..4].copy_from_slice(&(block.len() as u32 | LZ4_FRAME_XXH3).to_le_bytes());
    out[4..8].copy_from_slice(&(comp as u32).to_le_bytes());
    out[8..12].copy_from_slice(&sum.value.to_le_bytes());
    out
}

// ─── LZ4 phase-1 replies between Durable Objects (src/engine/reply-lz4.ts) ───────────────────
//
// One key packet as ONE frame of the cache codec above — same header, same xxh3 bit, same block
// encoder. What the frame is a frame OF, and whether bytes are a frame at all, is never read from
// the bytes: the RPC reply names its encoding (`SearchKeysReply.encoding`) and the asker named it
// first. Both exports are pure (no store) and keep nothing: a packet and a frame are resident per call
// and freed before the next, so linear memory grows by the largest reply and not by how many there
// were. Measured on a fresh instance (which holds no freed space to reuse): 640KB at the upper bound,
// 384KB at 170KB, the largest packet in the 2026-12-23 lab, the same after one call or two hundred.

/// The key packets worth compressing, raw bytes, inclusive. Below, the saving is a few KB; above,
/// one reply would cost a wasm instance (whose memory never shrinks) more than it is given here.
/// Twinned in reply-lz4.ts, which refuses on the same bounds BEFORE any byte crosses into wasm.
pub const REPLY_LZ4_MIN_RAW: usize = 32 * 1024;
pub const REPLY_LZ4_MAX_RAW: usize = 256 * 1024;

/// `packet` as one LZ4 frame, or empty when it should go as it is: out of bounds, or no smaller.
#[wasm_bindgen]
pub fn reply_lz4_encode(packet: &[u8]) -> Vec<u8> {
    if !(REPLY_LZ4_MIN_RAW..=REPLY_LZ4_MAX_RAW).contains(&packet.len()) {
        return Vec::new();
    }
    let frame = lz4_frame_of(packet, 0);
    if frame.len() > LZ4_FRAME_HEADER && frame.len() < packet.len() { frame } else { Vec::new() }
}

/// The packet a [`reply_lz4_encode`] frame holds, or an error. Bounds, lengths and checksum are checked
/// before the output is allocated; that the block decodes to the raw length declared, by decoding it.
#[wasm_bindgen]
pub fn reply_lz4_decode(frame: &[u8]) -> Result<Vec<u8>, JsError> {
    reply_lz4_decode_inner(frame).map_err(|e| JsError::new(&e))
}

fn reply_lz4_decode_inner(frame: &[u8]) -> Result<Vec<u8>, String> {
    if frame.len() <= LZ4_FRAME_HEADER {
        return Err(format!("reply_lz4_decode: {} bytes are no frame", frame.len()));
    }
    let (raw, comp, sum) = frame_header(frame);
    if !(REPLY_LZ4_MIN_RAW..=REPLY_LZ4_MAX_RAW).contains(&raw) {
        return Err(format!("reply_lz4_decode: frame declares {raw} raw bytes"));
    }
    let block = &frame[LZ4_FRAME_HEADER..];
    if comp != block.len() || frame.len() >= raw {
        return Err(format!("reply_lz4_decode: frame declares {comp} compressed bytes of {raw} and carries {}", block.len()));
    }
    if !sum.xxh3 || FrameSum::of(true, block).value != sum.value {
        return Err("reply_lz4_decode: frame checksum mismatch".to_string());
    }
    let mut out = vec![0u8; raw];
    match lz4_flex::block::decompress_into(block, &mut out) {
        Ok(n) if n == raw => Ok(out),
        Ok(n) => Err(format!("reply_lz4_decode: frame decoded to {n} bytes, header says {raw}")),
        Err(e) => Err(format!("reply_lz4_decode: {e}")),
    }
}

/// Drop the active store, keeping its buffer as the spare the next load refills
/// (see `store_buffer`: a freed store buffer is NOT reused by the allocator, so
/// dropping it outright would grow linear memory by a whole store on the next
/// load). Call before a swap when there isn't headroom for two stores at once.
#[wasm_bindgen]
pub fn unload_store() -> Result<(), JsError> {
    unload_store_inner().map_err(|e| JsError::new(&e))
}

fn unload_store_inner() -> Result<(), String> {
    if let Some(old) = with_mut(&STORE, "store", |s| s.take())? {
        with_mut(&SPARE, "spare", |s| *s = Some(old.into_bytes()))?;
    }
    Ok(())
}

/// Grow linear memory NOW by what a load of `total_len` bytes will need, holding the buffer as the
/// spare that load refills — so the load itself grows nothing. Returns whether it allocated.
///
/// WHY (x23, measured 2026-09-26): Workers cancels an invocation's outgoing Durable Object calls
/// that are still connecting when its isolate's memory jumps — every such call rejects with
/// "Network connection lost." — and at most six of an invocation's calls connect at once, so a
/// gather coordinator whose own store load grew linear memory by a partition (~45MB) while its
/// nine sibling calls were in flight lost the 7th, 8th and 9th every time. A throwaway Worker
/// reproduced it with nothing but `WebAssembly.Memory.grow`: 0 to 45MB with nine calls out killed
/// calls 7–9 in 9 of 9 trials; the same growth made BEFORE the calls were issued, 0 of 144 calls.
///
/// A no-op when there is nothing to prevent: a store is loaded (the next swap refills ITS buffer,
/// and a second one beside it would be dead weight for the object's life), a load already holds its
/// buffer, or the spare is already big enough.
#[wasm_bindgen]
pub fn reserve_store_buffer(total_len: u32) -> Result<bool, JsError> {
    reserve_store_buffer_inner(total_len as usize).map_err(|e| JsError::new(&e))
}

fn reserve_store_buffer_inner(total: usize) -> Result<bool, String> {
    if total == 0 {
        return Ok(false);
    }
    if with_mut(&STORE, "store", |s| s.is_some())?
        || with_mut(&LOADING, "load", |l| l.is_some())?
        || with_mut(&GZ_BUF, "gzip buffer", |b| b.is_some())?
        || with_mut(&LZ4_LOADING, "lz4 load", |l| l.is_some())?
        || with_mut(&SPARE, "spare", |s| s.as_ref().is_some_and(|b| b.capacity() >= total))?
    {
        return Ok(false);
    }
    recycle(store_buffer(total)?)?;
    Ok(true)
}

/// Whether a store is loaded. A poisoned slot reports false: the instance holds nothing usable,
/// and the next load or query surfaces the poisoned error for the shim to act on.
#[wasm_bindgen]
pub fn store_loaded() -> bool {
    STORE.with(|s| s.try_borrow().map(|g| g.is_some()).unwrap_or(false))
}

// ─── Queries / catalog / health ──────────────────────────────────────────────

fn with_store<T>(f: impl FnOnce(&BufferStore) -> Result<T, JsError>) -> Result<T, JsError> {
    STORE.with(|s| {
        // `try_borrow`: only a trapped `install`/`unload` can leave a MUTABLE borrow behind,
        // and reading through it would be reading a store mid-replacement.
        let guard = s.try_borrow().map_err(|_| JsError::new(&poisoned("store")))?;
        let store = guard.as_ref().ok_or_else(|| JsError::new("no store loaded"))?;
        f(store)
    })
}

/// Run a query. `filter_tree_json` is the filter-tree JSON (TrueNode /
/// AndNode / ... encoding); `opts_json` is an object with any of `unique`,
/// `prefer`, `orderby`, `direction`, `limit`, `offset`, `fields`,
/// `include_multilingual` — missing keys take the same defaults as the
/// upstream pyo3 `query()`. Returns `{"total": n, "rows": [...]}` as a JSON
/// string.
#[wasm_bindgen]
pub fn query(filter_tree_json: &str, opts_json: &str) -> Result<String, JsError> {
    let opts = QueryOptions::from_json_str(opts_json).map_err(js_err)?;
    with_store(|store| {
        let out = store.query(filter_tree_json, &opts).map_err(js_err)?;
        Ok(out.to_json().to_string())
    })
}

/// The same query as [`query`], answered as `<total> <row count>\n<rows JSON array>` IN BYTES.
///
/// For the caller that wants the rows ENCODED rather than as objects — which is /search, whose
/// whole path was `wasm.query` -> `JSON.parse` -> `JSON.stringify`, producing the same bytes it
/// started with. See `QueryOutput::into_total_and_rows_bytes`. `query` is kept for the callers
/// that genuinely need the rows as values (the columnar shape, and the card-object routes until
/// those build their objects here too).
///
/// Returns `Vec<u8>`, so wasm-bindgen hands JS a `Uint8Array` by copying the linear-memory slice.
/// A `String` return would instead `TextDecoder.decode` it into a UTF-16 JS string, which the
/// Durable Object RPC would UTF-8 encode straight back on the way out — two full passes over the
/// payload, both charged to CPU budgets, to arrive at the bytes written here.
#[wasm_bindgen]
pub fn query_rows(filter_tree_json: &str, opts_json: &str) -> Result<Vec<u8>, JsError> {
    let opts = QueryOptions::from_json_str(opts_json).map_err(js_err)?;
    with_store(|store| {
        let out = store.query(filter_tree_json, &opts).map_err(js_err)?;
        // Not `js_err`: this is a serde_json::Error, not an EngineError. It cannot actually
        // happen -- serializing Values into a Vec has no fallible sink -- but the type is real.
        out.into_total_and_rows_bytes().map_err(|e| JsError::new(&e.to_string()))
    })
}

/// A page of Scryfall card objects as `<total> <row count>\n<cards JSON array>`, in UTF-8 bytes.
///
/// What /cards/search runs. The card objects are built HERE rather than by the caller, so the
/// Durable Object no longer parses the engine's rows, constructs ~60 keys per card in JS, and
/// re-encodes the result — it hands these bytes to the response. Requires the residue archive to
/// be attached, like every other card-object entry point.
#[wasm_bindgen]
pub fn scryfall_search(filter_tree_json: &str, opts_json: &str, base_url: &str) -> Result<Vec<u8>, JsError> {
    let opts = QueryOptions::from_json_str(opts_json).map_err(js_err)?;
    let tree: serde_json::Value = serde_json::from_str(filter_tree_json).map_err(|e| JsError::new(&e.to_string()))?;
    with_store(|store| store.scryfall_search_bytes(&tree, &opts, base_url).map_err(js_err))
}

/// Whether a query would run the multilingual (widened) driver — `include_multilingual`, or a
/// `lang:` leaf in the bound filter.
///
/// The partitioned gather builds its envelope from `query_keys` replies and never holds a
/// `QueryOutput`, so it asks this instead. `/cards/search` needs the answer to echo
/// `include_multilingual` in `next_page` the way Scryfall does.
#[wasm_bindgen]
pub fn query_widens(filter_tree_json: &str, opts_json: &str) -> Result<bool, JsError> {
    let opts = QueryOptions::from_json_str(opts_json).map_err(js_err)?;
    let tree: serde_json::Value = serde_json::from_str(filter_tree_json).map_err(|e| JsError::new(&e.to_string()))?;
    with_store(|store| store.query_widens(&tree, &opts).map_err(js_err))
}

/// One engine row as a Scryfall card object, for the differential test that guards the port.
///
/// Needs NO store: the builder is a pure function of the row and the base URL, which is what lets
/// `tests/routes/card-object-parity.test.ts` instantiate the engine and compare this against
/// `toScryfallCard` byte for byte. Not on any request path — the routes go through
/// `scryfall_search`, which writes a whole page at once.
#[wasm_bindgen]
pub fn scryfall_card_from_row(row_json: &str, base_url: &str) -> Result<String, JsError> {
    let row: serde_json::Value = serde_json::from_str(row_json).map_err(|e| JsError::new(&e.to_string()))?;
    let serde_json::Value::Object(map) = row else {
        return Err(JsError::new("row must be a JSON object"));
    };
    let mut out = Vec::with_capacity(2048);
    card_engine::card_object::write_scryfall_card(&mut out, &map, base_url);
    String::from_utf8(out).map_err(|e| JsError::new(&e.to_string()))
}

/// `{"card_types": {…}, "card_keywords": {…}, "sets_with_extras": [code, …]}` —
/// the data behind /get_catalog, plus the `include_extras` auto-enable table.
///
/// The extras table rides HERE rather than on an export of its own because the
/// route that reads it needs it at most once per store generation: this is the
/// one call the isolate already caches whole, so a set-scoped `/cards/search`
/// costs zero extra round trips.
#[wasm_bindgen]
pub fn catalog() -> Result<String, JsError> {
    with_store(|store| {
        let out = serde_json::json!({
            "card_types": store.common_card_types(),
            "card_keywords": store.common_card_keywords(),
            "sets_with_extras": store.sets_with_extras(),
        });
        Ok(out.to_string())
    })
}

/// Printing count of the loaded store (the upstream `size()` health number);
/// 0 when no store is loaded, mirroring the pyo3 surface's "empty engine".
#[wasm_bindgen]
pub fn size() -> u32 {
    STORE.with(|s| s.try_borrow().ok().and_then(|g| g.as_ref().map(|st| st.size() as u32)).unwrap_or(0))
}

/// Oracle-card count of the loaded store; 0 when no store is loaded.
#[wasm_bindgen]
pub fn card_count() -> u32 {
    STORE.with(|s| s.try_borrow().ok().and_then(|g| g.as_ref().map(|st| st.card_count() as u32)).unwrap_or(0))
}

/// The archive format version this build reads/writes. A store manifest's
/// `format_version` must match, or `finish_store_load` will reject the bytes.
#[wasm_bindgen]
pub fn store_version() -> u32 {
    card_engine::store_format_version()
}

/// `n` randomly sampled oracle cards, each as the printing the FILTER chose (its
/// default-preferred one when there is no filter) — the engine behind
/// /random_search. `seed` comes from the caller (JS `crypto.getRandomValues` or
/// per-request entropy): the sampling itself is deterministic per seed.
/// `fields_json` is a JSON list of field names, or "null"/"" for the default
/// field set. Returns a JSON array of card objects.
///
/// `filter_tree_json` is the LOCAL ADDITION: the same wire tree `search` takes,
/// or "null"/"" for the unfiltered pool. Without it this export could not
/// exclude anything and `/random_search` drew `is:extra` rows the search
/// surfaces hide — the route had nothing to gate with, because the pool is
/// here. A `TrueNode` costs nothing extra; see `sample_preferred`.
#[wasm_bindgen]
pub fn random_search(n: u32, seed: u64, filter_tree_json: &str, fields_json: &str) -> Result<String, JsError> {
    let fields: Option<Vec<String>> = if fields_json.is_empty() || fields_json == "null" {
        None
    } else {
        serde_json::from_str(fields_json)
            .map_err(|e| JsError::new(&format!("bad fields JSON: {e}")))?
    };
    let filter: Option<serde_json::Value> = if filter_tree_json.is_empty() || filter_tree_json == "null" {
        None
    } else {
        Some(
            serde_json::from_str(filter_tree_json)
                .map_err(|e| JsError::new(&format!("bad filter JSON: {e}")))?,
        )
    };
    with_store(|store| {
        let rows = store.sample_preferred(n as usize, seed, filter.as_ref(), fields).map_err(js_err)?;
        Ok(serde_json::Value::Array(rows).to_string())
    })
}

// ─── Single-card addressing (the Scryfall-compatible /cards/* surface) ───────
//
// Every one of these runs inside the Durable Object, where CPU is metered against 30 s rather than
// the isolate's 10 ms. `fields_json` is a JSON list of field names, or "null"/"" for the default
// set, exactly like `random_search` above. A miss is JSON `null`, which the caller turns into
// Scryfall's 404 error object — this port has no SQL to fall back to, so a miss IS the answer.

/// Parse the shared `fields_json` argument.
fn parse_fields(fields_json: &str) -> Result<Option<Vec<String>>, JsError> {
    if fields_json.is_empty() || fields_json == "null" {
        return Ok(None);
    }
    serde_json::from_str(fields_json).map_err(|e| JsError::new(&format!("bad fields JSON: {e}")))
}

/// One card by Scryfall id, or `null`.
#[wasm_bindgen]
pub fn card_by_scryfall_id(scryfall_id: &str, fields_json: &str) -> Result<String, JsError> {
    let fields = parse_fields(fields_json)?;
    with_store(|store| {
        let found = store.card_by_scryfall_id(scryfall_id, fields).map_err(js_err)?;
        Ok(found.unwrap_or(serde_json::Value::Null).to_string())
    })
}

/// Cards by Scryfall id, in the order given, skipping misses. One boundary crossing for the whole
/// batch: `POST /cards/collection` resolves up to 175 identifiers.
#[wasm_bindgen]
pub fn cards_by_scryfall_ids(ids_json: &str, fields_json: &str) -> Result<String, JsError> {
    let ids: Vec<String> =
        serde_json::from_str(ids_json).map_err(|e| JsError::new(&format!("bad ids JSON: {e}")))?;
    let fields = parse_fields(fields_json)?;
    with_store(|store| {
        let rows = store.cards_by_scryfall_ids(&ids, fields).map_err(js_err)?;
        Ok(serde_json::Value::Array(rows).to_string())
    })
}

/// Every printing of one oracle card, representative first. Empty array for an unknown id.
#[wasm_bindgen]
pub fn printings_of_oracle_id(oracle_id: &str, fields_json: &str) -> Result<String, JsError> {
    let fields = parse_fields(fields_json)?;
    with_store(|store| {
        let rows = store.printings_of_oracle_id(oracle_id, fields).map_err(js_err)?;
        Ok(serde_json::Value::Array(rows).to_string())
    })
}

/// One card by a marketplace or client id, or `null`. `namespace` is Scryfall's own path segment.
#[wasm_bindgen]
pub fn card_by_external_id(namespace: &str, external_id: u64, fields_json: &str) -> Result<String, JsError> {
    let fields = parse_fields(fields_json)?;
    with_store(|store| {
        let found = store.card_by_external_id(namespace, external_id, fields).map_err(js_err)?;
        Ok(found.unwrap_or(serde_json::Value::Null).to_string())
    })
}

/// Scryfall's `?fuzzy=` name lookup. Returns
/// `{"status": "hit"|"weak"|"ambiguous"|"miss", "card": ...}`.
///
/// `ambiguous` stays distinct from `miss` because Scryfall reports it, and answering 404 would
/// tell the client the card does not exist.
///
/// `weak` is a hit scoring under `weak_below` (the port's FUZZY_WEAK_BELOW, src/engine/types.ts),
/// with its card: api.scryfall.com answers a weak typo winner only when no SINGLE card carries
/// every query word, so the router asks the containment stage before answering it (card_engine's
/// `FuzzyOutcome::status`; backlog n14). 0.0 reports every hit as `hit`.
///
/// `set_code` ("" for none) scopes the candidate POOL: only cards with a printing in the set race,
/// and a hit is the card's best printing there — `fuzzy=lightning bolt&set=war` is Scryfall's 404
/// and `fuzzy=lightning blow&set=m11` its M11 Lightning Bolt (see card_engine's
/// `preferred_served_vpid_in`).
#[wasm_bindgen]
pub fn fuzzy_card_by_name(
    name: &str,
    set_code: &str,
    floor: f32,
    lead: f32,
    weak_below: f32,
    fields_json: &str,
) -> Result<String, JsError> {
    let fields = parse_fields(fields_json)?;
    let set = if set_code.is_empty() { None } else { Some(set_code) };
    with_store(|store| {
        let (status, card) = store.fuzzy_card_by_name_in(name, set, floor, lead, weak_below, fields).map_err(js_err)?;
        Ok(serde_json::json!({ "status": status, "card": card }).to_string())
    })
}

/// The best printing of a card whose FOLDED name matches exactly, or `null`.
///
/// `folded` must already be lowercased and accent-folded by the caller (foldAccents in
/// src/parser/pystr.ts), the same way `card_name_folded` was at import. `set_code` is "" for no
/// set restriction.
#[wasm_bindgen]
pub fn exact_card_by_name(folded: &str, set_code: &str, fields_json: &str) -> Result<String, JsError> {
    let fields = parse_fields(fields_json)?;
    let set = if set_code.is_empty() { None } else { Some(set_code) };
    with_store(|store| {
        let found = store.exact_card_by_name(folded, set, fields).map_err(js_err)?;
        Ok(found.unwrap_or(serde_json::Value::Null).to_string())
    })
}

/// How well this partition's best `exact=` candidate matches, as `[tier, name, served, tie, score]`, or
/// `null` — card_engine's `exact_name_rank`, whose order the router's `beatsExactRank` applies.
///
/// The HIGHER tier wins: 3 (the needle IS a card's whole name, or a double-faced token's face) > 2
/// (it matches a FACE of any other card) > 1 (a FLAVOR name) > 0 (an art-series card, a collection
/// identifier only). Then the LOWER name — the card's collated name, a string, empty on the two
/// lower tiers. Then served, 1 when the printing answered is one a default search shows and 0 when
/// the name exists only in the extras class; then the LOWER tie key (card_engine's
/// `name_tie_key`: colors, power, toughness, rules text — a string, empty on the two lower tiers);
/// then the higher prefer_score. So `exact=chaos` answers the fj25 front card Chaos (whole) over
/// Order // Chaos (a face), `exact=elemental` the double-faced token City's Blessing // Elemental
/// over the Elemental tokens ("citysblessingelemental" comes first), `exact=Earth Rumble` the tla
/// sorcery over the jtla front card of the same name, and `exact=armed` the fmsc front card over
/// the fj25 one it is tied with on everything but its card — whatever partition each hashed to. The
/// router reads one reply's tier, name and served flag to decide whether a served name route's
/// single reply is final (`nameReplySettles`).
///
/// EXISTS FOR THE PARTITIONED ROUTER. `exact_card_by_name` ranks its candidates, but with the
/// corpus cut into partitions that ranking is LOCAL — and more than one partition can answer,
/// because a needle is often one card's whole name and another card's face name, and those two
/// cards hash apart. Taking the first non-null answer discarded the ranking and returned whichever
/// partition replied first. The router now ranks every partition with this and materializes only
/// the winner, which is the same shape `fuzzy_candidates` already uses for the fuzzy race.
#[wasm_bindgen]
pub fn exact_name_rank(folded: &str, set_code: &str) -> Result<String, JsError> {
    let set = if set_code.is_empty() { None } else { Some(set_code) };
    with_store(|store| Ok(rank_text(store.exact_name_rank(folded, set))))
}

/// An `exact_name_rank` as the wire's JSON — `exact_name_rank` and `exact_name_probe` both write it
/// here, so the router compares the two exports' ranks as the same values.
fn rank_text(rank: Option<(u8, String, u8, String, f32)>) -> String {
    match rank {
        Some((tier, name, served, tie, score)) => {
            format!("[{tier},{},{served},{},{score}]", serde_json::Value::String(name), serde_json::Value::String(tie))
        }
        None => "null".to_string(),
    }
}

/// `exact_name_rank` and `exact_card_by_name` in ONE call, plus whether this store holds the
/// name at all — `{"rank": <exact_name_rank's text>, "present": bool, "card": <row or null>}`
/// (LOCAL PATCH, Cloudflare port).
///
/// FOR THE NAME ROUTE (backlog n6). The router asks the partition the routing filter names for a
/// name FIRST, and one reply has to be enough to decide whether it is the answer: the rank says
/// whether a served card won (which no other partition can beat when this one is the name's only
/// served holder), and `present` says whether a MISS is real. A set-restricted miss here is
/// authoritative only if this store holds the name at all — then the filter's word that no other
/// partition does is exact, rather than an arbitrary value for a key it never held. So `present`
/// is computed, without the set, only when the restricted scan found nothing.
///
/// `rank` is written by the same `rank_text` as `exact_name_rank`, so the router compares the two
/// exports' ranks as the same values.
#[wasm_bindgen]
pub fn exact_name_probe(folded: &str, set_code: &str, fields_json: &str) -> Result<String, JsError> {
    let fields = parse_fields(fields_json)?;
    let set = if set_code.is_empty() { None } else { Some(set_code) };
    with_store(|store| {
        let rank = store.exact_name_rank(folded, set);
        let present = rank.is_some() || (set.is_some() && store.exact_name_rank(folded, None).is_some());
        let card = match rank {
            Some(_) => store.exact_card_by_name(folded, set, fields).map_err(js_err)?,
            None => None,
        };
        let rank_text = rank_text(rank);
        Ok(format!(
            r#"{{"rank":{rank_text},"present":{present},"card":{}}}"#,
            card.unwrap_or(serde_json::Value::Null)
        ))
    })
}

/// The best printing a COLLECTION IDENTIFIER's `name` names, or `null` — `POST /cards/collection`.
///
/// NOT `exact_card_by_name` with a different caller: a collection identifier reads a card's FACE
/// names when the name splits in exactly two and its whole name otherwise, where `exact=` also
/// reads the joined name and the flavor names. `{"name":"Fire // Ice"}` is not_found on
/// api.scryfall.com and `exact=Fire // Ice` is Fire // Ice — see `collection_card_by_name`.
///
/// `folded` is lowercased and accent-folded by the caller (foldAccents in src/parser/pystr.ts);
/// the collating happens in the engine. `set_code` is "" for no set restriction.
///
/// One call for the WHOLE batch — `identifiers_json` is `[[folded, set_code], …]`. Answers a JSON
/// array, a card object or `null` per identifier, in order.
#[wasm_bindgen]
pub fn collection_cards_by_names(identifiers_json: &str, fields_json: &str) -> Result<String, JsError> {
    let fields = parse_fields(fields_json)?;
    let idents = parse_identifiers(identifiers_json)?;
    with_store(|store| {
        let borrowed: Vec<(&str, Option<&str>)> =
            idents.iter().map(|(f, s)| (f.as_str(), s.as_deref())).collect();
        let found = store.collection_cards_by_names(&borrowed, fields).map_err(js_err)?;
        let out: Vec<serde_json::Value> = found.into_iter().map(|c| c.unwrap_or(serde_json::Value::Null)).collect();
        Ok(serde_json::Value::Array(out).to_string())
    })
}

/// `[[folded, set_code], …]` off the wire; an empty set code is no set restriction.
fn parse_identifiers(identifiers_json: &str) -> Result<Vec<(String, Option<String>)>, JsError> {
    let raw: Vec<(String, String)> = serde_json::from_str(identifiers_json)
        .map_err(|e| JsError::new(&format!("collection identifiers are not [[folded, set], …]: {e}")))?;
    Ok(raw
        .into_iter()
        .map(|(folded, set)| (folded, if set.is_empty() { None } else { Some(set) }))
        .collect())
}

/// How well this partition's best collection-identifier candidate matches, as
/// `[tier, name, served, tie, score]` or `null` per identifier — the batched twin of `exact_name_rank`, and
/// there for the same partitioned router.
#[wasm_bindgen]
pub fn collection_name_ranks(identifiers_json: &str) -> Result<String, JsError> {
    let idents = parse_identifiers(identifiers_json)?;
    with_store(|store| {
        let borrowed: Vec<(&str, Option<&str>)> =
            idents.iter().map(|(f, s)| (f.as_str(), s.as_deref())).collect();
        let out: Vec<serde_json::Value> = store
            .collection_name_ranks(&borrowed)
            .into_iter()
            .map(|r| match r {
                Some((tier, name, served, tie, score)) => serde_json::json!([tier, name, served, tie, score]),
                None => serde_json::Value::Null,
            })
            .collect();
        Ok(serde_json::Value::Array(out).to_string())
    })
}

/// The best printing carrying this illustration id, or `null`.
#[wasm_bindgen]
pub fn card_by_illustration_id(illustration_id: &str, fields_json: &str) -> Result<String, JsError> {
    let fields = parse_fields(fields_json)?;
    with_store(|store| {
        let found = store.card_by_illustration_id(illustration_id, fields).map_err(js_err)?;
        Ok(found.unwrap_or(serde_json::Value::Null).to_string())
    })
}

/// A whole `POST /cards/collection` batch against THIS store in one call (LOCAL PATCH, Cloudflare
/// port) — every identifier kind at once, answered as finished card objects.
///
/// The partitioned router used to spend up to 2N + N + N calls on one batch: `{name}` ranked on
/// every partition and then materialized from the winners, `{set, collector_number}` fanned out on
/// its own, and the id kinds on theirs. This answers all of them in ONE round: each name comes
/// back with its rank AND its local winner's card, so the router keeps the global winner's card
/// without asking again. That is exact, not a guess: the winning partition's local pick is the
/// same card its second-round materialize would have returned, because `collection_name_ranks`
/// and `collection_cards_by_names` rank by the same `name_best`.
///
/// `request_json` is `{"keys": [...], "trees": [...], "tree_opts": {...}, "names": [[folded,
/// set], ...]}`:
///
/// - `keys`: `{"kind": "scryfall_id" | "oracle_id" | "illustration_id", "id": "<uuid>"}` or
///   `{"kind": "external", "namespace": "mtgo" | "multiverse" | ..., "id": <n>}`. An oracle id
///   answers its representative printing, as `/cards/collection` always has.
/// - `trees`: filter trees as JSON strings, each answered by its first row under `tree_opts`.
/// - `names`: exactly `collection_cards_by_names`'s identifiers.
///
/// The answer is little-endian bytes:
///
/// ```text
/// header_len: u32, header: header_len bytes of JSON — one rank per name, [tier, name, served, tie, score] or null
/// then for each key, each tree, each name, in that order: len: u32, card: len bytes (0 = none)
/// ```
///
/// Cards are written by `write_scryfall_card`, the builder `/cards/search` uses, so the router
/// splices them into the response without parsing them.
#[wasm_bindgen]
pub fn collection_batch(request_json: &str, fields_json: &str, base_url: &str) -> Result<Vec<u8>, JsError> {
    let req: serde_json::Value =
        serde_json::from_str(request_json).map_err(|e| JsError::new(&format!("bad collection batch JSON: {e}")))?;
    let fields = parse_fields(fields_json)?;
    let list = |name: &str| req.get(name).and_then(serde_json::Value::as_array).map_or(&[][..], Vec::as_slice);
    let (keys, trees) = (list("keys"), list("trees"));
    let idents: Vec<(String, Option<String>)> = list("names")
        .iter()
        .map(|pair| {
            let at = |i: usize| pair.get(i).and_then(serde_json::Value::as_str).unwrap_or_default();
            (at(0).to_owned(), if at(1).is_empty() { None } else { Some(at(1).to_owned()) })
        })
        .collect();
    let tree_opts = match req.get("tree_opts") {
        Some(opts) if !trees.is_empty() => Some(QueryOptions::from_json_str(&opts.to_string()).map_err(js_err)?),
        _ => None,
    };

    with_store(|store| {
        let names: Vec<(&str, Option<&str>)> = idents.iter().map(|(f, s)| (f.as_str(), s.as_deref())).collect();
        let (ranks, name_cards) = if names.is_empty() {
            (Vec::new(), Vec::new())
        } else {
            (
                store.collection_name_ranks(&names),
                store.collection_cards_by_names(&names, fields.clone()).map_err(js_err)?,
            )
        };
        let rank_list: Vec<serde_json::Value> = ranks
            .iter()
            .map(|r| match r {
                Some((tier, name, served, tie, score)) => serde_json::json!([tier, name, served, tie, score]),
                None => serde_json::Value::Null,
            })
            .collect();
        // `"presence": true` (the name route, backlog n6) widens the header to `{"ranks": [...],
        // "present": [...]}`: per name, whether this store holds it AT ALL — no set, and
        // `exact=`'s wider name rule, i.e. `exact_name_rank(folded, None)` — computed only for a
        // name the restricted scan missed. See `exact_name_probe` for why a routed miss needs it.
        let header = if req.get("presence").and_then(serde_json::Value::as_bool).unwrap_or(false) {
            let present: Vec<bool> = ranks
                .iter()
                .zip(&names)
                .map(|(rank, (folded, _))| rank.is_some() || store.exact_name_rank(folded, None).is_some())
                .collect();
            serde_json::json!({ "ranks": rank_list, "present": present })
        } else {
            serde_json::Value::Array(rank_list)
        };
        let header = serde_json::to_vec(&header).map_err(|e| JsError::new(&e.to_string()))?;

        let mut buf = Vec::with_capacity(4 + header.len() + (keys.len() + trees.len() + names.len()) * 2048);
        buf.extend_from_slice(&(header.len() as u32).to_le_bytes());
        buf.extend_from_slice(&header);
        for key in keys {
            let found = collection_key_card(store, key, fields.clone())?;
            write_optional_card(&mut buf, found.as_ref(), base_url)?;
        }
        for tree in trees {
            let (Some(tree), Some(opts)) = (tree.as_str(), tree_opts.as_ref()) else {
                return Err(JsError::new("collection trees must be JSON strings, with tree_opts"));
            };
            let first = store.query(tree, opts).map_err(js_err)?.rows.into_iter().next();
            write_optional_card(&mut buf, first.as_ref(), base_url)?;
        }
        for card in &name_cards {
            write_optional_card(&mut buf, card.as_ref(), base_url)?;
        }
        Ok(buf)
    })
}

/// One `collection_batch` key, resolved the way its single-card route resolves it.
fn collection_key_card(
    store: &BufferStore,
    key: &serde_json::Value,
    fields: Option<Vec<String>>,
) -> Result<Option<serde_json::Value>, JsError> {
    let text = |name: &str| key.get(name).and_then(serde_json::Value::as_str).unwrap_or_default();
    match text("kind") {
        "scryfall_id" => store.card_by_scryfall_id(text("id"), fields).map_err(js_err),
        // Printings are stored in descending default-prefer order, so the first is the
        // representative printing every by-name path shows.
        "oracle_id" => Ok(store.printings_of_oracle_id(text("id"), fields).map_err(js_err)?.into_iter().next()),
        "illustration_id" => store.card_by_illustration_id(text("id"), fields).map_err(js_err),
        "external" => {
            let id = key.get("id").and_then(serde_json::Value::as_u64).ok_or_else(|| JsError::new("external id must be a number"))?;
            store.card_by_external_id(text("namespace"), id, fields).map_err(js_err)
        }
        other => Err(JsError::new(&format!("unknown collection key kind {other:?}"))),
    }
}

/// A framed card, or a zero length for none — `collection_batch`'s slot encoding.
fn write_optional_card(buf: &mut Vec<u8>, row: Option<&serde_json::Value>, base_url: &str) -> Result<(), JsError> {
    match row {
        Some(row) => write_framed_row(buf, row, RowShape::Cards, base_url),
        None => {
            buf.extend_from_slice(&0u32.to_le_bytes());
            Ok(())
        }
    }
}

/// One card per distinct name containing EVERY word, best printing each, up to `limit`.
/// The containment stage of `/cards/named?fuzzy=`; the caller asks for 2 and reads the count.
#[wasm_bindgen]
pub fn cards_containing_all_words(
    words_json: &str,
    set_code: &str,
    limit: u32,
    fields_json: &str,
) -> Result<String, JsError> {
    let words: Vec<String> =
        serde_json::from_str(words_json).map_err(|e| JsError::new(&format!("bad words JSON: {e}")))?;
    let fields = parse_fields(fields_json)?;
    let set = if set_code.is_empty() { None } else { Some(set_code) };
    with_store(|store| {
        let rows = store.cards_containing_all_words(&words, set, limit as usize, fields).map_err(js_err)?;
        Ok(serde_json::Value::Array(rows).to_string())
    })
}

/// Card names matching a partial name, prefix matches first. Scryfall's autocomplete catalog;
/// `include_extras` is its parameter of that name (tokens, art series, memorabilia and the like are
/// offered too).
#[wasm_bindgen]
pub fn autocomplete(prefix: &str, limit: u32, include_extras: bool) -> Result<String, JsError> {
    with_store(|store| {
        Ok(serde_json::to_string(&store.autocomplete_gated(prefix, limit as usize, include_extras)).unwrap_or_else(|_| "[]".into()))
    })
}

// ─── /cards/autocomplete from the card-names blob (backlog n8) ───────────────
// The router asks ONE object; that object answers for the whole corpus from the published names
// blob (names.rs) rather than from its own partition's archive. The JS side (src/engine/store.ts
// `autocompleteFromNames`) fetches the blob — its own SQLite cache first, KV once per generation —
// and hands it over gzipped, as stored.

/// Replace this instance's card names with a gzipped blob. Returns how many pairs it holds. The
/// previous list is dropped FIRST, so a reload reuses its memory instead of holding two.
#[wasm_bindgen]
pub fn load_names(gz: &[u8]) -> Result<u32, JsError> {
    with_mut(&NAMES, "names", |n| *n = None).map_err(|e| JsError::new(&e))?;
    let list = names::from_gzip(gz).map_err(|e| JsError::new(&e))?;
    let count = list.len() as u32;
    with_mut(&NAMES, "names", |n| *n = Some(list)).map_err(|e| JsError::new(&e))?;
    Ok(count)
}

/// Bytes the loaded names hold in linear memory (0 when none are loaded) — for the load log line.
#[wasm_bindgen]
pub fn names_heap_bytes() -> u32 {
    NAMES.with(|n| n.try_borrow().ok().and_then(|g| g.as_ref().map(|l| l.heap_bytes() as u32)).unwrap_or(0))
}

/// Scryfall's autocomplete catalog for the WHOLE corpus, from the loaded names — the answer the
/// partitioned fan-out's merge gives, from one object. Errors when no names are loaded, and — for
/// `include_extras` — when the blob is format 1, which holds served names only: the router then asks
/// every partition, whose engines answer the flag.
#[wasm_bindgen]
pub fn names_autocomplete(prefix: &str, limit: u32, include_extras: bool) -> Result<String, JsError> {
    NAMES.with(|n| {
        let guard = n.try_borrow().map_err(|_| JsError::new(&poisoned("names")))?;
        let list = guard.as_ref().ok_or_else(|| JsError::new("no card names loaded"))?;
        if include_extras && list.format() < 2 {
            return Err(JsError::new("a format-1 card names blob holds the served names only"));
        }
        Ok(serde_json::to_string(&names::autocomplete(list, prefix, limit as usize, include_extras)).unwrap_or_else(|_| "[]".into()))
    })
}

/// The loaded names blob's format: 1 (autocomplete only), 2 or 3 (the names index too), 0 when none
/// is loaded.
#[wasm_bindgen]
pub fn names_format() -> u32 {
    NAMES.with(|n| n.try_borrow().ok().and_then(|g| g.as_ref().map(|l| u32::from(l.format()))).unwrap_or(0))
}

/// Backlog n15: the partitions holding a card a NAME-ONLY search matches, for the WHOLE corpus, from
/// the loaded names (`names::search_partitions`) — `{"partitions":[…]}`, ascending, possibly empty
/// (the search's 404). `null` when this cannot say: no format-2 names loaded, a filter that reads
/// anything but names (card_engine `NameQuery::of`), or a regex that exhausted the engine's budget
/// over the corpus's names. The gather then asks every partition, as it always has.
#[wasm_bindgen]
pub fn names_search_partitions(filter_tree_json: &str, multilingual: bool) -> Result<String, JsError> {
    let Ok(tree) = serde_json::from_str::<serde_json::Value>(filter_tree_json) else { return Ok("null".into()) };
    let Some(query) = card_engine::NameQuery::of(&tree) else { return Ok("null".into()) };
    NAMES.with(|n| {
        let guard = n.try_borrow().map_err(|_| JsError::new(&poisoned("names")))?;
        let Some(list) = guard.as_ref() else { return Ok("null".into()) };
        Ok(match names::search_partitions(list, &query, multilingual) {
            Some(Ok(partitions)) => serde_json::json!({ "partitions": partitions }).to_string(),
            Some(Err(_)) | None => "null".into(),
        })
    })
}

/// Backlog n15: which partitions `/cards/named?fuzzy=` must ask for this needle
/// (`names::fuzzy_plan`) — `{"partitions":[…],"everywhere":bool,"stage":"…"}`, or `null` when no
/// format-2 names are loaded. `floor`, `lead` and `weak_below` are the thresholds the router hands
/// every partition's bundle.
#[wasm_bindgen]
pub fn names_fuzzy_plan(folded: &str, words_json: &str, floor: f32, lead: f64, weak_below: f32) -> Result<String, JsError> {
    let words: Vec<String> =
        serde_json::from_str(words_json).map_err(|e| JsError::new(&format!("bad words JSON: {e}")))?;
    NAMES.with(|n| {
        let guard = n.try_borrow().map_err(|_| JsError::new(&poisoned("names")))?;
        let Some(list) = guard.as_ref() else { return Ok("null".into()) };
        Ok(match names::fuzzy_plan(list, folded, &words, floor, lead, weak_below) {
            Some(plan) => serde_json::json!({
                "partitions": plan.partitions,
                "everywhere": plan.everywhere,
                "stage": plan.stage,
            })
            .to_string(),
            None => "null".into(),
        })
    })
}

// ─── The printed-names blob (backlog x24) ─────────────────────────────────────
// The fuzzy plan (names_fuzzy_plan) cannot decide containment's printed tier, and asked every
// partition for it. The JS side (src/engine/store.ts `namesFuzzyPlan`) loads this blob — its own
// SQLite cache first, KV once per generation — only when a plan reaches that tier, and asks which
// partitions hold a printed name completing the words.

/// Replace this instance's printed names with a gzipped blob. Returns how many printed forms it
/// holds. The previous list is dropped FIRST, so a reload reuses its memory instead of holding two.
#[wasm_bindgen]
pub fn load_printed_names(gz: &[u8]) -> Result<u32, JsError> {
    with_mut(&PRINTED, "printed", |p| *p = None).map_err(|e| JsError::new(&e))?;
    let list = printed::PrintedList::from_gzip(gz).map_err(|e| JsError::new(&e))?;
    let count = list.len() as u32;
    with_mut(&PRINTED, "printed", |p| *p = Some(list)).map_err(|e| JsError::new(&e))?;
    Ok(count)
}

/// Bytes the loaded printed names hold in linear memory (0 when none are loaded).
#[wasm_bindgen]
pub fn printed_names_heap_bytes() -> u32 {
    PRINTED.with(|p| p.try_borrow().ok().and_then(|g| g.as_ref().map(|l| l.heap_bytes() as u32)).unwrap_or(0))
}

/// Backlog x24: the partitions holding a card whose foreign printed name, pooled with its oracle
/// name, completes `words` (`printed::PrintedList::carriers`) — `{"partitions":[…]}`, ascending,
/// possibly empty. `null` when this cannot say: no printed names loaded, or a word the blob's ASCII
/// forms cannot answer. The caller then asks every partition, as it did before the blob.
#[wasm_bindgen]
pub fn printed_names_partitions(words_json: &str) -> Result<String, JsError> {
    let words: Vec<String> =
        serde_json::from_str(words_json).map_err(|e| JsError::new(&format!("bad words JSON: {e}")))?;
    PRINTED.with(|p| {
        let guard = p.try_borrow().map_err(|_| JsError::new(&poisoned("printed")))?;
        let Some(list) = guard.as_ref() else { return Ok("null".into()) };
        Ok(match list.carriers(&words) {
            Some(partitions) => serde_json::json!({ "partitions": partitions }).to_string(),
            None => "null".into(),
        })
    })
}

/// The loaded STORE's own printed records (backlog x24), as the blob lines its build publishes,
/// WITHOUT the partition lead — read back from the archive through the archived twin
/// (`BufferStore::printed_records`). Verification only (the import harness, the real-corpus
/// checks); nothing on a request path calls it.
#[wasm_bindgen]
pub fn store_printed_records_tsv() -> Result<Vec<u8>, JsError> {
    with_store(|store| card_engine::printed_records_tsv("", &store.printed_records()).map_err(|e| JsError::new(&e)))
}

/// The loaded STORE's own name records (backlog n15), as the blob lines its build publishes, WITHOUT
/// the partition lead — read back from the archive through the archived twin
/// (`BufferStore::name_records`). Verification only (the import harness, the real-corpus checks);
/// nothing on a request path calls it.
#[wasm_bindgen]
pub fn store_name_records_tsv() -> Result<Vec<u8>, JsError> {
    with_store(|store| card_engine::name_records_tsv("", &store.name_records()).map_err(|e| JsError::new(&e)))
}

/// The loaded STORE's own `(collated, printed)` autocomplete pairs, as a JSON array of pairs —
/// what its build published into the names blob, read back from the archive. Verification only
/// (the real-corpus differential); nothing on a request path calls it.
#[wasm_bindgen]
pub fn store_autocomplete_names() -> Result<String, JsError> {
    with_store(|store| Ok(serde_json::to_string(&store.autocomplete_names()).unwrap_or_else(|_| "[]".into())))
}

// ─── The partitioned two-phase gather (LOCAL PATCH, Cloudflare port) ─────────
// Phase 1 asks every partition for its page's opaque sort keys; the gather DO bytewise-merges
// the streams (each key leads with a version byte — refuse mixed versions) and phase 2 fetches
// only the rows that survived the merge, from the partitions that own them.

/// The phase-1 packet layout this build emits and `src/engine/gather.ts` decodes.
///
/// It leads the packet so the two sides can never disagree silently: a gather reading a packet
/// whose version it does not know REFUSES it, the same way it refuses a key stream whose
/// `sort_key_version` disagrees. Version 1 was keys-only (`total, n, entries…`); version 2 adds
/// the inline-row section that folds phase 2 into phase 1; version 3 adds a `flags` word to the
/// header (bit 0: the query ran the widened driver), so the gather learns `widened` from the
/// reply instead of binding the filter a second time on its own store.
pub const KEY_PACKET_VERSION: u32 = 3;

/// `flags` bit 0: the query ran the multilingual (widened) driver.
pub const KEY_PACKET_FLAG_WIDENED: u32 = 1;

/// `flags` bit 1: an ART-LESS TRAILER follows the inline rows — this partition's candidate for the
/// one row every printing without an illustration id collapses into under `unique=art`
/// (`card_engine::ArtlessKey`): `ranklen: u16, rank, keylen: u16, key, vpid: u32`. The candidate is
/// not among the packet's entries and not in its `total`.
///
/// A FLAG, NOT PACKET VERSION 4, and the difference is who pays during a rolling deploy. A packet
/// without a candidate — every query but a `unique=art` one that matches an art-less printing — is
/// byte for byte the packet version 3 always was, so a build that predates this reads it and the
/// two builds serve side by side. A packet WITH one is refused by that older build, loudly (the
/// trailer is trailing bytes to its decoder), which is the refusal a version bump exists to
/// produce, confined to the queries whose answer actually changed.
pub const KEY_PACKET_FLAG_ARTLESS: u32 = 2;

/// `flags` bit 2: a SHARED-ARTWORK TRAILER follows the inline rows (and the art-less trailer, when
/// there is one) — this partition's candidate for each artwork two cards share that the query
/// matches a printing of here (`card_engine::SharedKey`): `count: u16`, then `count` of
/// `art: 16 bytes, ranklen: u16, rank, keylen: u16, key, vpid: u32`, ordered by `art`. None of
/// them is among the packet's entries or in its `total`, and all of them are sent whatever
/// `limit` asked for: the gather keeps one an artwork and counts it.
///
/// A flag on version 3 for the reason the art-less flag is one: a packet without a candidate —
/// every query but a `unique=art` one that matches a printing of a shared artwork — is byte for
/// byte what it was, so two builds either side of this serve side by side through a rolling
/// deploy, and a packet with one is refused, loudly, by a build that cannot merge it.
pub const KEY_PACKET_FLAG_SHARED: u32 = 4;

/// The shape every framed row takes on the wire, named by the caller of [`query_keys`] and
/// [`fetch_rows`]: the engine row's own JSON, or the Scryfall card object built from it.
///
/// The card shape goes through `card_engine::card_object::write_scryfall_card` — the SAME writer
/// [`scryfall_search`] runs over a whole page — so a page the gather splices from framed rows
/// (`[` + rows joined by `,` + `]`) is byte-identical to the one that export would have written.
/// That is what lets the coordinating object assemble `/cards/search` without parsing or
/// re-serialising a card: every pass over the payload that the single-store path had already
/// removed (see src/engine/store.ts's `scryfallSearch`) stays removed on the partitioned path.
///
/// Two more shapes write JSON as JAVASCRIPT spells it (see [`write_js_json`], backlog n11): the
/// columnar frame `/search?shape=columnar` is assembled from, and JS-spelled rows for the page
/// exports whose callers always re-serialized through `JSON.stringify` ([`random_search_shaped`]).
#[derive(Clone, Copy)]
enum RowShape {
    Rows,
    Cards,
    /// `nfields: u16`, then per field, in the row's key order, `vlen: u32 LE` and the value's JSON
    /// in JavaScript's spelling: one row's column values, which src/engine/columnar.ts's
    /// `assembleColumnar` splices into `{"k":[…],…}` without a parser.
    Columns,
    /// The row's JSON in JavaScript's spelling. Never asked for by name on the gather's wire:
    /// [`parse_shape`] does not accept it; [`parse_page_shape`] spells it `"rows"`.
    JsRows,
}

/// A plain `String` error rather than a `JsError`, so the rejection is testable natively:
/// `JsError::new` is a wasm-bindgen import and panics off-target.
fn parse_shape(shape: &str) -> Result<RowShape, String> {
    match shape {
        "rows" => Ok(RowShape::Rows),
        "cards" => Ok(RowShape::Cards),
        "columns" => Ok(RowShape::Columns),
        other => Err(format!("unknown row shape {other:?}: expected \"rows\", \"cards\" or \"columns\"")),
    }
}

/// One framed row: `len: u32 LE`, then `len` bytes in `shape`. The length is patched in after the
/// write so the card writer streams straight into the packet with no intermediate buffer.
fn write_framed_row(
    buf: &mut Vec<u8>,
    row: &serde_json::Value,
    shape: RowShape,
    base_url: &str,
) -> Result<(), JsError> {
    let len_at = buf.len();
    buf.extend_from_slice(&[0u8; 4]);
    match shape {
        RowShape::Rows => serde_json::to_writer(&mut *buf, row).map_err(|e| JsError::new(&e.to_string()))?,
        RowShape::Cards => match row {
            serde_json::Value::Object(map) => card_engine::card_object::write_scryfall_card(buf, map, base_url),
            _ => return Err(JsError::new("a card-shaped row must be a JSON object")),
        },
        RowShape::Columns => match row {
            serde_json::Value::Object(map) => write_columns_frame(buf, map).map_err(|m| JsError::new(&m))?,
            _ => return Err(JsError::new("a column-shaped row must be a JSON object")),
        },
        RowShape::JsRows => write_js_json(buf, row),
    }
    let len = u32::try_from(buf.len() - len_at - 4).map_err(|_| JsError::new("framed row exceeds u32 length"))?;
    buf[len_at..len_at + 4].copy_from_slice(&len.to_le_bytes());
    Ok(())
}

/// Phase 1: the same query [`query`] runs, answered as keys — and, for the first `inline_rows`
/// of them, the rows too — packed little-endian:
///
/// ```text
/// version: u32 (= KEY_PACKET_VERSION)
/// total: u32, n: u32, inline: u32, flags: u32 (KEY_PACKET_FLAG_WIDENED | _ARTLESS | _SHARED)
/// n      of: keylen: u16, key: keylen bytes, vpid: u32
/// inline of: rowlen: u32, row bytes in `shape`
/// with KEY_PACKET_FLAG_ARTLESS: ranklen: u16, rank bytes, keylen: u16, key bytes, vpid: u32
/// with KEY_PACKET_FLAG_SHARED:  count: u16, then count of
///                               art: 16 bytes, ranklen: u16, rank bytes, keylen: u16, key bytes, vpid: u32
/// ```
///
/// `total` is the partition's exact match count; the keys are its top `offset + limit` in page
/// order. The key bytes are comparable across partitions (see card_engine's `encode_sort_key`);
/// `vpid` is meaningful only against the SAME loaded store — hand it back to [`fetch_rows`] on
/// this partition, never another.
///
/// THE INLINE SECTION IS A PREFIX, and each row is framed separately rather than shipped as one
/// JSON array on purpose: most of them lose the cross-partition merge, and a gather that had to
/// parse the whole array to reach the few survivors would pay for the losers twice — once on the
/// wire and once in the parser. Framed, it splices exactly the rows the page kept.
///
/// `shape` is `"rows"` or `"cards"` (see [`RowShape`]); `base_url` matters only for cards. The
/// packet itself does not record the shape — the RPC reply that carries it does, which is what
/// lets a gather tell a sibling still on the previous build (row JSON, no shape) from one that
/// answered in the shape it asked for. The `"cards"` shape builds from whatever `fields` the opts
/// name; the caller widens them to the card-object set, as the single-store path does.
#[wasm_bindgen]
pub fn query_keys(
    filter_tree_json: &str,
    opts_json: &str,
    inline_rows: u32,
    shape: &str,
    base_url: &str,
) -> Result<Vec<u8>, JsError> {
    let shape = parse_shape(shape).map_err(|m| JsError::new(&m))?;
    let opts = QueryOptions::from_json_str(opts_json).map_err(js_err)?;
    let tree: serde_json::Value =
        serde_json::from_str(filter_tree_json).map_err(|e| JsError::new(&e.to_string()))?;
    with_store(|store| {
        let out = store.query_keys(&tree, &opts, inline_rows as usize).map_err(js_err)?;
        pack_keys(&out, shape, base_url)
    })
}

/// Some of the keys [`query_keys`] answers these opts with, in its packet: those at ranks `from`,
/// `from + step`, ... below `to`, with the true total and every candidate, and no rows. With
/// `samples` nonzero, `step` is the smallest that leaves at most that many of the whole answer
/// (`ceil(n / samples)`, `n` being `min(total, limit)`); zero sends every rank in the range.
///
/// The two asks of a deep page (src/engine/deep-page.ts), both for the same `opts`, so both are cut
/// from one order. See card_engine's `query_key_ranks` for why that matters.
#[wasm_bindgen]
pub fn query_key_ranks(
    filter_tree_json: &str,
    opts_json: &str,
    from: u32,
    to: u32,
    samples: u32,
) -> Result<Vec<u8>, JsError> {
    let opts = QueryOptions::from_json_str(opts_json).map_err(js_err)?;
    let tree: serde_json::Value =
        serde_json::from_str(filter_tree_json).map_err(|e| JsError::new(&e.to_string()))?;
    with_store(|store| {
        let out =
            store.query_key_ranks(&tree, &opts, from as usize, to as usize, samples as usize).map_err(js_err)?;
        pack_keys(&out, RowShape::Rows, "")
    })
}

/// [`query_keys`]'s packet for `out`.
fn pack_keys(out: &card_engine::QueryKeysOutput, shape: RowShape, base_url: &str) -> Result<Vec<u8>, JsError> {
    let mut buf = Vec::with_capacity(20 + out.keys.iter().map(|(k, _)| k.len() + 6).sum::<usize>());
    buf.extend_from_slice(&KEY_PACKET_VERSION.to_le_bytes());
    buf.extend_from_slice(&u32::try_from(out.total).unwrap_or(u32::MAX).to_le_bytes());
    buf.extend_from_slice(&(out.keys.len() as u32).to_le_bytes());
    buf.extend_from_slice(&(out.rows.len() as u32).to_le_bytes());
    let flags = (if out.widened { KEY_PACKET_FLAG_WIDENED } else { 0 })
        | (if out.artless.is_some() { KEY_PACKET_FLAG_ARTLESS } else { 0 })
        | (if out.shared.is_empty() { 0 } else { KEY_PACKET_FLAG_SHARED });
    buf.extend_from_slice(&flags.to_le_bytes());
    let short = |bytes: &[u8]| u16::try_from(bytes.len()).map_err(|_| JsError::new("sort key exceeds u16 length"));
    for (key, vpid) in &out.keys {
        buf.extend_from_slice(&short(key)?.to_le_bytes());
        buf.extend_from_slice(key);
        buf.extend_from_slice(&vpid.to_le_bytes());
    }
    for row in &out.rows {
        write_framed_row(&mut buf, row, shape, base_url)?;
    }
    let candidate = |buf: &mut Vec<u8>, c: &card_engine::ArtlessKey| -> Result<(), JsError> {
        buf.extend_from_slice(&short(&c.rank)?.to_le_bytes());
        buf.extend_from_slice(&c.rank);
        buf.extend_from_slice(&short(&c.key)?.to_le_bytes());
        buf.extend_from_slice(&c.key);
        buf.extend_from_slice(&c.vpid.to_le_bytes());
        Ok(())
    };
    if let Some(artless) = &out.artless {
        candidate(&mut buf, artless)?;
    }
    if !out.shared.is_empty() {
        let count = u16::try_from(out.shared.len())
            .map_err(|_| JsError::new("more shared-artwork candidates than a packet can count"))?;
        buf.extend_from_slice(&count.to_le_bytes());
        for shared in &out.shared {
            buf.extend_from_slice(&shared.art);
            candidate(&mut buf, &shared.candidate)?;
        }
    }
    Ok(buf)
}

/// Phase 2: the rows for `vpids` (a Uint32Array from this partition's own phase 1), in CALLER
/// order, as a ROW PACKET — `n: u32 LE`, then `n` framed rows exactly as [`query_keys`] frames
/// its inline section, in the same `shape`. Individually framed rather than one JSON array so the
/// coordinator splices them into the page by memcpy, never through a parser. An unknown vpid is
/// a loud error — the ids came from this same store moments ago, so a miss means the caller
/// mixed partitions or generations.
#[wasm_bindgen]
pub fn fetch_rows(vpids: &[u32], fields_json: &str, shape: &str, base_url: &str) -> Result<Vec<u8>, JsError> {
    let shape = parse_shape(shape).map_err(|m| JsError::new(&m))?;
    let fields = parse_fields(fields_json)?;
    with_store(|store| {
        let rows = store.fetch_rows(vpids, fields).map_err(js_err)?;
        let mut buf = Vec::with_capacity(4 + rows.len() * 2048);
        buf.extend_from_slice(&(rows.len() as u32).to_le_bytes());
        for row in &rows {
            write_framed_row(&mut buf, row, shape, base_url)?;
        }
        Ok(buf)
    })
}

// ─── JavaScript-spelled pages: the columnar shape (LOCAL PATCH, Cloudflare port, n11) ────────
//
// `/search?shape=columnar` (the site's own search and its `/random_search` preload) was written by
// JavaScript: the engine's rows went through `JSON.parse`, were inverted into one list per field,
// and came back out of `JSON.stringify`. That round trip is most of what a columnar page costs,
// and the bytes it produces differ from the engine's in one respect only: NUMBERS are spelled the
// way JavaScript spells them (`5.0` is `5`, `-0.0` is `0`, `1e21` is `1e+21`, a u64 past 2^53 is
// rounded). Everything below writes those bytes directly, so the page is assembled by memcpy
// (src/engine/columnar.ts's `assembleColumnar`) and stays byte-identical to what it replaced —
// `tests/engine/columnar-parity.test.ts` diffs the two.

/// A value's JSON exactly as `JSON.stringify(JSON.parse(serde_json::to_string(value)))` writes it.
///
/// Two things separate that from serde_json's own output:
///
/// - numbers, spelled by [`write_js_number`];
/// - object key ORDER: an object `JSON.parse` built lists its array-index keys ("0", "17") first,
///   ascending numerically, then the rest in insertion order — see [`JsEntries`].
///
/// String escaping already agrees: both escape `"`, `\` and the C0 controls (`\b \f \n \r \t` by
/// name, the rest as lowercase `\u00XX`), and neither escapes DEL, U+2028, U+2029 or anything
/// astral. A Rust string cannot hold the lone surrogate `JSON.stringify` would escape.
fn write_js_json(buf: &mut Vec<u8>, value: &serde_json::Value) {
    use serde_json::Value;
    match value {
        Value::Null => buf.extend_from_slice(b"null"),
        Value::Bool(true) => buf.extend_from_slice(b"true"),
        Value::Bool(false) => buf.extend_from_slice(b"false"),
        Value::Number(n) => write_js_number(buf, n),
        Value::String(s) => write_json_string(buf, s),
        Value::Array(items) => {
            buf.push(b'[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    buf.push(b',');
                }
                write_js_json(buf, item);
            }
            buf.push(b']');
        }
        Value::Object(map) => {
            buf.push(b'{');
            for (i, (key, item)) in JsEntries::of(map).enumerate() {
                if i > 0 {
                    buf.push(b',');
                }
                write_json_string(buf, key);
                buf.push(b':');
                write_js_json(buf, item);
            }
            buf.push(b'}');
        }
    }
}

/// serde_json's string escaping, which is `JSON.stringify`'s (see [`write_js_json`]).
fn write_json_string(buf: &mut Vec<u8>, s: &str) {
    // Writing into a Vec cannot fail.
    let _ = serde_json::to_writer(&mut *buf, s);
}

/// An object's entries in the order JavaScript enumerates a parsed object's own keys.
enum JsEntries<'a> {
    /// No array-index key: the map's own order, which is what insertion order was.
    Plain(serde_json::map::Iter<'a>),
    /// Array-index keys first, ascending by value; then the others in the map's order.
    Reordered(std::vec::IntoIter<(&'a String, &'a serde_json::Value)>),
}

impl<'a> JsEntries<'a> {
    fn of(map: &'a serde_json::Map<String, serde_json::Value>) -> Self {
        if !map.keys().any(|k| js_array_index(k).is_some()) {
            return JsEntries::Plain(map.iter());
        }
        let mut indexed: Vec<(u32, (&'a String, &'a serde_json::Value))> =
            map.iter().filter_map(|(k, v)| js_array_index(k).map(|i| (i, (k, v)))).collect();
        indexed.sort_unstable_by_key(|(i, _)| *i);
        let mut ordered: Vec<(&'a String, &'a serde_json::Value)> = indexed.into_iter().map(|(_, kv)| kv).collect();
        ordered.extend(map.iter().filter(|(k, _)| js_array_index(k).is_none()));
        JsEntries::Reordered(ordered.into_iter())
    }
}

impl<'a> Iterator for JsEntries<'a> {
    type Item = (&'a String, &'a serde_json::Value);
    fn next(&mut self) -> Option<Self::Item> {
        match self {
            JsEntries::Plain(it) => it.next(),
            JsEntries::Reordered(it) => it.next(),
        }
    }
}

/// `key` as an ECMAScript array index — the canonical decimal spelling of an integer in
/// `0..2^32 - 1` — or `None`. Those are the keys an object enumerates first.
fn js_array_index(key: &str) -> Option<u32> {
    let b = key.as_bytes();
    if b.is_empty() || b.len() > 10 || (b.len() > 1 && b[0] == b'0') || !b.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let value: u64 = key.parse().ok()?;
    u32::try_from(value).ok().filter(|&v| v != u32::MAX)
}

/// The largest magnitude below which every integer is exactly a JavaScript number.
const JS_MAX_SAFE_MAGNITUDE: u64 = 1 << 53;

/// A JSON number as `JSON.stringify` writes the value `JSON.parse` read from serde_json's spelling.
///
/// An integer JavaScript holds exactly is written as-is. One past 2^53 is not held exactly: the
/// parse rounds it to the nearest double (ties to even — which is also what `as f64` does), and
/// that double is what gets written.
fn write_js_number(buf: &mut Vec<u8>, n: &serde_json::Number) {
    if let Some(u) = n.as_u64() {
        if u <= JS_MAX_SAFE_MAGNITUDE {
            let _ = write!(buf, "{u}");
        } else {
            write_js_f64(buf, u as f64);
        }
    } else if let Some(i) = n.as_i64() {
        if i.unsigned_abs() <= JS_MAX_SAFE_MAGNITUDE {
            let _ = write!(buf, "{i}");
        } else {
            write_js_f64(buf, i as f64);
        }
    } else if let Some(f) = n.as_f64() {
        write_js_f64(buf, f);
    }
}

/// A double as ECMAScript's Number::toString writes it (ECMA-262 §6.1.6.1.20), which is what
/// `JSON.stringify` writes for a finite number; NaN and the infinities are `null`.
///
/// The DIGITS are the shortest that round-trip — Rust's `{:e}` and JavaScript both produce the
/// shortest, closest decimal — so only the LAYOUT is JavaScript's own: with `k` digits and the
/// decimal point `n` places from the left of them (value = 0.d₁d₂…dₖ × 10ⁿ),
///
/// - `k ≤ n ≤ 21`: the digits then `n - k` zeros (`5`, and `1e20` is `100000000000000000000`);
/// - `0 < n ≤ 21`: a point after `n` digits (`12.5`);
/// - `-6 < n ≤ 0`: `0.`, `-n` zeros, the digits (`0.5`, `0.000001`);
/// - otherwise an exponent, always signed: `1e+21`, `1.5e-7`.
///
/// `-0` is `0`, as JavaScript writes it.
fn write_js_f64(buf: &mut Vec<u8>, x: f64) {
    if !x.is_finite() {
        buf.extend_from_slice(b"null");
        return;
    }
    if x == 0.0 {
        buf.push(b'0');
        return;
    }
    let mut sci = ShortText::default();
    // `{:e}` with no precision is the shortest round-trip form: `d[.ddd]e[-]x`.
    let _ = std::fmt::Write::write_fmt(&mut sci, format_args!("{:e}", x.abs()));
    let text = sci.as_bytes();
    let Some(e_at) = text.iter().position(|&c| c == b'e') else {
        // Unreachable: `{:e}` always writes an exponent.
        buf.extend_from_slice(text);
        return;
    };
    let exponent: i32 = std::str::from_utf8(&text[e_at + 1..]).ok().and_then(|t| t.parse().ok()).unwrap_or(0);
    let mut digits = [0u8; 20];
    let mut k = 0usize;
    for &c in &text[..e_at] {
        if c.is_ascii_digit() && k < digits.len() {
            digits[k] = c;
            k += 1;
        }
    }
    if k > 0 && !(digits[k - 1] - b'0').is_multiple_of(2) {
        k = js_even_tie(x.abs(), &mut digits, k, exponent);
    }
    let digits = &digits[..k];
    let k = k as i32;
    let n = exponent + 1;
    if x < 0.0 {
        buf.push(b'-');
    }
    if k <= n && n <= 21 {
        buf.extend_from_slice(digits);
        buf.resize(buf.len() + (n - k) as usize, b'0');
    } else if 0 < n && n <= 21 {
        buf.extend_from_slice(&digits[..n as usize]);
        buf.push(b'.');
        buf.extend_from_slice(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        buf.extend_from_slice(b"0.");
        buf.resize(buf.len() + (-n) as usize, b'0');
        buf.extend_from_slice(digits);
    } else {
        buf.push(digits[0]);
        if k > 1 {
            buf.push(b'.');
            buf.extend_from_slice(&digits[1..]);
        }
        let e = n - 1;
        let _ = write!(buf, "e{}{}", if e < 0 { '-' } else { '+' }, e.unsigned_abs());
    }
}

/// The one place the DIGITS differ: when two shortest `k`-digit decimals are EXACTLY as close to
/// `ax` and both read back as it, ECMAScript takes the one whose last digit is even (Number::toString
/// step 5: "if there are two such possible values of s, choose the one that is even"), where Rust's
/// shortest formatter takes the upper — `2^-25` is `2.9802322387695312e-8` in V8 and `…313e-8` in
/// Rust. A tie needs `ax`'s exact expansion to be the midpoint, k + 1 digits ending in 5, so this is
/// called only for an odd last digit and returns at the first cheap check that fails; the exact
/// expansion (a double has at most 767 significant digits) is formatted only for a real candidate.
///
/// Rewrites `digits` to the even neighbour when that is JavaScript's answer, and returns the digit
/// count.
fn js_even_tie(ax: f64, digits: &mut [u8; 20], k: usize, exponent: i32) -> usize {
    let near = format!("{ax:.k$e}"); // k + 1 significant digits, exactly rounded
    let Some((mantissa, exp)) = near.split_once('e') else { return k };
    if exp.parse::<i32>().ok() != Some(exponent) {
        return k;
    }
    let near_digits: Vec<u8> = mantissa.bytes().filter(u8::is_ascii_digit).collect();
    if near_digits.len() != k + 1 || near_digits[k] != b'5' {
        return k;
    }
    let exact = format!("{ax:.767e}");
    let mut exact_digits = exact.split_once('e').map_or("", |(m, _)| m).bytes().filter(u8::is_ascii_digit);
    if !near_digits.iter().all(|&d| exact_digits.next() == Some(d)) || exact_digits.any(|d| d != b'0') {
        return k;
    }
    // A true midpoint between `lower` and `lower + 1` in the last place.
    let lower = &near_digits[..k];
    let mut upper = lower.to_vec();
    let mut i = k;
    loop {
        if i == 0 {
            return k; // 99…9 + 1 carries into another digit: not a pair of k-digit decimals
        }
        i -= 1;
        if upper[i] == b'9' {
            upper[i] = b'0';
        } else {
            upper[i] += 1;
            break;
        }
    }
    let even: &[u8] = if (lower[k - 1] - b'0').is_multiple_of(2) { lower } else { &upper };
    if even == &digits[..k] {
        return k;
    }
    // Only if it reads back as `ax` — at a power of two the spacing below is half the spacing above.
    let text = format!("{}e{}", std::str::from_utf8(even).unwrap_or("0"), exponent - (k as i32 - 1));
    if text.parse::<f64>().ok() != Some(ax) {
        return k;
    }
    digits[..k].copy_from_slice(even);
    let mut kept = k;
    while kept > 1 && digits[kept - 1] == b'0' {
        kept -= 1;
    }
    kept
}

/// A fixed stack buffer for one formatted double (`{:e}` of an f64 is at most 24 bytes).
#[derive(Default)]
struct ShortText {
    bytes: [u8; 32],
    len: usize,
}

impl ShortText {
    fn as_bytes(&self) -> &[u8] {
        &self.bytes[..self.len]
    }
}

impl std::fmt::Write for ShortText {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        let end = self.len + s.len();
        if end > self.bytes.len() {
            return Err(std::fmt::Error);
        }
        self.bytes[self.len..end].copy_from_slice(s.as_bytes());
        self.len = end;
        Ok(())
    }
}

/// One row as a [`RowShape::Columns`] frame body: `nfields: u16`, then each value as
/// `vlen: u32 LE` + its JavaScript-spelled JSON, in the order JavaScript enumerates the row's keys
/// (which, for the engine's field names, is the map's sorted order — the order `columnKeys` in
/// src/engine/columnar.ts derives from the request's fields). The keys themselves are NOT
/// written: every row of a page carries the same ones, so the assembler writes them once.
fn write_columns_frame(buf: &mut Vec<u8>, map: &serde_json::Map<String, serde_json::Value>) -> Result<(), String> {
    let nfields = u16::try_from(map.len()).map_err(|_| format!("a column frame holds at most 65535 fields, not {}", map.len()))?;
    buf.extend_from_slice(&nfields.to_le_bytes());
    for (_, value) in JsEntries::of(map) {
        let at = buf.len();
        buf.extend_from_slice(&[0u8; 4]);
        write_js_json(buf, value);
        let len = u32::try_from(buf.len() - at - 4).map_err(|_| "a column value exceeds u32 length".to_owned())?;
        buf[at..at + 4].copy_from_slice(&len.to_le_bytes());
    }
    Ok(())
}

/// The shapes a whole-page export writes: `"rows"` ([`RowShape::JsRows`] — JavaScript's spelling,
/// unlike the gather's `"rows"`) or `"columns"`.
fn parse_page_shape(shape: &str) -> Result<RowShape, String> {
    match shape {
        "rows" => Ok(RowShape::JsRows),
        "columns" => Ok(RowShape::Columns),
        other => Err(format!("unknown page shape {other:?}: expected \"rows\" or \"columns\"")),
    }
}

/// `rows` as a row packet — `n: u32 LE`, then each row framed as [`write_framed_row`] frames it.
fn page_packet(rows: &[serde_json::Value], shape: RowShape, prefix: &[u8]) -> Result<Vec<u8>, JsError> {
    let mut buf = Vec::with_capacity(prefix.len() + 4 + rows.len() * 512);
    buf.extend_from_slice(prefix);
    buf.extend_from_slice(&u32::try_from(rows.len()).unwrap_or(u32::MAX).to_le_bytes());
    for row in rows {
        write_framed_row(&mut buf, row, shape, "")?;
    }
    Ok(buf)
}

/// The same query as [`query`], answered as `total: u32 LE` followed by a row packet of the page
/// in `shape` (see [`parse_page_shape`]) — the single-store `/search?shape=columnar`.
///
/// Its own export rather than [`query_keys`] + [`fetch_rows`]: those answer a page at `offset` by
/// fetching all `offset + limit` keys first, and a deep page would pay for every row before it.
#[wasm_bindgen]
pub fn query_shaped(filter_tree_json: &str, opts_json: &str, shape: &str) -> Result<Vec<u8>, JsError> {
    let shape = parse_page_shape(shape).map_err(|m| JsError::new(&m))?;
    let opts = QueryOptions::from_json_str(opts_json).map_err(js_err)?;
    with_store(|store| {
        let out = store.query(filter_tree_json, &opts).map_err(js_err)?;
        let total = u32::try_from(out.total).unwrap_or(u32::MAX);
        page_packet(&out.rows, shape, &total.to_le_bytes())
    })
}

/// [`random_search`]'s draw — same arguments, same seed semantics, the same rows — answered as a
/// row packet in `shape` (see [`parse_page_shape`]), for `/random_search` and `/cards/random`.
/// Both routes' callers wrote the draw through `JSON.stringify`, so `"rows"` is JavaScript's
/// spelling too: the joined frames are the bytes they wrote.
#[wasm_bindgen]
pub fn random_search_shaped(
    n: u32,
    seed: u64,
    filter_tree_json: &str,
    fields_json: &str,
    shape: &str,
) -> Result<Vec<u8>, JsError> {
    let shape = parse_page_shape(shape).map_err(|m| JsError::new(&m))?;
    let fields = parse_fields(fields_json)?;
    let filter: Option<serde_json::Value> = if filter_tree_json.is_empty() || filter_tree_json == "null" {
        None
    } else {
        Some(serde_json::from_str(filter_tree_json).map_err(|e| JsError::new(&format!("bad filter JSON: {e}")))?)
    };
    with_store(|store| {
        let rows = store.sample_preferred(n as usize, seed, filter.as_ref(), fields).map_err(js_err)?;
        page_packet(&rows, shape, &[])
    })
}

/// Rows given as a JSON array, written as a row packet in `shape` — FOR THE PARITY TEST
/// (tests/engine/columnar-parity.test.ts), which diffs it against `serializeCards` over rows
/// built to break the writer. Needs no store; not on any request path.
#[wasm_bindgen]
pub fn shaped_frames_from_rows(rows_json: &str, shape: &str) -> Result<Vec<u8>, JsError> {
    let shape = parse_page_shape(shape).map_err(|m| JsError::new(&m))?;
    let rows: Vec<serde_json::Value> =
        serde_json::from_str(rows_json).map_err(|e| JsError::new(&format!("rows are not a JSON array: {e}")))?;
    page_packet(&rows, shape, &[])
}

/// `values` as a JSON array in JavaScript's spelling — FOR THE PARITY TEST, which feeds it
/// doubles by their bits (a JSON round trip would let serde_json's best-effort float parse move
/// the value it is testing) and compares against `JSON.stringify`. Not on any request path.
#[wasm_bindgen]
pub fn js_spelled_numbers(values: &[f64]) -> String {
    let mut buf = Vec::with_capacity(values.len() * 24 + 2);
    buf.push(b'[');
    for (i, &v) in values.iter().enumerate() {
        if i > 0 {
            buf.push(b',');
        }
        write_js_f64(&mut buf, v);
    }
    buf.push(b']');
    String::from_utf8(buf).unwrap_or_default()
}

#[cfg(test)]
mod js_spelling_tests {
    use super::*;

    fn js(x: f64) -> String {
        let mut buf = Vec::new();
        write_js_f64(&mut buf, x);
        String::from_utf8(buf).expect("utf8")
    }

    fn js_value(v: &serde_json::Value) -> String {
        let mut buf = Vec::new();
        write_js_json(&mut buf, v);
        String::from_utf8(buf).expect("utf8")
    }

    /// Every layout branch of Number::toString, spelled as V8 spells it.
    #[test]
    fn doubles_are_spelled_as_javascript_spells_them() {
        let table: &[(f64, &str)] = &[
            (5.0, "5"),
            (-5.0, "-5"),
            (0.0, "0"),
            (-0.0, "0"),
            (0.5, "0.5"),
            (12.5, "12.5"),
            (-0.25, "-0.25"),
            (1e20, "100000000000000000000"),
            (123456789012345680000.0, "123456789012345680000"),
            (1e21, "1e+21"),
            (1.5e21, "1.5e+21"),
            (1e-6, "0.000001"),
            (1.5e-6, "0.0000015"),
            (1e-7, "1e-7"),
            (1.5e-7, "1.5e-7"),
            (-1.5e-7, "-1.5e-7"),
            (f64::MAX, "1.7976931348623157e+308"),
            (f64::MIN_POSITIVE, "2.2250738585072014e-308"),
            (5e-324, "5e-324"),
            (0.1 + 0.2, "0.30000000000000004"),
            (9007199254740993.0, "9007199254740992"),
            // Exact midpoints of two shortest candidates: JavaScript takes the even one.
            (2f64.powi(-25), "2.9802322387695312e-8"),
            (6_632_827_120_354_249.0 / 4.0, "1658206780088562.2"),
            (-429_276_287_732_437.0 / 16.0, "-26829767983277.312"),
            (f64::NAN, "null"),
            (f64::INFINITY, "null"),
            (f64::NEG_INFINITY, "null"),
        ];
        for &(x, want) in table {
            assert_eq!(js(x), want, "{x:e}");
        }
    }

    #[test]
    fn integers_past_two_to_the_53_round_as_a_javascript_parse_rounds_them() {
        let v: serde_json::Value = serde_json::from_str(
            "[9007199254740992,9007199254740993,-9007199254740993,18446744073709551615,-9223372036854775808,5.0,-0.0]",
        )
        .expect("json");
        assert_eq!(
            js_value(&v),
            "[9007199254740992,9007199254740992,-9007199254740992,18446744073709552000,-9223372036854776000,5,0]"
        );
    }

    #[test]
    fn array_index_keys_enumerate_first_as_a_parsed_object_does() {
        let v: serde_json::Value = serde_json::from_str(r#"{"b":1,"10":2,"a":3,"9":4,"01":5,"4294967295":6,"4294967294":7}"#)
            .expect("json");
        // serde_json's map is sorted: 01, 10, 4294967294, 4294967295, 9, a, b. JavaScript lists
        // the array indices (9, 10, 4294967294 — not 01, not 2^32 - 1) first, by value.
        assert_eq!(js_value(&v), r#"{"9":4,"10":2,"4294967294":7,"01":5,"4294967295":6,"a":3,"b":1}"#);
    }

    /// The columnar keys are derived in TypeScript by SORTING the requested fields, which is right
    /// only while the engine's rows iterate in sorted key order — i.e. while serde_json's map is a
    /// BTreeMap. A dependency turning on serde_json's `preserve_order` feature would flip it to
    /// insertion order workspace-wide and silently permute every columnar page; this fails first.
    #[test]
    fn engine_rows_iterate_in_sorted_key_order() {
        let mut map = serde_json::Map::new();
        for key in ["type_line", "cmc", "name", "a"] {
            map.insert(key.to_owned(), serde_json::Value::Null);
        }
        let keys: Vec<&str> = map.keys().map(String::as_str).collect();
        assert_eq!(keys, ["a", "cmc", "name", "type_line"]);
    }

    #[test]
    fn a_columns_frame_is_nfields_then_length_prefixed_values() {
        let v: serde_json::Value =
            serde_json::from_str(r#"{"name":"Fire // Ice","cmc":4.0,"legal":{"modern":"legal"},"p":null}"#).expect("json");
        let serde_json::Value::Object(map) = v else { unreachable!() };
        let mut buf = Vec::new();
        write_columns_frame(&mut buf, &map).expect("frame");
        let mut want = vec![4u8, 0];
        for value in ["4", r#"{"modern":"legal"}"#, r#""Fire // Ice""#, "null"] {
            want.extend_from_slice(&(value.len() as u32).to_le_bytes());
            want.extend_from_slice(value.as_bytes());
        }
        assert_eq!(buf, want);
        assert!(parse_page_shape("cards").is_err());
        assert!(matches!(parse_shape("columns"), Ok(RowShape::Columns)));
        assert!(parse_shape("js_rows").is_err());
    }
}

/// The sort-key layout version this build emits (the first byte of every key). The gather
/// refuses to merge streams whose versions differ — a mixed-generation fan-out must fail loudly,
/// not return a silently misordered page.
#[wasm_bindgen]
pub fn sort_key_version() -> u8 {
    card_engine::SORT_KEY_VERSION
}

/// The scores-bearing fuzzy surface for the cross-partition FLOOR/LEAD race: this partition's
/// top `k` distinct (card, name) candidate classes clearing `floor`, packed little-endian:
///
/// ```text
/// n: u32, then n of:
///   score: f32 LE
///   oracle_id: 16 bytes (the uuid's big-endian byte order — render as the canonical
///              hyphenated string; all zeros = unset)
///   vpid: u32 LE (partition-local; meaningful only against THIS loaded store)
///   served: u8 (1 = a printing a default search shows, 0 = the card is extras-only; the
///           race's tiebreak on a score tie, so the served card of a shared name leads)
///   namelen: u16 LE, then namelen bytes of the folded name (UTF-8)
/// then, AFTER the n candidates, n of (backlog x25):
///   first_released: u32 LE (the day the card was first printed, yyyymmdd; 0 = unknown), in the
///                   candidates' order — the race's tiebreak after `served`
/// ```
///
/// The trailer rides after the records, so a reader that knows only the records (a router on the
/// build before x25) reads them unchanged and ignores it.
///
/// The gather races the UNION of every partition's candidates with the engine's own rule:
/// global best by (score, served, first printed, name), all descending; runner-up = best candidate
/// differing from it in BOTH folded name and oracle_id (a card never competes with itself, two
/// cards sharing a name are one answer); `hit` iff best − runner ≥ LEAD (the port's LEAD is 0, so
/// always), then the winning partition's own fuzzy_card_by_name — whose local race the global
/// winner provably also wins — materializes the card.
///
/// `set_code` ("" for none) is `fuzzy_card_by_name`'s: the same set-scoped pool, so the global race
/// and the winner's local one stay one race.
#[wasm_bindgen]
pub fn fuzzy_candidates(name: &str, set_code: &str, floor: f32, k: u32) -> Result<Vec<u8>, JsError> {
    let set = if set_code.is_empty() { None } else { Some(set_code) };
    with_store(|store| {
        let out = store.fuzzy_candidates_in(name, set, floor, k as usize);
        let mut buf = Vec::with_capacity(4 + out.len() * 40);
        buf.extend_from_slice(&(out.len() as u32).to_le_bytes());
        for c in &out {
            buf.extend_from_slice(&c.score.to_le_bytes());
            // The hyphenated uuid's 16 bytes (hex pairs in order); all zeros for "" (unset).
            let mut oracle = [0u8; 16];
            let mut nibbles = c.oracle_id.bytes().filter_map(|b| (b as char).to_digit(16).map(|d| d as u8));
            for slot in &mut oracle {
                match (nibbles.next(), nibbles.next()) {
                    (Some(hi), Some(lo)) => *slot = (hi << 4) | lo,
                    _ => {
                        oracle = [0u8; 16];
                        break;
                    }
                }
            }
            buf.extend_from_slice(&oracle);
            buf.extend_from_slice(&c.vpid.to_le_bytes());
            // The race's score-tie tiebreak: 1 when the vpid is a printing a default search shows.
            buf.push(u8::from(c.served));
            let len = u16::try_from(c.folded_name.len()).map_err(|_| JsError::new("name exceeds u16 length"))?;
            buf.extend_from_slice(&len.to_le_bytes());
            buf.extend_from_slice(c.folded_name.as_bytes());
        }
        for c in &out {
            buf.extend_from_slice(&c.first_released.to_le_bytes());
        }
        Ok(buf)
    })
}

/// `/cards/named?fuzzy=` against THIS store in one call (LOCAL PATCH, Cloudflare port; backlog
/// n7): the exact stage, the typo stage and the containment stage together, so the partitioned
/// router asks each partition ONCE where it used to ask every partition three times over three
/// sequential rounds (probes, then fuzzy candidates plus the winner's materialize, then
/// containment).
///
/// Every section is written by the export that answers that stage alone, called here with the
/// same arguments, so the bundle cannot drift from them:
///
/// ```text
/// header_len: u32 LE, header: header_len bytes of JSON —
///   {"exact": <exact_name_probe(folded, set_code, fields)>,
///    "fuzzy": <fuzzy_card_by_name(folded, set_code, floor, lead, weak_below, fields)> or null,
///    "contained": <cards_containing_all_words(words, set_code, limit, fields)> or null}
/// then the fuzzy_candidates(folded, set_code, floor, k) packet unchanged, or nothing
/// ```
///
/// A stage whose answer the router can never read is SKIPPED, which is what keeps one call no
/// dearer than the stages it replaces:
///
/// - This store ranks the needle exactly (`rank` non-null): nothing else is computed. Some
///   partition then has an exact rank, so the router's exact stage is certain to answer, and the
///   typo and containment stages never run anywhere. `fuzzy` and `contained` are null and there
///   are no candidate bytes.
/// - Otherwise the candidates are always computed (the router races every partition's). If the
///   best of them scores at or above `weak_below`, containment is skipped: the global winner
///   scores at least that much, so the global race is a STRONG hit or ambiguous, and neither ever
///   asks containment. `contained` is null. (Candidates are score-descending, so the best is the
///   first.)
/// - If every local candidate is WEAK (backlog n14), containment runs too, beside the typo stage:
///   the global winner may be weak as well, and a weak winner loses to the one card that carries
///   every query word — which the router can only tell from EVERY partition's containment, in the
///   same single round. Which partitions compute it is decided locally, without a second round: a
///   partition holding a strong candidate knows the global winner is strong; one holding only
///   weak ones cannot know it is not, so it computes containment.
/// - With NO candidate, the local race is a miss by construction (`fuzzy_name_match` and
///   `fuzzy_candidates` offer the same scores against the same floor), so `fuzzy` is the miss
///   `fuzzy_card_by_name` would write, built by the same `json!` — without a second scan — and
///   containment runs.
///
/// `fuzzy` is this store's own local race, and the router uses it only when this partition wins
/// the global race: its local race is a sub-race the global winner also leads, which is the
/// materialize call the three-round router made to the winning partition.
///
/// `set_code` scopes all three stages alike — the typo stage's candidate pool included, which is
/// what keeps the skip rules sound under a set: a candidate here is a card IN the set, so a strong
/// global leader is still an answer in the set and containment is still unreachable.
///
/// `limit` is containment's; the route asks for 2 and reads two DISTINCT names as ambiguous.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn named_fuzzy_bundle(
    folded: &str,
    set_code: &str,
    floor: f32,
    lead: f32,
    weak_below: f32,
    k: u32,
    words_json: &str,
    limit: u32,
    fields_json: &str,
) -> Result<Vec<u8>, JsError> {
    let exact = exact_name_probe(folded, set_code, fields_json)?;
    // `exact_name_probe` writes `{"rank":null,` exactly when the needle ranks nowhere here.
    let ranked = !exact.starts_with(r#"{"rank":null,"#);
    let (fuzzy, contained, candidates) = if ranked {
        (None, None, Vec::new())
    } else {
        let candidates = fuzzy_candidates(folded, set_code, floor, k)?;
        if candidates.get(..4).is_some_and(|n| n != [0u8; 4]) {
            let fuzzy = fuzzy_card_by_name(folded, set_code, floor, lead, weak_below, fields_json)?;
            let contained = if best_candidate_score(&candidates) < weak_below {
                Some(cards_containing_all_words(words_json, set_code, limit, fields_json)?)
            } else {
                None
            };
            (Some(fuzzy), contained, candidates)
        } else {
            let miss = serde_json::json!({ "status": "miss", "card": serde_json::Value::Null }).to_string();
            let contained = cards_containing_all_words(words_json, set_code, limit, fields_json)?;
            (Some(miss), Some(contained), candidates)
        }
    };
    let header = format!(
        r#"{{"exact":{exact},"fuzzy":{},"contained":{}}}"#,
        fuzzy.as_deref().unwrap_or("null"),
        contained.as_deref().unwrap_or("null"),
    );
    let header_len = u32::try_from(header.len()).map_err(|_| JsError::new("bundle header exceeds u32 length"))?;
    let mut buf = Vec::with_capacity(4 + header.len() + candidates.len());
    buf.extend_from_slice(&header_len.to_le_bytes());
    buf.extend_from_slice(header.as_bytes());
    buf.extend_from_slice(&candidates);
    Ok(buf)
}

/// The best score in a non-empty `fuzzy_candidates` packet: its first candidate's, the f32 right
/// after the count, since the packet is score-descending.
fn best_candidate_score(packet: &[u8]) -> f32 {
    packet.get(4..8).map_or(0.0, |b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod named_fuzzy_bundle_tests {
    use super::*;

    /// The port's FUZZY_SIMILARITY_FLOOR and FUZZY_SIMILARITY_LEAD (src/engine/types.ts).
    const FLOOR: f32 = 0.55;
    const LEAD: f32 = 0.0;
    /// A POSITIVE weak line, so every skip rule of the bundle is exercised: the port passes 0
    /// since backlog x25 (FUZZY_WEAK_BELOW), which is the "no line" case below.
    const WEAK: f32 = 0.7;
    const K: u32 = 8;
    const LIMIT: u32 = 2;
    const FIELDS: &str = r#"["name", "scryfall_id", "oracle_id", "set_code", "collector_number"]"#;

    /// A store where every stage has something to find: whole names, a name several others
    /// contain, near-misses a typo lands between, and two sets.
    fn load_names_store() {
        let mk = |i: usize, name: &str, set: &str| {
            serde_json::json!({
                "card_name": name,
                "card_name_folded": name.to_lowercase(),
                "oracle_id": format!("99999999-9999-4999-8999-{i:012}"),
                "scryfall_id": format!("aaaaaaaa-aaaa-4aaa-8aaa-{i:012}"),
                "card_set_code": set,
                "set_name": "Test Set",
                "collector_number": format!("{i}"),
                "oracle_text": "Do the thing.",
                "type_line": "Instant",
                "card_types": ["Instant"],
                "card_legalities": {"vintage": "legal"},
                "card_colors": {"R": true},
                "card_color_identity": {"R": true},
                "edhrec_rank": 100 + i,
                "prefer_score": 100.0,
            })
        };
        let names = [
            ("Lightning Bolt", "lea"),
            ("Lightning Helix", "rav"),
            ("Chain Lightning", "leg"),
            ("Counterspell", "lea"),
            ("Shock", "m19"),
            ("Shocker", "m19"),
            ("Bolt of Fire", "tst"),
        ];
        let mut builder = card_engine::StoreBuilder::new();
        for (i, (name, set)) in names.iter().enumerate() {
            builder.add_card(&mk(i + 1, name, set)).expect("add");
        }
        let mut bytes = Vec::new();
        builder.finish_to_writer(&mut bytes).expect("finish");
        init_store(&bytes).expect("load");
    }

    fn words_of(folded: &str) -> String {
        let words: Vec<&str> =
            folded.split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '\'')).filter(|w| !w.is_empty()).collect();
        serde_json::to_string(&words).expect("words")
    }

    /// Which stages a bundle computed, read off the bundle itself.
    #[derive(Debug, PartialEq)]
    enum Ran {
        ExactOnly,
        ExactAndFuzzy,
        /// Every local candidate is weak: the typo stage AND containment (backlog n14).
        WeakFuzzyAndContainment,
        AllThree,
    }

    /// The best local candidate's score, from the store itself rather than the packet.
    fn best_score(folded: &str, set: &str) -> Option<f32> {
        let set = if set.is_empty() { None } else { Some(set) };
        with_store(|store| Ok(store.fuzzy_candidates_in(folded, set, FLOOR, K as usize)))
            .expect("candidates")
            .iter()
            .map(|c| c.score)
            .reduce(f32::max)
    }

    /// THE BUNDLE IS THE SEPARATE EXPORTS, byte for byte: its header's sections are exactly what
    /// `exact_name_probe`, `fuzzy_card_by_name` and `cards_containing_all_words` answer on their
    /// own, and its tail is exactly `fuzzy_candidates`' packet — for every stage the skip rules
    /// keep, and the skipped ones are exactly the ones the rules name.
    #[test]
    fn the_bundle_is_the_separate_exports_byte_for_byte() {
        load_names_store();
        let needles = [
            ("lightning bolt", ""),     // a whole name: exact only
            ("lightning bolt", "lea"),  // ... within its set
            ("lightning bolt", "m19"),  // a set it is not in: no rank, and no candidate IN m19
            ("lihgtning bolt", ""),     // a WEAK typo (0.556): containment too
            ("lihgtning bolt", "lea"),  // a typo within a set the card is in
            ("lihgtning bolt", "rav"),  // ... and one it is not: Lightning Helix is, but too far
            ("shokc", "m19"),           // a set-scoped typo race between two near names
            ("counterspel", ""),        // a strong typo (0.786)
            ("shock", "m19"),           // exact, beside a near name
            ("shokc", ""),              // a typo between two near names
            ("lightning", ""),          // no typo candidate: containment, two names
            ("helix", ""),              // containment, one name
            ("bolt", "tst"),            // containment within a set
            ("zzzz qqqq", ""),          // nothing anywhere
        ];
        let mut seen = Vec::new();
        for (folded, set) in needles {
            let words = words_of(folded);
            let bundle =
                named_fuzzy_bundle(folded, set, FLOOR, LEAD, WEAK, K, &words, LIMIT, FIELDS).expect("bundle");
            let header_len = u32::from_le_bytes(bundle[..4].try_into().expect("u32")) as usize;
            let header = std::str::from_utf8(&bundle[4..4 + header_len]).expect("utf8 header");
            let tail = &bundle[4 + header_len..];

            let probe = exact_name_probe(folded, set, FIELDS).expect("probe");
            let candidates = fuzzy_candidates(folded, set, FLOOR, K).expect("candidates");
            let fuzzy = fuzzy_card_by_name(folded, set, FLOOR, LEAD, WEAK, FIELDS).expect("fuzzy");
            let contained = cards_containing_all_words(&words, set, LIMIT, FIELDS).expect("contained");
            let rank_is_null = serde_json::from_str::<serde_json::Value>(&probe).expect("probe JSON")["rank"].is_null();
            let best = best_score(folded, set);

            let (ran, expected) = if !rank_is_null {
                (Ran::ExactOnly, (format!(r#"{{"exact":{probe},"fuzzy":null,"contained":null}}"#), Vec::new()))
            } else if best.is_some_and(|b| b >= WEAK) {
                (Ran::ExactAndFuzzy, (format!(r#"{{"exact":{probe},"fuzzy":{fuzzy},"contained":null}}"#), candidates))
            } else if best.is_some() {
                (
                    Ran::WeakFuzzyAndContainment,
                    (format!(r#"{{"exact":{probe},"fuzzy":{fuzzy},"contained":{contained}}}"#), candidates),
                )
            } else {
                // The skipped fuzzy_card_by_name would have answered exactly the miss written.
                (Ran::AllThree, (format!(r#"{{"exact":{probe},"fuzzy":{fuzzy},"contained":{contained}}}"#), candidates))
            };
            assert_eq!(header, expected.0, "{folded:?} set={set:?}: header sections");
            assert_eq!(tail, &expected.1[..], "{folded:?} set={set:?}: candidate bytes");
            if ran == Ran::AllThree {
                assert!(
                    serde_json::from_str::<serde_json::Value>(&fuzzy).expect("fuzzy JSON")["status"] == "miss",
                    "{folded:?}: no candidate must mean a local miss"
                );
            }
            seen.push(ran);
        }
        unload_store().expect("unload");
        // Every skip rule was exercised, so none of the branches is untested.
        for branch in [Ran::ExactOnly, Ran::ExactAndFuzzy, Ran::WeakFuzzyAndContainment, Ran::AllThree] {
            assert!(seen.contains(&branch), "no needle took the {branch:?} branch: {seen:?}");
        }
    }

    /// THE SKIP RULE IS THE WEAK LINE (backlog n14): a partition skips containment only when its
    /// best typo candidate scores at or above `weak_below`, and then its own race reads "hit"; under
    /// it the bundle carries containment beside a "weak" race. The same needle moves across the
    /// rule as the line moves across its score.
    #[test]
    fn a_partition_skips_containment_only_at_or_above_the_weak_line() {
        load_names_store();
        let section = |folded: &str, weak_below: f32| {
            let bundle =
                named_fuzzy_bundle(folded, "", FLOOR, LEAD, weak_below, K, &words_of(folded), LIMIT, FIELDS).expect("bundle");
            let header_len = u32::from_le_bytes(bundle[..4].try_into().expect("u32")) as usize;
            let header: serde_json::Value = serde_json::from_slice(&bundle[4..4 + header_len]).expect("header JSON");
            (header["fuzzy"]["status"].as_str().unwrap_or("").to_owned(), header["contained"].is_array())
        };
        let best = best_score("lihgtning bolt", "").expect("a candidate");
        assert!(best < WEAK, "{best}");
        // Weak: the race still names its card, and containment rides along.
        assert_eq!(section("lihgtning bolt", WEAK), ("weak".to_owned(), true));
        // At the line exactly the candidate is strong: no containment.
        assert_eq!(section("lihgtning bolt", best), ("hit".to_owned(), false));
        // No line (0.0) is the n7 bundle: any candidate skips containment.
        assert_eq!(section("lihgtning bolt", 0.0), ("hit".to_owned(), false));
        // A strong typo skips it under a line.
        assert!(best_score("counterspel", "").expect("a candidate") >= WEAK);
        assert_eq!(section("counterspel", WEAK), ("hit".to_owned(), false));
        unload_store().expect("unload");
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;

    /// The next load refills the LAST store's allocation instead of asking for a new one — which
    /// the allocator cannot serve from the freed block, so linear memory would grow by a whole
    /// store on every publish swap. A request the spare cannot hold gets a fresh buffer.
    #[test]
    fn a_load_refills_the_spare_buffer() {
        let mut first = store_buffer(1_000).unwrap();
        let ptr = first.as_ptr();
        assert!(first.capacity() >= 1_000 + 1_000 / 32, "fresh buffers carry headroom");
        first.extend_from_slice(&[7u8; 1_000]);
        SPARE.with(|s| *s.borrow_mut() = Some(first));

        // The next generation, a little larger, still fits the headroom.
        let second = store_buffer(1_020).unwrap();
        assert_eq!(second.as_ptr(), ptr, "the spare was not reused");
        assert!(second.is_empty(), "a reused buffer must start empty");
        let cap = second.capacity();
        SPARE.with(|s| *s.borrow_mut() = Some(second));

        let bigger = store_buffer(cap + 1).unwrap();
        assert!(bigger.capacity() > cap);
        assert!(SPARE.with(|s| s.borrow().is_none()), "an outgrown spare is let go, not kept beside");
    }

    /// A borrow left behind by a trapped call (simulated here by leaking a guard, which is exactly
    /// what panic=abort does) makes every later slot access answer the POISONED error instead of
    /// panicking — a second trap — so the JS shim can drop the instance and start a fresh one.
    #[test]
    fn a_leaked_borrow_is_reported_as_poisoned_not_trapped() {
        // The guard's borrow is never released, like a trap mid-call. Test threads are per-test,
        // so the poisoned thread-local dies with this test.
        SPARE.with(|s| std::mem::forget(s.borrow_mut()));
        let err = store_buffer(16).expect_err("a held spare slot must not be reused");
        assert!(err.starts_with(POISONED_PREFIX), "{err}");
        let err = recycle(AlignedVec::new()).expect_err("nor written");
        assert!(err.starts_with(POISONED_PREFIX), "{err}");
    }

    /// A load that FAILS keeps its buffer as the spare: a corrupt gzip stream, a short raw load,
    /// an archive with a foreign header, and a load the caller abandoned without `finish` all
    /// leave the next load refilling the same allocation. Dropping it instead grew linear memory
    /// by a whole partition per attempt, which is what turned "this partition's chunks are gone"
    /// into an isolate reset loop.
    #[test]
    fn a_failed_load_recycles_its_buffer() {
        // Corrupt gzip: begin, feed garbage, finish fails, spare holds a buffer of the declared size.
        SPARE.with(|s| *s.borrow_mut() = None);
        begin_store_load_gzip(4_000).expect("begin gzip");
        let _ = store_load_gzip_chunk_inner(b"this is not a gzip stream at all");
        assert!(finish_store_load_gzip_inner().is_err());
        let spare_ptr = SPARE.with(|s| s.borrow().as_ref().map(|b| (b.as_ptr(), b.capacity())));
        let (ptr, cap) = spare_ptr.expect("the failed gzip load's buffer was dropped, not recycled");
        assert!(cap >= 4_000);
        assert!(GZ_BUF.with(|b| b.borrow().is_none()));
        assert!(GZ_LOADING.with(|g| g.borrow().is_none()));

        // Short raw load: the same buffer is refilled, then recycled again on the length error.
        begin_store_load(4_000).expect("begin raw");
        store_load_chunk_inner(&[1u8; 10]).expect("chunk");
        assert!(finish_store_load_inner().is_err());
        assert_eq!(SPARE.with(|s| s.borrow().as_ref().map(|b| b.as_ptr())), Some(ptr));

        // Foreign header: full length, wrong bytes — try_from_aligned hands the buffer back.
        begin_store_load(4_000).expect("begin raw");
        store_load_chunk_inner(&[0xAB; 4_000]).expect("chunk");
        assert!(finish_store_load_inner().is_err());
        assert_eq!(SPARE.with(|s| s.borrow().as_ref().map(|b| b.as_ptr())), Some(ptr));

        // Abandoned mid-stream (the JS side never called finish): the next begin takes it over.
        begin_store_load_gzip(4_000).expect("begin gzip");
        assert!(SPARE.with(|s| s.borrow().is_none()), "the load is holding the buffer");
        begin_store_load(4_000).expect("begin raw over an abandoned gzip load");
        let held = LOADING.with(|l| l.borrow().as_ref().map(|(b, _)| b.as_ptr()));
        assert_eq!(held, Some(ptr), "an abandoned load's buffer is what the next load refills");
        abandon_loads().expect("abandon");
        assert!(!store_loaded(), "no failed load ever became the active store");
    }

    /// x23: a reservation is the allocation the next load would have made, made early — so the
    /// load refills it instead of growing linear memory while the gather's sibling calls connect.
    /// It never adds a second store-sized buffer beside one that already exists.
    #[test]
    fn a_reserved_buffer_is_what_the_next_load_fills() {
        let row = serde_json::json!({
            "card_name": "Reserve Test",
            "card_name_folded": "reserve test",
            "oracle_id": "55555555-5555-5555-5555-555555555555",
            "scryfall_id": "eeeeeeee-0000-0000-0000-000000000001",
            "card_set_code": "tst",
            "set_name": "Test Set",
            "collector_number": "1",
            "oracle_text": "Reserve the thing.",
            "type_line": "Instant",
            "card_types": ["Instant"],
            "card_subtypes": [],
            "card_keywords": {},
            "card_colors": {"U": true},
            "card_color_identity": {"U": true},
            "cmc": 1,
            "card_legalities": {"commander": "legal"},
        });
        let mut builder = card_engine::StoreBuilder::new();
        builder.add_card(&row).expect("add_card");
        let mut raw = Vec::new();
        builder.finish_to_writer(&mut raw).expect("finish");
        let total = raw.len();

        SPARE.with(|s| *s.borrow_mut() = None);
        assert_eq!(reserve_store_buffer_inner(0), Ok(false), "nothing to reserve for an empty store");
        assert_eq!(reserve_store_buffer_inner(total), Ok(true), "a cold instance reserves");
        let spare = SPARE.with(|s| s.borrow().as_ref().map(|b| (b.as_ptr(), b.capacity())));
        let (ptr, cap) = spare.expect("held as the spare");
        assert!(cap >= total);
        assert_eq!(reserve_store_buffer_inner(total), Ok(false), "a spare that fits is not replaced");
        assert_eq!(SPARE.with(|s| s.borrow().as_ref().map(|b| b.as_ptr())), Some(ptr));

        // The load takes the reservation; while it holds it, another reservation allocates nothing.
        begin_store_load(total as u32).expect("begin");
        let loading = LOADING.with(|l| l.borrow().as_ref().map(|(b, _)| b.as_ptr()));
        assert_eq!(loading, Some(ptr), "the load refilled the reservation");
        assert_eq!(reserve_store_buffer_inner(total), Ok(false), "a load in progress already holds its buffer");
        assert!(SPARE.with(|s| s.borrow().is_none()), "and nothing was allocated beside it");
        store_load_chunk_inner(&raw).expect("chunk");
        finish_store_load_inner().expect("finish");
        assert!(store_loaded());

        // A loaded store's buffer is what the next swap refills: reserving now would be a second one.
        assert_eq!(reserve_store_buffer_inner(total), Ok(false), "a loaded store is never reserved beside");
        assert!(SPARE.with(|s| s.borrow().is_none()));
        unload_store().expect("unload");
        let spare = SPARE.with(|s| s.borrow().as_ref().map(|b| b.as_ptr()));
        assert_eq!(spare, Some(ptr), "unload keeps the same buffer");
        assert_eq!(reserve_store_buffer_inner(total), Ok(false), "and that spare already fits");
        SPARE.with(|s| *s.borrow_mut() = None);
    }

    /// The gzipped load path the Durable Object runs on every wake: a store published as
    /// CONCATENATED gzip members (one per stored KV chunk), handed over in pieces that split
    /// members and their headers at arbitrary points, must load into the same store the raw
    /// bytes do. Happy-path only, like the chunked test below (no JsError off-wasm).
    #[test]
    fn gzipped_members_load_like_the_raw_bytes() {
        use flate2::{Compression, write::GzEncoder};

        let row = serde_json::json!({
            "card_name": "Gzip Test",
            "card_name_folded": "gzip test",
            "oracle_id": "44444444-4444-4444-4444-444444444444",
            "scryfall_id": "dddddddd-0000-0000-0000-000000000001",
            "card_set_code": "tst",
            "set_name": "Test Set",
            "collector_number": "1",
            "oracle_text": "Inflate the thing.",
            "type_line": "Instant",
            "card_types": ["Instant"],
            "card_subtypes": [],
            "card_keywords": {},
            "card_colors": {"R": true},
            "card_color_identity": {"R": true},
            "cmc": 1,
            "card_legalities": {"commander": "legal"},
        });
        let mut builder = card_engine::StoreBuilder::new();
        builder.add_card(&row).expect("add_card");
        let mut raw = Vec::new();
        builder.finish_to_writer(&mut raw).expect("finish");

        // Two members, cut mid-archive, exactly as a two-chunk partition sits in KV.
        let cut = raw.len() / 3;
        let mut stored = Vec::new();
        for part in [&raw[..cut], &raw[cut..]] {
            let mut enc = GzEncoder::new(Vec::new(), Compression::default());
            enc.write_all(part).expect("gzip");
            stored.extend_from_slice(&enc.finish().expect("gzip finish"));
        }

        begin_store_load(raw.len() as u32).expect("begin");
        store_load_chunk(&raw).expect("chunk");
        finish_store_load().expect("finish_store_load");
        let tree = r#"{"node_type": "TrueNode"}"#;
        let from_raw = query(tree, "{}").expect("query raw");
        unload_store().expect("unload");

        begin_store_load_gzip(raw.len() as u32).expect("begin gzip");
        for piece in stored.chunks(5) {
            store_load_gzip_chunk(piece).expect("gzip chunk");
        }
        finish_store_load_gzip().expect("finish_store_load_gzip");
        assert!(store_loaded());
        let from_gzip = query(tree, "{}").expect("query gzip");
        unload_store().expect("unload");

        assert_eq!(from_gzip, from_raw);
        let v: serde_json::Value = serde_json::from_str(&from_gzip).expect("valid JSON out");
        assert_eq!(v["rows"][0]["name"], "Gzip Test");
    }

    /// Bytes shaped like an archive for the codec: compressible runs mixed with noise, several
    /// frames long and not a multiple of the frame size.
    fn codec_sample(len: usize) -> Vec<u8> {
        let mut state = 0x9E37_79B9u32;
        (0..len)
            .map(|i| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                if (i / 4096) % 3 == 0 { (state & 0xFF) as u8 } else { (i % 251) as u8 }
            })
            .collect()
    }

    fn lz4_stream(bytes: &[u8]) -> Vec<u8> {
        let mut stream = Vec::new();
        for index in 0.. {
            let frame = lz4_frame_of(bytes, index);
            if frame.is_empty() {
                break;
            }
            stream.extend_from_slice(&frame);
        }
        stream
    }

    fn lz4_decode(stream: &[u8], total: usize, piece: usize) -> Result<AlignedVec, String> {
        let mut load = Lz4Load { buf: AlignedVec::with_capacity(total), total, pending: Vec::new() };
        for part in stream.chunks(piece) {
            lz4_feed(&mut load, part)?;
        }
        if !load.pending.is_empty() {
            return Err(format!("{} bytes of a frame left over", load.pending.len()));
        }
        Ok(load.buf)
    }

    /// The LZ4 cache stream round-trips through every way a crossing can cut it: a piece smaller
    /// than a frame header, one that splits headers and blocks at odd offsets, and the whole
    /// stream at once. Frames are LZ4_BLOCK_BYTES of raw each except the last.
    #[test]
    fn lz4_frames_round_trip_across_any_crossing() {
        let raw = codec_sample(2 * LZ4_BLOCK_BYTES + 12_345);
        let stream = lz4_stream(&raw);
        assert!(stream.len() < raw.len(), "the sample must actually compress");
        assert_eq!(frame_header(&stream).0, LZ4_BLOCK_BYTES, "full frames carry a whole block");
        assert!(frame_header(&stream).2.xxh3, "the encoder writes xxh3 frames");
        for piece in [5, 7_919, 1 << 20, stream.len()] {
            let out = lz4_decode(&stream, raw.len(), piece).expect("decode");
            assert_eq!(&out[..], &raw[..], "piece size {piece}");
        }
        assert!(lz4_frame_of(&raw, 3).is_empty(), "past the last frame is empty, not an error");
    }

    /// The readable-and-wrong guard: a flipped byte inside a block, a truncated stream, a header
    /// claiming more than a frame can hold, and a stream longer than the declared total are all
    /// refused — never decoded into a store that then fails in a query.
    #[test]
    fn lz4_refuses_a_corrupt_or_short_stream() {
        let raw = codec_sample(LZ4_BLOCK_BYTES + 777);
        let stream = lz4_stream(&raw);

        let mut flipped = stream.clone();
        flipped[LZ4_FRAME_HEADER + 40] ^= 0x01;
        let err = lz4_decode(&flipped, raw.len(), 4096).expect_err("checksum");
        assert!(err.contains("checksum"), "{err}");

        let err = lz4_decode(&stream[..stream.len() - 3], raw.len(), 4096).expect_err("truncated");
        assert!(err.contains("left over"), "{err}");

        let mut huge = stream.clone();
        huge[0..4].copy_from_slice(&((LZ4_BLOCK_BYTES as u32 + 1) | LZ4_FRAME_XXH3).to_le_bytes());
        assert!(lz4_decode(&huge, raw.len(), 4096).expect_err("oversized frame").contains("raw bytes"));

        // A frame whose kind bit was lost is checked as xxh32 and refused, never decoded.
        let mut unmarked = stream.clone();
        unmarked[3] &= 0x7f;
        assert!(lz4_decode(&unmarked, raw.len(), 4096).expect_err("kind flipped").contains("checksum"));

        let err = lz4_decode(&stream, raw.len() - 1, 4096).expect_err("past the total");
        assert!(err.contains("declared total"), "{err}");
    }

    /// A phase-1 reply round-trips at both ends of its bounds, and goes raw (empty) outside them or
    /// when a frame would be no smaller.
    #[test]
    fn reply_lz4_round_trips_within_its_bounds_and_declines_outside_them() {
        let packet = |len: usize| (0..len).map(|i| (i % 251) as u8).collect::<Vec<u8>>();
        for len in [REPLY_LZ4_MIN_RAW, 100_003, REPLY_LZ4_MAX_RAW] {
            let raw = packet(len);
            let frame = reply_lz4_encode(&raw);
            assert!(!frame.is_empty() && frame.len() < raw.len(), "{len}");
            assert_eq!(reply_lz4_decode_inner(&frame).expect("decode"), raw, "{len}");
        }
        for len in [0, REPLY_LZ4_MIN_RAW - 1, REPLY_LZ4_MAX_RAW + 1] {
            assert!(reply_lz4_encode(&packet(len)).is_empty(), "{len} is out of bounds");
        }
        let mut state = 0x9E37_79B9u32;
        let noise: Vec<u8> = (0..REPLY_LZ4_MIN_RAW)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                state as u8
            })
            .collect();
        assert!(reply_lz4_encode(&noise).is_empty(), "a frame no smaller than its packet is not sent");
    }

    /// Every malformed frame is an error: cut short, grown, flipped anywhere, with either length or
    /// the checksum kind changed, or honestly checksummed around a block that decodes to another size.
    #[test]
    fn reply_lz4_refuses_what_the_encoder_could_not_have_written() {
        let raw = codec_sample(100_000);
        let frame = reply_lz4_encode(&raw);
        let refused = |bytes: &[u8], why: &str| {
            let err = reply_lz4_decode_inner(bytes).expect_err(why);
            assert!(err.contains(why), "{err} (expected {why})");
        };
        refused(&[], "no frame");
        refused(&frame[..LZ4_FRAME_HEADER], "no frame");
        refused(&frame[..frame.len() - 1], "compressed bytes");
        refused(&[&frame[..], &[0]].concat(), "compressed bytes");
        refused(&raw, "raw bytes");
        let with = |at: usize, word: u32| {
            let mut f = frame.clone();
            f[at..at + 4].copy_from_slice(&word.to_le_bytes());
            f
        };
        for claimed in [0, REPLY_LZ4_MIN_RAW as u32 - 1, REPLY_LZ4_MAX_RAW as u32 + 1, u32::MAX >> 1] {
            refused(&with(0, claimed | LZ4_FRAME_XXH3), "raw bytes");
        }
        refused(&with(0, raw.len() as u32), "checksum"); // the kind bit lost
        refused(&with(4, u32::MAX), "compressed bytes");
        for at in [8, LZ4_FRAME_HEADER, LZ4_FRAME_HEADER + 40, frame.len() - 1] {
            let mut flipped = frame.clone();
            flipped[at] ^= 0x01;
            refused(&flipped, "checksum");
        }
        // The checksum covers the block, not the header: a wrong raw length is caught by the decode,
        // whichever side of the truth it is on.
        for claimed in [raw.len() as u32 - 1, raw.len() as u32 + 1] {
            assert!(reply_lz4_decode_inner(&with(0, claimed | LZ4_FRAME_XXH3)).is_err(), "{claimed}");
        }
    }

    /// The frames every cache held before xxh3 — the same header with xxh32 in it and no kind bit —
    /// still load, alone and mixed with xxh3 frames in one stream, and a corrupt one is still refused.
    #[test]
    fn lz4_still_reads_xxh32_frames() {
        let raw = codec_sample(2 * LZ4_BLOCK_BYTES + 999);
        let as_xxh32 = |frame: &[u8]| {
            let mut f = frame.to_vec();
            let (len, _, _) = frame_header(&f);
            let sum = xxhash_rust::xxh32::xxh32(&f[LZ4_FRAME_HEADER..], 0);
            f[0..4].copy_from_slice(&(len as u32).to_le_bytes());
            f[8..12].copy_from_slice(&sum.to_le_bytes());
            f
        };
        let (mut old, mut mixed) = (Vec::new(), Vec::new());
        for index in 0..3 {
            let frame = lz4_frame_of(&raw, index);
            old.extend_from_slice(&as_xxh32(&frame));
            mixed.extend_from_slice(&if index == 1 { as_xxh32(&frame) } else { frame });
        }
        for stream in [&old, &mixed] {
            for piece in [5, 7_919, stream.len()] {
                assert_eq!(&lz4_decode(stream, raw.len(), piece).expect("decode")[..], &raw[..]);
            }
        }
        let mut flipped = old.clone();
        flipped[LZ4_FRAME_HEADER + 40] ^= 0x01;
        assert!(lz4_decode(&flipped, raw.len(), 4096).expect_err("checksum").contains("checksum"));
    }

    /// What a reader from before the kind bit does with a frame that carries it: its header check
    /// (`raw == 0 || raw > LZ4_BLOCK_BYTES`, unchanged since r3) sees the bit as part of `raw_len` and
    /// refuses the frame before decoding a byte — never a misread. Pinned against that check spelled
    /// as it was, so a later change to the bit or the block size cannot quietly break it.
    #[test]
    fn a_reader_without_the_kind_bit_refuses_an_xxh3_frame() {
        let frame = lz4_frame_of(&codec_sample(LZ4_BLOCK_BYTES), 0);
        let old_raw = u32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]) as usize;
        assert!(old_raw == 0 || old_raw > LZ4_BLOCK_BYTES, "a pre-xxh3 reader would accept raw_len {old_raw}");
        let last = lz4_frame_of(&codec_sample(LZ4_BLOCK_BYTES + 1), 1);
        let old_raw = u32::from_le_bytes([last[0], last[1], last[2], last[3]]) as usize;
        assert!(old_raw > LZ4_BLOCK_BYTES, "a short last frame too");
    }

    /// The exported trio, end to end over a real store: encode the ACTIVE store frame by frame,
    /// unload, load the frames back in odd pieces, and answer the same query. A corrupt stream
    /// fails at the chunk, keeps its buffer as the spare, and never becomes the store.
    #[test]
    fn lz4_cache_loads_the_store_it_encoded() {
        load_wire_store();
        let tree = r#"{"node_type": "TrueNode"}"#;
        let before = query(tree, "{}").expect("query");
        let mut stream = Vec::new();
        for index in 0.. {
            let frame = store_lz4_frame(index).expect("frame");
            if frame.is_empty() {
                break;
            }
            stream.extend_from_slice(&frame);
        }
        let total = STORE.with(|s| s.borrow().as_ref().map(|st| st.bytes().len())).expect("store");
        unload_store().expect("unload");

        begin_store_load_lz4(total as u32).expect("begin lz4");
        for piece in stream.chunks(3) {
            store_load_lz4_chunk(piece).expect("lz4 chunk");
        }
        finish_store_load_lz4().expect("finish lz4");
        assert_eq!(query(tree, "{}").expect("query"), before);
        unload_store().expect("unload");

        let mut corrupt = stream.clone();
        let last = corrupt.len() - 1;
        corrupt[last] ^= 0xFF;
        begin_store_load_lz4(total as u32).expect("begin lz4");
        assert!(store_load_lz4_chunk_inner(&corrupt).is_err());
        assert!(LZ4_LOADING.with(|l| l.borrow().is_none()), "a failed chunk abandons the load");
        assert!(SPARE.with(|s| s.borrow().is_some()), "and keeps its buffer as the spare");
        assert!(!store_loaded());
    }

    /// The chunked load path, driven natively: StoreBuilder bytes streamed in
    /// 7-byte chunks through begin/chunk/finish, then queried. Happy-path only
    /// (constructing a JsError outside wasm is not supported), which is exactly
    /// the path the Worker runs.
    #[test]
    fn chunked_load_then_query() {
        let row = serde_json::json!({
            "card_name": "Chunk Test",
            "card_name_folded": "chunk test",
            "oracle_id": "33333333-3333-3333-3333-333333333333",
            "scryfall_id": "cccccccc-0000-0000-0000-000000000001",
            "card_set_code": "tst",
            "set_name": "Test Set",
            "collector_number": "1",
            "oracle_text": "Do the thing.",
            "type_line": "Sorcery",
            "card_types": ["Sorcery"],
            "card_subtypes": [],
            "card_keywords": {},
            "card_colors": {"U": true},
            "card_color_identity": {"U": true},
            "cmc": 2,
            "card_legalities": {"commander": "legal"},
        });
        let mut builder = card_engine::StoreBuilder::new();
        builder.add_card(&row).expect("add_card");
        let mut bytes = Vec::new();
        builder.finish_to_writer(&mut bytes).expect("finish");

        begin_store_load(bytes.len() as u32).expect("begin");
        for chunk in bytes.chunks(7) {
            store_load_chunk(chunk).expect("chunk");
        }
        finish_store_load().expect("finish_store_load");
        assert!(store_loaded());
        assert_eq!(size(), 1);
        assert_eq!(card_count(), 1);

        let out = query(r#"{"node_type": "TrueNode"}"#, "{}").expect("query");
        let v: serde_json::Value = serde_json::from_str(&out).expect("valid JSON out");
        assert_eq!(v["total"], 1);
        assert_eq!(v["rows"][0]["name"], "Chunk Test");

        let cat = catalog().expect("catalog");
        let v: serde_json::Value = serde_json::from_str(&cat).expect("valid catalog JSON");
        assert_eq!(v["card_types"]["Sorcery"], 1);

        let sampled = random_search(3, 7, "null", "null").expect("random_search");
        let v: serde_json::Value = serde_json::from_str(&sampled).expect("valid sample JSON");
        assert_eq!(v.as_array().unwrap().len(), 1);

        // The FILTER argument over the same one-card store, both ways round: a tree the card
        // fails empties the draw, and one it passes leaves it whole. `/random_search` sends
        // `-is:extra -is:variation`, so an export that ignored the argument would look identical
        // to a correct one on the unfiltered call above.
        let excludes_sorcery = r#"{"node_type": "NotNode", "kwargs": {"operand": {"node_type": "CardBinaryOperatorNode",
            "kwargs": {"op": ":", "lhs": {"node_type": "CardAttributeNode",
            "kwargs": {"attribute_name": "card_types", "original_attribute": "t"}}, "rhs": ["sorcery"]}}}}"#;
        let filtered = random_search(3, 7, excludes_sorcery, "null").expect("filtered random_search");
        let v: serde_json::Value = serde_json::from_str(&filtered).expect("valid filtered sample JSON");
        assert!(v.as_array().unwrap().is_empty(), "the only card is a Sorcery, and the filter excludes it");

        let keeps_sorcery = r#"{"node_type": "CardBinaryOperatorNode", "kwargs": {"op": ":",
            "lhs": {"node_type": "CardAttributeNode",
            "kwargs": {"attribute_name": "card_types", "original_attribute": "t"}}, "rhs": ["sorcery"]}}"#;
        let kept = random_search(3, 7, keeps_sorcery, "null").expect("filtered random_search");
        let v: serde_json::Value = serde_json::from_str(&kept).expect("valid filtered sample JSON");
        assert_eq!(v.as_array().unwrap().len(), 1, "the card matches, so the draw still finds it");

        // The /cards/* addressing surface, over the same loaded store. A hit and a miss each,
        // because a miss here IS the 404 — there is no SQL behind it to disagree. One archive
        // serves both surfaces, exactly as upstream's one store does.
        let id = "cccccccc-0000-0000-0000-000000000001";
        let v: serde_json::Value =
            serde_json::from_str(&card_by_scryfall_id(id, "null").expect("by id")).expect("valid JSON");
        assert_eq!(v["name"], "Chunk Test");
        let v: serde_json::Value =
            serde_json::from_str(&card_by_scryfall_id("cccccccc-0000-0000-0000-00000000ffff", "null").expect("miss"))
                .expect("valid JSON");
        assert!(v.is_null());

        let v: serde_json::Value =
            serde_json::from_str(&cards_by_scryfall_ids(&format!("[{id:?}]"), "null").expect("batch")).expect("valid JSON");
        assert_eq!(v.as_array().unwrap().len(), 1);

        let v: serde_json::Value = serde_json::from_str(
            &printings_of_oracle_id("33333333-3333-3333-3333-333333333333", "null").expect("prints"),
        )
        .expect("valid JSON");
        assert_eq!(v.as_array().unwrap().len(), 1);

        let v: serde_json::Value =
            serde_json::from_str(&fuzzy_card_by_name("chunk test", "", 0.4, 0.05, 0.0, "null").expect("fuzzy")).expect("valid JSON");
        assert_eq!(v["status"], "hit");
        assert_eq!(v["card"]["name"], "Chunk Test");

        let v: serde_json::Value =
            serde_json::from_str(&autocomplete("chun", 20, false).expect("autocomplete")).expect("valid JSON");
        assert_eq!(v, serde_json::json!(["Chunk Test"]), "the PRINTED name, not the folded key");

        unload_store().expect("unload");
        assert!(!store_loaded());
        assert_eq!(size(), 0);
    }

    /// The deterministic two-row store the wire tests below share: loaded into the thread-local
    /// slot, so every test that calls this must `unload_store()` before it returns.
    fn load_wire_store() {
        load_wire_store_with(false);
    }

    /// The three-card variant whose `unique=artwork` packet carries a shared-artwork trailer: Wire
    /// Alpha and Wire Beta are two cards with ONE illustration, each marked as the builder marks
    /// a printing whose artwork another card carries (`card_engine::ART_SHARED_TAG`), and Wire
    /// Gamma has an artwork of its own.
    fn load_shared_wire_store() {
        let mk = |name: &str, n: u8, illustration: u8, shared: bool| {
            let mut tags = serde_json::Map::new();
            if shared {
                tags.insert(card_engine::ART_SHARED_TAG.to_owned(), serde_json::json!(true));
            }
            serde_json::json!({
                "card_name": name,
                "card_name_folded": name.to_lowercase(),
                "oracle_id": format!("77777777-7777-4777-8777-77777777777{n}"),
                "scryfall_id": format!("88888888-8888-4888-8888-88888888888{n}"),
                "illustration_id": format!("99999999-9999-4999-8999-99999999999{illustration}"),
                "card_set_code": "tst",
                "set_name": "Test Set",
                "collector_number": "1",
                "oracle_text": "Do the thing.",
                "type_line": "Instant",
                "card_types": ["Instant"],
                "card_legalities": {"vintage": "legal"},
                "card_colors": {"R": true},
                "card_color_identity": {"R": true},
                "card_is_tags": tags,
                "edhrec_rank": 10 * u32::from(n),
                "prefer_score": 100.0,
            })
        };
        let mut builder = card_engine::StoreBuilder::new();
        builder.add_card(&mk("Wire Alpha", 1, 1, true)).expect("add");
        builder.add_card(&mk("Wire Beta", 2, 1, true)).expect("add");
        builder.add_card(&mk("Wire Gamma", 3, 2, false)).expect("add");
        let mut bytes = Vec::new();
        builder.finish_to_writer(&mut bytes).expect("finish");
        init_store(&bytes).expect("load");
    }

    /// `artless`: the three-card variant whose `unique=artwork` packet carries an art-less trailer.
    fn load_wire_store_with(artless: bool) {
        let mk = |name: &str, oracle: &str, scry: &str, edhrec: u32| {
            serde_json::json!({
                "card_name": name,
                "card_name_folded": name.to_lowercase(),
                "oracle_id": oracle,
                "scryfall_id": scry,
                "card_set_code": "tst",
                "set_name": "Test Set",
                "collector_number": "1",
                "oracle_text": "Do the thing.",
                "type_line": "Instant",
                "card_types": ["Instant"],
                "card_legalities": {"vintage": "legal"},
                "card_colors": {"R": true},
                "card_color_identity": {"R": true},
                "edhrec_rank": edhrec,
                "prefer_score": 100.0,
            })
        };
        let mut builder = card_engine::StoreBuilder::new();
        builder.add_card(&mk("Wire Alpha", "77777777-7777-4777-8777-777777777771", "88888888-8888-4888-8888-888888888881", 10)).expect("add");
        builder.add_card(&mk("Wire Beta", "77777777-7777-4777-8777-777777777772", "88888888-8888-4888-8888-888888888882", 20)).expect("add");
        if artless {
            // A third card, and an illustration id on the first: under `unique=artwork` Wire Alpha
            // is then the one artwork with an id, and Wire Beta and Wire Gamma — two cards, no
            // illustration id on either — are the art-less group.
            let mut alpha = mk("Wire Alpha", "77777777-7777-4777-8777-777777777771", "88888888-8888-4888-8888-888888888881", 10);
            alpha["illustration_id"] = serde_json::json!("99999999-9999-4999-8999-999999999991");
            builder = card_engine::StoreBuilder::new();
            builder.add_card(&alpha).expect("add");
            builder.add_card(&mk("Wire Beta", "77777777-7777-4777-8777-777777777772", "88888888-8888-4888-8888-888888888882", 20)).expect("add");
            builder.add_card(&mk("Wire Gamma", "77777777-7777-4777-8777-777777777773", "88888888-8888-4888-8888-888888888883", 30)).expect("add");
        }
        let mut bytes = Vec::new();
        builder.finish_to_writer(&mut bytes).expect("finish");
        init_store(&bytes).expect("load");
    }

    fn u32_at(bytes: &[u8], at: usize) -> u32 {
        u32::from_le_bytes(bytes[at..at + 4].try_into().expect("u32"))
    }

    /// A test-side decoder for the phase-1 packet: the key entries' vpids in page order, and the
    /// framed inline rows. Mirrors gather.ts's `decodeKeyPacket` closely enough to read what the
    /// packer wrote — the committed fixture is what pins the two for real.
    fn split_key_packet(packed: &[u8]) -> (Vec<u32>, Vec<Vec<u8>>) {
        assert_eq!(u32_at(packed, 0), KEY_PACKET_VERSION);
        let n = u32_at(packed, 8) as usize;
        let inline = u32_at(packed, 12) as usize;
        // flags at 16: a TrueNode query over an English-only store never widens.
        assert_eq!(u32_at(packed, 16), 0);
        let mut at = 20;
        let mut vpids = Vec::with_capacity(n);
        for _ in 0..n {
            let keylen = u16::from_le_bytes(packed[at..at + 2].try_into().expect("u16")) as usize;
            at += 2 + keylen;
            vpids.push(u32_at(packed, at));
            at += 4;
        }
        let rows = split_frames(&packed[at..], inline);
        (vpids, rows)
    }

    /// `count` framed rows (`len: u32 LE, bytes`) read back to back from `bytes`, which must end
    /// exactly where the last frame does.
    fn split_frames(bytes: &[u8], count: usize) -> Vec<Vec<u8>> {
        let mut at = 0;
        let mut rows = Vec::with_capacity(count);
        for _ in 0..count {
            let len = u32_at(bytes, at) as usize;
            rows.push(bytes[at + 4..at + 4 + len].to_vec());
            at += 4 + len;
        }
        assert_eq!(at, bytes.len(), "trailing bytes after the last frame");
        rows
    }

    /// The row packet phase 2 returns: `n`, then `n` frames.
    fn split_row_packet(packed: &[u8]) -> Vec<Vec<u8>> {
        split_frames(&packed[4..], u32_at(packed, 0) as usize)
    }

    /// The wire contract between THIS crate's `query_keys` packer and src/engine/gather.ts's
    /// `decodeKeyPacket`, pinned as committed bytes: a deterministic two-row store's real packet
    /// must equal tests/engine/gather-wire-fixture.json byte for byte, and the bun twin
    /// (tests/engine/gather-wire.test.ts) decodes the SAME file with the TS codec. The same file
    /// pins `fetch_rows`'s row packet (`rows_packed_hex`) against `decodeRowPacket`. Regenerate
    /// deliberately with SYLVAN_WRITE_WIRE_FIXTURE=1 when either layout moves.
    #[test]
    fn query_keys_packet_matches_the_committed_wire_fixture() {
        load_wire_store();

        // ONE inline row of the two, so the fixture pins BOTH sections and the boundary between
        // them — a keys-only packet would leave the inline framing unpinned, which is precisely
        // the half a decoder mistake would land in.
        let packed = query_keys(
            r#"{"node_type": "TrueNode"}"#,
            r#"{"orderby": "name", "limit": 10, "fields": ["name"]}"#,
            1,
            "rows",
            "",
        )
        .expect("query_keys");
        // And phase 2 for BOTH entries, so the row packet's count header and the frame after a
        // frame are pinned too.
        let (vpids, _) = split_key_packet(&packed);
        let rows_packed = fetch_rows(&vpids, r#"["name"]"#, "rows", "").expect("fetch_rows");
        unload_store().expect("unload");

        // And the ART-LESS TRAILER (KEY_PACKET_FLAG_ARTLESS): one artwork with an id in the entries
        // and the total, and the candidate for the two art-less cards' one row after the inline rows.
        load_wire_store_with(true);
        let artless_packed = query_keys(
            r#"{"node_type": "TrueNode"}"#,
            r#"{"orderby": "name", "unique": "artwork", "limit": 10, "fields": ["name"]}"#,
            1,
            "rows",
            "",
        )
        .expect("query_keys");
        unload_store().expect("unload");
        assert_eq!(u32_at(&artless_packed, 4), 1, "the total leaves the art-less group out");
        assert_eq!(u32_at(&artless_packed, 16), KEY_PACKET_FLAG_ARTLESS);
        let artless_hex: String = artless_packed.iter().map(|b| format!("{b:02x}")).collect();

        // And the SHARED-ARTWORK TRAILER (KEY_PACKET_FLAG_SHARED): Wire Gamma's own artwork in the
        // entries and the total, and one candidate after the inline rows for the artwork Wire
        // Alpha and Wire Beta share.
        load_shared_wire_store();
        let shared_packed = query_keys(
            r#"{"node_type": "TrueNode"}"#,
            r#"{"orderby": "name", "unique": "artwork", "limit": 10, "fields": ["name"]}"#,
            1,
            "rows",
            "",
        )
        .expect("query_keys");
        // The other two modes send no candidate and say so: the packet is what it always was.
        let cards_packed = query_keys(r#"{"node_type": "TrueNode"}"#, r#"{"orderby": "name", "limit": 10}"#, 0, "rows", "")
            .expect("query_keys");
        unload_store().expect("unload");
        assert_eq!(u32_at(&shared_packed, 4), 1, "the total leaves the shared artwork out");
        assert_eq!(u32_at(&shared_packed, 8), 1, "and so do the entries");
        assert_eq!(u32_at(&shared_packed, 16), KEY_PACKET_FLAG_SHARED);
        assert_eq!((u32_at(&cards_packed, 4), u32_at(&cards_packed, 16)), (3, 0));
        let shared_hex: String = shared_packed.iter().map(|b| format!("{b:02x}")).collect();

        // Base16, dependency-free both sides.
        let hex: String = packed.iter().map(|b| format!("{b:02x}")).collect();
        let rows_hex: String = rows_packed.iter().map(|b| format!("{b:02x}")).collect();
        let fixture_path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/engine/gather-wire-fixture.json");
        let fixture = serde_json::json!({
            "note": "REAL query_keys bytes off a deterministic 2-row store (orderby=name, \
                     fields=[name], inline_rows=1, shape=rows). Pins the LE packet layout — version \
                     header with its flags word, key entries AND the framed inline-row section — between the Rust packer \
                     (engine/wasm) and src/engine/gather.ts's decodeKeyPacket. rows_packed_hex is \
                     fetch_rows for both entries (shape=rows), pinning the row packet against \
                     decodeRowPacket. Regenerate with SYLVAN_WRITE_WIRE_FIXTURE=1 cargo test -p \
                     sylvan-engine-wasm.",
            "packet_version": KEY_PACKET_VERSION,
            "sort_key_version": card_engine::SORT_KEY_VERSION,
            "total": 2,
            "entries": 2,
            "inline_rows": 1,
            "widened": false,
            "packed_hex": hex,
            "rows_packed_hex": rows_hex,
            "artless_note": "query_keys with unique=artwork off the same store plus a third card, \
                             Wire Alpha now carrying an illustration id: ONE entry (total 1, one \
                             inline row) and the art-less trailer — rank, sort key and vpid of Wire \
                             Beta, which represents the two cards without an illustration id.",
            "artless_packed_hex": artless_hex,
            "shared_note": "query_keys with unique=artwork off a three-card store where Wire Alpha \
                            and Wire Beta carry ONE illustration (each marked art_shared) and Wire \
                            Gamma its own: ONE entry (Wire Gamma, total 1, one inline row) and the \
                            shared-artwork trailer — a count of 1, then the artwork's 16-byte \
                            identity and the rank, sort key and vpid of Wire Alpha, which \
                            represents it.",
            "shared_packed_hex": shared_hex,
        });
        if std::env::var("SYLVAN_WRITE_WIRE_FIXTURE").is_ok() {
            // Tab-indented, matching the repo's biome formatting, so a regenerated fixture is
            // commit-clean without a manual format pass.
            let two_space = serde_json::to_string_pretty(&fixture).expect("encode fixture");
            let tabbed: String = two_space
                .lines()
                .map(|line| {
                    let spaces = line.len() - line.trim_start_matches(' ').len();
                    format!("{}{}\n", "\t".repeat(spaces / 2), &line[spaces..])
                })
                .collect();
            std::fs::write(fixture_path, tabbed).expect("write fixture");
        }
        let committed: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(fixture_path).expect(
                "committed wire fixture missing — run once with SYLVAN_WRITE_WIRE_FIXTURE=1",
            ))
            .expect("fixture parses");
        assert_eq!(
            committed["packed_hex"].as_str().expect("hex"),
            hex,
            "the packed query_keys bytes moved — if deliberate (layout/version change), \
             regenerate the fixture AND update gather.ts's codec + its bun test together"
        );
        assert_eq!(
            committed["rows_packed_hex"].as_str().expect("rows hex"),
            rows_hex,
            "the fetch_rows row packet moved — if deliberate, regenerate the fixture AND update \
             gather.ts's decodeRowPacket + its bun test together"
        );
        assert_eq!(
            committed["artless_packed_hex"].as_str().expect("art-less hex"),
            artless_hex,
            "the art-less trailer moved — if deliberate, regenerate the fixture AND update gather.ts's \
             decodeKeyPacket + its bun test together"
        );
        assert_eq!(
            committed["shared_packed_hex"].as_str().expect("shared-artwork hex"),
            shared_hex,
            "the shared-artwork trailer moved — if deliberate, regenerate the fixture AND update gather.ts's \
             decodeKeyPacket + its bun test together"
        );
        assert_eq!(committed["sort_key_version"], serde_json::json!(card_engine::SORT_KEY_VERSION));
        assert_eq!(committed["packet_version"], serde_json::json!(KEY_PACKET_VERSION));
    }

    /// The claim the partitioned `/cards/search` rests on: a page spliced from card-shaped
    /// frames — inline ones from phase 1, fetched ones from phase 2 — is BYTE-IDENTICAL to the
    /// page `scryfall_search` writes whole, and inline frame i equals fetched frame i. The TS
    /// gather never parses a card because this holds; card-object-parity pins the writer itself
    /// against the TS reference, so this test only has to pin the framing around it.
    #[test]
    fn gather_frames_reassemble_to_the_single_store_page() {
        load_wire_store();
        let tree = r#"{"node_type": "TrueNode"}"#;
        let opts = r#"{"orderby": "name", "limit": 10, "fields": ["name", "scryfall_id", "oracle_id", "set_code", "collector_number", "oracle_text", "type_line", "legalities", "colors", "color_identity"]}"#;
        let base = "https://sylvan.example/api";

        let whole = scryfall_search(tree, opts, base).expect("scryfall_search");
        let newline = whole.iter().position(|&b| b == b'\n').expect("header line");
        let page = &whole[newline + 1..];

        let packed = query_keys(tree, opts, 2, "cards", base).expect("query_keys");
        let (vpids, inline) = split_key_packet(&packed);
        assert_eq!(inline.len(), 2, "both rows inline");
        let fetched = split_row_packet(
            &fetch_rows(&vpids, r#"["name", "scryfall_id", "oracle_id", "set_code", "collector_number", "oracle_text", "type_line", "legalities", "colors", "color_identity"]"#, "cards", base)
                .expect("fetch_rows"),
        );
        unload_store().expect("unload");

        assert_eq!(inline, fetched, "inline and fetched card frames diverged");
        let mut spliced = Vec::new();
        spliced.push(b'[');
        for (i, frame) in inline.iter().enumerate() {
            if i > 0 {
                spliced.push(b',');
            }
            spliced.extend_from_slice(frame);
        }
        spliced.push(b']');
        assert_eq!(
            std::str::from_utf8(&spliced).expect("utf8"),
            std::str::from_utf8(page).expect("utf8"),
            "a page spliced from card frames must equal the whole-page writer's bytes"
        );
        // The frames are card objects, not rows: the writer's envelope and the base URL are the tell.
        let first = std::str::from_utf8(&inline[0]).expect("utf8");
        assert!(first.starts_with("{\"object\":\"card\""), "{first}");
        assert!(first.contains(base), "{first}");

        // The shape is validated before any work (natively, without building a JsError).
        assert!(parse_shape("objects").is_err());
        assert!(matches!(parse_shape("cards"), Ok(RowShape::Cards)));
    }
}
