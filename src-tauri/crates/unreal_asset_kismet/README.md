# unreal_asset_kismet (patched copy)

Copy of `unreal_asset_kismet` from [unrealmodding](https://github.com/trumank/unrealmodding)
(branch `patches`, rev 77475d8, MIT license, see LICENSE), used by MINTCAT's conflict checker
through `[patch]` in `src-tauri/Cargo.toml`.

Change: `ECastToken` also has the values Unreal Engine 5 uses (0 to 4: object to interface,
object to bool, interface to bool, double to float, float to double). The original only had
the Unreal Engine 4 values, so blueprint code from UE5 games (Rogue Core) that converts numbers
couldn't be read. The opcodes UE5 added are read too (double and single-precision vector
constants, `NothingInt32`, `BitFieldConst`), and a property path's length is checked before
memory is reserved for it (broken data could ask for gigabytes, which aborts the program),
and a read error inside a list of expressions ends the read instead of being ignored (that
retried at the same spot forever, so broken code hung the conflict check).
