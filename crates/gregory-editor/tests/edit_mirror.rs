mod common;

use std::collections::HashSet;

use common::preset;
use gregory_core::{CageModel, DEFAULT_MIRROR_EPS, Preset, mirror_map};
use gregory_editor::editing::drag::{Follow, MoveSession};
use gregory_editor::editing::gizmo::Constraint;
use gregory_editor::editing::mirror::{mirror_drivers, mirror_pairs, reflect_x};
use proptest::prelude::*;

// 0.5 刻みの格子点。x の符号を反転した位置と一致しうるので、対が多く出る。
fn grid_point() -> impl Strategy<Value = [f64; 3]> {
    let c = || (-4i32..=4).prop_map(|i| f64::from(i) / 2.0);
    [c(), c(), c()]
}

fn grid_points() -> impl Strategy<Value = Vec<[f64; 3]>> {
    prop::collection::vec(grid_point(), 0..14)
}

fn unique_points() -> impl Strategy<Value = Vec<[f64; 3]>> {
    grid_points().prop_map(|v| {
        let mut seen = HashSet::new();
        v.into_iter()
            .filter(|p| seen.insert(p.map(f64::to_bits)))
            .collect()
    })
}

fn cage_of(v: Vec<[f64; 3]>) -> CageModel {
    CageModel {
        v,
        f: Vec::new(),
        creases: HashSet::new(),
    }
}

fn finite_delta() -> impl Strategy<Value = [f64; 3]> {
    let c = || -5.0f64..5.0;
    [c(), c(), c()]
}

proptest! {
    #[test]
    fn pairs_are_symmetric_and_a_subset_of_mirror_map(v in grid_points()) {
        let pairs = mirror_pairs(&v, DEFAULT_MIRROR_EPS);
        let mm = mirror_map(&v, DEFAULT_MIRROR_EPS);
        prop_assert_eq!(pairs.len(), v.len());
        for (i, p) in pairs.iter().enumerate() {
            if let Some(j) = *p {
                prop_assert_eq!(pairs[j], Some(i));
                prop_assert_eq!(mm[i], Some(j));
            }
        }
    }

    #[test]
    fn vertices_on_the_mirror_plane_pair_with_themselves(v in unique_points()) {
        let pairs = mirror_pairs(&v, DEFAULT_MIRROR_EPS);
        for (i, p) in v.iter().enumerate() {
            if p[0] == 0.0 {
                prop_assert_eq!(pairs[i], Some(i));
            }
        }
    }

    #[test]
    fn unique_points_pair_with_their_reflection(v in unique_points()) {
        let pairs = mirror_pairs(&v, DEFAULT_MIRROR_EPS);
        for (i, p) in v.iter().enumerate() {
            let want = v.iter().position(|q| q[0] == -p[0] && q[1] == p[1] && q[2] == p[2]);
            prop_assert_eq!(pairs[i], want);
        }
    }

    #[test]
    fn duplicate_vertex_does_not_steal_other_pairs(k in 0usize..8) {
        let cube = Preset::Cube.make().v;
        let base = mirror_pairs(&cube, DEFAULT_MIRROR_EPS);
        let m = base[k].unwrap();
        let mut v = cube.clone();
        v.push(cube[k]);
        let pairs = mirror_pairs(&v, DEFAULT_MIRROR_EPS);
        prop_assert_eq!(pairs[k], None);
        prop_assert_eq!(pairs[8], Some(m));
        prop_assert_eq!(pairs[m], Some(8));
        for i in (0..8).filter(|&i| i != k && i != m) {
            prop_assert_eq!(pairs[i], base[i]);
        }
    }

    #[test]
    fn drivers_keep_the_smaller_of_a_pair(
        v in unique_points(), picks in prop::collection::vec(0usize..16, 0..20),
    ) {
        let pairs = mirror_pairs(&v, DEFAULT_MIRROR_EPS);
        let out = mirror_drivers(&picks, &pairs);
        let input: HashSet<usize> = picks.iter().copied().collect();
        let outset: HashSet<usize> = out.iter().copied().collect();
        prop_assert_eq!(outset.len(), out.len());
        prop_assert!(outset.is_subset(&input));
        let mut first_seen = Vec::new();
        for &x in &picks {
            if !first_seen.contains(&x) {
                first_seen.push(x);
            }
        }
        let expected_order: Vec<usize> = first_seen.iter().copied().filter(|x| outset.contains(x)).collect();
        prop_assert_eq!(&out, &expected_order);
        for &x in &input {
            let pair = pairs.get(x).copied().flatten();
            match pair {
                Some(m) if m != x && input.contains(&m) => {
                    prop_assert_eq!(outset.contains(&x), x < m);
                    prop_assert!(!(outset.contains(&x) && outset.contains(&m)));
                }
                _ => prop_assert!(outset.contains(&x)),
            }
        }
    }

    #[test]
    fn mirrored_session_follows_the_rules(
        v in grid_points(), picks in prop::collection::vec(0usize..18, 0..10), d in finite_delta(),
    ) {
        let cage = cage_of(v);
        let pairs = mirror_pairs(&cage.v, DEFAULT_MIRROR_EPS);
        let s = MoveSession::mirrored(&cage, &picks, &pairs, Constraint::Free);
        let idx = s.indices();
        prop_assert!(idx.iter().all(|&i| i < cage.v.len()));
        prop_assert_eq!(idx.iter().copied().collect::<HashSet<_>>().len(), idx.len());
        prop_assert_eq!(s.start().len(), idx.len());
        prop_assert_eq!(s.follow().len(), idx.len());
        let pos = s.positions(d);
        prop_assert_eq!(pos.len(), idx.len());
        let mut drivers = Vec::new();
        for (k, rule) in s.follow().iter().enumerate() {
            let start = s.start()[k];
            match *rule {
                Follow::Translate => {
                    drivers.push(start);
                    prop_assert_eq!(pos[k], [start[0] + d[0], start[1] + d[1], start[2] + d[2]]);
                }
                Follow::PinX => {
                    drivers.push(start);
                    prop_assert_eq!(pos[k][0], 0.0);
                    prop_assert_eq!(pos[k][1], start[1] + d[1]);
                    prop_assert_eq!(pos[k][2], start[2] + d[2]);
                }
                Follow::Reflect(j) => {
                    prop_assert!(j < k);
                    prop_assert_eq!(pos[k], reflect_x(pos[j]));
                    prop_assert_eq!(pairs[idx[k]], Some(idx[j]));
                }
            }
        }
        let want = if drivers.is_empty() {
            [0.0; 3]
        } else {
            let n = drivers.len() as f64;
            [0, 1, 2].map(|c| drivers.iter().map(|p| p[c]).sum::<f64>() / n)
        };
        for (got, want) in s.center().iter().zip(want) {
            prop_assert!((got - want).abs() < 1e-9);
        }
        for &x in &picks {
            if x < cage.v.len() && pairs[x].is_none() {
                prop_assert!(idx.contains(&x));
            }
        }
    }

    #[test]
    fn mirrored_session_ignores_non_finite_delta(
        p in preset(), picks in prop::collection::vec(0usize..8, 1..4), axis in 0usize..3,
        bad in prop_oneof![Just(f64::NAN), Just(f64::INFINITY), Just(f64::NEG_INFINITY)],
    ) {
        let mut cage = p.make();
        let pairs = mirror_pairs(&cage.v, DEFAULT_MIRROR_EPS);
        let s = MoveSession::mirrored(&cage, &picks, &pairs, Constraint::Free);
        let mut d = [0.5; 3];
        d[axis] = bad;
        let before = cage.clone();
        prop_assert!(!s.apply(&mut cage, d));
        prop_assert_eq!(cage, before);
    }

    #[test]
    fn symmetric_cage_stays_symmetric_after_moving_one_vertex(p in preset(), pick in 0usize..8, d in finite_delta()) {
        let mut cage = p.make();
        let pick = pick % cage.v.len();
        let pairs = mirror_pairs(&cage.v, DEFAULT_MIRROR_EPS);
        let s = MoveSession::mirrored(&cage, &[pick], &pairs, Constraint::Free);
        prop_assert!(s.apply(&mut cage, d));
        for (i, p) in pairs.iter().enumerate() {
            if let Some(j) = *p {
                prop_assert_eq!(cage.v[j], reflect_x(cage.v[i]));
            }
        }
    }
}

#[test]
fn cube_has_a_pair_for_every_vertex() {
    let v = Preset::Cube.make().v;
    let pairs = mirror_pairs(&v, DEFAULT_MIRROR_EPS);
    for (i, p) in pairs.iter().enumerate() {
        let j = p.expect("立方体の全頂点は対を持つ");
        assert_eq!(v[j], reflect_x(v[i]));
        assert_ne!(i, j);
    }
}

#[test]
fn pair_drivers_keep_only_the_smaller_index() {
    let pairs = [Some(1), Some(0), Some(2), None];
    assert_eq!(mirror_drivers(&[1, 0], &pairs), vec![0]);
    assert_eq!(mirror_drivers(&[1], &pairs), vec![1]);
    assert_eq!(mirror_drivers(&[3, 2, 3, 1], &pairs), vec![3, 2, 1]);
}

#[test]
fn moving_a_cube_vertex_moves_its_pair_as_a_reflection() {
    let mut cage = Preset::Cube.make();
    let pairs = mirror_pairs(&cage.v, DEFAULT_MIRROR_EPS);
    let s = MoveSession::mirrored(&cage, &[0], &pairs, Constraint::Free);
    assert_eq!(s.indices(), &[0, 1]);
    assert!(s.apply(&mut cage, [0.25, 0.5, 0.0]));
    assert_eq!(cage.v[0], [-0.75, -0.5, 1.0]);
    assert_eq!(cage.v[1], [0.75, -0.5, 1.0]);
}
