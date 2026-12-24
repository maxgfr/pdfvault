//! Redaction in the content itself: what lies under a box is removed from the
//! page (glyphs, the pixels of images, shapes drawn entirely inside it,
//! annotations and form fields over it) and everything else stays as it was,
//! text included. Pages this cannot be sure about are left to the renderer,
//! which turns them into images instead.

use crate::compress;
use crate::content::{self, Op};
use crate::error::Result;
use crate::forms;
use crate::interp::{self, Glyph, Page};
use crate::pdf;
use crate::scrub::Removal;
use lopdf::{Dictionary, Document, Object, ObjectId, Stream};
use std::collections::HashSet;

/// Share of a glyph's box a redaction box must cover for the glyph to go.
/// A glyph mostly outside the box stays visible, so it stays in the text too.
const GLYPH_COVER: f32 = 0.2;

/// Whether one of `boxes` takes this glyph.
pub(crate) fn covered(g: &Glyph, boxes: &[[f32; 4]]) -> bool {
    let a = interp::area(&g.bbox);
    boxes.iter().any(|b| {
        if a <= 1e-6 {
            let c = g.center();
            c[0] >= b[0] && c[0] <= b[2] && c[1] >= b[1] && c[1] <= b[3]
        } else {
            interp::area(&interp::intersect(&g.bbox, b)) >= a * GLYPH_COVER
        }
    })
}

/// What `boxes` (visual space, normalized) take off the page. `None` when the
/// page cannot be read with certainty.
pub fn removal(page: &Page, boxes: &[[f32; 4]]) -> Option<Removal> {
    if !page.reliable() {
        return None;
    }
    let mut r = Removal::default();
    for (i, g) in page.glyphs.iter().enumerate() {
        if covered(g, boxes) {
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

/// Whether `b`, which may have no width or no height, is under one of `boxes`.
fn under(b: &[f32; 4], boxes: &[[f32; 4]]) -> bool {
    boxes.iter().any(|x| {
        if interp::area(b) > 0.0 {
            interp::area(&interp::intersect(b, x)) > 0.0
        } else {
            b[0] <= x[2] && b[2] >= x[0] && b[1] <= x[3] && b[3] >= x[1]
        }
    })
}

/// The page's annotations as its /Annots lists them.
fn annotations(doc: &Document, page: ObjectId) -> Vec<Object> {
    doc.get_dictionary(page)
        .and_then(|d| d.get(b"Annots"))
        .and_then(|a| pdf::resolve(doc, a).as_array())
        .cloned()
        .unwrap_or_default()
}

/// Whether an annotation is under one of `boxes`.
fn annotation_under(
    doc: &Document,
    annot: &Object,
    to_visual: &interp::Matrix,
    boxes: &[[f32; 4]],
) -> bool {
    pdf::resolve(doc, annot)
        .as_dict()
        .ok()
        .and_then(|d| d.get(b"Rect").ok())
        .and_then(|r| pdf::rect(doc, r))
        .is_some_and(|r| under(&interp::map_box(to_visual, r), boxes))
}

/// The text the annotations under `boxes` show on the page: the values of
/// form fields and what text boxes say.
pub(crate) fn texts_under(
    doc: &Document,
    page: ObjectId,
    to_visual: &interp::Matrix,
    boxes: &[[f32; 4]],
) -> Vec<String> {
    let mut out = vec![];
    for a in annotations(doc, page) {
        let Ok(d) = pdf::resolve(doc, &a).as_dict() else {
            continue;
        };
        let value = match d.get(b"Subtype").and_then(Object::as_name) {
            Ok(b"Widget") => match a.as_reference() {
                Ok(id) => pdf::inherited(doc, id, b"V"),
                Err(_) => d.get(b"V").cloned().ok(),
            },
            Ok(b"FreeText") => d.get(b"Contents").cloned().ok(),
            _ => None,
        };
        if let Some(value) = value
            && annotation_under(doc, &a, to_visual, boxes)
        {
            out.extend(forms::texts(doc, &value));
        }
    }
    out
}

/// Remove the annotations (links, comments, form fields) that overlap a box,
/// except the ones in `keep`. Returns how many went.
pub fn remove_annotations(
    doc: &mut Document,
    page: ObjectId,
    to_visual: &interp::Matrix,
    boxes: &[[f32; 4]],
    keep: &HashSet<ObjectId>,
) -> Result<usize> {
    let mut gone: HashSet<ObjectId> = HashSet::new();
    let mut kept = vec![];
    let annots = annotations(doc, page);
    let count = annots.len();
    for a in annots {
        let id = a.as_reference().ok();
        let hit =
            !id.is_some_and(|id| keep.contains(&id)) && annotation_under(doc, &a, to_visual, boxes);
        if hit {
            gone.extend(id);
        } else {
            kept.push(a);
        }
    }
    let n = count - kept.len();
    if n > 0 {
        doc.get_dictionary_mut(page)?.set("Annots", kept);
        forget_annotations(doc, gone);
    }
    Ok(n)
}

/// Remove every annotation of a page.
pub fn remove_all_annotations(doc: &mut Document, page: ObjectId) -> Result<()> {
    let gone = annotations(doc, page)
        .iter()
        .filter_map(|a| a.as_reference().ok())
        .collect();
    doc.get_dictionary_mut(page)?.remove(b"Annots");
    forget_annotations(doc, gone);
    Ok(())
}

/// Take annotations out of the file with what only exists through them:
/// their popups, the replies to them, and the form fields left without a
/// widget, whose value is what the widget showed.
pub(crate) fn forget_annotations(doc: &mut Document, mut gone: HashSet<ObjectId>) {
    if gone.is_empty() {
        return;
    }
    let mut fields = false;
    loop {
        let mut more: Vec<ObjectId> = vec![];
        for (id, obj) in &doc.objects {
            let Object::Dictionary(d) = obj else {
                continue;
            };
            let names = |key: &[u8]| d.get(key).and_then(Object::as_reference).ok();
            let is = |kind: &[u8]| {
                d.get(b"Subtype")
                    .and_then(Object::as_name)
                    .is_ok_and(|n| n == kind)
            };
            if gone.contains(id) {
                more.extend(names(b"Popup").filter(|p| !gone.contains(p)));
                fields |= d.has(b"FT") || is(b"Widget");
                continue;
            }
            let of = |key: &[u8]| names(key).is_some_and(|to| gone.contains(&to));
            let empty = d
                .get(b"Kids")
                .and_then(|k| pdf::resolve(doc, k).as_array())
                .is_ok_and(|k| {
                    !k.is_empty()
                        && k.iter()
                            .all(|k| k.as_reference().is_ok_and(|id| gone.contains(&id)))
                });
            if of(b"IRT") || (is(b"Popup") && of(b"Parent")) || empty {
                more.push(*id);
            }
        }
        if more.is_empty() {
            break;
        }
        gone.extend(more);
    }
    if fields {
        compress::prune_fields(doc, &gone);
        forget_xfa(doc);
    }
    pdf::forget(doc, &gone);
}

/// Drop the form's XML, which says the values of its fields again.
pub(crate) fn forget_xfa(doc: &mut Document) {
    let form = doc
        .catalog()
        .and_then(|c| c.get(b"AcroForm"))
        .and_then(Object::as_reference);
    let form = match form {
        Ok(id) => doc.get_dictionary_mut(id).ok(),
        Err(_) => doc
            .catalog_mut()
            .and_then(|c| c.get_mut(b"AcroForm"))
            .and_then(Object::as_dict_mut)
            .ok(),
    };
    if let Some(form) = form {
        form.remove(b"XFA");
    }
}

/// Replacement text named by the page's resources rather than written in its
/// content: [`scrub::apply`] stops using it, this clears it where it is kept.
/// `marks` are indices into [`Page::marked`].
pub fn forget_marked_text(doc: &mut Document, page: &Page, marks: impl IntoIterator<Item = usize>) {
    const TEXT: [&[u8]; 3] = [b"ActualText", b"Alt", b"E"];
    fn strip(o: &mut Object, name: &[u8], props: &Dictionary) {
        let d = match o {
            Object::Array(a) => return a.iter_mut().for_each(|o| strip(o, name, props)),
            Object::Dictionary(d) => d,
            Object::Stream(s) => &mut s.dict,
            _ => return,
        };
        for (key, value) in d.iter_mut() {
            match value {
                Object::Dictionary(v) if key == name && v == props => {
                    for k in TEXT {
                        v.remove(k);
                    }
                }
                other => strip(other, name, props),
            }
        }
    }
    for m in marks {
        let m = &page.marked[m];
        if m.inline {
            continue;
        }
        let stream = &page.streams[m.stream];
        let Some(name) = stream.ops[m.op].name_arg(1) else {
            continue;
        };
        let props = stream
            .resources
            .get(b"Properties")
            .and_then(|p| pdf::resolve(doc, p).as_dict())
            .and_then(|p| p.get(name))
            .cloned();
        match props {
            Ok(Object::Reference(id)) => {
                if let Ok(d) = doc.get_dictionary_mut(id) {
                    for k in TEXT {
                        d.remove(k);
                    }
                }
            }
            Ok(Object::Dictionary(d)) => {
                for o in doc.objects.values_mut() {
                    strip(o, name, &d);
                }
            }
            _ => {}
        }
    }
}

/// The images and drawings (form XObjects) a page draws.
pub fn drawn_by(page: &Page) -> HashSet<ObjectId> {
    page.images
        .iter()
        .filter_map(|i| i.id)
        .chain(page.forms.iter().map(|f| f.id))
        .collect()
}

/// Every name the operations give, whatever it is for.
fn names_in(ops: &[Op], out: &mut HashSet<Vec<u8>>) {
    fn add(o: &Object, out: &mut HashSet<Vec<u8>>) {
        match o {
            Object::Name(n) => {
                out.insert(n.clone());
            }
            Object::Array(a) => a.iter().for_each(|o| add(o, out)),
            Object::Dictionary(d) => d.iter().for_each(|(_, o)| add(o, out)),
            _ => {}
        }
    }
    ops.iter()
        .flat_map(|op| &op.args)
        .for_each(|arg| add(arg, out));
}

/// The names of what the operations draw: images and form XObjects. A font or
/// a colour space of the same name draws none of them.
fn drawn_names(ops: &[Op]) -> impl Iterator<Item = Vec<u8>> + '_ {
    ops.iter()
        .filter(|op| op.name == b"Do")
        .filter_map(|op| op.name_arg(0))
        .map(<[u8]>::to_vec)
}

fn stream_ops(s: &Stream) -> Option<Vec<Op>> {
    let data = s
        .decompressed_content()
        .unwrap_or_else(|_| s.content.clone());
    content::parse(&data).ok()
}

/// What a page keeps besides its content: its thumbnail, the private data of
/// the program that made it, its metadata, and the resources its content no
/// longer names, which still hold what was taken out of it.
pub fn clean_page(doc: &mut Document, page: ObjectId) -> Result<()> {
    for key in [&b"Thumb"[..], b"PieceInfo", b"Metadata"] {
        doc.get_dictionary_mut(page)?.remove(key);
    }
    let after = interp::interpret(doc, page);
    if after.streams.iter().any(|s| s.broken) || after.forms.iter().any(|f| f.child.is_none()) {
        return Ok(());
    }
    let mut used = HashSet::new();
    let mut drawn = HashSet::new();
    for s in &after.streams {
        // A form without resources of its own uses the page's.
        let own = s
            .xobject
            .and_then(|id| doc.get_object(id).and_then(Object::as_stream).ok())
            .is_some_and(|x| x.dict.has(b"Resources"));
        if !own {
            names_in(&s.ops, &mut used);
            drawn.extend(drawn_names(&s.ops));
        }
    }
    pdf::own_resources(doc, page)?;
    let mut res = doc
        .get_dictionary(page)?
        .get(b"Resources")?
        .as_dict()?
        .clone();
    // So do glyphs drawn by a Type 3 font without resources.
    let fonts = res.get(b"Font").and_then(Object::as_dict);
    for (_, font) in fonts.into_iter().flat_map(Dictionary::iter) {
        let Ok(font) = pdf::resolve(doc, font).as_dict() else {
            continue;
        };
        if font.has(b"Resources") {
            continue;
        }
        let glyphs = font
            .get(b"CharProcs")
            .and_then(|c| pdf::resolve(doc, c).as_dict());
        for (_, g) in glyphs.into_iter().flat_map(Dictionary::iter) {
            if let Ok(s) = pdf::resolve(doc, g).as_stream() {
                let ops = stream_ops(s).unwrap_or_default();
                names_in(&ops, &mut used);
                drawn.extend(drawn_names(&ops));
            }
        }
    }
    for key in [
        &b"XObject"[..],
        b"Properties",
        b"Pattern",
        b"Shading",
        b"Font",
    ] {
        let Ok(all) = res.get(key).and_then(|c| pdf::resolve(doc, c).as_dict()) else {
            continue;
        };
        let used = if key == b"XObject" { &drawn } else { &used };
        let mut left = Dictionary::new();
        for (name, value) in all.iter().filter(|(name, _)| used.contains(*name)) {
            left.set(name.clone(), value.clone());
        }
        res.set(key, left);
    }
    doc.get_dictionary_mut(page)?.set("Resources", res);
    Ok(())
}

/// The images and drawings the document still shows.
struct Shown<'a> {
    doc: &'a Document,
    /// The ones in question: pages that hold none of them are not read.
    wanted: &'a HashSet<ObjectId>,
    ids: HashSet<ObjectId>,
    /// Forms already read, with whose resources they were (their own, or
    /// those of the page or form that draws them).
    read: HashSet<(ObjectId, ObjectId)>,
}

impl Shown<'_> {
    /// What `ops` draw with the resources `res` of `owner`. Content that could
    /// not be read (`None`) may draw anything.
    fn content(&mut self, ops: Option<Vec<Op>>, res: &Dictionary, owner: ObjectId, depth: usize) {
        let doc = self.doc;
        let Ok(xobjects) = res
            .get(b"XObject")
            .and_then(|x| pdf::resolve(doc, x).as_dict())
        else {
            return;
        };
        let names = ops.map(|ops| drawn_names(&ops).collect::<HashSet<_>>());
        for (name, x) in xobjects.iter() {
            if let Ok(id) = x.as_reference()
                && names.as_ref().is_none_or(|n| n.contains(name))
            {
                self.object(id, res, owner, depth);
            }
        }
    }

    fn object(&mut self, id: ObjectId, parent: &Dictionary, owner: ObjectId, depth: usize) {
        self.ids.insert(id);
        let doc = self.doc;
        let Ok(s) = doc.get_object(id).and_then(Object::as_stream) else {
            return;
        };
        let image = s
            .dict
            .get(b"Subtype")
            .and_then(Object::as_name)
            .is_ok_and(|n| n == b"Image");
        let own = s
            .dict
            .get(b"Resources")
            .and_then(|r| pdf::resolve(doc, r).as_dict());
        let (res, owner) = own.map_or((parent, owner), |r| (r, id));
        if !image && depth <= 32 && self.read.insert((id, owner)) {
            self.content(stream_ops(s), res, owner, depth + 1);
        }
    }

    /// Whether these resources can lead to one of the wanted objects.
    fn may_show(&self, res: &Dictionary) -> bool {
        res.get(b"XObject")
            .and_then(|x| pdf::resolve(self.doc, x).as_dict())
            .is_ok_and(|x| {
                x.iter().any(|(_, x)| {
                    x.as_reference().is_ok_and(|id| self.wanted.contains(&id))
                        || pdf::resolve(self.doc, x)
                            .as_stream()
                            .is_ok_and(|s| s.dict.has(b"Resources"))
                })
            })
    }
}

/// Take the images and drawings `candidates` out of the file, except the ones
/// something still draws. Pages often share one list of resources, which
/// would keep the original of what a redaction took out of one of them.
pub fn forget_undrawn(doc: &mut Document, candidates: HashSet<ObjectId>) {
    doc.prune_objects();
    let wanted: HashSet<ObjectId> = candidates
        .into_iter()
        .filter(|id| doc.objects.contains_key(id))
        .collect();
    if wanted.is_empty() {
        return;
    }
    let mut shown = Shown {
        doc,
        wanted: &wanted,
        ids: HashSet::new(),
        read: HashSet::new(),
    };
    for page in pdf::page_ids(doc) {
        let res = pdf::inherited(doc, page, b"Resources");
        if let Some(Object::Dictionary(res)) = res
            && shown.may_show(&res)
        {
            let ops = interp::page_content(doc, page).and_then(|b| content::parse(&b).ok());
            shown.content(ops, &res, page, 0);
        }
    }
    // Appearances, patterns, the glyphs of Type 3 fonts: drawn from elsewhere.
    for (id, obj) in &doc.objects {
        match obj {
            Object::Stream(s) if s.dict.has(b"Resources") && !wanted.contains(id) => {
                shown.object(*id, &s.dict, *id, 0);
            }
            Object::Dictionary(d) if d.has(b"CharProcs") => {
                if let Ok(res) = d
                    .get(b"Resources")
                    .and_then(|r| pdf::resolve(doc, r).as_dict())
                {
                    shown.content(None, res, *id, 0);
                }
            }
            _ => {}
        }
    }
    let shown = shown.ids;
    let gone = wanted.difference(&shown).copied().collect();
    pdf::forget(doc, &gone);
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
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(n, 1);
        let out = pdf::save(&mut doc).unwrap();
        let fields = crate::forms::list_fields(&out, None).unwrap();
        assert_eq!(fields.len(), 1, "only the checkbox is left");
    }
}
