//! Compare versions of a text, config or localization file the way the asset comparison
//! does: split each version into parts (a setting, a translated string, a line) so the
//! conflict check can tell what each mod changes and whether two mods change the same thing.
//!
//! - `.ini`/`.cfg`: each `[Section]` key (keys are case-insensitive, as in Unreal)
//! - `.json`: each value by its path (arrays as a whole: positions shift too easily)
//! - `.locres` (Unreal localization): each translated string by namespace and key
//! - any other text: lines, compared with the game's version (or the first mod's, when the
//!   game doesn't have the file) like a merge tool would: a replaced block of lines is one
//!   change, lines inserted before a line are another

use crate::asset_diff::{hash_str, short, AssetPart, PartMap};
use anyhow::{bail, Context, Result};
use std::collections::HashMap;

/// How a file's versions are compared
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum TextFormat {
    Ini,
    Json,
    Locres,
    Lines,
}

impl TextFormat {
    pub fn name(self) -> &'static str {
        match self {
            TextFormat::Ini => "ini",
            TextFormat::Json => "json",
            TextFormat::Locres => "locres",
            TextFormat::Lines => "lines",
        }
    }
}

const LINE_EXTENSIONS: [&str; 14] = [
    ".txt", ".lua", ".csv", ".xml", ".yaml", ".yml", ".md", ".toml", ".uplugin", ".uproject", ".po",
    ".html", ".js", ".py",
];

/// The format a shared file is compared in, by its extension (None: not compared by content)
pub fn text_format(path: &str) -> Option<TextFormat> {
    let lower = path.to_lowercase();
    if lower.ends_with(".ini") || lower.ends_with(".cfg") {
        Some(TextFormat::Ini)
    } else if lower.ends_with(".json") {
        Some(TextFormat::Json)
    } else if lower.ends_with(".locres") {
        Some(TextFormat::Locres)
    } else if LINE_EXTENSIONS.iter().any(|ext| lower.ends_with(ext)) {
        Some(TextFormat::Lines)
    } else {
        None
    }
}

/// Text of a file: UTF-8 or UTF-16 (with byte order mark), as Unreal writes both
fn decode(data: &[u8]) -> Result<String> {
    if let Some(rest) = data.strip_prefix(&[0xFF, 0xFE]) {
        let units: Vec<u16> = rest.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        return Ok(String::from_utf16_lossy(&units));
    }
    if let Some(rest) = data.strip_prefix(&[0xFE, 0xFF]) {
        let units: Vec<u16> = rest.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
        return Ok(String::from_utf16_lossy(&units));
    }
    let data = data.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(data);
    if data.contains(&0) {
        bail!("not a text file");
    }
    Ok(String::from_utf8_lossy(data).into_owned())
}

fn part(kind: &'static str, owner: &str, name: &str, content: &str, value: Option<String>) -> AssetPart {
    AssetPart::new(kind, owner, name, hash_str(content), value)
}

/// `[Section]` keys of an ini file. Repeated keys (Unreal's `+Key=` array entries) are one
/// part holding every entry in order.
fn ini_parts(text: &str) -> PartMap {
    let mut section = String::new();
    // (section, key, every value in order)
    let mut entries: Vec<(String, String, Vec<String>)> = Vec::new();
    let mut index: HashMap<(String, String), usize> = HashMap::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].trim().to_string();
            continue;
        }
        let (key, value) = match line.split_once('=') {
            Some((k, v)) => (k.trim(), v.trim()),
            None => (line, ""),
        };
        let (op, key) = match key.chars().next() {
            Some(c @ ('+' | '-' | '.' | '!')) => (c.to_string(), key[1..].trim()),
            _ => (String::new(), key),
        };
        let id = (section.to_lowercase(), key.to_lowercase());
        let slot = *index.entry(id).or_insert_with(|| {
            entries.push((section.clone(), key.to_string(), Vec::new()));
            entries.len() - 1
        });
        entries[slot].2.push(format!("{op}{value}"));
    }
    let mut parts = PartMap::new();
    for (section, key, values) in entries {
        let shown = if values.len() == 1 { values[0].clone() } else { format!("{} entries: {}", values.len(), values.join("; ")) };
        parts.insert(
            format!("ini:{}:{}", section.to_lowercase(), key.to_lowercase()),
            part("property", &section, &key, &values.join("\n"), Some(short(shown))),
        );
    }
    parts
}

fn json_parts(text: &str) -> Result<PartMap> {
    let value: serde_json::Value = serde_json::from_str(text).context("not valid JSON")?;
    let mut parts = PartMap::new();
    fn walk(value: &serde_json::Value, path: &str, owner: &str, parts: &mut PartMap) {
        match value {
            serde_json::Value::Object(map) if !map.is_empty() => {
                for (k, v) in map {
                    let child = if path.is_empty() { k.clone() } else { format!("{path}.{k}") };
                    walk(v, &child, if path.is_empty() { "(top level)" } else { path }, parts);
                }
            }
            _ => {
                let text = value.to_string();
                let name = path.rsplit('.').next().unwrap_or(path);
                parts.insert(format!("json:{path}"), part("property", owner, if path.is_empty() { "(whole file)" } else { name }, &text, Some(short(text.clone()))));
            }
        }
    }
    walk(&value, "", "(top level)", &mut parts);
    Ok(parts)
}

struct Rd<'a> {
    b: &'a [u8],
    p: usize,
}

impl Rd<'_> {
    fn take(&mut self, n: usize) -> Result<&[u8]> {
        let end = self.p.checked_add(n).filter(|e| *e <= self.b.len()).context("unexpected end of file")?;
        let out = &self.b[self.p..end];
        self.p = end;
        Ok(out)
    }
    fn u32(&mut self) -> Result<u32> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
    fn i64(&mut self) -> Result<i64> {
        Ok(i64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn fstring(&mut self) -> Result<String> {
        let len = self.u32()? as i32;
        if len == 0 {
            return Ok(String::new());
        }
        if len.unsigned_abs() > 1 << 24 {
            bail!("implausible string length");
        }
        if len > 0 {
            let b = self.take(len as usize)?;
            Ok(String::from_utf8_lossy(b.strip_suffix(&[0]).unwrap_or(b)).into_owned())
        } else {
            let b = self.take(len.unsigned_abs() as usize * 2)?;
            let units: Vec<u16> = b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
            Ok(String::from_utf16_lossy(&units).trim_end_matches('\0').to_string())
        }
    }
}

const LOCRES_MAGIC: [u8; 16] = [0x0E, 0x14, 0x74, 0x75, 0x67, 0x4A, 0x03, 0xFC, 0x4A, 0x15, 0x90, 0x9D, 0xC3, 0x37, 0x7F, 0x1B];

/// Translated strings of an Unreal localization file (.locres, all versions)
pub fn locres_entries(data: &[u8]) -> Result<Vec<(String, String, String)>> {
    let mut r = Rd { b: data, p: 0 };
    let mut version = 0u8;
    if data.starts_with(&LOCRES_MAGIC) {
        r.take(16)?;
        version = r.take(1)?[0];
        if version > 3 {
            bail!("unknown localization file version {version}");
        }
    }
    let mut strings: Vec<String> = Vec::new();
    if version >= 1 {
        let offset = r.i64()?;
        let resume = r.p;
        if offset < 0 || offset as usize > data.len() {
            bail!("bad string table offset");
        }
        r.p = offset as usize;
        let count = r.u32()?;
        for _ in 0..count.min(10_000_000) {
            strings.push(r.fstring()?);
            if version >= 2 {
                r.u32()?; // reference count
            }
        }
        r.p = resume;
        if version >= 2 {
            r.u32()?; // entry count
        }
    }
    let mut out = Vec::new();
    let namespaces = r.u32()?;
    for _ in 0..namespaces.min(1_000_000) {
        if version >= 2 {
            r.u32()?;
        }
        let namespace = r.fstring()?;
        let keys = r.u32()?;
        for _ in 0..keys.min(10_000_000) {
            if version >= 2 {
                r.u32()?;
            }
            let key = r.fstring()?;
            r.u32()?; // source string hash
            let text = if version >= 1 {
                let i = r.u32()? as usize;
                strings.get(i).cloned().context("string index out of range")?
            } else {
                r.fstring()?
            };
            out.push((namespace.clone(), key, text));
        }
    }
    Ok(out)
}

fn locres_parts(data: &[u8]) -> Result<PartMap> {
    let mut parts = PartMap::new();
    for (namespace, key, text) in locres_entries(data)? {
        let owner = if namespace.is_empty() { "(no namespace)".to_string() } else { namespace.clone() };
        parts.insert(format!("loc:{namespace}:{key}"), part("text", &owner, &key, &text, Some(short(format!("\"{text}\"")))));
    }
    Ok(parts)
}

/// Edit script between two line lists (Myers): for each line of `a`, whether it's kept, and
/// the blocks of `b` that replace or are inserted between `a`'s lines
struct Hunk {
    /// Lines of `a` replaced (start..end; empty = an insertion before `start`)
    start: usize,
    end: usize,
    lines: Vec<String>,
}

fn diff_lines(a: &[&str], b: &[&str]) -> Option<Vec<Hunk>> {
    let (n, m) = (a.len() as isize, b.len() as isize);
    let max = (n + m) as usize;
    if max > 400_000 {
        return None;
    }
    let offset = max as isize + 1;
    let at = |k: isize| (k + offset) as usize;
    let mut v = vec![0isize; 2 * max + 3];
    // trace[d]: furthest points of the diagonals -d-1..=d+1 before step d (only those are
    // looked at again), so memory grows with the number of differences squared, not with
    // the file length times them
    let mut trace: Vec<Vec<isize>> = Vec::new();
    let mut done = None;
    'search: for d in 0..=max as isize {
        if d > 2500 {
            // Too different to be worth a line-by-line answer
            return None;
        }
        trace.push(v[at(-d - 1)..=at(d + 1)].to_vec());
        let mut k = -d;
        while k <= d {
            let mut x = if k == -d || (k != d && v[at(k - 1)] < v[at(k + 1)]) { v[at(k + 1)] } else { v[at(k - 1)] + 1 };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[at(k)] = x;
            if x >= n && y >= m {
                done = Some(d);
                break 'search;
            }
            k += 2;
        }
    }
    let last = done?;
    // Walk back from the end to collect the kept line pairs
    let mut pairs: Vec<(usize, usize)> = Vec::new();
    let (mut x, mut y) = (n, m);
    for d in (0..=last).rev() {
        let window = &trace[d as usize];
        let v = |k: isize| window[(k + d + 1) as usize];
        let k = x - y;
        let prev_k = if k == -d || (k != d && v(k - 1) < v(k + 1)) { k + 1 } else { k - 1 };
        let prev_x = if d == 0 { 0 } else { v(prev_k) };
        let prev_y = if d == 0 { 0 } else { prev_x - prev_k };
        // The diagonal (kept lines) that ended this step
        let (start_x, start_y) = if d == 0 { (0, 0) } else if prev_k == k + 1 { (prev_x, prev_y + 1) } else { (prev_x + 1, prev_y) };
        while x > start_x && y > start_y {
            x -= 1;
            y -= 1;
            pairs.push((x as usize, y as usize));
        }
        x = prev_x;
        y = prev_y;
    }
    pairs.reverse();
    // Gaps between kept pairs are the hunks
    let mut hunks = Vec::new();
    let (mut ai, mut bi) = (0usize, 0usize);
    for (pa, pb) in pairs.into_iter().chain(std::iter::once((a.len(), b.len()))) {
        if pa > ai || pb > bi {
            hunks.push(Hunk { start: ai, end: pa, lines: b[bi..pb].iter().map(|s| s.to_string()).collect() });
        }
        ai = pa + 1;
        bi = pb + 1;
    }
    Some(hunks)
}

fn line_text(line: &str) -> String {
    short(if line.trim().is_empty() { "(empty line)".to_string() } else { line.trim_end().to_string() })
}

/// Lines of the base version as parts
fn base_line_parts(base: &[&str]) -> PartMap {
    let mut parts = PartMap::new();
    for (i, line) in base.iter().enumerate() {
        parts.insert(format!("line:{i:06}"), part("line", "", &format!("Line {}", i + 1), line, Some(line_text(line))));
    }
    parts
}

/// One version's lines as changes to the base: a replaced block gives each replaced line the
/// block's new text (so the same edit in two mods compares equal); inserted lines are a
/// part placed before the base line they precede
fn line_parts_against(base: &[&str], lines: &[&str]) -> PartMap {
    let mut parts = base_line_parts(base);
    let Some(hunks) = diff_lines(base, lines) else {
        // Too different: the whole file is one change
        parts.clear();
        parts.insert("line:whole".into(), part("line", "", "(whole file)", &lines.join("\n"), None));
        return parts;
    };
    for hunk in hunks {
        let joined = hunk.lines.join("\n");
        let shown = match hunk.lines.len() {
            0 => "(deleted)".to_string(),
            1 => line_text(&hunk.lines[0]),
            n => format!("{} (+{} more line(s))", line_text(&hunk.lines[0]), n - 1),
        };
        if hunk.start == hunk.end {
            let name = if hunk.start < base.len() { format!("Before line {}", hunk.start + 1) } else { "At the end".to_string() };
            parts.insert(format!("ins:{:06}", hunk.start), part("line", "", &name, &joined, Some(shown)));
        } else {
            let content = format!("{}..{}|{joined}", hunk.start, hunk.end);
            for i in hunk.start..hunk.end {
                parts.insert(format!("line:{i:06}"), part("line", "", &format!("Line {}", i + 1), &content, Some(shown.clone())));
            }
        }
    }
    parts
}

/// The result for one version: parts, or why it couldn't be read
pub struct TextVersion {
    pub parts: Option<PartMap>,
    pub error: Option<String>,
}

/// Compare every version of one text file. `game` is the game's copy (if it has one); each
/// mod's copy may be missing (None).
pub fn text_versions(format: TextFormat, game: Option<&[u8]>, mods: &[Option<&[u8]>]) -> (Option<TextVersion>, Vec<TextVersion>) {
    let structured = |data: &[u8]| -> Result<PartMap> {
        match format {
            TextFormat::Ini => Ok(ini_parts(&decode(data)?)),
            TextFormat::Json => json_parts(&decode(data)?),
            TextFormat::Locres => locres_parts(data),
            TextFormat::Lines => unreachable!(),
        }
    };
    let wrap = |r: Result<PartMap>| match r {
        Ok(parts) => TextVersion { parts: Some(parts), error: None },
        Err(e) => TextVersion { parts: None, error: Some(format!("{e:#}")) },
    };
    if format != TextFormat::Lines {
        let game = game.map(|d| wrap(structured(d)));
        let mods = mods.iter().map(|d| match d {
            Some(d) => wrap(structured(d)),
            None => TextVersion { parts: None, error: None },
        }).collect();
        return (game, mods);
    }
    let texts: Vec<Option<Result<String>>> = mods.iter().map(|d| d.map(decode)).collect();
    let game_text = game.map(decode);
    // The base lines: the game's, else the first mod's that could be read
    let base_text: Option<String> = match &game_text {
        Some(Ok(t)) => Some(t.clone()),
        Some(Err(_)) => None,
        None => texts.iter().flatten().find_map(|t| t.as_ref().ok().cloned()),
    };
    let base_lines: Vec<&str> = base_text.as_deref().map(|t| t.lines().collect()).unwrap_or_default();
    let game_version = game_text.map(|t| match t {
        Ok(_) => TextVersion { parts: Some(base_line_parts(&base_lines)), error: None },
        Err(e) => TextVersion { parts: None, error: Some(format!("{e:#}")) },
    });
    let mods = texts.iter().map(|t| match t {
        None => TextVersion { parts: None, error: None },
        Some(Err(e)) => TextVersion { parts: None, error: Some(format!("{e:#}")) },
        Some(Ok(text)) if base_text.is_some() => {
            let lines: Vec<&str> = text.lines().collect();
            TextVersion { parts: Some(line_parts_against(&base_lines, &lines)), error: None }
        }
        Some(Ok(_)) => TextVersion { parts: None, error: Some("the game's copy couldn't be read".into()) },
    }).collect();
    (game_version, mods)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::asset_diff::summarize;

    #[test]
    fn ini_keys_by_section_case_insensitive() {
        let a = ini_parts("[/Script/Engine.Renderer]\nr.Bloom=1\n; comment\n+Paths=A\n+Paths=B\n");
        let b = ini_parts("[/script/engine.renderer]\nR.BLOOM = 1\n+Paths=A\n+Paths=B\n");
        assert_eq!(a.len(), 2);
        for (k, p) in &a {
            assert_eq!(p.hash, b[k].hash, "{k}");
        }
        assert_eq!(a["ini:/script/engine.renderer:paths"].value.as_deref(), Some("2 entries: +A; +B"));
    }

    #[test]
    fn json_values_by_path() {
        let parts = json_parts(r#"{"name": "x", "opts": {"speed": 2, "list": [1, 2]}}"#).unwrap();
        let keys: Vec<&String> = parts.keys().collect();
        assert_eq!(keys, vec!["json:name", "json:opts.list", "json:opts.speed"]);
        assert_eq!(parts["json:opts.speed"].owner, "opts");
    }

    #[test]
    fn line_edits_in_different_places_dont_clash() {
        let game = "a\nb\nc\nd\ne\n";
        let one = "a\nB!\nc\nd\ne\n"; // changes line 2
        let two = "a\nb\nc\nd\nE?\nf\n"; // replaces line 5 with two lines
        let three = "a\nB?\nc\nd\ne\n"; // changes line 2 differently
        let (g, mods) = text_versions(TextFormat::Lines, Some(game.as_bytes()),
            &[Some(one.as_bytes()), Some(two.as_bytes()), Some(three.as_bytes())]);
        let g = g.unwrap().parts.unwrap();
        let m: Vec<PartMap> = mods.into_iter().map(|v| v.parts.unwrap()).collect();
        let (per, pairs) = summarize(Some(&g), &[(1, Some(&m[0])), (2, Some(&m[1])), (3, Some(&m[2]))]);
        assert_eq!(per[&1].changed, 1);
        assert_eq!(per[&2].changed, 1, "{:?}", m[1].keys().collect::<Vec<_>>());
        let pair = |a: i64, b: i64| pairs.iter().find(|p| p.a == a && p.b == b).unwrap();
        assert_eq!((pair(1, 2).clash, pair(1, 2).only_a, pair(1, 2).only_b), (0, 1, 1));
        // lines added at the end are their own change
        let (_, added) = text_versions(TextFormat::Lines, Some(game.as_bytes()), &[Some("a\nb\nc\nd\ne\nf\n".as_bytes())]);
        let added = added[0].parts.as_ref().unwrap();
        assert_eq!(added["ins:000005"].name, "At the end");
        assert_eq!(pair(1, 3).clash, 1);
        // the same edit in two copies is the same change
        let (_, again) = text_versions(TextFormat::Lines, Some(game.as_bytes()), &[Some(one.as_bytes()), Some(one.as_bytes())]);
        let a = again[0].parts.as_ref().unwrap();
        let b = again[1].parts.as_ref().unwrap();
        assert_eq!(a["line:000001"].hash, b["line:000001"].hash);
    }

    #[test]
    fn big_files_stay_cheap() {
        // 100k lines with scattered edits: answered, quickly and without huge memory
        let a: Vec<String> = (0..100_000).map(|i| format!("line {i}")).collect();
        let mut b = a.clone();
        for i in (0..100_000).step_by(997) {
            b[i] = format!("changed {i}");
        }
        let ar: Vec<&str> = a.iter().map(|s| s.as_str()).collect();
        let br: Vec<&str> = b.iter().map(|s| s.as_str()).collect();
        let started = std::time::Instant::now();
        let hunks = diff_lines(&ar, &br).unwrap();
        assert_eq!(hunks.len(), 101);
        assert!(started.elapsed().as_secs() < 5);
        // completely different: too different, no line-by-line answer
        let c: Vec<String> = (0..10_000).map(|i| format!("other {i}")).collect();
        let cr: Vec<&str> = c.iter().map(|s| s.as_str()).collect();
        assert!(diff_lines(&ar[..10_000], &cr).is_none());
    }

    #[test]
    fn diff_handles_inserts_and_deletes() {
        let hunks = diff_lines(&["a", "b", "c"], &["x", "a", "c", "d"]).unwrap();
        let summary: Vec<(usize, usize, Vec<String>)> = hunks.into_iter().map(|h| (h.start, h.end, h.lines)).collect();
        assert_eq!(summary, vec![(0, 0, vec!["x".to_string()]), (1, 2, vec![]), (3, 3, vec!["d".to_string()])]);
        assert!(diff_lines(&[], &[]).unwrap().is_empty());
        let same = diff_lines(&["a", "b"], &["a", "b"]).unwrap();
        assert!(same.is_empty());
        let all_new = diff_lines(&[], &["a"]).unwrap();
        assert_eq!((all_new[0].start, all_new[0].end, all_new[0].lines.len()), (0, 0, 1));
        // random edits: applying the hunks to a gives b
        let mut seed = 7u32;
        let mut rnd = || { seed = seed.wrapping_mul(1103515245).wrapping_add(12345); (seed >> 16) % 5 };
        for _ in 0..200 {
            let a: Vec<String> = (0..rnd() * 3).map(|_| rnd().to_string()).collect();
            let b: Vec<String> = (0..rnd() * 3).map(|_| rnd().to_string()).collect();
            let ar: Vec<&str> = a.iter().map(|s| s.as_str()).collect();
            let br: Vec<&str> = b.iter().map(|s| s.as_str()).collect();
            let hunks = diff_lines(&ar, &br).unwrap();
            let mut out: Vec<String> = Vec::new();
            let mut i = 0;
            for h in &hunks {
                out.extend(a[i..h.start].iter().cloned());
                out.extend(h.lines.iter().cloned());
                i = h.end;
            }
            out.extend(a[i..].iter().cloned());
            assert_eq!(out, b, "{a:?} -> {b:?}");
        }
    }

    fn write_locres_v3(entries: &[(&str, &str, &str)]) -> Vec<u8> {
        let fstr = |s: &str| {
            let mut b = ((s.len() + 1) as i32).to_le_bytes().to_vec();
            b.extend_from_slice(s.as_bytes());
            b.push(0);
            b
        };
        let mut strings: Vec<&str> = Vec::new();
        let mut body = Vec::new();
        let mut by_ns: Vec<(&str, Vec<(&str, &str)>)> = Vec::new();
        for (ns, k, v) in entries {
            match by_ns.iter_mut().find(|(n, _)| n == ns) {
                Some((_, list)) => list.push((k, v)),
                None => by_ns.push((ns, vec![(k, v)])),
            }
        }
        body.extend((by_ns.len() as u32).to_le_bytes());
        for (ns, list) in &by_ns {
            body.extend(0u32.to_le_bytes());
            body.extend(fstr(ns));
            body.extend((list.len() as u32).to_le_bytes());
            for (k, v) in list {
                body.extend(0u32.to_le_bytes());
                body.extend(fstr(k));
                body.extend(0u32.to_le_bytes());
                let i = strings.iter().position(|s| s == v).unwrap_or_else(|| {
                    strings.push(v);
                    strings.len() - 1
                });
                body.extend((i as u32).to_le_bytes());
            }
        }
        let mut out = LOCRES_MAGIC.to_vec();
        out.push(3);
        let header = out.len() + 8 + 4;
        out.extend(((header + body.len()) as i64).to_le_bytes());
        out.extend((entries.len() as u32).to_le_bytes());
        out.extend(body);
        out.extend((strings.len() as u32).to_le_bytes());
        for s in strings {
            out.extend(fstr(s));
            out.extend(1u32.to_le_bytes());
        }
        out
    }

    #[test]
    fn locres_strings_by_key() {
        let data = write_locres_v3(&[("UI", "Start", "Start game"), ("UI", "Quit", "Quit"), ("", "Hello", "Hi")]);
        let entries = locres_entries(&data).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0], ("UI".into(), "Start".into(), "Start game".into()));
        let parts = locres_parts(&data).unwrap();
        assert_eq!(parts["loc:UI:Quit"].value.as_deref(), Some("\"Quit\""));
        assert_eq!(parts["loc::Hello"].owner, "(no namespace)");
        // legacy (version 0, no magic)
        let mut legacy = 1u32.to_le_bytes().to_vec();
        let fstr = |s: &str| { let mut b = ((s.len() + 1) as i32).to_le_bytes().to_vec(); b.extend_from_slice(s.as_bytes()); b.push(0); b };
        legacy.extend(fstr("NS"));
        legacy.extend(1u32.to_le_bytes());
        legacy.extend(fstr("K"));
        legacy.extend(0u32.to_le_bytes());
        legacy.extend(fstr("V"));
        assert_eq!(locres_entries(&legacy).unwrap(), vec![("NS".into(), "K".into(), "V".into())]);
    }

    #[test]
    fn utf16_text_is_read() {
        let mut data = vec![0xFF, 0xFE];
        for u in "[S]\nk=v\n".encode_utf16() {
            data.extend(u.to_le_bytes());
        }
        assert_eq!(ini_parts(&decode(&data).unwrap()).len(), 1);
        assert!(decode(&[0x50, 0x00, 0x41]).is_err());
    }
}
