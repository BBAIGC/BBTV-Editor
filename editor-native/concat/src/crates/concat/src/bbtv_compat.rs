// SPDX-License-Identifier: AGPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 BBTV contributors

//! Compatibility for the dynamic whisper CPU modules and older MSVC import libs.
//! These entry points perform the same CPU queries and byte search their
//! callers request; the editor and all of its processing modules stay intact.

#[unsafe(no_mangle)]
pub extern "C" fn ggml_cpu_has_avx() -> i32 {
    i32::from(std::is_x86_feature_detected!("avx"))
}

#[unsafe(no_mangle)]
pub extern "C" fn ggml_cpu_has_avx2() -> i32 {
    i32::from(std::is_x86_feature_detected!("avx2"))
}

#[unsafe(no_mangle)]
pub extern "C" fn ggml_cpu_has_fma() -> i32 {
    i32::from(std::is_x86_feature_detected!("fma"))
}

#[unsafe(no_mangle)]
pub extern "C" fn ggml_cpu_has_f16c() -> i32 {
    i32::from(std::is_x86_feature_detected!("f16c"))
}

/// MSVC STL's byte-wise find_first_of ABI, used by Skia's prebuilt SPIR-V library.
/// Returns usize::MAX when no haystack byte occurs in the needle byte set.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn __std_find_first_of_trivial_pos_1(
    haystack: *const u8,
    haystack_length: usize,
    needle: *const u8,
    needle_length: usize,
) -> usize {
    if haystack_length == 0 || needle_length == 0 {
        return usize::MAX;
    }
    // The C++ ABI requires two valid byte buffers for the supplied lengths.
    let haystack = unsafe { std::slice::from_raw_parts(haystack, haystack_length) };
    let needle = unsafe { std::slice::from_raw_parts(needle, needle_length) };
    let mut present = [false; 256];
    for &byte in needle { present[usize::from(byte)] = true; }
    haystack.iter().position(|&byte| present[usize::from(byte)]).unwrap_or(usize::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn msvc_find_first_of_matches_byte_set_search() {
        for (haystack, needle, expected) in [(b"hello".as_slice(), b"xy".as_slice(), usize::MAX), (b"hello", b"ol", 2), (b"hello", b"h", 0), (b"", b"h", usize::MAX), (b"hello", b"", usize::MAX), (b"\0\xff", b"\xff", 1)] {
            assert_eq!(unsafe { __std_find_first_of_trivial_pos_1(haystack.as_ptr(), haystack.len(), needle.as_ptr(), needle.len()) }, expected);
        }
    }
    #[test]
    fn cpu_capability_queries_follow_the_running_machine() {
        assert_eq!(ggml_cpu_has_avx(), i32::from(std::is_x86_feature_detected!("avx")));
        assert_eq!(ggml_cpu_has_avx2(), i32::from(std::is_x86_feature_detected!("avx2")));
        assert_eq!(ggml_cpu_has_fma(), i32::from(std::is_x86_feature_detected!("fma")));
        assert_eq!(ggml_cpu_has_f16c(), i32::from(std::is_x86_feature_detected!("f16c")));
    }
}
