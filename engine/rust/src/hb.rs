// FFI for static TrueType subsetting. Each owned HB reference is released once.
use anyhow::{Result, ensure};
use std::ffi::{CStr, c_char, c_void};
type Ptr = *mut c_void;

// Public C layout in hb-buffer.h. The two private slots in Info and the
// private slot in Position are 32-bit hb_var_int_t unions.
#[repr(C)]
struct Info {
    codepoint: u32,
    mask: u32,
    cluster: u32,
    private: [u32; 2],
}
#[repr(C)]
struct Position {
    x_advance: i32,
    y_advance: i32,
    x_offset: i32,
    y_offset: i32,
    private: u32,
}
const _: () = assert!(std::mem::size_of::<Info>() == 20 && std::mem::size_of::<Position>() == 20);

#[derive(Debug, PartialEq, Eq)]
pub struct Glyph {
    pub id: u16,
    pub cluster: u32,
    pub position: [i32; 4],
}
#[repr(C)]
struct Variation {
    tag: u32,
    value: f32,
}
unsafe extern "C" {
    fn hb_font_set_variations(font: Ptr, variations: *const Variation, count: u32);
    fn hb_font_create(face: Ptr) -> Ptr;
    fn hb_font_destroy(font: Ptr);
    fn hb_ot_font_set_funcs(font: Ptr);
    fn hb_buffer_create() -> Ptr;
    fn hb_buffer_destroy(buffer: Ptr);
    fn hb_buffer_allocation_successful(buffer: Ptr) -> i32;
    fn hb_buffer_add_utf8(buffer: Ptr, text: *const c_char, len: i32, offset: u32, item_len: i32);
    fn hb_language_from_string(lang: *const c_char, len: i32) -> Ptr;
    fn hb_buffer_set_language(buffer: Ptr, lang: Ptr);
    fn hb_buffer_guess_segment_properties(buffer: Ptr);
    fn hb_buffer_get_script(buffer: Ptr) -> u32;
    fn hb_buffer_set_script(buffer: Ptr, script: u32);
    fn hb_shape(font: Ptr, buffer: Ptr, features: *const c_void, count: u32);
    fn hb_buffer_get_glyph_infos(buffer: Ptr, count: *mut u32) -> *const Info;
    fn hb_buffer_get_glyph_positions(buffer: Ptr, count: *mut u32) -> *const Position;
    fn hb_version_string() -> *const c_char;
    fn hb_blob_create_or_fail(
        data: *const u8,
        len: u32,
        mode: i32,
        user: Ptr,
        destroy: Option<unsafe extern "C" fn(Ptr)>,
    ) -> Ptr;
    fn hb_blob_destroy(blob: Ptr);
    fn hb_blob_get_data(blob: Ptr, len: *mut u32) -> *const u8;
    fn hb_face_create(blob: Ptr, index: u32) -> Ptr;
    fn hb_face_make_immutable(face: Ptr);
    fn hb_face_get_glyph_count(face: Ptr) -> u32;
    fn hb_face_reference_blob(face: Ptr) -> Ptr;
    fn hb_face_destroy(face: Ptr);
    fn hb_subset_input_create_or_fail() -> Ptr;
    fn hb_subset_input_destroy(spec: Ptr);
    fn hb_subset_input_set_flags(spec: Ptr, flags: u32);
    fn hb_subset_input_set(spec: Ptr, kind: u32) -> Ptr;
    fn hb_set_add(set: Ptr, point: u32);
    fn hb_set_add_range(set: Ptr, first: u32, last: u32);
    fn hb_set_del(set: Ptr, point: u32);
    fn hb_set_add_sorted_array(set: Ptr, points: *const u32, count: u32);
    fn hb_set_allocation_successful(set: Ptr) -> i32;
    fn hb_set_clear(set: Ptr);
    fn hb_set_invert(set: Ptr);
    fn hb_subset_or_fail(face: Ptr, spec: Ptr) -> Ptr;
}
struct Blob(Ptr);
struct Spec(Ptr);
struct Buffer(Ptr);
pub struct Shaper(Ptr);
impl Drop for Buffer {
    fn drop(&mut self) {
        unsafe { hb_buffer_destroy(self.0) }
    }
}
impl Drop for Shaper {
    fn drop(&mut self) {
        unsafe { hb_font_destroy(self.0) }
    }
}
pub struct Font(Ptr);
impl Drop for Blob {
    fn drop(&mut self) {
        unsafe { hb_blob_destroy(self.0) }
    }
}
impl Drop for Spec {
    fn drop(&mut self) {
        unsafe { hb_subset_input_destroy(self.0) }
    }
}
impl Drop for Font {
    fn drop(&mut self) {
        unsafe { hb_face_destroy(self.0) }
    }
}
// Only immutable faces backed by HB-owned memory escape this module.
// Each concurrent subset has a private input, output face and blob.
unsafe impl Send for Font {}
unsafe impl Sync for Font {}
pub fn version() -> Result<&'static str> {
    // HarfBuzz returns a static, NUL-terminated string.
    Ok(unsafe { CStr::from_ptr(hb_version_string()) }.to_str()?)
}
impl Font {
    pub fn new(data: &[u8]) -> Result<Self> {
        // HB_MEMORY_MODE_DUPLICATE copies the buffer during this call.
        unsafe {
            let p = hb_blob_create_or_fail(
                data.as_ptr(),
                data.len().try_into()?,
                0,
                std::ptr::null_mut(),
                None,
            );
            ensure!(!p.is_null(), "HarfBuzz source allocation");
            let blob = Blob(p);
            let face = Self(hb_face_create(blob.0, 0));
            ensure!(hb_face_get_glyph_count(face.0) > 0, "empty HarfBuzz face");
            hb_face_make_immutable(face.0);
            Ok(face)
        }
    }
    pub fn shaper(&self) -> Result<Shaper> {
        // hb_font_create holds a reference to the immutable face.
        unsafe {
            let f = Shaper(hb_font_create(self.0));
            ensure!(!f.0.is_null(), "HarfBuzz font allocation");
            hb_ot_font_set_funcs(f.0);
            Ok(f)
        }
    }
    pub fn subset(&self, points: &[u32], web: bool) -> Result<Vec<u8>> {
        ensure!(
            !points.is_empty() && points.windows(2).all(|p| p[0] < p[1]),
            "expected sorted unique codepoints"
        );
        unsafe {
            let p = hb_subset_input_create_or_fail();
            ensure!(!p.is_null(), "HarfBuzz subset input");
            let spec = Spec(p);
            let chars = hb_subset_input_set(spec.0, 1); // HB_SUBSET_SETS_UNICODE
            hb_set_add_sorted_array(chars, points.as_ptr(), points.len().try_into()?);
            ensure!(hb_set_allocation_successful(chars) != 0);
            for &kind in if web { &[4, 5][..] } else { &[4, 5, 6][..] } {
                // name IDs, name languages and layout feature tags
                let set = hb_subset_input_set(spec.0, kind);
                hb_set_clear(set);
                // Preserve every standard name ID and language, including all
                // copyright and licensing fields. HarfBuzz's name-ID closure
                // adds the custom names of retained features. Do not ship the
                // localized UI labels for stylistic sets removed in text mode.
                if web && kind == 4 {
                    hb_set_add_range(set, 0, 255);
                } else {
                    hb_set_invert(set);
                }
                ensure!(hb_set_allocation_successful(set) != 0);
            }
            // Opt-in for sites which use the default shaping features and tabular numbers only.
            // Keep HarfBuzz's script-specific features, kerning, ligatures and mark handling.
            if web {
                let features = hb_subset_input_set(spec.0, 6);
                hb_set_add(features, u32::from_be_bytes(*b"tnum"));
                for tag in [b"frac", b"numr", b"dnom"] {
                    hb_set_del(features, u32::from_be_bytes(*tag));
                }
                ensure!(hb_set_allocation_successful(features) != 0);
            }
            // Keep PostScript glyph names even for text. Removing the post
            // names changes WebKit rasterization on macOS at body sizes.
            // NAME_LEGACY | NOTDEF_OUTLINE | GLYPH_NAMES | NO_PRUNE_UNICODE_RANGES.
            hb_subset_input_set_flags(spec.0, 0x08 | 0x40 | 0x80 | 0x100);
            let result = hb_subset_or_fail(self.0, spec.0);
            ensure!(!result.is_null(), "HarfBuzz subset failed");
            let output = Self(result);
            let blob = Blob(hb_face_reference_blob(output.0));
            let mut len = 0;
            let ptr = hb_blob_get_data(blob.0, &mut len);
            ensure!(
                !ptr.is_null() && len >= 12 && len as usize <= isize::MAX as usize,
                "invalid subset"
            );
            // Copy while the output blob is alive. Renaming requires a mutable SFNT.
            Ok(std::slice::from_raw_parts(ptr, len as usize).to_vec())
        }
    }
}

impl Shaper {
    pub fn weight(&mut self, weight: u16) {
        let axis = Variation {
            tag: u32::from_be_bytes(*b"wght"),
            value: weight as f32,
        };
        // HarfBuzz copies this setting into the individual, owned font.
        unsafe { hb_font_set_variations(self.0, &axis, 1) }
    }
    pub fn shape(&self, text: &str, locale: &str) -> Result<Vec<Glyph>> {
        Ok(self.shape_run(text, locale, 0, false)?.0)
    }
    /// Keep the script resolved for the complete run when shaping a fragment.
    /// A boundary before ':' must not reclassify Korean punctuation as Latin.
    pub fn shape_run(
        &self,
        text: &str,
        locale: &str,
        script: u32,
        tabular: bool,
    ) -> Result<(Vec<Glyph>, u32)> {
        ensure!(!text.is_empty(), "empty shaping sample");
        let len: i32 = text.len().try_into()?;
        // HarfBuzz copies the string. Both returned arrays belong to this
        // buffer and are copied before any mutation or destruction.
        unsafe {
            let b = Buffer(hb_buffer_create());
            ensure!(!b.0.is_null() && hb_buffer_allocation_successful(b.0) != 0);
            hb_buffer_add_utf8(b.0, text.as_ptr().cast(), len, 0, len);
            if !locale.is_empty() {
                let language =
                    hb_language_from_string(locale.as_ptr().cast(), locale.len().try_into()?);
                ensure!(!language.is_null(), "invalid language");
                hb_buffer_set_language(b.0, language);
            }
            if script != 0 {
                hb_buffer_set_script(b.0, script);
            }
            hb_buffer_guess_segment_properties(b.0);
            let script = hb_buffer_get_script(b.0);
            // hb_feature_t is four consecutive uint32 fields (tag, value, start, end).
            let tnum = [u32::from_be_bytes(*b"tnum"), 1, 0, u32::MAX];
            hb_shape(self.0, b.0, tnum.as_ptr().cast(), u32::from(tabular));
            let (mut n, mut m) = (0, 0);
            let info = hb_buffer_get_glyph_infos(b.0, &mut n);
            let pos = hb_buffer_get_glyph_positions(b.0, &mut m);
            ensure!(
                hb_buffer_allocation_successful(b.0) != 0
                    && !info.is_null()
                    && !pos.is_null()
                    && n == m
                    && n > 0
                    && (n as usize) <= isize::MAX as usize / 20,
                "invalid shape result"
            );
            let glyphs = std::slice::from_raw_parts(info, n as usize)
                .iter()
                .zip(std::slice::from_raw_parts(pos, m as usize))
                .map(|(item, p)| {
                    Ok(Glyph {
                        id: item.codepoint.try_into()?,
                        cluster: item.cluster,
                        position: [p.x_advance, p.y_advance, p.x_offset, p.y_offset],
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            Ok((glyphs, script))
        }
    }
}
