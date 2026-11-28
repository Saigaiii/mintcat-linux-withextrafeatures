//! The backend's allocator turns absurd reservations (from broken counts in a file) into
//! untouched virtual memory instead of aborting the program
use mintcat_integrator_core::guarded_alloc::GuardedAlloc;

#[global_allocator]
static ALLOC: GuardedAlloc = GuardedAlloc;

#[test]
fn absurd_reservations_dont_abort() {
    // 1 TiB, as a broken count in a file can ask for
    let mut v: Vec<u64> = Vec::with_capacity(1 << 37);
    v.push(1);
    v.push(2);
    assert_eq!(v.iter().sum::<u64>(), 3);
    drop(v);
    let zeroed = vec![0u8; 1 << 40];
    assert_eq!(zeroed[123_456_789], 0);
    drop(zeroed);
    // ordinary allocations, and growing past the limit and back, still work
    let mut small: Vec<u8> = Vec::new();
    for i in 0..100_000u32 {
        small.push(i as u8);
    }
    assert_eq!(small.len(), 100_000);
    let mut grow: Vec<u8> = Vec::with_capacity(16);
    grow.extend_from_slice(b"hello");
    grow.reserve_exact(5 << 30);
    grow.extend_from_slice(b" world");
    assert_eq!(&grow[..], b"hello world");
    grow.shrink_to_fit();
    assert_eq!(&grow[..], b"hello world");
}
