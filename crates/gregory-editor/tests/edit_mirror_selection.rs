mod common;

use std::collections::HashSet;

use common::{edges_of, preset};
use gregory_core::{CageModel, EdgeKey, Preset, SelectMode, Selection};
use gregory_editor::editing::mirror::MirrorIndex;
use gregory_editor::editing::ops::Notice;
use gregory_editor::editing::selection::{EditSelection, Element};
use gregory_editor::editing::{EditAction, Editor};
use proptest::prelude::*;

fn elements(sel: &Selection) -> Vec<Element> {
    match sel {
        Selection::Vertices(v) => v.iter().map(|&x| Element::Vertex(x)).collect(),
        Selection::Edges(e) => e.iter().map(|&x| Element::Edge(x)).collect(),
        Selection::Faces(f) => f.iter().map(|&x| Element::Face(x)).collect(),
    }
}

fn mode_of(e: Element) -> SelectMode {
    e.mode()
}

fn element_of(cage: &CageModel, mode: SelectMode, seed: usize) -> Element {
    match mode {
        SelectMode::Vertex => Element::Vertex(seed % cage.v.len()),
        SelectMode::Edge => {
            let keys = edges_of(cage);
            Element::Edge(keys[seed % keys.len()])
        }
        SelectMode::Face => Element::Face(seed % cage.f.len()),
    }
}

fn mode() -> impl Strategy<Value = SelectMode> {
    prop_oneof![
        Just(SelectMode::Vertex),
        Just(SelectMode::Edge),
        Just(SelectMode::Face)
    ]
}

fn mirror_editor(cage: CageModel, m: SelectMode) -> Editor {
    let mut ed = Editor::new(cage);
    ed.apply(EditAction::SetMirror(true));
    ed.apply(EditAction::SetMode(m));
    ed.take_notice();
    ed
}

fn click(ed: &mut Editor, e: Element, additive: bool) {
    ed.press_element(e, additive, [0.0, 0.0]);
    ed.release();
}

proptest! {
    #[test]
    fn mirrored_click_adds_the_pair_but_primary_is_only_the_clicked(p in preset(), m in mode(), seed in 0usize..40) {
        let cage = p.make();
        let e = element_of(&cage, m, seed);
        let pair = MirrorIndex::new(&cage).element(&cage, e);
        let mut ed = mirror_editor(cage, m);
        click(&mut ed, e, false);
        let mut expect = vec![e];
        if let Some(q) = pair.filter(|&q| q != e) {
            expect.push(q);
        }
        prop_assert_eq!(elements(ed.selection().items()), expect);
        prop_assert_eq!(elements(ed.selection().primary()), vec![e]);
    }

    #[test]
    fn additive_click_on_a_selected_element_removes_it_with_its_pair(p in preset(), m in mode(), seed in 0usize..40) {
        let cage = p.make();
        let e = element_of(&cage, m, seed);
        let mut ed = mirror_editor(cage, m);
        click(&mut ed, e, false);
        click(&mut ed, e, true);
        prop_assert!(ed.selection().is_empty());
        prop_assert_eq!(ed.selection().primary().clone(), ed.selection().items().clone());
        prop_assert!(!ed.selection().contains(e));
    }

    #[test]
    fn enabling_mirror_adds_the_pairs_of_the_primary_selection(p in preset(), m in mode(), seed in 0usize..40) {
        let cage = p.make();
        let e = element_of(&cage, m, seed);
        let pair = MirrorIndex::new(&cage).element(&cage, e);
        let mut ed = Editor::new(cage);
        ed.apply(EditAction::SetMode(m));
        click(&mut ed, e, false);
        ed.take_notice();
        prop_assert!(ed.apply(EditAction::SetMirror(true)));
        prop_assert_eq!(ed.take_notice(), Some(Notice::MirrorOn));
        prop_assert_eq!(elements(ed.selection().primary()), vec![e]);
        let items: HashSet<Element> = elements(ed.selection().items()).into_iter().collect();
        let expect: HashSet<Element> = std::iter::once(e).chain(pair).collect();
        prop_assert_eq!(items, expect);
        prop_assert!(!ed.apply(EditAction::SetMirror(true)));
        prop_assert_eq!(ed.take_notice(), None);
        prop_assert!(ed.apply(EditAction::SetMirror(false)));
        prop_assert_eq!(ed.selection().primary(), ed.selection().items());
        prop_assert_eq!(ed.take_notice(), None);
    }

    #[test]
    fn mirror_off_behaves_like_plain_click_and_press(
        p in preset(), m in mode(),
        clicks in prop::collection::vec((0usize..40, any::<bool>()), 0..10),
    ) {
        let cage = p.make();
        let mut ed = Editor::new(cage.clone());
        ed.apply(EditAction::SetMode(m));
        let mut model = EditSelection::new(m);
        for (seed, additive) in clicks {
            let e = element_of(&cage, m, seed);
            click(&mut ed, e, additive);
            model.press(e, additive);
            prop_assert_eq!(ed.selection(), &model);
            prop_assert_eq!(ed.selection().primary(), ed.selection().items());
        }
    }

    #[test]
    fn element_pairs_are_involutions_when_they_exist(p in preset(), m in mode(), seed in 0usize..40) {
        let cage = p.make();
        let idx = MirrorIndex::new(&cage);
        let e = element_of(&cage, m, seed);
        if let Some(q) = idx.element(&cage, e) {
            prop_assert_eq!(mode_of(q), m);
            prop_assert!(q.exists_in(&cage));
            prop_assert_eq!(idx.element(&cage, q), Some(e));
        }
    }
}

// x=0 について対称な頂点だけがあり、右側の面だけがあるケージ。
fn half_cage() -> CageModel {
    let mut cage = Preset::Cube.make();
    cage.f = vec![vec![0, 1, 5, 4], vec![1, 2, 6, 5]];
    cage
}

#[test]
fn mirrored_edge_and_face_without_a_counterpart_are_not_added() {
    let cage = half_cage();
    let all = edges_of(&cage);
    let idx = MirrorIndex::new(&cage);
    let pairs = idx.pairs().to_vec();
    let mut absent = 0;
    for k in all {
        let want = match (pairs[k.a()], pairs[k.b()]) {
            (Some(a), Some(b)) => edges_of(&cage).contains(&EdgeKey::new(a, b)),
            _ => false,
        };
        assert_eq!(idx.element(&cage, Element::Edge(k)).is_some(), want);
        absent += usize::from(!want);
    }
    assert!(absent > 0, "対の辺が無い辺がこのケージにはある");
    assert!(idx.element(&cage, Element::Face(1)).is_none());
}

#[test]
fn clicking_an_edge_whose_mirror_is_missing_selects_only_it() {
    let cage = half_cage();
    let idx = MirrorIndex::new(&cage);
    let lone = edges_of(&cage)
        .into_iter()
        .find(|&k| idx.element(&cage, Element::Edge(k)).is_none())
        .unwrap();
    let mut ed = mirror_editor(cage, SelectMode::Edge);
    click(&mut ed, Element::Edge(lone), false);
    assert_eq!(elements(ed.selection().items()), vec![Element::Edge(lone)]);
}

#[test]
fn clicking_a_vertex_on_the_plane_selects_it_once() {
    let mut ed = mirror_editor(Preset::Plane.make(), SelectMode::Vertex);
    click(&mut ed, Element::Vertex(1), false);
    assert_eq!(elements(ed.selection().items()), vec![Element::Vertex(1)]);
}
