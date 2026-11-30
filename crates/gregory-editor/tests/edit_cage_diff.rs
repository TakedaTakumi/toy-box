mod common;

use std::collections::HashSet;

use common::{Op, chain, edges_of, op, preset, run_op, same_cage};
use gregory_core::{CageModel, EdgeKey, Preset, Selection};
use gregory_editor::editing::cage_diff::{CageDiff, CreaseToggle};
use gregory_editor::editing::history::Command;
use gregory_editor::editing::ops;
use proptest::prelude::*;

fn ops_list() -> impl Strategy<Value = Vec<Op>> {
    prop::collection::vec(op(), 1..6)
}

fn weird_f64() -> impl Strategy<Value = f64> {
    prop_oneof![
        4 => -3.0f64..3.0,
        1 => any::<u64>().prop_map(f64::from_bits),
        1 => Just(f64::NAN),
        1 => Just(-0.0),
    ]
}

// 範囲外の番号・重複・空の面を含む、不正なケージ。
fn garbage_cage() -> impl Strategy<Value = CageModel> {
    (0usize..7).prop_flat_map(|n| {
        let idx = 0..n + 3;
        (
            prop::collection::vec([weird_f64(), weird_f64(), weird_f64()], n),
            prop::collection::vec(prop::collection::vec(idx.clone(), 0..5), 0..6),
            prop::collection::vec((idx.clone(), idx), 0..5),
        )
            .prop_map(|(v, f, c)| CageModel {
                v,
                f,
                creases: c.into_iter().map(|(a, b)| EdgeKey::new(a, b)).collect(),
            })
    })
}

fn creases(keys: &[(usize, usize)]) -> HashSet<EdgeKey> {
    keys.iter().map(|&(a, b)| EdgeKey::new(a, b)).collect()
}

proptest! {
    #[test]
    fn diff_roundtrips_through_apply_and_revert(p in preset(), ops in ops_list()) {
        for (b, a) in chain(&p.make(), &ops) {
            let d = CageDiff::between(&b, &a);
            let mut x = b.clone();
            prop_assert!(d.apply(&mut x));
            prop_assert!(same_cage(&x, &a));
            let mut y = a.clone();
            prop_assert!(d.revert(&mut y));
            prop_assert!(same_cage(&y, &b));
        }
    }

    #[test]
    fn diff_of_equal_cages_is_empty_and_harmless(p in preset(), ops in ops_list()) {
        for (_, a) in chain(&p.make(), &ops) {
            let d = CageDiff::between(&a, &a);
            prop_assert!(d.is_empty());
            let mut x = a.clone();
            prop_assert!(d.apply(&mut x) && d.revert(&mut x));
            prop_assert!(same_cage(&x, &a));
        }
    }

    #[test]
    fn extrude_diff_only_inserts_vertices(p in preset(), face in 0usize..8, dist in 0.1f64..1.2) {
        let b = p.make();
        let sel = Selection::Faces(vec![face % b.f.len()]);
        let a = ops::extrude(&b, &sel, dist).unwrap().unwrap().cage;
        let d = CageDiff::between(&b, &a);
        prop_assert!(!d.vertices().hunks().is_empty());
        prop_assert!(d.vertices().hunks().iter().all(|h| h.removed().is_empty()));
        prop_assert!(matches!(Command::edit_mesh(&b, &a), Some(Command::EditMesh(_))));
    }

    #[test]
    fn loop_cut_diff_only_inserts_vertices(edge in 0usize..40) {
        let b = Preset::Cube.make();
        let keys = edges_of(&b);
        let sel = Selection::Edges(vec![keys[edge % keys.len()]]);
        let a = ops::loop_cut(&b, &sel, None).unwrap().unwrap().cage;
        let d = CageDiff::between(&b, &a);
        prop_assert!(!d.vertices().hunks().is_empty());
        prop_assert!(d.vertices().hunks().iter().all(|h| h.removed().is_empty()));
        prop_assert!(matches!(Command::edit_mesh(&b, &a), Some(Command::EditMesh(_))));
    }

    #[test]
    fn delete_diff_never_inserts(p in preset(), kind in 0u8..3, seeds in prop::collection::vec(0usize..64, 1..3)) {
        let b = p.make();
        let sel = common::selection_for(&b, kind, &seeds);
        if let Ok(Some(out)) = ops::delete(&b, &sel) {
            let d = CageDiff::between(&b, &out.cage);
            prop_assert!(d.vertices().hunks().iter().all(|h| h.inserted().is_empty()));
            prop_assert!(d.faces().hunks().iter().all(|h| h.inserted().is_empty()));
            prop_assert!(matches!(Command::edit_mesh(&b, &out.cage), Some(Command::EditMesh(_))));
        }
    }

    #[test]
    fn crease_command_toggles_exactly_the_symmetric_difference(
        p in preset(), pre in prop::collection::vec(0usize..64, 0..4), seeds in prop::collection::vec(0usize..64, 1..4),
    ) {
        let mut b = p.make();
        let keys = edges_of(&b);
        b.creases = pre.iter().map(|&s| keys[s % keys.len()]).collect();
        let a = run_op(&b, &Op::Crease(seeds));
        let Some(a) = a else { return Ok(()); };
        let Some(Command::ToggleCreases(t)) = Command::toggle_creases(&b, &a) else {
            return Err(TestCaseError::fail("toggle_creases は ToggleCreases を返す"));
        };
        let expected: HashSet<EdgeKey> = b.creases.symmetric_difference(&a.creases).copied().collect();
        prop_assert_eq!(t.edges().iter().copied().collect::<HashSet<_>>(), expected);
        let mut x = b.clone();
        Command::ToggleCreases(t.clone()).apply(&mut x);
        prop_assert!(same_cage(&x, &a));
        Command::ToggleCreases(t).revert(&mut x);
        prop_assert!(same_cage(&x, &b));
    }

    #[test]
    fn apply_to_a_cage_with_other_vertex_count_fails_untouched(p in preset(), q in preset(), ops in ops_list()) {
        for (b, a) in chain(&p.make(), &ops) {
            let d = CageDiff::between(&b, &a);
            let other = q.make();
            if other.v.len() != b.v.len() {
                let mut x = other.clone();
                prop_assert!(!d.apply(&mut x));
                prop_assert!(same_cage(&x, &other));
            }
            if other.v.len() != a.v.len() {
                let mut x = other.clone();
                prop_assert!(!d.revert(&mut x));
                prop_assert!(same_cage(&x, &other));
            }
        }
    }

    // 差分を別のケージに当てたとき、偽なら少しも変わらず、真なら panic せずに終わる。
    #[test]
    fn apply_and_revert_on_unrelated_cages_never_half_change(p in preset(), q in preset(), ops in ops_list(), ops2 in ops_list()) {
        let target = chain(&q.make(), &ops2).pop().map_or_else(|| q.make(), |(_, a)| a);
        for (b, a) in chain(&p.make(), &ops) {
            let d = CageDiff::between(&b, &a);
            for forward in [true, false] {
                let mut x = target.clone();
                let ok = if forward { d.apply(&mut x) } else { d.revert(&mut x) };
                if !ok {
                    prop_assert!(same_cage(&x, &target));
                }
            }
        }
    }

    #[test]
    fn apply_with_a_perturbed_removed_vertex_fails_untouched(p in preset(), ops in ops_list(), dx in 0.5f64..2.0) {
        for (b, a) in chain(&p.make(), &ops) {
            let d = CageDiff::between(&b, &a);
            let Some(h) = d.vertices().hunks().iter().find(|h| !h.removed().is_empty()) else { continue };
            let mut x = b.clone();
            x.v[h.old_start()][0] += dx;
            let before = x.clone();
            prop_assert!(!d.apply(&mut x));
            prop_assert!(same_cage(&x, &before));
        }
    }

    #[test]
    fn revert_without_an_added_crease_fails_untouched(p in preset(), seeds in prop::collection::vec(0usize..64, 1..4)) {
        let b = p.make();
        let a = run_op(&b, &Op::Crease(seeds)).unwrap();
        let d = CageDiff::between(&b, &a);
        prop_assert!(!d.creases().added().is_empty());
        let mut x = a.clone();
        x.creases.remove(&d.creases().added()[0]);
        let before = x.clone();
        prop_assert!(!d.revert(&mut x));
        prop_assert!(same_cage(&x, &before));
    }

    #[test]
    fn crease_toggle_twice_restores_the_cage(
        p in preset(), pre in prop::collection::vec(0usize..64, 0..5), seeds in prop::collection::vec(0usize..64, 0..5),
    ) {
        let mut cage = p.make();
        let keys = edges_of(&cage);
        cage.creases = pre.iter().map(|&s| keys[s % keys.len()]).collect();
        let t = CreaseToggle::new(seeds.iter().map(|&s| keys[s % keys.len()]));
        let mut x = cage.clone();
        t.toggle(&mut x);
        t.toggle(&mut x);
        prop_assert!(same_cage(&x, &cage));
    }

    #[test]
    fn crease_toggle_ignores_edges_not_in_the_cage(p in preset(), a in 100usize..200, b in 100usize..200) {
        let cage = p.make();
        let mut x = cage.clone();
        CreaseToggle::new([EdgeKey::new(a, b)]).toggle(&mut x);
        prop_assert!(same_cage(&x, &cage));
    }

    #[test]
    fn crease_toggle_new_sorts_and_dedups(pairs in prop::collection::vec((0usize..6, 0usize..6), 0..12)) {
        let keys: Vec<EdgeKey> = pairs.iter().map(|&(a, b)| EdgeKey::new(a, b)).collect();
        let t = CreaseToggle::new(keys.clone());
        let mut expected = keys;
        expected.sort_unstable();
        expected.dedup();
        prop_assert_eq!(t.edges(), &expected[..]);
        prop_assert_eq!(t.is_empty(), expected.is_empty());
    }

    #[test]
    fn crease_toggle_between_is_the_symmetric_difference(
        a in prop::collection::vec((0usize..5, 0usize..5), 0..8), b in prop::collection::vec((0usize..5, 0usize..5), 0..8),
    ) {
        let (a, b) = (creases(&a), creases(&b));
        let t = CreaseToggle::between(&a, &b);
        let expected: HashSet<EdgeKey> = a.symmetric_difference(&b).copied().collect();
        prop_assert_eq!(t.edges().iter().copied().collect::<HashSet<_>>(), expected);
    }

    // 不正なケージ（NaN・範囲外の番号など）の間でも、往復はビット単位で成り立つ。
    #[test]
    fn garbage_cages_roundtrip_bit_exactly(b in garbage_cage(), a in garbage_cage()) {
        let d = CageDiff::between(&b, &a);
        let mut x = b.clone();
        prop_assert!(d.apply(&mut x));
        prop_assert!(same_cage(&x, &a));
        let mut y = a.clone();
        prop_assert!(d.revert(&mut y));
        prop_assert!(same_cage(&y, &b));
    }

    #[test]
    fn nan_vertices_survive_edits_and_roundtrip(p in preset(), at in 0usize..8, bits in any::<u64>(), ops in ops_list()) {
        let mut start = p.make();
        let n = start.v.len();
        start.v[at % n][1] = f64::from_bits(bits);
        start.v[(at + 1) % n][0] = f64::NAN;
        for (b, a) in chain(&start, &ops) {
            let d = CageDiff::between(&b, &a);
            let mut x = b.clone();
            prop_assert!(d.apply(&mut x));
            prop_assert!(same_cage(&x, &a));
            prop_assert!(d.revert(&mut x));
            prop_assert!(same_cage(&x, &b));
        }
    }
}

#[test]
fn removed_crease_missing_from_the_cage_fails_untouched() {
    let b = {
        let mut c = Preset::Plane.make();
        c.creases = creases(&[(0, 1)]);
        c
    };
    let a = ops::delete(&b, &Selection::Faces(vec![0]))
        .unwrap()
        .unwrap()
        .cage;
    let d = CageDiff::between(&b, &a);
    assert!(!d.creases().removed().is_empty());
    let mut x = b.clone();
    x.creases.clear();
    assert!(!d.apply(&mut x));
    assert!(same_cage(
        &x,
        &CageModel {
            creases: HashSet::new(),
            ..b.clone()
        }
    ));
    let mut ok = b.clone();
    assert!(d.apply(&mut ok) && same_cage(&ok, &a));
}
