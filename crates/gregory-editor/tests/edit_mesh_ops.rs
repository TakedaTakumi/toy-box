mod common;

use std::collections::HashMap;

use common::{Op, edges_of, op, preset, same_cage, selection_for};
use gregory_core::{
    BuildOptions, CageModel, EdgeKey, Preset, SelectMode, Selection, build_model, extrude_faces,
    loop_cut as core_loop_cut,
};
use gregory_editor::editing::ops::{
    self, DEFAULT_EXTRUDE, EXTRUDE_RANGE, Notice, clamp_extrude, edge_midpoints, faces_of_selection,
};
use gregory_editor::editing::selection::Element;
use gregory_editor::editing::{EditAction, Editor};
use proptest::prelude::*;

fn elements(sel: &Selection) -> Vec<Element> {
    match sel {
        Selection::Vertices(v) => v.iter().map(|&x| Element::Vertex(x)).collect(),
        Selection::Edges(e) => e.iter().map(|&x| Element::Edge(x)).collect(),
        Selection::Faces(f) => f.iter().map(|&x| Element::Face(x)).collect(),
    }
}

fn select(ed: &mut Editor, sel: &Selection) {
    ed.apply(EditAction::SetMode(sel.mode()));
    ed.apply(EditAction::ClearSelection);
    for e in elements(sel) {
        ed.press_element(e, true, [0.0, 0.0]);
        ed.release();
    }
    ed.take_notice();
}

fn run(ed: &mut Editor, op: &Op) -> bool {
    match op {
        Op::Extrude(s, _) => {
            let sel = selection_for(ed.cage(), 2, s);
            select(ed, &sel);
            ed.apply(EditAction::Extrude)
        }
        Op::LoopCut(s) => {
            let sel = selection_for(ed.cage(), 1, s);
            select(ed, &sel);
            ed.apply(EditAction::LoopCut)
        }
        Op::Delete(m, s) => {
            let sel = selection_for(ed.cage(), *m, s);
            select(ed, &sel);
            ed.apply(EditAction::Delete)
        }
        Op::Crease(s) => {
            let sel = selection_for(ed.cage(), 1, s);
            select(ed, &sel);
            ed.apply(EditAction::ToggleCrease)
        }
    }
}

fn mode() -> impl Strategy<Value = SelectMode> {
    prop_oneof![
        Just(SelectMode::Vertex),
        Just(SelectMode::Edge),
        Just(SelectMode::Face)
    ]
}

fn kind_of(m: SelectMode) -> u8 {
    match m {
        SelectMode::Vertex => 0,
        SelectMode::Edge => 1,
        SelectMode::Face => 2,
    }
}

fn wild_index() -> impl Strategy<Value = usize> {
    prop_oneof![3 => 0usize..12, 1 => Just(usize::MAX), 1 => 10_000usize..10_010]
}

fn wild_selection() -> impl Strategy<Value = Selection> {
    prop_oneof![
        prop::collection::vec(wild_index(), 0..6).prop_map(Selection::Vertices),
        prop::collection::vec(wild_index(), 0..6).prop_map(Selection::Faces),
        prop::collection::vec((wild_index(), wild_index()), 0..6).prop_map(|v| Selection::Edges(
            v.into_iter().map(|(a, b)| EdgeKey::new(a, b)).collect()
        )),
    ]
}

fn wild_distance() -> impl Strategy<Value = f64> {
    prop_oneof![
        3 => -10.0f64..10.0,
        1 => Just(f64::NAN),
        1 => Just(f64::INFINITY),
        1 => Just(f64::NEG_INFINITY),
        1 => Just(f64::MAX),
        1 => Just(f64::MIN),
        1 => Just(-0.0),
    ]
}

proptest! {
    #[test]
    fn undo_and_redo_walk_through_every_snapshot(p in preset(), ops in prop::collection::vec(op(), 1..6)) {
        let mut ed = Editor::new(p.make());
        let mut snaps = vec![ed.cage().clone()];
        for o in &ops {
            if run(&mut ed, o) {
                snaps.push(ed.cage().clone());
            }
        }
        let n = snaps.len() - 1;
        prop_assert_eq!(ed.history().undo_len(), n);
        for k in 1..=n {
            let rev = ed.revision();
            prop_assert!(ed.apply(EditAction::Undo));
            prop_assert!(ed.revision() != rev);
            prop_assert!(same_cage(ed.cage(), &snaps[n - k]));
        }
        prop_assert!(!ed.apply(EditAction::Undo));
        for snap in &snaps[1..] {
            prop_assert!(ed.apply(EditAction::Redo));
            prop_assert!(same_cage(ed.cage(), snap));
        }
        prop_assert!(!ed.apply(EditAction::Redo));
    }

    #[test]
    fn single_op_undo_then_redo_is_exact(p in preset(), o in op()) {
        let mut ed = Editor::new(p.make());
        let before = ed.cage().clone();
        if run(&mut ed, &o) {
            let after = ed.cage().clone();
            prop_assert!(ed.apply(EditAction::Undo));
            prop_assert!(same_cage(ed.cage(), &before));
            prop_assert!(ed.apply(EditAction::Redo));
            prop_assert!(same_cage(ed.cage(), &after));
        }
    }

    #[test]
    fn a_new_op_after_undo_drops_the_redo_history(p in preset(), first in op(), second in op()) {
        let mut ed = Editor::new(p.make());
        if !run(&mut ed, &first) {
            return Ok(());
        }
        prop_assert!(ed.apply(EditAction::Undo));
        prop_assert!(ed.history().can_redo());
        if run(&mut ed, &second) {
            prop_assert!(!ed.history().can_redo());
            prop_assert_eq!(ed.history().redo_len(), 0);
            let c = ed.cage().clone();
            prop_assert!(!ed.apply(EditAction::Redo));
            prop_assert!(same_cage(ed.cage(), &c));
        }
    }

    #[test]
    fn disallowed_mode_changes_nothing(
        p in preset(), m in mode(), seeds in prop::collection::vec(0usize..32, 0..4),
        action in prop_oneof![Just(EditAction::Extrude), Just(EditAction::LoopCut), Just(EditAction::ToggleCrease)],
    ) {
        let mut ed = Editor::new(p.make());
        let sel = selection_for(ed.cage(), kind_of(m), &seeds);
        select(&mut ed, &sel);
        let (cage, rev, undo) = (ed.cage().clone(), ed.revision(), ed.history().undo_len());
        let notice = match action {
            EditAction::Extrude => Notice::ExtrudeNeedsFaces,
            EditAction::LoopCut => Notice::LoopCutNeedsEdges,
            _ => Notice::CreaseNeedsEdges,
        };
        let applied = ed.apply(action);
        if !action.available_in(m) || seeds.is_empty() {
            prop_assert!(!applied);
            prop_assert_eq!(ed.take_notice(), Some(notice));
            prop_assert!(same_cage(ed.cage(), &cage));
            prop_assert_eq!(ed.revision(), rev);
            prop_assert_eq!(ed.history().undo_len(), undo);
        }
    }

    #[test]
    fn deleting_every_face_is_refused_and_empty_selection_needs_one(
        p in preset(), m in mode(), seeds in prop::collection::vec(0usize..64, 0..5),
    ) {
        let mut ed = Editor::new(p.make());
        let sel = selection_for(ed.cage(), kind_of(m), &seeds);
        select(&mut ed, &sel);
        let reach = faces_of_selection(ed.cage(), &sel).len();
        let total = ed.cage().f.len();
        let (cage, rev, undo) = (ed.cage().clone(), ed.revision(), ed.history().undo_len());
        let applied = ed.apply(EditAction::Delete);
        let notice = ed.take_notice();
        if reach == 0 {
            prop_assert!(!applied);
            prop_assert_eq!(notice, Some(Notice::DeleteNeedsSelection));
        } else if reach >= total {
            prop_assert!(!applied);
            prop_assert_eq!(notice, Some(Notice::CannotDeleteAll));
        } else {
            prop_assert!(applied);
            prop_assert!(ed.cage().f.len() < total);
            prop_assert!(ed.selection().is_empty());
            prop_assert_eq!(ed.selection().mode(), m);
            prop_assert_eq!(notice, None);
            return Ok(());
        }
        prop_assert!(same_cage(ed.cage(), &cage));
        prop_assert_eq!(ed.revision(), rev);
        prop_assert_eq!(ed.history().undo_len(), undo);
    }

    #[test]
    fn select_all_then_delete_is_refused_in_every_mode(p in preset(), m in mode()) {
        let mut ed = Editor::new(p.make());
        ed.apply(EditAction::SetMode(m));
        ed.apply(EditAction::SelectAll);
        let cage = ed.cage().clone();
        prop_assert!(!ed.apply(EditAction::Delete));
        prop_assert_eq!(ed.take_notice(), Some(Notice::CannotDeleteAll));
        prop_assert!(same_cage(ed.cage(), &cage));
        prop_assert!(!ed.history().can_undo());
    }

    #[test]
    fn extrude_selects_the_new_faces_in_face_mode(p in preset(), seeds in prop::collection::vec(0usize..32, 1..4), dist in 0.1f64..1.2) {
        let mut ed = Editor::new(p.make());
        ed.set_extrude_distance(dist);
        let sel = selection_for(ed.cage(), 2, &seeds);
        select(&mut ed, &sel);
        let Selection::Faces(faces) = &sel else { unreachable!() };
        let expect = extrude_faces(ed.cage(), faces, dist).unwrap().faces;
        if ed.apply(EditAction::Extrude) {
            prop_assert_eq!(ed.selection().mode(), SelectMode::Face);
            prop_assert_eq!(ed.selection().items(), &Selection::Faces(expect));
        }
    }

    #[test]
    fn loop_cut_selects_the_new_edges_in_edge_mode(seeds in prop::collection::vec(0usize..40, 1..3)) {
        let mut ed = Editor::new(Preset::Cube.make());
        let sel = selection_for(ed.cage(), 1, &seeds);
        select(&mut ed, &sel);
        let Selection::Edges(edges) = &sel else { unreachable!() };
        let expect = core_loop_cut(ed.cage(), edges, None).unwrap().edges;
        prop_assert!(ed.apply(EditAction::LoopCut));
        prop_assert_eq!(ed.selection().mode(), SelectMode::Edge);
        prop_assert_eq!(ed.selection().items(), &Selection::Edges(expect));
    }

    #[test]
    fn crease_toggle_keeps_the_selection(p in preset(), seeds in prop::collection::vec(0usize..40, 1..4)) {
        let mut ed = Editor::new(p.make());
        let sel = selection_for(ed.cage(), 1, &seeds);
        select(&mut ed, &sel);
        prop_assert!(ed.apply(EditAction::ToggleCrease));
        prop_assert_eq!(ed.selection().items(), &sel);
        prop_assert_eq!(ed.selection().mode(), SelectMode::Edge);
        prop_assert!(ed.apply(EditAction::ToggleCrease));
        prop_assert!(ed.cage().creases.is_empty());
    }

    #[test]
    fn loop_cut_with_curve_midpoints_places_vertices_on_the_curve(seed in 0usize..40) {
        let mut ed = Editor::new(Preset::Cube.make());
        let n = ed.cage().v.len();
        let edge = edges_of(ed.cage())[seed % 12];
        select(&mut ed, &Selection::Edges(vec![edge]));
        let model = build_model(&ed.cage().v, &ed.cage().f, &BuildOptions::default()).unwrap();
        let mids = edge_midpoints(&model);
        prop_assert!(ed.loop_cut(Some(&mids)));
        let added: Vec<[u64; 3]> = ed.cage().v[n..].iter().map(|p| p.map(f64::to_bits)).collect();
        let want = mids[&edge].map(f64::to_bits);
        prop_assert!(added.contains(&want));
        for a in &added {
            prop_assert!(mids.values().any(|m| m.map(f64::to_bits) == *a));
        }
    }

    #[test]
    fn set_extrude_distance_clamps_and_ignores_non_finite(d in wild_distance()) {
        let mut ed = Editor::new(Preset::Cube.make());
        ed.set_extrude_distance(0.7);
        ed.set_extrude_distance(d);
        if d.is_finite() {
            prop_assert_eq!(ed.extrude_distance(), d.clamp(0.1, 1.2));
            prop_assert!(EXTRUDE_RANGE.contains(&ed.extrude_distance()));
        } else {
            prop_assert_eq!(ed.extrude_distance(), 0.7);
        }
        match clamp_extrude(d) {
            Some(x) => prop_assert!(d.is_finite() && EXTRUDE_RANGE.contains(&x)),
            None => prop_assert!(!d.is_finite()),
        }
    }

    #[test]
    fn drag_blocks_every_action_and_loop_cut(
        p in preset(), action in any_action(), cut in any::<bool>(),
    ) {
        let mut ed = Editor::new(p.make());
        ed.apply(EditAction::SetMode(SelectMode::Face));
        ed.press_element(Element::Face(0), false, [10.0, 10.0]);
        prop_assert!(ed.is_dragging());
        let (cage, rev, sel, hist) = (ed.cage().clone(), ed.revision(), ed.selection().clone(), ed.history().clone());
        let (lock, mirror, dist) = (ed.axis_lock(), ed.mirror(), ed.extrude_distance());
        let changed = if cut { ed.loop_cut(None) } else { ed.apply(action) };
        prop_assert!(!changed);
        prop_assert!(same_cage(ed.cage(), &cage));
        prop_assert_eq!(ed.revision(), rev);
        prop_assert_eq!(ed.selection(), &sel);
        prop_assert_eq!(ed.history(), &hist);
        prop_assert_eq!((ed.axis_lock(), ed.mirror(), ed.extrude_distance()), (lock, mirror, dist));
        prop_assert_eq!(ed.take_notice(), None);
        ed.release();
        prop_assert!(!ed.is_dragging());
    }

    #[test]
    fn ops_never_panic_on_out_of_range_selections(p in preset(), sel in wild_selection(), dist in wild_distance()) {
        let cage = p.make();
        let _ = ops::extrude(&cage, &sel, dist);
        let _ = ops::loop_cut(&cage, &sel, None);
        let _ = ops::delete(&cage, &sel);
        let _ = ops::toggle_crease(&cage, &sel);
        let _ = ops::loop_cut(&cage, &sel, Some(&HashMap::new()));
    }

    #[test]
    fn faces_of_selection_drops_out_of_range_and_duplicates(p in preset(), sel in wild_selection()) {
        let cage = p.make();
        let faces = faces_of_selection(&cage, &sel);
        prop_assert!(faces.iter().all(|&f| f < cage.f.len()));
        let mut sorted = faces.clone();
        sorted.sort_unstable();
        sorted.dedup();
        prop_assert_eq!(sorted.len(), faces.len());
        if let Selection::Faces(given) = &sel {
            let mut expect: Vec<usize> = Vec::new();
            for &f in given {
                if f < cage.f.len() && !expect.contains(&f) {
                    expect.push(f);
                }
            }
            prop_assert_eq!(faces, expect);
        }
    }
}

fn any_action() -> impl Strategy<Value = EditAction> {
    prop_oneof![
        Just(EditAction::Undo),
        Just(EditAction::Redo),
        Just(EditAction::SelectAll),
        Just(EditAction::ClearSelection),
        mode().prop_map(EditAction::SetMode),
        preset().prop_map(EditAction::NewShape),
        Just(EditAction::Extrude),
        Just(EditAction::LoopCut),
        Just(EditAction::Delete),
        Just(EditAction::ToggleCrease),
        any::<bool>().prop_map(EditAction::SetMirror),
        Just(EditAction::ToggleMirror),
    ]
}

#[test]
fn available_in_truth_table() {
    use EditAction::*;
    let all = [SelectMode::Vertex, SelectMode::Edge, SelectMode::Face];
    for m in all {
        assert_eq!(Extrude.available_in(m), m == SelectMode::Face);
        assert_eq!(LoopCut.available_in(m), m == SelectMode::Edge);
        assert_eq!(ToggleCrease.available_in(m), m == SelectMode::Edge);
        for a in [
            Undo,
            Redo,
            SelectAll,
            ClearSelection,
            SetMode(m),
            SetAxisLock(None),
            NewShape(Preset::Cube),
            Delete,
            SetMirror(true),
            ToggleMirror,
        ] {
            assert!(a.available_in(m), "{a:?} はどのモードでも使える");
        }
    }
}

#[test]
fn loop_cut_that_finds_no_ring_is_a_noop_for_ops() {
    let cage = Preset::Cube.make();
    let sel = Selection::Edges(vec![EdgeKey::new(900, 901)]);
    assert_eq!(ops::loop_cut(&cage, &sel, None), Ok(None));
}

#[test]
fn extrude_in_cube_top_face_adds_vertices_and_selects_the_new_face() {
    let mut ed = Editor::new(Preset::Cube.make());
    ed.apply(EditAction::SetMode(SelectMode::Face));
    ed.press_element(Element::Face(0), false, [0.0, 0.0]);
    ed.release();
    assert_eq!(DEFAULT_EXTRUDE, ed.extrude_distance());
    assert!(ed.apply(EditAction::Extrude));
    assert_eq!(ed.cage().v.len(), 12);
    assert_eq!(ed.cage().f.len(), 10);
    assert_eq!(ed.selection().len(), 1);
}

#[test]
fn notice_is_taken_once_and_cleared_by_the_next_apply() {
    let mut ed = Editor::new(Preset::Cube.make());
    assert!(!ed.apply(EditAction::Extrude));
    assert_eq!(ed.take_notice(), Some(Notice::ExtrudeNeedsFaces));
    assert_eq!(ed.take_notice(), None);

    assert!(!ed.apply(EditAction::Extrude));
    assert!(ed.apply(EditAction::SelectAll));
    assert_eq!(ed.take_notice(), None);
}

#[test]
fn loop_cut_clears_a_previous_notice() {
    let mut ed = Editor::new(Preset::Cube.make());
    assert!(!ed.apply(EditAction::Extrude));
    ed.apply(EditAction::SetMode(SelectMode::Edge));
    ed.apply(EditAction::SelectAll);
    ed.take_notice();
    assert!(!ed.apply(EditAction::Extrude));
    assert!(ed.loop_cut(None));
    assert_eq!(ed.take_notice(), None);
}

#[test]
fn notice_messages_are_non_empty_and_distinct() {
    let all = [
        Notice::ExtrudeNeedsFaces,
        Notice::LoopCutNeedsEdges,
        Notice::DeleteNeedsSelection,
        Notice::CannotDeleteAll,
        Notice::CreaseNeedsEdges,
        Notice::Failed,
        Notice::MirrorOn,
    ];
    let msgs: std::collections::HashSet<&str> = all.iter().map(|n| n.message()).collect();
    assert_eq!(msgs.len(), all.len());
    assert!(msgs.iter().all(|m| !m.is_empty()));
}

#[test]
fn a_cage_the_ops_cannot_handle_reports_failure_without_panicking() {
    let broken = CageModel {
        v: vec![[0.0; 3]; 2],
        f: vec![vec![0, 1, 5, 6]],
        creases: Default::default(),
    };
    let r = ops::extrude(&broken, &Selection::Faces(vec![0]), 0.4);
    assert!(matches!(r, Err(Notice::Failed)));
}
