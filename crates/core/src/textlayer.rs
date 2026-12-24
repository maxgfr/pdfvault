//! Invisible text over scanned pages, from OCR results, so the PDF becomes
//! searchable and selectable while looking exactly the same.

use crate::error::{Error, Result};
use crate::pdf::{self, n};
use crate::stamp;
use lopdf::{Dictionary, Document, Object, ObjectId, Stream, dictionary};
use serde::Deserialize;
use std::collections::BTreeMap;

/// One recognized word, in pixels of the rendered page image (origin top-left).
#[derive(Debug, Clone, Deserialize)]
pub struct OcrWord {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrPage {
    /// 0-based page index.
    pub page: usize,
    /// Size of the image the OCR ran on.
    pub width: f32,
    pub height: f32,
    pub words: Vec<OcrWord>,
}

/// Helvetica's codes that are all 556 wide: any text written with them is spaced evenly.
const EVEN_CODES: &[u8] =
    b"0123456789abdeghnopquL?_$#\xA3\xA7\xE0\xE1\xE2\xE3\xE4\xE5\xE8\xE9\xEA\xEB\xF1\xF2\xF3\xF4\xF5\xF6\xF9\xFA\xFB\xFC";

/// Words WinAnsi cannot write (Japanese, Polish…), in Helvetica fonts whose
/// ToUnicode maps name the characters recognized: the text is never painted,
/// only searched and copied, so its glyphs do not matter.
#[derive(Default)]
struct UnicodeFonts {
    chars: BTreeMap<char, usize>,
    ids: Vec<ObjectId>,
}

impl UnicodeFonts {
    /// The font (an index in `ids`) and the code that stand for `c`.
    fn code(&mut self, doc: &mut Document, c: char) -> (usize, u8) {
        let next = self.chars.len();
        let at = *self.chars.entry(c).or_insert(next);
        let font = at / EVEN_CODES.len();
        if font == self.ids.len() {
            self.ids.push(doc.new_object_id());
        }
        (font, EVEN_CODES[at % EVEN_CODES.len()])
    }

    fn write(&self, doc: &mut Document) {
        for (font, id) in self.ids.iter().enumerate() {
            let mut pairs: Vec<(u8, char)> = self
                .chars
                .iter()
                .filter(|(_, at)| **at / EVEN_CODES.len() == font)
                .map(|(c, at)| (EVEN_CODES[at % EVEN_CODES.len()], *c))
                .collect();
            pairs.sort_unstable();
            let mut map = Stream::new(Dictionary::new(), to_unicode(&pairs));
            let _ = map.compress();
            let map = doc.add_object(map);
            doc.objects.insert(
                *id,
                dictionary! {
                    "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica",
                    "Encoding" => "WinAnsiEncoding", "ToUnicode" => map,
                }
                .into(),
            );
        }
    }
}

fn to_unicode(pairs: &[(u8, char)]) -> Vec<u8> {
    let mut out = String::from(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n\
         /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
         /CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
         1 begincodespacerange\n<00> <FF>\nendcodespacerange\n",
    );
    out += &format!("{} beginbfchar\n", pairs.len());
    for (code, c) in pairs {
        let hex: String = c
            .encode_utf16(&mut [0; 2])
            .iter()
            .map(|u| format!("{u:04X}"))
            .collect();
        out += &format!("<{code:02X}> <{hex}>\n");
    }
    out += "endbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n";
    out.into_bytes()
}

pub fn add_text_layer(input: &[u8], password: Option<&str>, pages: &[OcrPage]) -> Result<Vec<u8>> {
    let mut doc = pdf::load(input, password)?;
    let ids = pdf::page_ids(&doc);
    let mut unicode = UnicodeFonts::default();
    for p in pages {
        let id = *ids
            .get(p.page)
            .ok_or_else(|| Error::option(format!("page {} does not exist", p.page + 1)))?;
        if p.words.is_empty() || p.width <= 0.0 || p.height <= 0.0 {
            continue;
        }
        let font = pdf::add_resource(
            &mut doc,
            id,
            b"Font",
            "PVOcr",
            dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica", "Encoding" => "WinAnsiEncoding" }
                .into(),
        )?;
        let font = String::from_utf8_lossy(&font).into_owned();
        let (frame, vw, vh) = stamp::visual_frame(&doc, id);
        let (sx, sy) = (vw / p.width, vh / p.height);
        let mut ops: Vec<u8> = Vec::new();
        ops.extend(
            format!(
                "q {} {} {} {} {} {} cm BT 3 Tr\n",
                n(frame[0]),
                n(frame[1]),
                n(frame[2]),
                n(frame[3]),
                n(frame[4]),
                n(frame[5])
            )
            .into_bytes(),
        );
        for w in &p.words {
            let word = w.text.trim();
            let text = stamp::win_ansi(word);
            // The pieces to show: a font, and its codes.
            let mut runs: Vec<(Option<usize>, Vec<u8>)> = Vec::new();
            if word.chars().zip(&text).all(|(c, b)| *b != b'?' || c == '?') {
                runs.push((None, text.clone()));
            } else {
                for c in word.chars() {
                    let (font, code) = unicode.code(&mut doc, c);
                    match runs.last_mut() {
                        Some((f, codes)) if *f == Some(font) => codes.push(code),
                        _ => runs.push((Some(font), vec![code])),
                    }
                }
            }
            if text.is_empty() || w.w <= 0.0 || w.h <= 0.0 {
                continue;
            }
            let (wpt, hpt) = (w.w * sx, w.h * sy);
            let size = (hpt * 0.85).max(1.0);
            let x = w.x * sx;
            let baseline = vh - (w.y + w.h) * sy + hpt * 0.18;
            let natural = runs
                .iter()
                .map(|(_, codes)| stamp::text_width(codes, size, false))
                .sum::<f32>()
                .max(0.01);
            let scale = (100.0 * wpt / natural).clamp(1.0, 1000.0);
            ops.extend(
                format!("{} Tz 1 0 0 1 {} {} Tm ", n(scale), n(x), n(baseline)).into_bytes(),
            );
            for (which, codes) in &runs {
                let name = match which {
                    None => font.clone(),
                    Some(i) => {
                        let value = unicode.ids[*i].into();
                        let name = pdf::add_resource(&mut doc, id, b"Font", "PVOcr", value)?;
                        String::from_utf8_lossy(&name).into_owned()
                    }
                };
                ops.extend(format!("/{name} {} Tf ", n(size)).into_bytes());
                ops.extend(pdf::pdf_string(codes));
                ops.extend(b" Tj\n");
            }
        }
        ops.extend(b"ET Q\n");
        pdf::append_content(&mut doc, id, ops)?;
    }
    unicode.write(&mut doc);
    pdf::save(&mut doc)
}

/// Whether a page already draws text (then OCR is usually unnecessary).
pub fn page_has_text(doc: &lopdf::Document, page: lopdf::ObjectId) -> bool {
    let content = doc.get_page_content(page);
    let Ok(c) = lopdf::content::Content::decode(&content) else {
        return false;
    };
    c.operations.iter().any(|op| {
        matches!(op.operator.as_str(), "Tj" | "TJ" | "'" | "\"")
            && op.operands.iter().any(|o| match o {
                Object::String(s, _) => !s.is_empty(),
                Object::Array(a) => !a.is_empty(),
                _ => false,
            })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures;

    #[test]
    fn layer_is_searchable() {
        let input = fixtures::lineart_pdf();
        let page = OcrPage {
            page: 0,
            width: 1000.0,
            height: 1000.0,
            words: vec![
                OcrWord {
                    text: "Invoice".into(),
                    x: 100.0,
                    y: 100.0,
                    w: 200.0,
                    h: 40.0,
                },
                OcrWord {
                    text: "total".into(),
                    x: 320.0,
                    y: 100.0,
                    w: 120.0,
                    h: 40.0,
                },
            ],
        };
        let out = add_text_layer(&input, None, &[page]).unwrap();
        let doc = pdf::load(&out, None).unwrap();
        let text = doc.extract_text(&[1]).unwrap();
        assert!(text.contains("Invoice") && text.contains("total"), "{text}");
        assert!(page_has_text(&doc, pdf::page_ids(&doc)[0]));
        let scan = pdf::load(&input, None).unwrap();
        assert!(!page_has_text(&scan, pdf::page_ids(&scan)[0]));
        crate::testutil::qpdf_check(&out);
    }

    #[test]
    fn words_outside_win_ansi_keep_their_characters() {
        let word = |text: &str, y: f32| OcrWord {
            text: text.into(),
            x: 100.0,
            y,
            w: 200.0,
            h: 40.0,
        };
        // More different characters than one font has codes for.
        let many: String = (0..150)
            .filter_map(|i| char::from_u32(0x4E00 + i))
            .collect();
        let page = OcrPage {
            page: 0,
            width: 1000.0,
            height: 1000.0,
            words: vec![
                word("東京", 100.0),
                word("Łódź", 200.0),
                word("why?", 300.0),
                word(&many, 400.0),
            ],
        };
        let out = add_text_layer(&fixtures::lineart_pdf(), None, &[page]).unwrap();
        let doc = pdf::load(&out, None).unwrap();
        let text = doc.extract_text(&[1]).unwrap();
        for expected in ["東京", "Łódź", "why?"] {
            assert!(text.contains(expected), "{expected}: {text}");
        }
        for c in many.chars() {
            assert!(text.contains(c), "{c}: {text}");
        }
        crate::testutil::qpdf_check(&out);
    }
}
