//! Global allocator for the backend: what the system allocator does, except that requests of
//! 4 GiB or more are served as untouched virtual memory (on Unix: an anonymous mapping that
//! reserves nothing).
//!
//! The Unreal asset readers reserve memory from counts they read in a file. In a broken or
//! misread file a count can be absurd ("a trillion entries"); the system can't hand out that
//! much, and Rust then aborts the whole program, so one bad mod file would close MINTCAT
//! during a conflict check. Served this way, the reservation succeeds, the reader runs into
//! the end of the file after a few entries and reports an error, and the memory, never
//! touched, is given back. Nothing in MINTCAT legitimately asks for 4 GiB at once.

use std::alloc::{GlobalAlloc, Layout, System};

pub struct GuardedAlloc;

/// From this size on, a request is served as a mapping that reserves nothing
const HUGE: usize = 4 << 30;
const PAGE: usize = 4096;

fn is_huge(layout: Layout) -> bool {
    cfg!(unix) && layout.size() >= HUGE && layout.align() <= PAGE
}

#[cfg(unix)]
unsafe fn huge_alloc(size: usize) -> *mut u8 {
    let p = libc::mmap(
        std::ptr::null_mut(),
        size,
        libc::PROT_READ | libc::PROT_WRITE,
        libc::MAP_PRIVATE | libc::MAP_ANONYMOUS | libc::MAP_NORESERVE,
        -1,
        0,
    );
    if p == libc::MAP_FAILED {
        std::ptr::null_mut()
    } else {
        p as *mut u8
    }
}

#[cfg(unix)]
unsafe fn huge_free(ptr: *mut u8, size: usize) {
    libc::munmap(ptr as *mut libc::c_void, size);
}

#[cfg(not(unix))]
unsafe fn huge_alloc(_size: usize) -> *mut u8 {
    std::ptr::null_mut()
}

#[cfg(not(unix))]
unsafe fn huge_free(_ptr: *mut u8, _size: usize) {}

unsafe impl GlobalAlloc for GuardedAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if is_huge(layout) { huge_alloc(layout.size()) } else { System.alloc(layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        // A fresh anonymous mapping is already zeroed
        if is_huge(layout) { huge_alloc(layout.size()) } else { System.alloc_zeroed(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if is_huge(layout) { huge_free(ptr, layout.size()) } else { System.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new_layout = Layout::from_size_align_unchecked(new_size, layout.align());
        if !is_huge(layout) && !is_huge(new_layout) {
            return System.realloc(ptr, layout, new_size);
        }
        let new = self.alloc(new_layout);
        if !new.is_null() {
            std::ptr::copy_nonoverlapping(ptr, new, layout.size().min(new_size));
            self.dealloc(ptr, layout);
        }
        new
    }
}
