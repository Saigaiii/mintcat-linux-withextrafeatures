//! Cooked Unreal Engine 5 packages (Rogue Core ships UE 5.4+ files): the table of contents
//! (names, imports, exports) and the comparable parts of each object.
//!
//! These files are saved "unversioned": property values carry no names or types, so without
//! the game's type information individual settings can't be read. What can be read without
//! it, and is compared here: each function's code and each event of the event graph,
//! blueprint variables and struct fields with their types, class parents and interfaces,
//! which objects exist, and each object's stored data as a whole. Objects are compared so
//! that a copy whose name or import table is merely ordered differently doesn't look changed
//! (see [tolerant_equal]).

use crate::asset_diff::{
    add_event_graph_parts, canonical_hash_with, hash_bytes, hash_str, is_ubergraph, mask_numbers_after,
    short, ubergraph_entries, AssetPart, CodeVersions, PartMap, ENTRY_NEEDLE,
};
use anyhow::{bail, Context, Result};
use std::collections::{HashMap, HashSet};
use std::io::Cursor;
use std::sync::Arc;
use unreal_asset::containers::{Chain, NameMap, SharedResource};
use unreal_asset::kismet::KismetExpression;
use unreal_asset::object_version::{ObjectVersion, ObjectVersionUE5};
use unreal_asset::reader::archive_trait::ArchiveTrait;
use unreal_asset::reader::raw_reader::RawReader;

const PACKAGE_TAG: u32 = 0x9E2A_83C1;
const PKG_FILTER_EDITOR_ONLY: u32 = 0x8000_0000;
const FUNC_NET: u32 = 0x40;

/// The versions code is read with: UE5 code stores doubles for vectors and field paths for
/// property references
const CODE_VERSIONS: CodeVersions = CodeVersions {
    object: ObjectVersion::VER_UE4_CORRECT_LICENSEE_FLAG,
    ue5: ObjectVersionUE5::DATA_RESOURCES,
};

/// Does every object in the file's export table fit in the file? (UE4 or UE5 package.) A
/// broken table can give an object a size of terabytes, and a reader that reserves memory
/// for it aborts the program, so such a file isn't given to it. Files whose summary isn't
/// understood here are let through (the reader reports what it can't read).
pub fn export_sizes_plausible(uasset: &[u8], data_len: usize) -> bool {
    let Some(legacy) = i32_at(uasset, 4) else { return true };
    if i32_at(uasset, 0).map(|t| t as u32) != Some(PACKAGE_TAG) || !(-9..=-6).contains(&legacy) {
        return true;
    }
    let layouts: &[Layout] = match legacy {
        -9 => &[Layout { saved_hash: true, soft_object_paths: true, cells: true }, Layout { saved_hash: true, soft_object_paths: true, cells: false }],
        -8 => &[Layout { saved_hash: false, soft_object_paths: true, cells: false }, Layout { saved_hash: false, soft_object_paths: false, cells: false }],
        _ => &[Layout { saved_hash: false, soft_object_paths: false, cells: false }],
    };
    let summaries: Vec<Summary> = layouts.iter().filter_map(|l| read_summary(uasset, *l).ok()).collect();
    if summaries.is_empty() {
        return true;
    }
    summaries.iter().any(|s| {
        // Export entries are 104 bytes in UE4.27, 96 or more in UE5
        [104usize, 96, 112, 100, 108, 120, 92, 88].iter().any(|size| {
            (0..s.export_count).all(|i| {
                let at = s.export_offset + i * size;
                match (i64_at(uasset, at + 28), i64_at(uasset, at + 36)) {
                    (Some(len), Some(off)) => len >= 0 && off >= 0 && (len as u64) <= data_len as u64
                        && (off as u64).saturating_add(len as u64) <= data_len as u64,
                    _ => false,
                }
            })
        })
    })
}

fn i64_at(b: &[u8], p: usize) -> Option<i64> {
    b.get(p..p + 8).map(|s| i64::from_le_bytes(s.try_into().unwrap()))
}

/// A cooked UE5 package (Unreal's legacy file version -8 or lower)
pub fn is_ue5_package(uasset: &[u8]) -> bool {
    uasset.len() >= 8
        && u32::from_le_bytes([uasset[0], uasset[1], uasset[2], uasset[3]]) == PACKAGE_TAG
        && i32::from_le_bytes([uasset[4], uasset[5], uasset[6], uasset[7]]) <= -8
}

struct Rd<'a> {
    b: &'a [u8],
    p: usize,
}

impl<'a> Rd<'a> {
    fn new(b: &'a [u8], p: usize) -> Self {
        Rd { b, p }
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self.p.checked_add(n).filter(|e| *e <= self.b.len()).context("unexpected end of data")?;
        let out = &self.b[self.p..end];
        self.p = end;
        Ok(out)
    }
    fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16> {
        let b = self.take(2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }
    fn u32(&mut self) -> Result<u32> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
    fn i32(&mut self) -> Result<i32> {
        Ok(self.u32()? as i32)
    }
    fn i64(&mut self) -> Result<i64> {
        let b = self.take(8)?;
        Ok(i64::from_le_bytes(b.try_into().unwrap()))
    }
    fn u64(&mut self) -> Result<u64> {
        Ok(self.i64()? as u64)
    }
    fn fstring(&mut self) -> Result<String> {
        let len = self.i32()?;
        if len == 0 {
            return Ok(String::new());
        }
        if len.unsigned_abs() > 1 << 20 {
            bail!("implausible string length {len}");
        }
        if len > 0 {
            let bytes = self.take(len as usize)?;
            let bytes = bytes.strip_suffix(&[0]).unwrap_or(bytes);
            Ok(bytes.iter().map(|&c| c as char).collect())
        } else {
            let bytes = self.take(len.unsigned_abs() as usize * 2)?;
            let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
            Ok(String::from_utf16_lossy(&units).trim_end_matches('\0').to_string())
        }
    }
}

fn i32_at(b: &[u8], p: usize) -> Option<i32> {
    b.get(p..p + 4).map(|s| i32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

#[derive(Debug, Clone)]
pub struct Import {
    pub class_package: String,
    pub class_name: String,
    pub outer: i32,
    pub name: String,
}

#[derive(Debug, Clone)]
pub struct Export {
    pub class: i32,
    pub super_index: i32,
    pub template: i32,
    pub outer: i32,
    pub name: String,
    pub serial_offset: usize,
    pub serial_size: usize,
}

/// What a package's references point at, for comparing stored bytes across versions
pub struct RefTables {
    names: Vec<String>,
    /// "Class /Path.Object" of each import
    imports: Vec<String>,
    exports: Vec<String>,
}

impl RefTables {
    pub fn new(names: Vec<String>, imports: Vec<String>, exports: Vec<String>) -> Self {
        RefTables { names, imports, exports }
    }
}

/// One object's stored bytes, with what its references point at
pub struct RawObject {
    data: Arc<Vec<u8>>,
    start: usize,
    end: usize,
    refs: Arc<RefTables>,
}

impl std::fmt::Debug for RawObject {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "RawObject({} bytes)", self.end - self.start)
    }
}

impl RawObject {
    pub fn new(data: Arc<Vec<u8>>, start: usize, end: usize, refs: Arc<RefTables>) -> Self {
        let end = end.min(data.len());
        RawObject { data, start: start.min(end), end, refs }
    }
    fn bytes(&self) -> &[u8] {
        &self.data[self.start..self.end]
    }
}

/// Two 4-byte values point at the same thing in their own package (an export, an import,
/// or a name)
fn same_ref(ra: &RefTables, va: i32, rb: &RefTables, vb: i32) -> bool {
    if va > 0 && vb > 0 {
        if let (Some(a), Some(b)) = (ra.exports.get(va as usize - 1), rb.exports.get(vb as usize - 1)) {
            if a.eq_ignore_ascii_case(b) {
                return true;
            }
        }
    }
    if va < 0 && vb < 0 {
        if let (Some(a), Some(b)) = (ra.imports.get((-(va as i64) - 1) as usize), rb.imports.get((-(vb as i64) - 1) as usize)) {
            if a.eq_ignore_ascii_case(b) {
                return true;
            }
        }
    }
    if va >= 0 && vb >= 0 {
        if let (Some(a), Some(b)) = (ra.names.get(va as usize), rb.names.get(vb as usize)) {
            return a.eq_ignore_ascii_case(b);
        }
    }
    false
}

/// The same stored object in two versions: equal bytes, or bytes that differ only where
/// they refer to the same name, import or export by a different number (another version
/// whose tables are ordered differently, or have entries added elsewhere).
///
/// Without type information the positions of references aren't known, so each differing
/// spot must be explained by a 4-byte value that points at the same thing in both.
pub fn tolerant_equal(a: &RawObject, b: &RawObject) -> bool {
    let (x, y) = (a.bytes(), b.bytes());
    if x.len() != y.len() {
        return false;
    }
    if x == y {
        return same_names_where_used(a, b, x);
    }
    let mut i = 0;
    let mut window_end = 0;
    while i < x.len() {
        if x[i] == y[i] {
            i += 1;
            continue;
        }
        let first = i.saturating_sub(3).max(window_end);
        let mut matched = None;
        for j in first..=i {
            let (Some(va), Some(vb)) = (i32_at(x, j), i32_at(y, j)) else { break };
            if same_ref(&a.refs, va, &b.refs, vb) {
                matched = Some(j);
                break;
            }
        }
        match matched {
            Some(j) => {
                i = j + 4;
                window_end = i;
            }
            None => return false,
        }
    }
    true
}

/// Byte-identical objects from packages whose name tables differ: a name reference
/// (index, number 0) that now points at a different name is a change
fn same_names_where_used(a: &RawObject, b: &RawObject, x: &[u8]) -> bool {
    let (na, nb) = (&a.refs.names, &b.refs.names);
    let Some(first_diff) = (0..na.len().max(nb.len())).find(|&i| na.get(i) != nb.get(i)) else { return true };
    let limit = na.len().min(nb.len());
    let mut k = 0;
    while k + 8 <= x.len() {
        let v = i32_at(x, k).unwrap_or(-1);
        if v >= first_diff as i32 && (v as usize) < limit && i32_at(x, k + 4) == Some(0)
            && !na[v as usize].eq_ignore_ascii_case(&nb[v as usize])
        {
            return false;
        }
        k += 1;
    }
    true
}

/// After all versions of an asset are read: give versions of an object that are the same
/// (by [tolerant_equal]) the same hash, so they compare equal, and drop the stored bytes.
/// The first version (the game's, when present) sets the hash.
pub fn unify_raw_parts(versions: &mut [&mut PartMap]) {
    let mut keys: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for parts in versions.iter() {
        for (key, part) in parts.iter() {
            if part.raw.is_some() && seen.insert(key.clone()) {
                keys.push(key.clone());
            }
        }
    }
    for key in keys {
        let mut reps: Vec<(Arc<RawObject>, String)> = Vec::new();
        for parts in versions.iter_mut() {
            let Some(part) = parts.get_mut(&key) else { continue };
            let Some(raw) = part.raw.clone() else { continue };
            if let Some((_, hash)) = reps.iter().find(|(r, _)| tolerant_equal(r, &raw)) {
                part.hash = hash.clone();
            } else {
                // Same bytes can still mean different things (names moved): keep hashes apart
                while reps.iter().any(|(_, h)| *h == part.hash) {
                    part.hash.push('~');
                }
                reps.push((raw, part.hash.clone()));
            }
        }
    }
    for parts in versions.iter_mut() {
        for part in parts.values_mut() {
            part.raw = None;
        }
    }
}

pub struct Package {
    pub names: Vec<String>,
    pub imports: Vec<Import>,
    pub exports: Vec<Export>,
    data: Arc<Vec<u8>>,
}

struct Summary {
    flags: u32,
    name_count: usize,
    name_offset: usize,
    export_count: usize,
    export_offset: usize,
    import_count: usize,
    import_offset: usize,
    total_header_size: usize,
}

/// Where the file layout differs between UE5 versions
#[derive(Clone, Copy)]
struct Layout {
    saved_hash: bool,
    soft_object_paths: bool,
    cells: bool,
}

fn read_summary(b: &[u8], layout: Layout) -> Result<Summary> {
    let mut r = Rd::new(b, 0);
    if r.u32()? != PACKAGE_TAG {
        bail!("not an Unreal package");
    }
    let legacy = r.i32()?;
    if legacy != -4 {
        r.i32()?;
    }
    r.i32()?; // UE4 version (0 when unversioned)
    if legacy <= -8 {
        r.i32()?; // UE5 version
    }
    r.i32()?; // licensee version
    let mut total_header_size = 0;
    if layout.saved_hash {
        r.take(20)?;
        total_header_size = r.i32()?;
    }
    let custom_versions = r.i32()?;
    if !(0..=10_000).contains(&custom_versions) {
        bail!("bad custom version count");
    }
    r.take(custom_versions as usize * 20)?;
    if !layout.saved_hash {
        total_header_size = r.i32()?;
    }
    r.fstring()?; // package name
    let flags = r.u32()?;
    let name_count = r.i32()?;
    let name_offset = r.i32()?;
    if layout.soft_object_paths {
        r.i32()?;
        r.i32()?;
    }
    if flags & PKG_FILTER_EDITOR_ONLY == 0 {
        r.fstring()?; // localization id
    }
    r.i32()?; // gatherable text count
    r.i32()?;
    let export_count = r.i32()?;
    let export_offset = r.i32()?;
    let import_count = r.i32()?;
    let import_offset = r.i32()?;
    if layout.cells {
        for _ in 0..4 {
            r.i32()?;
        }
    }
    let total = total_header_size;
    let ok = |offset: i32, count: i32| offset >= 0 && offset <= total && (0..1_000_000).contains(&count);
    if total <= 0 || total as usize > b.len() || !ok(name_offset, name_count) || !ok(export_offset, export_count)
        || !ok(import_offset, import_count)
    {
        bail!("inconsistent package summary");
    }
    Ok(Summary {
        flags,
        name_count: name_count as usize,
        name_offset: name_offset as usize,
        export_count: export_count as usize,
        export_offset: export_offset as usize,
        import_count: import_count as usize,
        import_offset: import_offset as usize,
        total_header_size: total as usize,
    })
}

fn read_fname(r: &mut Rd, names: &[String]) -> Result<String> {
    let index = r.i32()?;
    let number = r.i32()?;
    let name = usize::try_from(index).ok().and_then(|i| names.get(i)).context("name out of range")?;
    Ok(if number > 0 { format!("{name}_{}", number - 1) } else { name.clone() })
}

impl Package {
    pub fn parse(uasset: &[u8], uexp: Option<&[u8]>) -> Result<Package> {
        if !is_ue5_package(uasset) {
            bail!("not an Unreal Engine 5 package");
        }
        let legacy = i32_at(uasset, 4).unwrap_or(0);
        let layouts: &[Layout] = if legacy <= -9 {
            &[
                Layout { saved_hash: true, soft_object_paths: true, cells: true },
                Layout { saved_hash: true, soft_object_paths: true, cells: false },
            ]
        } else {
            &[
                Layout { saved_hash: false, soft_object_paths: true, cells: false },
                Layout { saved_hash: false, soft_object_paths: false, cells: false },
            ]
        };
        let mut data = uasset.to_vec();
        if let Some(uexp) = uexp {
            data.extend_from_slice(uexp);
        }
        let data = Arc::new(data);
        let mut last_error = None;
        for layout in layouts {
            match read_summary(uasset, *layout).and_then(|s| Self::read_tables(uasset, &s, data.clone())) {
                Ok(package) => return Ok(package),
                Err(e) => last_error = Some(e),
            }
        }
        Err(last_error.unwrap_or_else(|| anyhow::anyhow!("unknown package layout")))
            .context("couldn't read the file's table of contents")
    }

    fn read_tables(uasset: &[u8], s: &Summary, data: Arc<Vec<u8>>) -> Result<Package> {
        let mut r = Rd::new(uasset, s.name_offset);
        let mut names = Vec::with_capacity(s.name_count);
        for _ in 0..s.name_count {
            names.push(r.fstring()?);
            r.u32()?; // hashes
        }
        // Cooked imports: class package, class, outer, name, (package name when editor
        // data is kept), "optional" flag
        let import_size = if s.flags & PKG_FILTER_EDITOR_ONLY == 0 { 40 } else { 32 };
        let mut imports = Vec::with_capacity(s.import_count);
        for i in 0..s.import_count {
            let mut r = Rd::new(uasset, s.import_offset + i * import_size);
            let class_package = read_fname(&mut r, &names)?;
            let class_name = read_fname(&mut r, &names)?;
            let outer = r.i32()?;
            let name = read_fname(&mut r, &names)?;
            imports.push(Import { class_package, class_name, outer, name });
        }
        let index_ok = |v: i32| v >= -(s.import_count as i64) as i32 && v <= s.export_count as i32;
        // The export entry grew over UE5 versions: take the size whose entries all make sense
        let mut last_error = None;
        for entry_size in [96usize, 112, 104, 100, 108, 120, 92, 88] {
            let read = || -> Result<Vec<Export>> {
                let mut exports = Vec::with_capacity(s.export_count);
                for i in 0..s.export_count {
                    let mut r = Rd::new(uasset, s.export_offset + i * entry_size);
                    let class = r.i32()?;
                    let super_index = r.i32()?;
                    let template = r.i32()?;
                    let outer = r.i32()?;
                    let name = read_fname(&mut r, &names)?;
                    r.u32()?; // object flags
                    let serial_size = r.i64()?;
                    let serial_offset = r.i64()?;
                    // Without the .uexp (only the header was given) the data is left empty
                    let header_only = data.len() == uasset.len();
                    if ![class, super_index, template, outer].into_iter().all(index_ok) || serial_size < 0
                        || serial_offset < s.total_header_size as i64
                        || (!header_only && (serial_offset + serial_size) as usize > data.len())
                    {
                        bail!("bad export entry");
                    }
                    let (serial_offset, serial_size) = if (serial_offset + serial_size) as usize > data.len() {
                        (data.len(), 0)
                    } else {
                        (serial_offset as usize, serial_size as usize)
                    };
                    exports.push(Export { class, super_index, template, outer, name, serial_offset, serial_size });
                }
                Ok(exports)
            };
            match read() {
                Ok(exports) => return Ok(Package { names, imports, exports, data }),
                Err(e) => last_error = Some(e),
            }
        }
        Err(last_error.unwrap_or_else(|| anyhow::anyhow!("no exports")))
    }

    /// Readable path of an object: "/Script/Engine.Actor", "BP_X_C.Func", "None"
    pub fn path(&self, index: i32) -> String {
        self.path_depth(index, 0)
    }

    fn path_depth(&self, index: i32, depth: usize) -> String {
        if index == 0 || depth > 16 {
            return "None".to_string();
        }
        let (name, outer) = if index < 0 {
            match self.imports.get((-(index as i64) - 1) as usize) {
                Some(i) => (&i.name, i.outer),
                None => return format!("import#{index}"),
            }
        } else {
            match self.exports.get(index as usize - 1) {
                Some(e) => (&e.name, e.outer),
                None => return format!("export#{index}"),
            }
        };
        if outer == 0 {
            name.clone()
        } else {
            format!("{}.{}", self.path_depth(outer, depth + 1), name)
        }
    }

    fn short(&self, index: i32) -> String {
        let path = self.path(index);
        path.rsplit(['.', '/']).next().unwrap_or(&path).to_string()
    }

    fn bytes(&self, e: &Export) -> &[u8] {
        &self.data[e.serial_offset..e.serial_offset + e.serial_size]
    }

    fn ref_tables(&self) -> Arc<RefTables> {
        let imports = (0..self.imports.len())
            .map(|i| format!("{} {}", self.imports[i].class_name, self.path(-(i as i32) - 1)))
            .collect();
        let exports = (0..self.exports.len()).map(|i| self.path(i as i32 + 1)).collect();
        Arc::new(RefTables::new(self.names.clone(), imports, exports))
    }
}

/// A blueprint variable, function parameter or struct field (FProperty)
#[derive(Debug)]
struct Field {
    ty: String,
    name: String,
    array_dim: i32,
    flags: u64,
    refs: Vec<i32>,
    extra: Vec<String>,
    inner: Vec<Field>,
}

fn read_field(r: &mut Rd, names: &[String], depth: usize) -> Result<Option<Field>> {
    if depth > 8 {
        bail!("property nested too deep");
    }
    let ty = read_fname(r, names)?;
    if ty == "None" {
        return Ok(None);
    }
    let name = read_fname(r, names)?;
    r.u32()?; // object flags
    let array_dim = r.i32()?;
    r.i32()?; // element size
    let flags = r.u64()?;
    r.u16()?; // replication index
    let rep_notify = read_fname(r, names)?;
    r.u8()?; // replication condition
    let mut field = Field { ty: ty.clone(), name, array_dim, flags, refs: Vec::new(), extra: Vec::new(), inner: Vec::new() };
    if rep_notify != "None" {
        field.extra.push(format!("notify {rep_notify}"));
    }
    let inner = |r: &mut Rd, field: &mut Field| -> Result<()> {
        if let Some(f) = read_field(r, names, depth + 1)? {
            field.inner.push(f);
        }
        Ok(())
    };
    match ty.as_str() {
        "ObjectProperty" | "WeakObjectProperty" | "LazyObjectProperty" | "SoftObjectProperty"
        | "ObjectPtrProperty" | "InterfaceProperty" | "StructProperty" | "ByteProperty"
        | "DelegateProperty" | "MulticastDelegateProperty" | "MulticastInlineDelegateProperty"
        | "MulticastSparseDelegateProperty" => field.refs.push(r.i32()?),
        "ClassProperty" | "SoftClassProperty" | "ClassPtrProperty" => {
            field.refs.push(r.i32()?);
            field.refs.push(r.i32()?);
        }
        "EnumProperty" => {
            field.refs.push(r.i32()?);
            inner(r, &mut field)?;
        }
        "BoolProperty" => {
            let b = r.take(6)?;
            field.extra.push(format!("bool {}", b[5]));
        }
        "ArrayProperty" | "SetProperty" | "OptionalProperty" => inner(r, &mut field)?,
        "MapProperty" => {
            inner(r, &mut field)?;
            inner(r, &mut field)?;
        }
        "FieldPathProperty" => field.extra.push(read_fname(r, names)?),
        "IntProperty" | "Int8Property" | "Int16Property" | "Int64Property" | "UInt16Property"
        | "UInt32Property" | "UInt64Property" | "FloatProperty" | "DoubleProperty" | "StrProperty"
        | "NameProperty" | "TextProperty" | "Utf8StrProperty" | "AnsiStrProperty"
        | "LargeWorldCoordinatesRealProperty" => {}
        other => bail!("unknown property type {other}"),
    }
    Ok(Some(field))
}

fn read_fields(r: &mut Rd, names: &[String]) -> Result<Vec<Field>> {
    let count = r.i32()?;
    if !(0..100_000).contains(&count) {
        bail!("bad property count");
    }
    let mut out = Vec::with_capacity(count as usize);
    for _ in 0..count {
        if let Some(f) = read_field(r, names, 0)? {
            out.push(f);
        }
    }
    Ok(out)
}

impl Field {
    /// "Int", "Array<Actor>", "Map<Name, Float>", "Vector"
    fn describe(&self, pkg: &Package) -> String {
        let base = self.ty.trim_end_matches("Property");
        let inner: Vec<String> = self.inner.iter().map(|f| f.describe(pkg)).collect();
        let text = match self.ty.as_str() {
            "ArrayProperty" | "SetProperty" | "MapProperty" | "OptionalProperty" => format!("{base}<{}>", inner.join(", ")),
            "StructProperty" | "EnumProperty" => pkg.short(self.refs[0]),
            "ByteProperty" if self.refs[0] != 0 => pkg.short(self.refs[0]),
            "ClassProperty" | "SoftClassProperty" | "ClassPtrProperty" => format!("{base}<{}>", pkg.short(self.refs[1])),
            "ObjectProperty" | "WeakObjectProperty" | "LazyObjectProperty" | "SoftObjectProperty"
            | "ObjectPtrProperty" | "InterfaceProperty" => format!("{base}<{}>", pkg.short(self.refs[0])),
            _ => base.to_string(),
        };
        if self.array_dim > 1 { format!("{text}[{}]", self.array_dim) } else { text }
    }

    /// Everything that defines the field, with references by path (not by number)
    fn canonical(&self, pkg: &Package) -> String {
        let refs: Vec<String> = self.refs.iter().map(|r| pkg.path(*r)).collect();
        let inner: Vec<String> = self.inner.iter().map(|f| f.canonical(pkg)).collect();
        format!("{}|{}|{}|{:x}|{:?}|{:?}|[{}]", self.ty, self.name, self.array_dim, self.flags, refs, self.extra, inner.join(";"))
    }
}

/// A struct's own data after the object's properties: parent, child functions, fields, code
struct StructBody {
    fields: Vec<Field>,
    code: (usize, usize),
    end: usize,
}

fn read_struct_body_at(data: &[u8], p: usize, names: &[String], expected_super: i32, expected_children: &HashSet<i32>)
    -> Result<StructBody> {
    let mut r = Rd::new(data, p);
    if r.i32()? != expected_super {
        bail!("parent doesn't match");
    }
    let children = r.i32()?;
    if children < 0 || children as usize != expected_children.len() {
        bail!("child count doesn't match");
    }
    for _ in 0..children {
        if !expected_children.contains(&r.i32()?) {
            bail!("unexpected child");
        }
    }
    let fields = read_fields(&mut r, names)?;
    let bytecode_size = r.i32()?;
    let storage_size = r.i32()?;
    if bytecode_size < 0 || storage_size < 0 {
        bail!("bad code size");
    }
    let start = r.p;
    r.take(storage_size as usize)?;
    Ok(StructBody { fields, code: (start, r.p), end: r.p })
}

/// The object's properties come first; without type information their size isn't known,
/// so the struct data is found by what must be there: a zero, then the parent named in the
/// export table, then the child functions. `accept` checks what follows the struct data.
fn read_struct_body(data: &[u8], names: &[String], expected_super: i32, expected_children: &HashSet<i32>,
    accept: &dyn Fn(&StructBody) -> bool) -> Result<StructBody> {
    // No properties (the usual case for functions): a two-byte header, then the zero
    if let Ok(body) = read_struct_body_at(data, 6, names, expected_super, expected_children) {
        if accept(&body) {
            return Ok(body);
        }
    }
    let limit = data.len().saturating_sub(16).min(1 << 20);
    for p in 6..limit {
        if i32_at(data, p) != Some(expected_super) || i32_at(data, p - 4) != Some(0) {
            continue;
        }
        if let Ok(body) = read_struct_body_at(data, p, names, expected_super, expected_children) {
            if accept(&body) {
                return Ok(body);
            }
        }
    }
    bail!("couldn't find the struct data")
}

fn parse_code(name_map: &SharedResource<NameMap>, code: &[u8]) -> Result<Vec<KismetExpression>> {
    let mut reader = RawReader::new(
        Chain::new(Cursor::new(code.to_vec()), None),
        CODE_VERSIONS.object,
        CODE_VERSIONS.ue5,
        false,
        name_map.clone(),
    );
    let mut out = Vec::new();
    while (reader.position() as usize) < code.len() {
        out.push(KismetExpression::new(&mut reader).map_err(|e| anyhow::anyhow!("{e}"))?);
        if out.len() > 2_000_000 {
            bail!("too much code");
        }
    }
    Ok(out)
}

fn debug() -> bool {
    std::env::var_os("MINTCAT_UE5_DEBUG").is_some()
}

/// Unversioned property header at the start of an object's data: (header size, values
/// stored, of which zero)
fn unversioned_header(b: &[u8]) -> Option<(usize, usize, usize)> {
    let mut p = 0;
    let (mut values, mut zero_bits) = (0usize, 0usize);
    loop {
        let f = u16::from_le_bytes([*b.get(p)?, *b.get(p + 1)?]);
        p += 2;
        let n = (f >> 9) as usize;
        values += n;
        if f & 0x80 != 0 {
            zero_bits += n;
        }
        if f & 0x100 != 0 {
            break;
        }
        if p > 1024 {
            return None;
        }
    }
    let mut zeros = 0;
    if zero_bits > 0 {
        let len = if zero_bits <= 8 { 1 } else if zero_bits <= 16 { 2 } else { zero_bits.div_ceil(32) * 4 };
        let mask = b.get(p..p + len)?;
        zeros = mask.iter().map(|x| x.count_ones() as usize).sum::<usize>().min(zero_bits);
        p += len;
    }
    Some((p, values, zeros))
}

/// Row count of a data table whose only stored setting is its row struct
fn data_table_rows(b: &[u8]) -> Option<i32> {
    let (len, values, zeros) = unversioned_header(b)?;
    if values != 1 || zeros != 0 || u16::from_le_bytes([b[0], b[1]]) & 0x7f != 0 {
        return None;
    }
    i32_at(b, len + 4).filter(|n| (0..1_000_000).contains(n))
}

/// "ClassNames_5_8E5E1F214D3C5D0D2C3B2FA1B0A1C9D2" → "ClassNames" (user struct field names)
pub fn friendly_field_name(name: &str) -> String {
    let parts: Vec<&str> = name.rsplitn(3, '_').collect();
    if parts.len() == 3 && parts[0].len() == 32 && parts[0].chars().all(|c| c.is_ascii_hexdigit())
        && !parts[1].is_empty() && parts[1].chars().all(|c| c.is_ascii_digit())
    {
        parts[2].to_string()
    } else {
        name.to_string()
    }
}

fn is_function_class(class: &str) -> bool {
    matches!(class, "/Script/CoreUObject.Function" | "/Script/CoreUObject.DelegateFunction" | "/Script/CoreUObject.SparseDelegateFunction")
}

fn is_class_class(class: &str) -> bool {
    class.ends_with("GeneratedClass") || class == "/Script/CoreUObject.Class"
}

struct ParsedFunction {
    body: StructBody,
    code: Option<Vec<KismetExpression>>,
    flags: u32,
}

/// Parts of a UE5 package, and the objects that couldn't be read in detail (in every
/// version of the asset those are then compared as stored bytes, so the parts match up)
pub fn package_parts(pkg: &Package, force_raw: &HashSet<String>) -> (PartMap, HashSet<String>) {
    let refs = pkg.ref_tables();
    let name_map = {
        let mut map = NameMap::new();
        for n in &pkg.names {
            map.get_mut().add_name_reference(n.clone(), true);
        }
        map
    };
    let resolve = |n: i32| pkg.path(n);
    let mut parts = PartMap::new();
    let mut failed = HashSet::new();
    let raw = |kind: &'static str, owner: String, name: String, e: &Export, start: usize, value: Option<String>| {
        let bytes = &pkg.bytes(e)[start.min(e.serial_size)..];
        let mut part = AssetPart::new(kind, owner, name, hash_bytes(bytes), value);
        part.raw = Some(Arc::new(RawObject::new(
            pkg.data.clone(), e.serial_offset + start.min(e.serial_size), e.serial_offset + e.serial_size, refs.clone(),
        )));
        part
    };
    let functions_of = |owner: i32| -> HashSet<i32> {
        pkg.exports.iter().enumerate()
            .filter(|(_, e)| e.outer == owner && is_function_class(&pkg.path(e.class)))
            .map(|(i, _)| i as i32 + 1)
            .collect()
    };

    // Functions first: event stubs tell where each event starts in the event graph
    let mut functions: HashMap<usize, Result<ParsedFunction>> = HashMap::new();
    for (i, e) in pkg.exports.iter().enumerate() {
        let path = pkg.path(i as i32 + 1);
        if !is_function_class(&pkg.path(e.class)) || force_raw.contains(&path) {
            continue;
        }
        let data = pkg.bytes(e);
        let accept = |body: &StructBody| {
            let rest = data.len().saturating_sub(body.end);
            let flags = i32_at(data, body.end).unwrap_or(0) as u32;
            let net = if flags & FUNC_NET != 0 { 2 } else { 0 };
            rest == 4 + net || rest == 12 + net
        };
        let parsed = read_struct_body(data, &pkg.names, e.super_index, &functions_of(i as i32 + 1), &accept).map(|body| {
            let flags = i32_at(data, body.end).unwrap_or(0) as u32;
            let code = parse_code(&name_map, &data[body.code.0..body.code.1]);
            if debug() {
                if let Err(error) = &code {
                    eprintln!("ue5: code of {path}: {error:#}");
                }
            }
            ParsedFunction { body, code: code.ok(), flags }
        });
        if debug() {
            if let Err(error) = &parsed {
                eprintln!("ue5: function {path}: {error:#}");
            }
        }
        functions.insert(i, parsed);
    }
    let mut entries: HashMap<i32, Vec<(i64, String)>> = HashMap::new();
    for (i, parsed) in &functions {
        let name = &pkg.exports[*i].name;
        if is_ubergraph(name) {
            continue;
        }
        if let Ok(ParsedFunction { code: Some(code), .. }) = parsed {
            for (node, offset) in ubergraph_entries(code) {
                if node.index > 0 {
                    entries.entry(node.index).or_default().push((offset, name.clone()));
                }
            }
        }
    }

    for (i, e) in pkg.exports.iter().enumerate() {
        let index = i as i32 + 1;
        let path = pkg.path(index);
        let class = pkg.path(e.class);
        let class_short = pkg.short(e.class);
        let outer_short = if e.outer == 0 { String::new() } else { pkg.short(e.outer) };
        let data = pkg.bytes(e);

        if is_function_class(&class) {
            let graph = is_ubergraph(&e.name);
            let key = if graph { format!("graph:{path}") } else { format!("fn:{path}") };
            let as_raw = |parts: &mut PartMap| {
                let (kind, name) = if graph { ("event", "(event graph)".to_string()) } else { ("function", e.name.clone()) };
                parts.insert(key.clone(), raw(kind, outer_short.clone(), name, e, 0, None));
            };
            match functions.get(&i) {
                Some(Ok(ParsedFunction { body, code: Some(code), flags })) => {
                    if graph {
                        let mut add = |k: String, p: AssetPart| {
                            parts.insert(k, p);
                        };
                        if !add_event_graph_parts(&resolve, CODE_VERSIONS, &path, &e.name, code, entries.get(&index), &mut add) {
                            failed.insert(path.clone());
                        }
                        continue;
                    }
                    let signature: Vec<String> = body.fields.iter().map(|f| f.canonical(pkg)).collect();
                    let code_hash = if ubergraph_entries(code).iter().any(|(node, _)| node.index > 0) {
                        // An event stub only says "run the event graph from offset N"; N moves
                        // whenever the graph changes, so it's not a change of the stub
                        hash_str(&mask_numbers_after(&crate::asset_diff::canonical_with(&resolve, &format!("{code:?}")), ENTRY_NEEDLE))
                    } else {
                        canonical_hash_with(&resolve, code)
                    };
                    let hash = hash_str(&format!("{}|{signature:?}|{:x}|{code_hash}", pkg.path(e.super_index), flags));
                    parts.insert(key, AssetPart::new("function", outer_short.clone(), e.name.clone(), hash, None));
                }
                Some(_) => {
                    failed.insert(path.clone());
                    as_raw(&mut parts);
                }
                None => as_raw(&mut parts),
            }
            continue;
        }

        if is_class_class(&class) || class == "/Script/Engine.UserDefinedStruct" {
            let is_struct = !is_class_class(&class);
            let parent = pkg.path(e.super_index);
            let children = functions_of(index);
            let read = if force_raw.contains(&path) {
                None
            } else {
                let accept = |body: &StructBody| {
                    if is_struct {
                        // A user struct always has fields; an empty match is a false find
                        return !body.fields.is_empty();
                    }
                    // A class's function map follows: one entry per child function
                    let mut r = Rd::new(data, body.end);
                    match r.i32() {
                        Ok(n) if n as usize == children.len() => (0..n).all(|_| {
                            read_fname(&mut r, &pkg.names).is_ok() && r.i32().is_ok_and(|f| children.contains(&f))
                        }),
                        _ => false,
                    }
                };
                match read_struct_body(data, &pkg.names, e.super_index, &children, &accept) {
                    Ok(body) => Some(body),
                    Err(_) => {
                        failed.insert(path.clone());
                        None
                    }
                }
            };
            let interfaces = (!is_struct).then(|| read.as_ref().and_then(|b| class_interfaces(pkg, data, b.end, children.len())))
                .flatten().unwrap_or_default();
            if !is_struct {
                let value = (parent != "None").then(|| pkg.short(e.super_index));
                parts.insert(format!("class:{path}"), AssetPart::new(
                    "class", e.name.clone(), e.name.clone(), hash_str(&format!("{parent}|{interfaces:?}")), value,
                ));
            }
            match read {
                Some(body) => {
                    for field in &body.fields {
                        let name = if is_struct { friendly_field_name(&field.name) } else { field.name.clone() };
                        parts.insert(format!("var:{path}:{}", field.name), AssetPart::new(
                            "variable", e.name.clone(), name, hash_str(&field.canonical(pkg)), Some(short(field.describe(pkg))),
                        ));
                    }
                    if is_struct {
                        // The struct's default values
                        parts.insert(format!("defaults:{path}"), raw("data", e.name.clone(), format!("{} (defaults)", e.name), e, body.end, None));
                    }
                }
                None => {
                    parts.insert(format!("obj:{path}"), raw("object", outer_short.clone(), e.name.clone(), e, 0, Some(class_short.clone())));
                }
            }
            continue;
        }

        // Any other object: its stored data as a whole
        let value = if class == "/Script/Engine.DataTable" {
            data_table_rows(data).map(|n| format!("{n} row(s)"))
        } else {
            unversioned_header(data).map(|(_, values, _)| format!("{class_short} · {values} setting(s)"))
        }.or(Some(class_short.clone()));
        let owner = if e.name.starts_with("Default__") { e.name.clone() } else { outer_short.clone() };
        parts.insert(format!("obj:{path}"), raw("object", owner, e.name.clone(), e, 0, value));
    }
    (parts, failed)
}

/// Interfaces a class implements, read after its function map (best effort)
fn class_interfaces(pkg: &Package, data: &[u8], end: usize, functions: usize) -> Option<Vec<String>> {
    let mut r = Rd::new(data, end);
    r.i32().ok()?;
    r.take(functions * 12).ok()?;
    r.u32().ok()?; // class flags
    r.i32().ok()?; // within
    read_fname(&mut r, &pkg.names).ok()?; // config name
    let at = r.p;
    // Cooked classes may or may not store the generating blueprint before the interfaces
    for skip in [0usize, 4] {
        let mut r = Rd::new(data, at + skip);
        let Ok(count) = r.i32() else { continue };
        if !(0..64).contains(&count) {
            continue;
        }
        let mut list = Vec::new();
        let mut ok = true;
        for _ in 0..count {
            match (r.i32(), r.i32(), r.i32()) {
                (Ok(class), Ok(_), Ok(k2)) if class < 0 && (k2 == 0 || k2 == 1) => list.push(pkg.path(class)),
                _ => {
                    ok = false;
                    break;
                }
            }
        }
        if ok {
            list.sort();
            return Some(list);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refs(names: &[&str], imports: &[&str], exports: &[&str]) -> Arc<RefTables> {
        Arc::new(RefTables::new(
            names.iter().map(|s| s.to_string()).collect(),
            imports.iter().map(|s| s.to_string()).collect(),
            exports.iter().map(|s| s.to_string()).collect(),
        ))
    }

    fn obj(bytes: Vec<u8>, r: &Arc<RefTables>) -> RawObject {
        let len = bytes.len();
        RawObject::new(Arc::new(bytes), 0, len, r.clone())
    }

    fn le(values: &[i32]) -> Vec<u8> {
        values.iter().flat_map(|v| v.to_le_bytes()).collect()
    }

    #[test]
    fn renumbered_references_are_the_same_object() {
        let a = refs(&["A", "Damage", "Speed"], &["Class /Script/X.Gun"], &["Default__Gun"]);
        // b has an extra name before the ones used, and an extra import first
        let b = refs(&["A", "Ammo", "Damage", "Speed"], &["Class /Script/X.Other", "Class /Script/X.Gun"], &["Default__Gun"]);
        // name Damage (1 vs 2), number 0, a float, import Gun (-1 vs -2)
        let x = obj([le(&[1, 0]), 1.5f32.to_le_bytes().to_vec(), le(&[-1])].concat(), &a);
        let y = obj([le(&[2, 0]), 1.5f32.to_le_bytes().to_vec(), le(&[-2])].concat(), &b);
        assert!(tolerant_equal(&x, &y));
        // a different value is a change
        let z = obj([le(&[2, 0]), 2.5f32.to_le_bytes().to_vec(), le(&[-2])].concat(), &b);
        assert!(!tolerant_equal(&x, &z));
        // pointing at another name is a change
        let w = obj([le(&[3, 0]), 1.5f32.to_le_bytes().to_vec(), le(&[-2])].concat(), &b);
        assert!(!tolerant_equal(&x, &w));
    }

    #[test]
    fn same_bytes_with_moved_names_is_a_change() {
        let a = refs(&["A", "Fast"], &[], &[]);
        let b = refs(&["A", "Slow"], &[], &[]);
        let x = obj(le(&[1, 0]), &a);
        let y = obj(le(&[1, 0]), &b);
        assert!(!tolerant_equal(&x, &y));
        let same = refs(&["A", "Fast"], &[], &[]);
        assert!(tolerant_equal(&x, &obj(le(&[1, 0]), &same)));
    }

    #[test]
    fn unify_gives_equal_versions_the_games_hash() {
        let game = refs(&["N", "X"], &[], &[]);
        let moded = refs(&["M", "N", "X"], &[], &[]);
        let make = |bytes: Vec<u8>, r: &Arc<RefTables>| {
            let mut p = AssetPart::new("object", "o", "o", hash_bytes(&bytes), None);
            p.raw = Some(Arc::new(obj(bytes, r)));
            p
        };
        let mut g = PartMap::new();
        g.insert("obj:a".into(), make(le(&[1, 0, 7]), &game));
        let mut m1 = PartMap::new();
        m1.insert("obj:a".into(), make(le(&[2, 0, 7]), &moded)); // same as the game
        let mut m2 = PartMap::new();
        m2.insert("obj:a".into(), make(le(&[2, 0, 8]), &moded)); // changed
        unify_raw_parts(&mut [&mut g, &mut m1, &mut m2]);
        assert_eq!(g["obj:a"].hash, m1["obj:a"].hash);
        assert_ne!(g["obj:a"].hash, m2["obj:a"].hash);
        assert!(g["obj:a"].raw.is_none());
    }

    #[test]
    fn header_and_names() {
        // one fragment: skip 0, 1 value, last
        assert_eq!(unversioned_header(&[0x00, 0x03, 1, 2, 3, 4]), Some((2, 1, 0)));
        // two fragments, second with zeros (10 values, mask of 2 bytes with 3 bits set)
        assert_eq!(unversioned_header(&[0x00, 0x02, 0x80, 0x15, 0x07, 0x00]), Some((6, 11, 3)));
        assert_eq!(friendly_field_name("ClassNames_5_8E5E1F214D3C5D0D2C3B2FA1B0A1C9D2"), "ClassNames");
        assert_eq!(friendly_field_name("Health_Max"), "Health_Max");
    }
}
