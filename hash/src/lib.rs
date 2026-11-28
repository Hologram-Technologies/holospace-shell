//! BLAKE3 and SHA-256 over bytes the host writes into one fixed window, as a WebAssembly module with
//! no imports. The host (hash.mjs) writes up to WINDOW bytes at `window()`, calls `*_update(len)` as
//! often as it needs, then `*_finish()`, and reads 32 bytes at the address that returns. Nothing here
//! decides anything: it is the two digests, from the BLAKE3 crate and RustCrypto's sha2.
#![no_std]

use sha2::Digest;

const WINDOW: usize = 1 << 20;

static mut INPUT: [u8; WINDOW] = [0; WINDOW];
static mut OUTPUT: [u8; 32] = [0; 32];
static mut B3: Option<blake3::Hasher> = None;
static mut SHA: Option<sha2::Sha256> = None;

#[allow(static_mut_refs)]
fn input(len: usize) -> &'static [u8] {
    unsafe { &INPUT[..len.min(WINDOW)] }
}

#[allow(static_mut_refs)]
fn output(bytes: &[u8]) -> *const u8 {
    unsafe {
        OUTPUT.copy_from_slice(bytes);
        OUTPUT.as_ptr()
    }
}

/// Where the host writes input, and how much fits.
#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn window() -> *mut u8 {
    unsafe { INPUT.as_mut_ptr() }
}

#[no_mangle]
pub extern "C" fn window_size() -> usize {
    WINDOW
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn b3_reset() {
    unsafe { B3 = Some(blake3::Hasher::new()) }
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn b3_update(len: usize) {
    unsafe {
        if let Some(hasher) = B3.as_mut() {
            hasher.update(input(len));
        }
    }
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn b3_finish() -> *const u8 {
    unsafe {
        // The digest of what was read so far; reading may go on after it (a sealed file's seal, then its label).
        let hash = B3.as_ref().map(|hasher| hasher.finalize()).unwrap_or_else(|| blake3::Hasher::new().finalize());
        output(hash.as_bytes())
    }
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn sha256_reset() {
    unsafe { SHA = Some(sha2::Sha256::new()) }
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn sha256_update(len: usize) {
    unsafe {
        if let Some(hasher) = SHA.as_mut() {
            hasher.update(input(len));
        }
    }
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn sha256_finish() -> *const u8 {
    unsafe {
        let digest = SHA.take().unwrap_or_default().finalize();
        output(&digest)
    }
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}
