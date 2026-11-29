//! x=0 の面についてのミラー編集：頂点の対、要素の対、移動で動かす頂点の選び方。

use std::collections::{HashMap, HashSet};

use gregory_core::{CageModel, DEFAULT_MIRROR_EPS, EdgeKey, Vec3, edge_map, mirror_map};

use super::selection::Element;

/// `mirror_map` の結果のうち、互いに相手を指し合う組だけを対にする。x=0 上の頂点は自分自身と対になる。
///
/// 同じ位置に重なった頂点があると `mirror_map` は片方だけを指すため、指し返されない頂点は対を持たない。
pub fn mirror_pairs(v: &[Vec3], eps: f64) -> Vec<Option<usize>> {
    let mm = mirror_map(v, eps);
    mm.iter()
        .enumerate()
        .map(|(i, &m)| m.filter(|&j| mm.get(j).copied().flatten() == Some(i)))
        .collect()
}

/// 移動で位置を決める頂点。対の両方が含まれるときは番号の小さい方だけを残す（順序は保ち、重複は除く）。
pub fn mirror_drivers(vertices: &[usize], pairs: &[Option<usize>]) -> Vec<usize> {
    let set: HashSet<usize> = vertices.iter().copied().collect();
    let mut seen = HashSet::new();
    vertices
        .iter()
        .copied()
        .filter(|&v| seen.insert(v))
        .filter(|&v| {
            !matches!(pairs.get(v).copied().flatten(),
                Some(m) if m < v && set.contains(&m))
        })
        .collect()
}

/// x=0 の面で映した位置。
pub fn reflect_x(p: Vec3) -> Vec3 {
    [-p[0], p[1], p[2]]
}

/// ケージの要素とミラーの対の要素を引く表。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct MirrorIndex {
    pairs: Vec<Option<usize>>,
    edges: HashSet<EdgeKey>,
    /// 頂点の番号を昇順に並べた列から、その頂点を持つ最初の面。
    faces: HashMap<Vec<usize>, usize>,
}

impl MirrorIndex {
    pub fn new(cage: &CageModel) -> Self {
        let mut faces = HashMap::new();
        for (fi, face) in cage.f.iter().enumerate() {
            faces.entry(sorted(face)).or_insert(fi);
        }
        Self {
            pairs: mirror_pairs(&cage.v, DEFAULT_MIRROR_EPS),
            edges: edge_map(&cage.f).keys().collect(),
            faces,
        }
    }

    pub fn pairs(&self) -> &[Option<usize>] {
        &self.pairs
    }

    /// 要素のミラーの対。対がないか、映した要素がケージにないときは `None`。`cage` は表を作ったときのケージ。
    pub fn element(&self, cage: &CageModel, element: Element) -> Option<Element> {
        match element {
            Element::Vertex(v) => self.pair(v).map(Element::Vertex),
            Element::Edge(k) => {
                let m = EdgeKey::new(self.pair(k.a())?, self.pair(k.b())?);
                self.edges.contains(&m).then_some(Element::Edge(m))
            }
            Element::Face(fi) => {
                let want: Vec<usize> = cage
                    .f
                    .get(fi)?
                    .iter()
                    .map(|&v| self.pair(v))
                    .collect::<Option<_>>()?;
                self.faces.get(&sorted(&want)).copied().map(Element::Face)
            }
        }
    }

    fn pair(&self, v: usize) -> Option<usize> {
        self.pairs.get(v).copied().flatten()
    }
}

fn sorted(face: &[usize]) -> Vec<usize> {
    let mut key = face.to_vec();
    key.sort_unstable();
    key
}
