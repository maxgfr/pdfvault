//! Redaction in the content itself: what lies under a box is removed from the
//! page (glyphs, the pixels of images, shapes drawn entirely inside it,
//! annotations and form fields over it) and everything else stays as it was,
//! text included. Pages this cannot be sure about are left to the renderer,
//! which turns them into images instead.

use crate::compress;
use crate::error::Result;
use crate::interp::{self, Page};
use crate::scrub::Removal;
use lopdf::{Dictionary, Document, Object, ObjectId};
use std::collections::HashSet;

/// Share of a glyph's box a redaction box must cover for the glyph to go.
/// A glyph mostly outside the box stays visible, so it stays in the text too.
const GLYPH_COVER: f32 = 0.2;

/// What `boxes` (visual space, normalized) take off the page. `None` when the
/// page cannot be read with certainty.
pub fn removal(page: &Page, boxes: &[[f32; 4]]) -> Option<Removal> {
    if !page.reliable() {
        return None;
    }
    let mut r = Removal::default();
    for (i, g) in page.glyphs.iter().enumerate() {
        let a = interp::area(&g.bbox);
        let hit = boxes.iter().any(|b| {
            if a <= 1e-6 {
                let c = g.center();
                c[0] >= b[0] && c[0] <= b[2] && c[1] >= b[1] && c[1] <= b[3]
            } else {
                interp::area(&interp::intersect(&g.bbox, b)) >= a * GLYPH_COVER
            }
        });
        if hit {
            r.glyphs.insert(i);
        }
    }
    for (i, im) in page.images.iter().enumerate() {
        let under: Vec<[f32; 4]> = boxes
            .iter()
            .filter(|b| interp::area(&interp::intersect(&im.bbox, b)) > 0.0)
            .copied()
            .collect();
        if under.is_empty() {
            continue;
        }
        if under.iter().any(|b| interp::contains(b, &im.bbox)) {
            r.images.insert(i);
        } else {
            r.blackout.insert(i, under);
        }
    }
    for (i, p) in page.paths.iter().enumerate() {
        if !p.clip && boxes.iter().any(|b| interp::contains(b, &p.bbox)) {
            r.paths.insert(i);
        }
    }
    for (i, f) in page.forms.iter().enumerate() {
        if f.child.is_some() && boxes.iter().any(|b| interp::contains(b, &f.bbox)) {
            r.forms.insert(i);
        }
    }
    Some(r)
}

/// Remove the annotations (links, comments, form fields) that overlap a box.
/// Returns how many went.
pub fn remove_annotations(
    doc: &mut Document,
    page: ObjectId,
    to_visual: &interp::Matrix,
    boxes: &[[f32; 4]],
) -> Result<usize> {
    let annots: Vec<Object> = match doc.get_dictionary(page)?.get(b"Annots") {
        Ok(Object::Array(a)) => a.clone(),
        Ok(Object::Reference(id)) => doc.get_object(*id)?.as_array()?.clone(),
        _ => return Ok(0),
    };
    let mut gone: HashSet<ObjectId> = HashSet::new();
    let mut kept = vec![];
    for a in annots {
        let id = a.as_reference().ok();
        let dict = match &a {
            Object::Reference(r) => doc.get_dictionary(*r).ok(),
            Object::Dictionary(d) => Some(d),
            _ => None,
        };
        let rect = dict
            .and_then(|d| d.get(b"Rect").ok())
            .and_then(|r| r.as_array().ok())
            .map(|v| v.iter().filter_map(crate::pdf::num).collect::<Vec<f32>>())
            .filter(|v| v.len() == 4);
        let hit = rect.is_some_and(|v| {
            let b = interp::map_box(
                to_visual,
                [
                    v[0].min(v[2]),
                    v[1].min(v[3]),
                    v[0].max(v[2]),
                    v[1].max(v[3]),
                ],
            );
            boxes
                .iter()
                .any(|x| interp::area(&interp::intersect(&b, x)) > 0.0)
        });
        if hit {
            if let Some(id) = id {
                gone.insert(id);
                if let Some(Ok(Object::Reference(popup))) = dict.map(|d| d.get(b"Popup")) {
                    gone.insert(*popup);
                }
            }
        } else {
            kept.push(a);
        }
    }
    let kept: Vec<Object> = kept
        .into_iter()
        .filter(|a| a.as_reference().map(|r| !gone.contains(&r)).unwrap_or(true))
        .collect();
    let n = gone.len();
    if n > 0 {
        doc.get_dictionary_mut(page)?.set("Annots", kept);
        compress::prune_fields(doc, &gone);
    }
    Ok(n)
}

/// Whether a structure element's kids name one of `pages` themselves.
fn names_page(kids: &Object, pages: &HashSet<ObjectId>) -> bool {
    match kids {
        Object::Array(a) => a.iter().any(|k| names_page(k, pages)),
        Object::Dictionary(d) => {
            d.get(b"Pg")
                .and_then(Object::as_reference)
                .is_ok_and(|id| pages.contains(&id))
                || d.get(b"K").is_ok_and(|k| names_page(k, pages))
        }
        _ => false,
    }
}

/// Drop the replacement text and title of an element, and of the elements
/// written inside its kids rather than as objects of their own.
fn strip_element(d: &mut Dictionary) {
    for key in [b"ActualText".as_slice(), b"Alt", b"E", b"T"] {
        d.remove(key);
    }
    if let Ok(kids) = d.get_mut(b"K") {
        strip_kids(kids);
    }
}

fn strip_kids(kids: &mut Object) {
    match kids {
        Object::Array(a) => a.iter_mut().for_each(strip_kids),
        Object::Dictionary(d) if d.has(b"S") => strip_element(d),
        _ => {}
    }
}

/// Tagged PDFs repeat text in their structure tree, for screen readers: drop
/// the replacement text (ActualText, Alt, E) and the title of the elements of
/// redacted `pages` and of the ones around them, which would still say what
/// the boxes took out. An element that names no page may hold one of them, so
/// it loses them too.
pub fn clear_structure_text(doc: &mut Document, pages: &HashSet<ObjectId>) {
    if pages.is_empty() {
        return;
    }
    let mut todo = vec![];
    for (id, obj) in &doc.objects {
        let Object::Dictionary(d) = obj else {
            continue;
        };
        // A structure element: /Type is optional, /S and a parent are not.
        let element = d.get(b"S").and_then(Object::as_name).is_ok()
            && d.get(b"P").and_then(Object::as_reference).is_ok();
        let elsewhere = d
            .get(b"Pg")
            .and_then(Object::as_reference)
            .is_ok_and(|page| !pages.contains(&page));
        if element && (!elsewhere || d.get(b"K").is_ok_and(|k| names_page(k, pages))) {
            todo.push(*id);
        }
    }
    // Kids can also be a list of its own: its elements name a parent, not the list.
    for obj in doc.objects.values_mut() {
        if let Object::Array(a) = obj
            && a.iter().any(|k| names_page(k, pages))
        {
            a.iter_mut().for_each(strip_kids);
        }
    }
    let mut seen = HashSet::new();
    while let Some(id) = todo.pop() {
        if !seen.insert(id) {
            continue;
        }
        let Some(Object::Dictionary(d)) = doc.objects.get_mut(&id) else {
            continue;
        };
        if !d.has(b"S") {
            continue;
        }
        strip_element(d);
        if let Ok(parent) = d.get(b"P").and_then(Object::as_reference) {
            todo.push(parent);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures;
    use crate::pdf;
    use crate::scrub;
    use crate::testutil::qpdf_check;

    #[test]
    fn takes_out_the_covered_words_only() {
        let mut doc = pdf::load(&fixtures::text_pdf(1), None).unwrap();
        let id = pdf::page_ids(&doc)[0];
        let page = interp::interpret(&doc, id);
        // A box over "quick brown" on the second line.
        let line: Vec<_> = page
            .glyphs
            .iter()
            .filter(|g| (g.origin[1] - 702.0).abs() < 0.5)
            .collect();
        let text: String = line.iter().filter_map(|g| g.text.clone()).collect();
        let at = text.find("quick").unwrap();
        let b = [
            line[at].bbox[0],
            line[at].bbox[1],
            line[at + 10].bbox[2],
            line[at].bbox[3],
        ];
        let r = removal(&page, &[b]).unwrap();
        assert_eq!(r.glyphs.len(), 11);
        scrub::apply(&mut doc, id, &page, &r).unwrap();
        let out = pdf::save(&mut doc).unwrap();
        qpdf_check(&out);
        let text = pdf::load(&out, None).unwrap().extract_text(&[1]).unwrap();
        assert!(!text.contains("quick") && !text.contains("brown"), "{text}");
        assert!(
            text.contains("fox jumps") && text.contains("Second line"),
            "{text}"
        );
    }

    #[test]
    fn the_structure_tree_forgets_redacted_pages_only() {
        use lopdf::dictionary;
        let mut doc = pdf::load(&fixtures::text_pdf(2), None).unwrap();
        let ids = pdf::page_ids(&doc);
        let root = doc.new_object_id();
        let element = |doc: &mut Document, parent: ObjectId, page: Option<ObjectId>| {
            let mut d = dictionary! {
                "S" => "P",
                "P" => parent,
                "ActualText" => Object::string_literal("secret"),
                "Alt" => Object::string_literal("secret"),
            };
            if let Some(p) = page {
                d.set("Pg", p);
            }
            doc.add_object(d)
        };
        let around = element(&mut doc, root, Some(ids[1]));
        let first = element(&mut doc, around, Some(ids[0]));
        let second = element(&mut doc, root, Some(ids[1]));
        let loose = element(&mut doc, root, None);
        let inner = |page: ObjectId| {
            dictionary! {
                "S" => "Span",
                "P" => root,
                "Pg" => page,
                "ActualText" => Object::string_literal("secret"),
            }
        };
        let holder = element(&mut doc, root, Some(ids[1]));
        let nested = inner(ids[0]);
        doc.get_dictionary_mut(holder).unwrap().set("K", nested);
        let list = doc.add_object(vec![Object::Dictionary(inner(ids[0]))]);
        clear_structure_text(&mut doc, &HashSet::from([ids[0]]));
        let said = |id| doc.get_dictionary(id).unwrap().has(b"ActualText");
        assert!(!said(first) && !said(around) && !said(loose));
        for id in [holder, list] {
            let text = format!("{:?}", doc.get_object(id).unwrap());
            assert!(!text.contains("ActualText"), "{text}");
        }
        assert!(
            said(second),
            "the other page keeps its text for screen readers"
        );
    }

    #[test]
    fn removes_fields_under_the_box() {
        let mut doc = pdf::load(&fixtures::form_pdf(), None).unwrap();
        let id = pdf::page_ids(&doc)[0];
        let page = interp::interpret(&doc, id);
        let n = remove_annotations(
            &mut doc,
            id,
            &page.to_visual,
            &[[100.0, 670.0, 400.0, 710.0]],
        )
        .unwrap();
        assert_eq!(n, 1);
        let out = pdf::save(&mut doc).unwrap();
        let fields = crate::forms::list_fields(&out, None).unwrap();
        assert_eq!(fields.len(), 1, "only the checkbox is left");
    }
}
