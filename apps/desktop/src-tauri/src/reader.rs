use memmap2::Mmap;
use std::fs::File;
use std::path::Path;

pub trait ReadAt {
    fn len(&self) -> u64;
    fn slice_at(&self, offset: u64, n: usize) -> Result<&[u8], String>;
}

impl ReadAt for &[u8] {
    fn len(&self) -> u64 { <[u8]>::len(self) as u64 }
    fn slice_at(&self, offset: u64, n: usize) -> Result<&[u8], String> {
        let start = usize::try_from(offset).map_err(|_| "offset does not fit this process".to_string())?;
        let end = start.checked_add(n).ok_or("length overflow")?;
        self.get(start..end).ok_or_else(|| format!("read {offset}+{n} is outside {}", <[u8]>::len(self)))
    }
}

impl ReadAt for Mmap {
    fn len(&self) -> u64 { <[u8]>::len(self) as u64 }
    fn slice_at(&self, offset: u64, n: usize) -> Result<&[u8], String> {
        let start = usize::try_from(offset).map_err(|_| "offset does not fit this process".to_string())?;
        let end = start.checked_add(n).ok_or("length overflow")?;
        self.get(start..end).ok_or_else(|| format!("read {offset}+{n} is outside {}", <[u8]>::len(self)))
    }
}

pub struct MapFile {
    mmap: Mmap,
    len: u64,
}

impl MapFile {
    pub fn open(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| e.to_string())?;
        let len = file.metadata().map_err(|e| e.to_string())?.len();
        // Safety: the map is read-only. Callers only copy small windows out of it.
        let mmap = unsafe { Mmap::map(&file).map_err(|e| e.to_string())? };
        Ok(Self { mmap, len })
    }

    pub fn len(&self) -> u64 { self.len }
}

impl ReadAt for MapFile {
    fn len(&self) -> u64 { self.len }
    fn slice_at(&self, offset: u64, n: usize) -> Result<&[u8], String> {
        if offset.saturating_add(n as u64) > self.len {
            return Err(format!("read {offset}+{n} is outside {}", self.len));
        }
        self.mmap.slice_at(offset, n)
    }
}

pub fn be_u16(d: &[u8]) -> u16 { u16::from_be_bytes([d[0], d[1]]) }
pub fn be_u32(d: &[u8]) -> u32 { u32::from_be_bytes([d[0], d[1], d[2], d[3]]) }
pub fn be_u64(d: &[u8]) -> u64 { u64::from_be_bytes(d[..8].try_into().unwrap()) }
pub fn le_u16(d: &[u8]) -> u16 { u16::from_le_bytes([d[0], d[1]]) }
pub fn le_u32(d: &[u8]) -> u32 { u32::from_le_bytes([d[0], d[1], d[2], d[3]]) }
pub fn le_u64(d: &[u8]) -> u64 { u64::from_le_bytes(d[..8].try_into().unwrap()) }

pub fn fourcc(d: &[u8]) -> String {
    d.iter().take(4).map(|b| if (32..127).contains(b) { *b as char } else { '.' }).collect()
}
