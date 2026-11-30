//! ケージの編集の前後の差分。元に戻す・やり直しで、ケージ全体の複製を持たずに前後を組み立て直す。

use std::collections::HashSet;

use gregory_core::{CageModel, EdgeKey, Vec3, edge_map};

use super::history::same_bits;
use super::seq_diff::{Direction, SeqDiff};

/// 折れ目の集合の差分。`removed` は前のケージの番号、`added` は後ろのケージの番号で、どちらも昇順。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CreaseDiff {
    removed: Vec<EdgeKey>,
    added: Vec<EdgeKey>,
}

impl CreaseDiff {
    pub fn removed(&self) -> &[EdgeKey] {
        &self.removed
    }

    pub fn added(&self) -> &[EdgeKey] {
        &self.added
    }

    pub fn is_empty(&self) -> bool {
        self.removed.is_empty() && self.added.is_empty()
    }

    fn sides(&self, direction: Direction) -> (&[EdgeKey], &[EdgeKey]) {
        match direction {
            Direction::Forward => (&self.removed, &self.added),
            Direction::Backward => (&self.added, &self.removed),
        }
    }
}

/// 押し出し・ループ分割・削除のような、頂点と面の数や番号が変わる編集の差分。
///
/// 頂点の列と面の列は、それぞれ変わった区間だけを持つ。区間の外の頂点は位置も順序も変わらず、
/// 区間の外の面は頂点の番号を頂点の対応で付け替えたものになる。
#[derive(Clone, Debug, PartialEq)]
pub struct CageDiff {
    vertices: SeqDiff<Vec3>,
    faces: SeqDiff<Vec<usize>>,
    creases: CreaseDiff,
}

impl CageDiff {
    /// `before` から `after` への差分。
    pub fn between(before: &CageModel, after: &CageModel) -> Self {
        let vertices = SeqDiff::between(&before.v, &after.v, |i, j| {
            same_bits(before.v[i], after.v[j])
        });
        let forward = vertices.index_map(Direction::Forward);
        let mapped: Vec<Option<Vec<usize>>> = before
            .f
            .iter()
            .map(|face| remap_face(face, &forward))
            .collect();
        let faces = SeqDiff::between(&before.f, &after.f, |i, j| {
            mapped[i].as_deref() == Some(&after.f[j][..])
        });
        let mut kept = HashSet::new();
        let mut removed = Vec::new();
        for &k in &before.creases {
            match remap_key(k, &forward).filter(|m| after.creases.contains(m)) {
                Some(m) => {
                    kept.insert(m);
                }
                None => removed.push(k),
            }
        }
        let mut added: Vec<EdgeKey> = after.creases.difference(&kept).copied().collect();
        removed.sort_unstable();
        added.sort_unstable();
        Self {
            vertices,
            faces,
            creases: CreaseDiff { removed, added },
        }
    }

    pub fn vertices(&self) -> &SeqDiff<Vec3> {
        &self.vertices
    }

    pub fn faces(&self) -> &SeqDiff<Vec<usize>> {
        &self.faces
    }

    pub fn creases(&self) -> &CreaseDiff {
        &self.creases
    }

    pub fn is_empty(&self) -> bool {
        self.vertices.is_empty() && self.faces.is_empty() && self.creases.is_empty()
    }

    /// 編集後のケージにする。ケージが編集前の想定と合わなければ何もせず偽を返す。
    pub fn apply(&self, cage: &mut CageModel) -> bool {
        self.rebuild(cage, Direction::Forward)
    }

    /// 編集前のケージにする。ケージが編集後の想定と合わなければ何もせず偽を返す。
    pub fn revert(&self, cage: &mut CageModel) -> bool {
        self.rebuild(cage, Direction::Backward)
    }

    fn rebuild(&self, cage: &mut CageModel, direction: Direction) -> bool {
        let Some(next) = self.rebuilt(cage, direction) else {
            return false;
        };
        *cage = next;
        true
    }

    fn rebuilt(&self, cage: &CageModel, direction: Direction) -> Option<CageModel> {
        let map = self.vertices.index_map(direction);
        let v =
            self.vertices
                .rebuild(direction, &cage.v, |&a, &b| same_bits(a, b), |&p| Some(p))?;
        let f = self.faces.rebuild(
            direction,
            &cage.f,
            |a, b| a == b,
            |face| remap_face(face, &map),
        )?;
        let (take, put) = self.creases.sides(direction);
        if !take.iter().all(|k| cage.creases.contains(k)) {
            return None;
        }
        let take: HashSet<EdgeKey> = take.iter().copied().collect();
        let mut creases = HashSet::with_capacity(cage.creases.len() + put.len());
        for &k in cage.creases.iter().filter(|k| !take.contains(k)) {
            creases.insert(remap_key(k, &map)?);
        }
        creases.extend(put.iter().copied());
        Some(CageModel { v, f, creases })
    }
}

fn remap_face(face: &[usize], map: &[Option<usize>]) -> Option<Vec<usize>> {
    face.iter()
        .map(|&i| map.get(i).copied().flatten())
        .collect()
}

fn remap_key(k: EdgeKey, map: &[Option<usize>]) -> Option<EdgeKey> {
    let a = map.get(k.a()).copied().flatten()?;
    let b = map.get(k.b()).copied().flatten()?;
    Some(EdgeKey::new(a, b))
}

/// 折れ目の切り替え。状態の変わった辺の集合（昇順、重複なし）だけを持ち、当てるたびにそれらの辺の状態を反転する。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CreaseToggle {
    edges: Vec<EdgeKey>,
}

impl CreaseToggle {
    pub fn new(edges: impl IntoIterator<Item = EdgeKey>) -> Self {
        let mut edges: Vec<EdgeKey> = edges.into_iter().collect();
        edges.sort_unstable();
        edges.dedup();
        Self { edges }
    }

    /// 折れ目の集合 `before` と `after` で、状態の違う辺。
    pub fn between(before: &HashSet<EdgeKey>, after: &HashSet<EdgeKey>) -> Self {
        Self::new(before.symmetric_difference(after).copied())
    }

    pub fn edges(&self) -> &[EdgeKey] {
        &self.edges
    }

    pub fn is_empty(&self) -> bool {
        self.edges.is_empty()
    }

    /// 辺の状態を反転する。ケージにない辺は飛ばす。
    pub fn toggle(&self, cage: &mut CageModel) {
        let edges = edge_map(&cage.f);
        for &k in self.edges.iter().filter(|&&k| edges.contains(k)) {
            if !cage.creases.remove(&k) {
                cage.creases.insert(k);
            }
        }
    }
}
