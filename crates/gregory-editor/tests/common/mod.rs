#![allow(dead_code)]

use gregory_core::{CageModel, EdgeKey, PRESETS, Preset, Selection, edge_map};
use gregory_editor::editing::ops;
use proptest::prelude::*;

pub fn preset() -> impl Strategy<Value = Preset> {
    (0..PRESETS.len()).prop_map(|i| PRESETS[i])
}

pub fn edges_of(cage: &CageModel) -> Vec<EdgeKey> {
    edge_map(&cage.f).keys().collect()
}

/// 頂点は to_bits、面は完全一致、折れ目は集合として等しいか。
pub fn same_cage(a: &CageModel, b: &CageModel) -> bool {
    a.v.len() == b.v.len()
        && a.v
            .iter()
            .zip(&b.v)
            .all(|(p, q)| p.iter().zip(q).all(|(x, y)| x.to_bits() == y.to_bits()))
        && a.f == b.f
        && a.creases == b.creases
}

/// 選択の種類と、番号を要素数で割った余りで選ぶ要素（乱数の種）で表す編集操作。
#[derive(Clone, Debug)]
pub enum Op {
    Extrude(Vec<usize>, f64),
    LoopCut(Vec<usize>),
    Delete(u8, Vec<usize>),
    Crease(Vec<usize>),
}

pub fn op() -> impl Strategy<Value = Op> {
    let seeds = || prop::collection::vec(0usize..64, 1..4);
    prop_oneof![
        (seeds(), 0.1f64..1.2).prop_map(|(s, d)| Op::Extrude(s, d)),
        seeds().prop_map(Op::LoopCut),
        (0u8..3, seeds()).prop_map(|(m, s)| Op::Delete(m, s)),
        seeds().prop_map(Op::Crease),
    ]
}

fn pick<T: Clone>(all: &[T], seeds: &[usize]) -> Vec<T> {
    if all.is_empty() {
        return Vec::new();
    }
    seeds.iter().map(|&s| all[s % all.len()].clone()).collect()
}

/// 種から重複なしで選んだ選択。
pub fn selection_for(cage: &CageModel, kind: u8, seeds: &[usize]) -> Selection {
    match kind {
        0 => {
            let all: Vec<usize> = (0..cage.v.len()).collect();
            Selection::Vertices(unique(pick(&all, seeds)))
        }
        1 => Selection::Edges(unique(pick(&edges_of(cage), seeds))),
        _ => {
            let all: Vec<usize> = (0..cage.f.len()).collect();
            Selection::Faces(unique(pick(&all, seeds)))
        }
    }
}

fn unique<T: PartialEq>(items: Vec<T>) -> Vec<T> {
    let mut out: Vec<T> = Vec::new();
    for x in items {
        if !out.contains(&x) {
            out.push(x);
        }
    }
    out
}

/// 操作を ops で実行し、ケージが変わったときだけ新しいケージを返す。
pub fn run_op(cage: &CageModel, op: &Op) -> Option<CageModel> {
    let result = match op {
        Op::Extrude(s, d) => ops::extrude(cage, &selection_for(cage, 2, s), *d),
        Op::LoopCut(s) => ops::loop_cut(cage, &selection_for(cage, 1, s), None),
        Op::Delete(m, s) => ops::delete(cage, &selection_for(cage, *m, s)),
        Op::Crease(s) => ops::toggle_crease(cage, &selection_for(cage, 1, s)),
    };
    result.ok().flatten().map(|o| o.cage)
}

/// 操作を何回か続けて行い、変わった段ごとの (前, 後) を返す。
pub fn chain(start: &CageModel, ops: &[Op]) -> Vec<(CageModel, CageModel)> {
    let mut cur = start.clone();
    let mut out = Vec::new();
    for o in ops {
        if let Some(next) = run_op(&cur, o) {
            out.push((cur.clone(), next.clone()));
            cur = next;
        }
    }
    out
}
