//! What a document says of its pages' text outside of the pages: once a box
//! has taken words off a page, its properties, attached files, bookmarks,
//! comments, form values and link names can still spell them out.
//!
//! - The document's properties (Info, XMP, private data of the program that
//!   made it) and the files attached to it always go. A title names the
//!   subject in its own words, and an attached file is often the original:
//!   looking for the redacted words in them would miss too much.
//! - Every other string loses the redacted words, and keeps the rest. A word
//!   (or two words in a row) that can still be read on a page is no secret
//!   and stays: a box over a paragraph does not empty the bookmarks of their
//!   "the" and "of".
//! - What the boxes hid cannot always be read (a scan, a drawing): then
//!   nothing can be looked for, and [`Traces::unread_pages`] says so.

use crate::error::Result;
use crate::forms;
use crate::interp::{self, Page};
use crate::meta;
use crate::pdf;
use crate::redact;
use lopdf::{Dictionary, Document, Object, ObjectId, Stream};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ops::Range;

/// What a removed word leaves in a title or a comment.
const MASK: &str = "\u{2588}\u{2588}\u{2588}";
/// Words shorter than this are only looked for whole: "Li" is not in "list".
const LONG: usize = 4;
/// Letters of a word written in pieces ("NA ME"): fewer is chance ("a m"),
/// and no name has more.
const PIECES: std::ops::RangeInclusive<usize> = 3..=32;

/// What a redaction did outside of the pages, for the user to know.
#[derive(Debug, Serialize, Default, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Traces {
    /// The document had properties or XMP metadata: they are gone.
    pub metadata: bool,
    /// Attached files, gone.
    pub attachments: usize,
    /// Places that held a redacted word and no longer do.
    pub cleaned: Places,
    /// Places that hold text and stay, in the pages kept.
    pub left: Places,
    /// Pages (1-based) with a box whose text could not be read for certain.
    pub unread_pages: Vec<usize>,
}

#[derive(Debug, Serialize, Default, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Places {
    pub bookmarks: usize,
    pub comments: usize,
    pub fields: usize,
    /// Names links go by. They mean nothing to a reader: never counted as left.
    pub destinations: usize,
    /// Scripts, layers, page labels, link addresses, alternative text…
    pub other: usize,
}

// ---------------------------------------------------------------- words

struct Token {
    at: Range<usize>,
    word: String,
    /// Written with a small first letter: not a name, not a number.
    plain: bool,
    /// Only a space is between it and the word before: it may be the rest of
    /// that word.
    near: bool,
}

impl Token {
    fn letter(&self) -> bool {
        self.word.chars().nth(1).is_none()
    }
}

/// Scripts written without spaces between words: each character is a word,
/// so that a name is found inside a sentence.
fn unspaced(c: char) -> bool {
    matches!(c as u32,
        0x0E00..=0x0EFF | 0x1000..=0x109F | 0x1780..=0x17FF | 0x3040..=0x30FF
        | 0x3400..=0x9FFF | 0xAC00..=0xD7AF | 0xF900..=0xFAFF | 0x20000..=0x3FFFF)
}

/// The words of `text` in lower case, with where they are.
fn tokens(text: &str) -> Vec<Token> {
    let mut out: Vec<Token> = vec![];
    let mut open = false;
    let mut near = false;
    for (i, c) in text.char_indices() {
        // Where a word may be cut, and characters without width.
        if matches!(c, '\u{ad}' | '\u{200b}'..='\u{200d}' | '\u{feff}') {
            continue;
        }
        if !c.is_alphanumeric() {
            open = false;
            near &= c.is_whitespace();
            continue;
        }
        if !open || unspaced(c) {
            out.push(Token {
                at: i..i,
                word: String::new(),
                plain: c.is_lowercase(),
                near: near && !unspaced(c),
            });
        }
        open = !unspaced(c);
        near = open;
        let t = out.last_mut().expect("pushed above");
        t.at.end = i + c.len_utf8();
        match c {
            'ﬀ' => t.word.push_str("ff"),
            'ﬁ' => t.word.push_str("fi"),
            'ﬂ' => t.word.push_str("fl"),
            'ﬃ' => t.word.push_str("ffi"),
            'ﬄ' => t.word.push_str("ffl"),
            _ => t.word.extend(c.to_lowercase()),
        }
    }
    out
}

/// A word, or two in a row. A word written in pieces keeps its spaces.
type Term = (String, Option<String>);

/// Where neighbours can be the pieces of one word ("NA ME"), with these
/// pieces. Plain words are not ("may be", "in to"), and what single letters
/// spell is for [`spaced_words`].
fn in_pieces(words: &[&Token]) -> Vec<(Range<usize>, String)> {
    let mut out = vec![];
    for (i, first) in words.iter().enumerate() {
        let mut letters = first.word.chars().count();
        let (mut plain, mut single) = (first.plain, first.letter());
        let mut pieces = first.word.clone();
        for (j, t) in words.iter().enumerate().skip(i + 1) {
            letters += t.word.chars().count();
            if !t.near || letters > *PIECES.end() {
                break;
            }
            plain &= t.plain;
            single &= t.letter();
            pieces.push(' ');
            pieces.push_str(&t.word);
            if !plain && !single && letters >= *PIECES.start() {
                out.push((i..j + 1, pieces.clone()));
            }
        }
    }
    out
}

fn whole(pieces: &str) -> String {
    pieces.replace(' ', "")
}

/// Words to look for, alone or two in a row.
#[derive(Default)]
struct Secret {
    words: HashSet<String>,
    /// Those also looked for inside of longer words.
    long: Vec<String>,
    pairs: HashMap<String, HashSet<String>>,
    /// Words written in pieces, and the pieces each was seen in.
    split: HashMap<String, HashSet<String>>,
    /// Only these of them, once that is known.
    only: Option<HashSet<Term>>,
}

impl Secret {
    /// Words that follow each other. One letter says nothing by itself, and
    /// neither do two plain words in a row ("and the").
    fn learn<'a>(&mut self, words: impl IntoIterator<Item = &'a Token>) {
        let words: Vec<&Token> = words.into_iter().collect();
        for t in &words {
            let w = t.word.as_str();
            if !t.letter() && self.words.insert(w.to_owned()) && w.chars().nth(LONG - 1).is_some() {
                self.long.push(w.to_owned());
            }
        }
        for two in words.windows(2) {
            if !(two[0].plain && two[1].plain) {
                self.pairs
                    .entry(two[0].word.clone())
                    .or_default()
                    .insert(two[1].word.clone());
            }
        }
        for (_, pieces) in in_pieces(&words) {
            self.split.entry(whole(&pieces)).or_default().insert(pieces);
        }
    }

    fn is_empty(&self) -> bool {
        match &self.only {
            Some(only) => only.is_empty(),
            None => self.words.is_empty() && self.pairs.is_empty() && self.split.is_empty(),
        }
    }

    /// These words can be read by all: they are no secret, whole or in pieces.
    fn forget(&mut self, words: &[&Token]) {
        let Some(only) = &mut self.only else {
            return;
        };
        let read: HashSet<&str> = words.iter().map(|t| t.word.as_str()).collect();
        only.retain(|(w, next)| next.is_some() || !read.contains(whole(w).as_str()));
        for two in words.windows(2) {
            only.remove(&(two[0].word.clone(), Some(two[1].word.clone())));
        }
        for (_, pieces) in in_pieces(words) {
            // The same pieces as in a box say as much as the word. Others may
            // be two words ("Rob in", for a Robin).
            let word = whole(&pieces);
            if !self.words.contains(&word)
                && self.split.get(&word).is_some_and(|p| p.contains(&pieces))
            {
                only.remove(&(word, None));
            }
            only.remove(&(pieces, None));
        }
    }

    /// Every term of `words` that says one of these, with where it is.
    fn find(&self, words: &[&Token]) -> Vec<(Range<usize>, Term)> {
        let mut out = vec![];
        let mut add = |at: Range<usize>, term: Term, said: &dyn Fn() -> bool| {
            if self.only.as_ref().map_or_else(said, |o| o.contains(&term)) {
                out.push((at, term));
            }
        };
        let known = |w: &str| self.words.contains(w) || self.split.contains_key(w);
        for (i, t) in words.iter().enumerate() {
            let w = t.word.as_str();
            add(i..i + 1, (w.to_owned(), None), &|| {
                known(w) || self.long.iter().any(|l| w.contains(l.as_str()))
            });
            if let Some(next) = words.get(i + 1) {
                let next = &next.word;
                add(i..i + 2, (w.to_owned(), Some(next.clone())), &|| {
                    self.pairs.get(w).is_some_and(|p| p.contains(next))
                });
            }
        }
        for (at, pieces) in in_pieces(words) {
            let word = whole(&pieces);
            add(at, (pieces, None), &|| known(&word));
        }
        out
    }

    fn find_in(&self, text: &str) -> Vec<Term> {
        let tokens = tokens(text);
        let words: Vec<&Token> = tokens.iter().collect();
        self.find(&words).into_iter().map(|(_, t)| t).collect()
    }

    /// `text` without the secret words; `None` when it holds none.
    fn hide(&self, text: &str) -> Option<String> {
        let tokens = tokens(text);
        let words: Vec<&Token> = tokens.iter().collect();
        let gone: BTreeSet<usize> = self
            .find(&words)
            .into_iter()
            .flat_map(|(at, _)| at)
            .collect();
        if gone.is_empty() {
            return None;
        }
        let mut out = String::new();
        let mut from = 0;
        for &i in &gone {
            // Words in a row leave one mark: how many there were is not said.
            if i == 0 || !gone.contains(&(i - 1)) {
                out.push_str(&text[from..tokens[i].at.start]);
                out.push_str(MASK);
            }
            from = tokens[i].at.end;
        }
        out.push_str(&text[from..]);
        Some(out)
    }
}

/// A word of a page, and whether a box takes any of it.
type Word = (Token, bool);

/// The words that `N A M E` spells, in each row of single letters of `words`.
/// Its words are where the letters are further apart than they usually are.
fn spaced_words(text: &str, words: &[Word], gap: &dyn Fn(&Token, &Token) -> f32) -> Vec<Vec<Word>> {
    let letter = |t: &Token| {
        let mut c = text[t.at.clone()].chars();
        c.next().is_some_and(|c| !unspaced(c)) && c.next().is_none()
    };
    let near = |(a, _): &Word, (b, _): &Word| {
        let between = &text[a.at.end..b.at.start];
        letter(a) && letter(b) && between.chars().all(char::is_whitespace)
    };
    words
        .chunk_by(near)
        .filter(|row| row.len() > 2)
        .map(|row| {
            let gaps: Vec<f32> = row.windows(2).map(|w| gap(&w[0].0, &w[1].0)).collect();
            let mut sorted = gaps.clone();
            sorted.sort_by(f32::total_cmp);
            let usual = sorted[(sorted.len() - 1) / 2];
            let mut out: Vec<Word> = vec![];
            for (i, (t, hit)) in row.iter().enumerate() {
                match out.last_mut() {
                    Some((word, under)) if gaps[i - 1] <= usual * 1.5 => {
                        word.at.end = t.at.end;
                        word.word.push_str(&t.word);
                        *under |= hit;
                    }
                    _ => out.push((
                        Token {
                            at: t.at.clone(),
                            word: t.word.clone(),
                            plain: t.plain,
                            near: t.near,
                        },
                        *hit,
                    )),
                }
            }
            out
        })
        .collect()
}

/// The words of a page in the order they are drawn, invisible ones included:
/// all of them, then again each row of letters set apart, as the words it says.
fn page_words(page: &Page, boxes: &[[f32; 4]]) -> Vec<Vec<Word>> {
    let mut text = String::new();
    let mut under: Vec<Range<usize>> = vec![];
    let mut starts: Vec<usize> = vec![];
    let mut last: Option<&interp::Glyph> = None;
    let apart = |a: &interp::Glyph, b: &interp::Glyph| {
        (b.origin[0] - a.end[0]).hypot(b.origin[1] - a.end[1])
    };
    for g in &page.glyphs {
        if last.is_some_and(|l| apart(l, g) > g.size.max(l.size) * 0.18) {
            text.push(' ');
        }
        let start = text.len();
        starts.push(start);
        text.push_str(g.text.as_deref().unwrap_or("\u{fffd}"));
        if redact::covered(g, boxes) {
            under.push(start..text.len());
        }
        last = Some(g);
    }
    let glyph = |at: usize| &page.glyphs[starts.partition_point(|&s| s <= at) - 1];
    let mut end = 0;
    let words: Vec<Word> = tokens(&text)
        .into_iter()
        .map(|mut t| {
            // Another line or column is not the rest of a word.
            if t.near {
                let (a, b) = (glyph(end - 1), glyph(t.at.start));
                t.near = apart(a, b) <= a.size.max(b.size);
            }
            end = t.at.end;
            let next = under.partition_point(|u| u.end <= t.at.start);
            let hit = under.get(next).is_some_and(|u| u.start < t.at.end);
            (t, hit)
        })
        .collect();
    let mut out = spaced_words(&text, &words, &|a, b| {
        apart(glyph(a.at.start), glyph(b.at.start))
    });
    out.insert(0, words);
    out
}

/// What the boxes of an edit hide, read before anything is taken out.
#[derive(Default)]
pub struct Redacted {
    secret: Secret,
    unread_pages: Vec<usize>,
}

impl Redacted {
    /// Read what `boxes` cover on the page `id` (`index` from 0): its text,
    /// and the values of the form fields and text boxes over it.
    pub fn read(
        &mut self,
        doc: &Document,
        id: ObjectId,
        index: usize,
        page: &Page,
        boxes: &[[f32; 4]],
    ) {
        let mut unread = !page.reliable();
        for b in boxes {
            let b = std::slice::from_ref(b);
            let shown = redact::texts_under(doc, id, &page.to_visual, b);
            for t in &shown {
                self.secret.learn(&tokens(t));
            }
            let glyphs = || page.glyphs.iter().filter(move |g| redact::covered(g, b));
            let known = !shown.is_empty()
                || glyphs().any(|g| {
                    let text = g.text.as_deref().unwrap_or_default();
                    text.chars().any(char::is_alphanumeric)
                });
            unread |= !known
                || glyphs().any(|g| g.text.as_deref().is_none_or(|t| t.contains('\u{fffd}')));
        }
        for words in page_words(page, boxes) {
            for run in words.split(|(_, hit)| !hit) {
                self.secret.learn(run.iter().map(|(t, _)| t));
            }
        }
        if unread {
            self.unread_pages.push(index + 1);
        }
    }
}

// ---------------------------------------------------------------- places

/// Strings that are codes, dates or settings rather than words.
const CODES: [&[u8]; 12] = [
    b"DA",
    b"DS",
    b"Registry",
    b"Ordering",
    b"Lang",
    b"M",
    b"CreationDate",
    b"ModDate",
    b"LastModified",
    b"CharSet",
    b"Panose",
    b"Cert",
];

/// Text a stream may hold instead of a string, by the key that names it.
const TEXT_STREAMS: [&[u8]; 5] = [b"JS", b"RC", b"RV", b"V", b"DV"];

/// Visit every dictionary, however deep.
fn each_dict(o: &mut Object, f: &mut dyn FnMut(&mut Dictionary)) {
    let d = match o {
        Object::Array(a) => return a.iter_mut().for_each(|o| each_dict(o, f)),
        Object::Dictionary(d) => d,
        Object::Stream(s) => &mut s.dict,
        _ => return,
    };
    f(d);
    d.iter_mut().for_each(|(_, v)| each_dict(v, f));
}

/// The words of a string, or `None` for binary data (a signature, a palette).
fn words_of(o: &Object) -> Option<String> {
    let text = meta::decode_text(o)?;
    let binary = |c: char| matches!(c, '\0'..='\u{8}' | '\u{e}'..='\u{17}' | '\u{7f}');
    (!text.contains(binary)).then_some(text)
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Bookmark,
    Comment,
    Field,
}

fn kind_of(d: &Dictionary) -> Option<Kind> {
    let subtype = d.get(b"Subtype").and_then(Object::as_name).ok();
    let field = d.has(b"T") && [&b"FT"[..], b"V", b"Kids"].iter().any(|k| d.has(k));
    if subtype == Some(b"Widget") || field {
        Some(Kind::Field)
    } else if d.has(b"Rect") && subtype.is_some_and(|s| s != b"Link") {
        Some(Kind::Comment)
    } else if d.has(b"Title") && d.has(b"Parent") {
        Some(Kind::Bookmark)
    } else {
        None
    }
}

impl Places {
    fn add(&mut self, kind: Option<Kind>) {
        *match kind {
            Some(Kind::Bookmark) => &mut self.bookmarks,
            Some(Kind::Comment) => &mut self.comments,
            Some(Kind::Field) => &mut self.fields,
            None => &mut self.other,
        } += 1;
    }
}

/// Passes every string of words of an object to `edit`, which may give
/// another to put in its place.
struct Strings<'a> {
    edit: &'a mut dyn FnMut(&str) -> Option<String>,
    changed: Places,
    /// Form fields that lost their name.
    unnamed: usize,
}

impl<'a> Strings<'a> {
    fn new(edit: &'a mut dyn FnMut(&str) -> Option<String>) -> Self {
        Strings {
            edit,
            changed: Places::default(),
            unnamed: 0,
        }
    }

    fn object(&mut self, o: &mut Object) {
        if self.value(b"", o) {
            self.changed.add(None);
        }
    }

    /// Whether something changed that no bookmark, comment or field counts.
    fn value(&mut self, key: &[u8], o: &mut Object) -> bool {
        match o {
            Object::String(..) => {
                let Some(new) = words_of(o).and_then(|t| (self.edit)(&t)) else {
                    return false;
                };
                // Half a script or half an address is of no use.
                let whole = key == b"JS" || key == b"URI";
                *o = meta::encode_text(if whole { "" } else { &new });
                true
            }
            Object::Array(a) => {
                let palette = a
                    .first()
                    .and_then(|o| o.as_name().ok())
                    .is_some_and(|n| n == b"Indexed" || n == b"I");
                let mut changed = false;
                if !palette {
                    for o in a {
                        changed |= self.value(key, o);
                    }
                }
                changed
            }
            Object::Dictionary(d) => self.dict(d),
            Object::Stream(s) => self.dict(&mut s.dict),
            _ => false,
        }
    }

    fn dict(&mut self, d: &mut Dictionary) -> bool {
        let mut changed: Vec<Vec<u8>> = vec![];
        for (k, v) in d.iter_mut() {
            if !CODES.contains(&k.as_slice()) && self.value(k, v) {
                changed.push(k.clone());
            }
        }
        if changed.is_empty() {
            return false;
        }
        let did = |k: &[u8]| changed.iter().any(|c| c == k);
        let free = d
            .get(b"Subtype")
            .and_then(Object::as_name)
            .is_ok_and(|n| n == b"FreeText");
        // The same text as XHTML, with its tags; and as it is drawn, which
        // viewers do again from the text itself.
        let rich = did(b"RC") || did(b"RV");
        let drawn = did(b"V") || (free && (did(b"Contents") || rich));
        for (go, key) in [(rich, &b"RC"[..]), (rich, b"RV"), (drawn, b"AP")] {
            if go {
                d.remove(key);
            }
        }
        let kind = kind_of(d);
        if kind.is_some() {
            self.changed.add(kind);
        }
        if kind == Some(Kind::Field) && changed.iter().any(|c| c == b"T") {
            // Two fields of one name would be one field.
            self.unnamed += 1;
            d.set(
                "T",
                meta::encode_text(&format!("redacted-{}", self.unnamed)),
            );
        }
        kind.is_none()
    }
}

/// Files attached to the document, a page or a comment, and every mention of
/// them. Returns how many there were.
fn remove_attachments(doc: &mut Document) -> Result<usize> {
    let mut files: HashSet<ObjectId> = HashSet::new();
    let mut count = 0;
    for o in doc.objects.values_mut() {
        each_dict(o, &mut |d| {
            d.remove(b"AF");
            if let Ok(ef) = d.get(b"EF") {
                // Several names of one file are one attachment.
                let id = |ef: &Dictionary| ef.iter().find_map(|(_, f)| f.as_reference().ok());
                match ef.as_dict().ok().and_then(id) {
                    Some(id) => count += usize::from(files.insert(id)),
                    None => count += 1,
                }
                for key in [
                    &b"EF"[..],
                    b"RF",
                    b"F",
                    b"UF",
                    b"DOS",
                    b"Mac",
                    b"Unix",
                    b"Desc",
                    b"Thumb",
                    b"CI",
                ] {
                    d.remove(key);
                }
            }
        });
    }
    let pins = doc
        .objects
        .iter()
        .filter(|(_, o)| {
            o.as_dict()
                .and_then(|d| d.get(b"Subtype"))
                .and_then(Object::as_name)
                .is_ok_and(|n| n == b"FileAttachment")
        })
        .map(|(id, _)| *id)
        .collect();
    redact::forget_annotations(doc, pins);
    let names = doc.catalog().and_then(|c| c.get(b"Names")).cloned().ok();
    if let Some(mut names) = names
        .and_then(|n| pdf::resolve(doc, &n).as_dict().ok().cloned())
        .filter(|n| n.has(b"EmbeddedFiles"))
    {
        names.remove(b"EmbeddedFiles");
        let id = doc.add_object(names);
        doc.catalog_mut()?.set("Names", id);
    }
    // How a portfolio presents its files.
    doc.catalog_mut()?.remove(b"Collection");
    Ok(count)
}

type Dest = (Vec<u8>, Object);

fn tree_entries(doc: &Document, node: &Dictionary, depth: usize, out: &mut Vec<Dest>) {
    let list = |key: &[u8]| {
        node.get(key)
            .and_then(|o| pdf::resolve(doc, o).as_array())
            .map(Vec::as_slice)
            .unwrap_or_default()
    };
    for pair in list(b"Names").chunks(2) {
        if let [name, to] = pair
            && let Object::String(name, _) = pdf::resolve(doc, name)
        {
            out.push((name.clone(), to.clone()));
        }
    }
    if depth < 32 {
        for kid in list(b"Kids") {
            if let Ok(kid) = pdf::resolve(doc, kid).as_dict() {
                tree_entries(doc, kid, depth + 1, out);
            }
        }
    }
}

/// The document's named destinations: its tree of strings, and the
/// dictionary of names older files have.
fn destinations(doc: &Document) -> (Vec<Dest>, Vec<Dest>) {
    let Ok(cat) = doc.catalog() else {
        return Default::default();
    };
    let dict = |d: &Dictionary, key: &[u8]| {
        d.get(key)
            .and_then(|o| pdf::resolve(doc, o).as_dict())
            .ok()
            .cloned()
    };
    let mut tree = vec![];
    if let Some(root) = dict(cat, b"Names").and_then(|n| dict(&n, b"Dests")) {
        tree_entries(doc, &root, 0, &mut tree);
    }
    let old = dict(cat, b"Dests")
        .map(|d| d.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();
    (tree, old)
}

fn name_text(name: &[u8]) -> String {
    words_of(&Object::string_literal(name.to_vec())).unwrap_or_default()
}

/// Destinations whose name says a secret word get another, in the links to
/// them too, so that these still work.
fn rename_destinations(doc: &mut Document, secret: &Secret) -> Result<usize> {
    let (mut tree, mut old) = destinations(doc);
    let taken: HashSet<Vec<u8>> = tree.iter().chain(&old).map(|(n, _)| n.clone()).collect();
    let mut free = (1..)
        .map(|i| format!("redacted-{i}").into_bytes())
        .filter(|n| !taken.contains(n));
    let new: BTreeMap<Vec<u8>, Vec<u8>> = taken
        .iter()
        .filter(|n| !secret.find_in(&name_text(n)).is_empty())
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .zip(&mut free)
        .collect();
    if new.is_empty() {
        return Ok(0);
    }
    for (name, _) in tree.iter_mut().chain(&mut old) {
        if let Some(n) = new.get(name) {
            *name = n.clone();
        }
    }
    let names = doc.catalog()?.get(b"Names").cloned().ok();
    if let Some(mut names) = names.and_then(|n| pdf::resolve(doc, &n).as_dict().ok().cloned())
        && names.has(b"Dests")
    {
        // One sorted list is a valid tree.
        tree.sort_by(|a, b| a.0.cmp(&b.0));
        let list: Vec<Object> = tree
            .into_iter()
            .flat_map(|(name, to)| [Object::string_literal(name), to])
            .collect();
        let mut root = Dictionary::new();
        root.set("Names", list);
        let root = doc.add_object(root);
        names.set("Dests", root);
        let names = doc.add_object(names);
        doc.catalog_mut()?.set("Names", names);
    }
    if !old.is_empty() {
        let mut dests = Dictionary::new();
        for (name, to) in old {
            dests.set(name, to);
        }
        let dests = doc.add_object(dests);
        doc.catalog_mut()?.set("Dests", dests);
    }
    for o in doc.objects.values_mut() {
        each_dict(o, &mut |d| {
            for key in [&b"Dest"[..], b"D", b"SD"] {
                match d.get_mut(key) {
                    Ok(Object::String(s, _)) | Ok(Object::Name(s)) => {
                        if let Some(n) = new.get(s) {
                            *s = n.clone();
                        }
                    }
                    _ => {}
                }
            }
        });
    }
    // The old lists, with the old names.
    doc.prune_objects();
    Ok(new.len())
}

pub(crate) fn stream_text(s: &Stream) -> String {
    let data = s
        .decompressed_content()
        .unwrap_or_else(|_| s.content.clone());
    let format = lopdf::StringFormat::Literal;
    meta::decode_text(&Object::String(data, format)).unwrap_or_default()
}

/// The streams that hold text for people or scripts, and those of the form's
/// XML, which says the values of its fields again.
fn text_streams(doc: &mut Document) -> (HashSet<ObjectId>, HashSet<ObjectId>) {
    let (mut text, mut xfa) = (HashSet::new(), HashSet::new());
    for o in doc.objects.values_mut() {
        each_dict(o, &mut |d| {
            for key in TEXT_STREAMS {
                text.extend(d.get(key).and_then(Object::as_reference).ok());
            }
            match d.get(b"XFA") {
                Ok(Object::Reference(id)) => {
                    xfa.insert(*id);
                }
                Ok(Object::Array(a)) => xfa.extend(a.iter().filter_map(|o| o.as_reference().ok())),
                _ => {}
            }
        });
    }
    let lists: Vec<ObjectId> = xfa
        .iter()
        .filter_map(|id| doc.get_object(*id).and_then(Object::as_array).ok())
        .flatten()
        .filter_map(|o| o.as_reference().ok())
        .collect();
    xfa.extend(lists);
    let stream = |id: &ObjectId| doc.get_object(*id).and_then(Object::as_stream).is_ok();
    text.retain(stream);
    xfa.retain(stream);
    (text, xfa)
}

/// What the pages `kept` lead to. A document that loses or repeats a page loses
/// its bookmarks and its form with it (see `pages::arrange`): only this stays.
/// `None` when the order keeps every page, once, and so everything.
fn staying(doc: &Document, kept: Option<&[usize]>) -> Option<HashSet<ObjectId>> {
    let ids = pdf::page_ids(doc);
    let mut order = kept?.to_vec();
    order.sort_unstable();
    if order.iter().copied().eq(0..ids.len()) {
        return None;
    }
    let pages: HashSet<ObjectId> = order.iter().filter_map(|&p| ids.get(p).copied()).collect();
    let gone: HashSet<ObjectId> = ids.into_iter().filter(|p| !pages.contains(p)).collect();
    let mut seen = pages.clone();
    let mut next: Vec<ObjectId> = pages.iter().copied().collect();
    while let Some(id) = next.pop() {
        let Some(o) = doc.objects.get(&id) else {
            continue;
        };
        let mut inside = vec![o];
        while let Some(o) = inside.pop() {
            let d = match o {
                Object::Reference(r) => {
                    // A link to a page that leaves does not keep it.
                    if !gone.contains(r) && seen.insert(*r) {
                        next.push(*r);
                    }
                    continue;
                }
                Object::Array(a) => {
                    inside.extend(a);
                    continue;
                }
                Object::Dictionary(d) => d,
                Object::Stream(s) => &s.dict,
                _ => continue,
            };
            // The page tree is made anew.
            let page = pages.contains(&id);
            inside.extend(
                d.iter()
                    .filter(|(k, _)| !(page && *k == b"Parent"))
                    .map(|(_, v)| v),
            );
        }
    }
    Some(seen)
}

/// Bookmarks, comments and filled fields that still say something.
fn left(doc: &mut Document, stays: &dyn Fn(&ObjectId) -> bool) -> Places {
    let mut left = Places::default();
    for (_, o) in doc.objects.iter_mut().filter(|(id, _)| stays(id)) {
        each_dict(o, &mut |d| {
            let kind = kind_of(d);
            let key: &[u8] = match kind {
                Some(Kind::Bookmark) => b"Title",
                Some(Kind::Comment) => b"Contents",
                Some(Kind::Field) => b"V",
                None => return,
            };
            let says = |t: String| t.replace(MASK, "").chars().any(char::is_alphanumeric);
            if d.get(key).ok().and_then(words_of).is_some_and(says) {
                left.add(kind);
            }
        });
    }
    left
}

/// Clean the document of what `redacted` holds, once the pages are done.
/// `boxes` are those of each page: where text is still in a page about to
/// become an image, what lies under them is not there to be read. Pages not in
/// `kept` are about to leave the document: nobody will read them.
pub fn clean(
    doc: &mut Document,
    redacted: Redacted,
    boxes: &BTreeMap<usize, Vec<[f32; 4]>>,
    kept: Option<&[usize]>,
) -> Result<Traces> {
    let Redacted {
        mut secret,
        unread_pages,
    } = redacted;
    let mut traces = Traces {
        metadata: meta::strip(doc),
        attachments: remove_attachments(doc)?,
        unread_pages,
        ..Default::default()
    };
    // What nothing leads to any more is not written: no use reading it.
    doc.prune_objects();

    let staying = staying(doc, kept);
    let stays = |id: &ObjectId| staying.as_ref().is_none_or(|s| s.contains(id));

    // Which of the words are said somewhere...
    let mut said: HashSet<Term> = HashSet::new();
    let mut look = |t: &str| -> Option<String> {
        said.extend(secret.find_in(t));
        None
    };
    let (text, xfa) = text_streams(doc);
    let (tree, old) = destinations(doc);
    tree.iter().chain(&old).for_each(|(n, _)| {
        look(&name_text(n));
    });
    for s in text.iter().chain(&xfa) {
        if let Ok(s) = doc.get_object(*s).and_then(Object::as_stream) {
            look(&stream_text(s));
        }
    }
    let mut strings = Strings::new(&mut look);
    doc.objects.values_mut().for_each(|o| strings.object(o));

    // ...without being on a page for all to read.
    secret.only = Some(said);
    for (index, id) in pdf::page_ids(doc).into_iter().enumerate() {
        if secret.is_empty() {
            break;
        }
        if kept.is_some_and(|k| !k.contains(&index)) {
            continue;
        }
        let page = interp::interpret(doc, id);
        let boxes = boxes.get(&index).map(Vec::as_slice).unwrap_or_default();
        for words in page_words(&page, boxes) {
            for run in words.split(|(_, hit)| *hit) {
                let words: Vec<&Token> = run.iter().map(|(t, _)| t).collect();
                secret.forget(&words);
            }
        }
    }

    if !secret.is_empty() {
        let cleaned = &mut traces.cleaned;
        cleaned.destinations = rename_destinations(doc, &secret)?;
        let holds = |t: &str| !secret.find_in(t).is_empty();
        let fields = forms::clear_values(doc, &holds)?;
        for id in text {
            if let Ok(Object::Stream(s)) = doc.get_object_mut(id)
                && holds(&stream_text(s))
            {
                *s = Stream::new(Dictionary::new(), vec![]);
                cleaned.other += 1;
            }
        }
        let xfa = xfa.iter().any(|id| {
            let s = doc.get_object(*id).and_then(Object::as_stream);
            s.is_ok_and(|s| holds(&stream_text(s)))
        });
        if xfa || !fields.is_empty() {
            redact::forget_xfa(doc);
        }
        let mut hide = |t: &str| secret.hide(t);
        let mut strings = Strings::new(&mut hide);
        for (id, o) in doc.objects.iter_mut() {
            let before = strings.changed.clone();
            strings.object(o);
            if !stays(id) {
                strings.changed = before;
                continue;
            }
            // One whose value was cleared counts once.
            if fields.contains(id) {
                strings.changed.fields = before.fields;
            }
        }
        let changed = strings.changed;
        cleaned.bookmarks = changed.bookmarks;
        cleaned.comments = changed.comments;
        cleaned.fields = fields.iter().filter(|id| stays(id)).count() + changed.fields;
        cleaned.other += changed.other + usize::from(xfa);
    }
    traces.left = left(doc, &stays);
    Ok(traces)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edit::{EditOptions, edit};
    use crate::fixtures;
    use lopdf::dictionary;

    fn traces(pdf: Vec<u8>, json: &str) -> Traces {
        let o: EditOptions = serde_json::from_str(json).unwrap();
        edit(&[pdf], &o).unwrap().1.traces.unwrap()
    }

    fn secret(text: &str) -> Secret {
        let mut s = Secret::default();
        s.learn(&tokens(text));
        s
    }

    #[test]
    fn hides_the_words_however_they_are_written() {
        let s = secret("Jo Smith, 06 12");
        for (text, hidden) in [
            ("JO SMITH: salary", "███: salary"),
            ("smith's file", "███'s file"),
            ("mailto:jo.smith@acme.com", "mailto:███@acme.com"),
            ("goldsmiths", "███"),
            ("call 06.12", "call ███"),
        ] {
            assert_eq!(s.hide(text).as_deref(), Some(hidden), "{text}");
        }
        assert_eq!(
            s.hide("Joint account"),
            None,
            "short words only count whole"
        );
        // No spaces: a name is found in a sentence, and the other way round.
        assert_eq!(
            secret("李小龙出生于").hide("李小龙").as_deref(),
            Some("███")
        );
        assert_eq!(secret("office").hide("oﬃce 2").as_deref(), Some("███ 2"));
    }

    #[test]
    fn the_report_counts_what_went_and_what_is_left() {
        let t = traces(fixtures::traces_pdf(), fixtures::TRACES_NAME);
        assert!(t.metadata);
        assert_eq!(t.attachments, 2);
        let c = &t.cleaned;
        assert_eq!((c.bookmarks, c.comments, c.fields), (1, 2, 1));
        assert_eq!(c.destinations, 2);
        assert!(c.other >= 3, "the script, the address and the XML: {c:?}");
        // What they say besides the name is for the user to read.
        let l = &t.left;
        assert_eq!((l.bookmarks, l.comments, l.fields), (3, 2, 0));
        assert!(t.unread_pages.is_empty());
    }

    #[test]
    fn a_name_with_some_letters_set_apart_is_looked_for() {
        // Boxed in pieces, and written whole in the bookmarks.
        let mut b = fixtures::Builder::new();
        b.text_page(&["Contract", "Zep hyr ine Contract"]);
        b.outline(&[("Zephyrine", 0), ("The contract", 0)]);
        let t = traces(b.finish(), fixtures::TRACES_NAME);
        assert_eq!((t.cleaned.bookmarks, t.left.bookmarks), (1, 1));
        // The other way round.
        let mut b = fixtures::Builder::new();
        b.text_page(&["Contract", "Zephyrine Contract"]);
        b.outline(&[("Z EPH YR INE", 0), ("The contract", 0)]);
        let t = traces(b.finish(), fixtures::TRACES_NAME);
        assert_eq!((t.cleaned.bookmarks, t.left.bookmarks), (1, 1));
        // In pieces that can still be read elsewhere, it is no secret.
        let mut b = fixtures::Builder::new();
        b.text_page(&["Zep hyr ine", "Zep hyr ine Contract"]);
        b.outline(&[("Zephyrine", 0), ("Zep hyr ine", 0)]);
        let t = traces(b.finish(), fixtures::TRACES_NAME);
        assert_eq!((t.cleaned.bookmarks, t.left.bookmarks), (0, 2));

        for (hidden, text) in [("NA ME", "Name"), ("Name", "NA ME"), ("NA ME", "N AME")] {
            assert_eq!(secret(hidden).hide(text).as_deref(), Some(MASK), "{text}");
        }
    }

    #[test]
    fn ordinary_neighbours_are_not_a_word_in_pieces() {
        // Every two neighbours of the first that make a word of the second.
        let hidden = "He may be out, so go on to the next one. Go a way up on \
            the hill, in to the wood. Is it at one? You can not see a lot to day.";
        let text = "Maybe onto away upon into atone cannot alot today";
        assert_eq!(secret(hidden).hide(text), None);
        assert_eq!(secret(text).hide(hidden), None);
        // The end of a line and the start of the next are not one word.
        let mut b = fixtures::Builder::new();
        b.text_page(&["Report", "Notes by Mar", "Tin was sold"]);
        b.outline(&[("Martin", 0)]);
        let json = fixtures::TRACES_NAME.replace(
            r#""y": 698, "w": 300, "h": 14"#,
            r#""y": 680, "w": 300, "h": 32"#,
        );
        let t = traces(b.finish(), &json);
        assert_eq!((t.cleaned.bookmarks, t.left.bookmarks), (0, 1));
    }

    #[test]
    fn a_name_written_letter_by_letter_is_looked_for() {
        let mut b = fixtures::Builder::new();
        b.text_page(&["C o n t r a c t", "Z e p h y r i n e   C o n t r a c t"]);
        // The second word can still be read in the title of the page.
        b.outline(&[("Zephyrine", 0), ("The contract", 0)]);
        let t = traces(b.finish(), fixtures::TRACES_NAME);
        assert_eq!((t.cleaned.bookmarks, t.left.bookmarks), (1, 1));
    }

    #[test]
    fn the_report_leaves_out_what_goes_with_a_deleted_page() {
        // The bookmarks go with any page; the comments and the field with their own.
        let kept = |pages: &str| {
            let json = fixtures::TRACES_NAME.replacen('{', &format!(r#"{{ "kept": {pages},"#), 1);
            let t = traces(fixtures::traces_pdf(), &json);
            let count = |p: &Places| (p.bookmarks, p.comments, p.fields);
            (count(&t.cleaned), count(&t.left))
        };
        let all = ((1, 2, 1), (3, 2, 0));
        assert_eq!(kept("[1, 0]"), all);
        let (first, second) = (kept("[0]"), kept("[1]"));
        assert_eq!((first.0.0, first.1.0), (0, 0));
        assert_eq!((second.0.0, second.1.0), (0, 0));
        assert_eq!(first.1.1 + second.1.1, all.1.1);
        assert_eq!(first.0.2 + second.0.2, all.0.2);
    }

    #[test]
    fn the_report_leaves_out_a_deleted_page_that_a_link_leads_to() {
        let mut b = fixtures::Builder::new();
        let first = b.text_page(&["Contract", "Zephyrine"]);
        let second = b.text_page(&["Terms"]);
        let rect = || vec![70.into(), 600.into(), 90.into(), 620.into()];
        let link = b.doc.add_object(dictionary! {
            "Type" => "Annot", "Subtype" => "Link", "Rect" => rect(),
            "Dest" => vec![second.into(), "Fit".into()],
        });
        let note = b.doc.add_object(dictionary! {
            "Type" => "Annot", "Subtype" => "Text", "Rect" => rect(),
            "Contents" => Object::string_literal("To check"),
        });
        for (page, annot) in [(first, link), (second, note)] {
            let page = b.doc.get_dictionary_mut(page).unwrap();
            page.set("Annots", vec![annot.into()]);
        }
        let json = fixtures::TRACES_NAME.replacen('{', r#"{ "kept": [0],"#, 1);
        assert_eq!(traces(b.finish(), &json).left.comments, 0);
    }

    #[test]
    fn a_box_over_a_picture_is_said_to_be_unread() {
        let json =
            r#"{ "items": [{ "type": "redact", "page": 0, "x": 80, "y": 80, "w": 60, "h": 60 }] }"#;
        let t = traces(fixtures::photo_pdf(), json);
        assert_eq!(t.unread_pages, vec![1]);
        let t = traces(fixtures::text_pdf(1), fixtures::TRACES_NAME);
        assert!(t.unread_pages.is_empty());
    }

    #[test]
    fn a_redacted_image_does_not_stay_under_the_name_of_a_font() {
        let mut b = fixtures::Builder::new();
        let img = b.flate_image(&fixtures::line_art(60, 60), None);
        let op = lopdf::content::Operation::new;
        let ops = vec![
            op("q", vec![]),
            op("cm", [60, 0, 0, 60, 80, 80].map(Object::from).to_vec()),
            op("Do", vec!["F1".into()]),
            op("Q", vec![]),
            op("BT", vec![]),
            op("Tf", vec!["F1".into(), 12.into()]),
            op("Td", vec![80.into(), 300.into()]),
            op("Tj", vec![Object::string_literal("Kept")]),
            op("ET", vec![]),
        ];
        let page = b.page((400.0, 400.0), ops, vec![]);
        let page = b.doc.get_dictionary_mut(page).unwrap();
        let res = page.get_mut(b"Resources").and_then(Object::as_dict_mut);
        res.unwrap().set("XObject", dictionary! { "F1" => img });
        let json =
            r#"{ "items": [{ "type": "redact", "page": 0, "x": 70, "y": 70, "w": 80, "h": 80 }] }"#;
        let o: EditOptions = serde_json::from_str(json).unwrap();
        let out = edit(&[b.finish()], &o).unwrap().0;
        let doc = pdf::load(&out, None).unwrap();
        let images = doc.objects.values().filter(|o| {
            let d = o.as_stream().and_then(|s| s.dict.get(b"Subtype"));
            d.and_then(Object::as_name).is_ok_and(|n| n == b"Image")
        });
        assert_eq!(images.count(), 0);
        assert!(fixtures::any_stream_contains(&out, b"Kept"));
    }

    #[test]
    fn redacting_a_field_keeps_the_others_in_the_form() {
        let mut doc = pdf::load(&fixtures::form_pdf(), None).unwrap();
        let form = doc.catalog().unwrap().get(b"AcroForm").unwrap();
        let form = form.as_reference().unwrap();
        // Many programs write the list of fields as an object of its own.
        let fields = doc.get_dictionary(form).unwrap().get(b"Fields").cloned();
        let fields = doc.add_object(fields.unwrap());
        doc.get_dictionary_mut(form).unwrap().set("Fields", fields);
        let input = pdf::save(&mut doc).unwrap();
        let json = r#"{ "items": [{ "type": "redact", "page": 0, "x": 120, "y": 680, "w": 200, "h": 20 }] }"#;
        let o: EditOptions = serde_json::from_str(json).unwrap();
        let out = edit(&[input], &o).unwrap().0;
        let doc = pdf::load(&out, None).unwrap();
        let form = pdf::resolve(&doc, doc.catalog().unwrap().get(b"AcroForm").unwrap());
        let fields = pdf::resolve(&doc, form.as_dict().unwrap().get(b"Fields").unwrap());
        assert_eq!(fields.as_array().unwrap().len(), 1);
    }
}
