//! ケージの編集操作（押し出し・ループ分割・削除・折れ目）。モードと選択を確かめ、新しいケージと操作後の選択を返す。

use std::collections::{HashMap, HashSet};
use std::ops::RangeInclusive;

use gregory_core::{
    CageModel, EdgeKey, Model, Selection, Vec3, bezier3, delete_faces, edge_map, extrude_faces,
    loop_cut as core_loop_cut, selection_vertices, toggle_creases,
};

/// 押し出し量の範囲・刻み・初期値（JS 試作のスライダーと同じ）。
pub const EXTRUDE_RANGE: RangeInclusive<f64> = 0.1..=1.2;
pub const EXTRUDE_STEP: f64 = 0.05;
pub const DEFAULT_EXTRUDE: f64 = 0.4;

/// 押し出し量を範囲に丸める。有限でなければ `None`。
pub fn clamp_extrude(distance: f64) -> Option<f64> {
    distance
        .is_finite()
        .then(|| distance.clamp(*EXTRUDE_RANGE.start(), *EXTRUDE_RANGE.end()))
}

/// 利用者に短く知らせること。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Notice {
    ExtrudeNeedsFaces,
    LoopCutNeedsEdges,
    DeleteNeedsSelection,
    CannotDeleteAll,
    CreaseNeedsEdges,
    /// 操作がケージの不整合で失敗した。
    Failed,
    MirrorOn,
}

impl Notice {
    pub fn message(self) -> &'static str {
        match self {
            Self::ExtrudeNeedsFaces => "押し出しは、面モードで面を選んでから使います",
            Self::LoopCutNeedsEdges => "ループ分割は、辺モードで辺を選んでから使います",
            Self::DeleteNeedsSelection => "削除する要素を選んでください",
            Self::CannotDeleteAll => "すべての面は削除できません",
            Self::CreaseNeedsEdges => "折れ目の切り替えは、辺モードで辺を選んでから使います",
            Self::Failed => "この形では操作できませんでした",
            Self::MirrorOn => "ミラー編集：x=0 の面で左右対称に編集します",
        }
    }
}

/// 操作の結果：新しいケージと、操作後の選択。
#[derive(Clone, Debug, PartialEq)]
pub struct Outcome {
    pub cage: CageModel,
    pub selection: Selection,
}

/// 操作を受け付けないときは `Err`、受け付けたが何も変わらないときは `Ok(None)`。
pub type OpResult = Result<Option<Outcome>, Notice>;

/// 選んだ面を押し出す。面モードのみ。押し出した後の面を選ぶ。
pub fn extrude(cage: &CageModel, selection: &Selection, distance: f64) -> OpResult {
    let Selection::Faces(faces) = selection else {
        return Err(Notice::ExtrudeNeedsFaces);
    };
    if faces.is_empty() {
        return Err(Notice::ExtrudeNeedsFaces);
    }
    let r = extrude_faces(cage, faces, distance).map_err(|_| Notice::Failed)?;
    Ok(changed(cage, r.model, Selection::Faces(r.faces)))
}

/// 選んだ辺の輪を分割する。辺モードのみ。`mids` は辺の分割位置（なければ両端の平均）。新しくできた辺を選ぶ。
pub fn loop_cut(
    cage: &CageModel,
    selection: &Selection,
    mids: Option<&HashMap<EdgeKey, Vec3>>,
) -> OpResult {
    let Selection::Edges(edges) = selection else {
        return Err(Notice::LoopCutNeedsEdges);
    };
    if edges.is_empty() {
        return Err(Notice::LoopCutNeedsEdges);
    }
    let r = core_loop_cut(cage, edges, mids).map_err(|_| Notice::Failed)?;
    if r.edges.is_empty() {
        return Ok(None);
    }
    Ok(changed(cage, r.model, Selection::Edges(r.edges)))
}

/// 選択に関わる面を削除する。すべての面は削除できない。選択は空にする（モードは変えない）。
pub fn delete(cage: &CageModel, selection: &Selection) -> OpResult {
    let faces = faces_of_selection(cage, selection);
    if faces.is_empty() {
        return Err(Notice::DeleteNeedsSelection);
    }
    if faces.len() >= cage.f.len() {
        return Err(Notice::CannotDeleteAll);
    }
    let out = delete_faces(cage, &faces).map_err(|_| Notice::Failed)?;
    Ok(changed(cage, out, empty_like(selection)))
}

/// 選んだ辺の折れ目を切り替える。辺モードのみ。選択は保つ。
pub fn toggle_crease(cage: &CageModel, selection: &Selection) -> OpResult {
    let Selection::Edges(edges) = selection else {
        return Err(Notice::CreaseNeedsEdges);
    };
    if edges.is_empty() {
        return Err(Notice::CreaseNeedsEdges);
    }
    Ok(changed(
        cage,
        toggle_creases(cage, edges),
        selection.clone(),
    ))
}

/// 削除の対象の面（JS 試作と同じ集め方）：点はそれに接する面、辺はその両側の面、面はそのもの。範囲外と重複は除く。
pub fn faces_of_selection(cage: &CageModel, selection: &Selection) -> Vec<usize> {
    let mut seen = HashSet::new();
    let faces: Vec<usize> = match selection {
        Selection::Faces(f) => f.clone(),
        Selection::Vertices(_) => {
            let verts: HashSet<usize> = selection_vertices(cage, selection).into_iter().collect();
            (0..cage.f.len())
                .filter(|&fi| cage.f[fi].iter().any(|v| verts.contains(v)))
                .collect()
        }
        Selection::Edges(keys) => {
            let edges = edge_map(&cage.f);
            keys.iter()
                .filter_map(|&k| edges.lookup(k))
                .flat_map(|e| e.faces.iter().map(|c| c.fi))
                .collect()
        }
    };
    faces
        .into_iter()
        .filter(|&fi| fi < cage.f.len() && seen.insert(fi))
        .collect()
}

/// 辺の分割位置：組み立てた曲面の辺のベジェ曲線の中点（t = 0.5）。
pub fn edge_midpoints(model: &Model) -> HashMap<EdgeKey, Vec3> {
    model
        .edges
        .iter()
        .map(|e| (EdgeKey::new(e.a, e.b), bezier3(&e.e, 0.5)))
        .collect()
}

fn changed(before: &CageModel, after: CageModel, selection: Selection) -> Option<Outcome> {
    (*before != after).then_some(Outcome {
        cage: after,
        selection,
    })
}

fn empty_like(selection: &Selection) -> Selection {
    match selection {
        Selection::Vertices(_) => Selection::Vertices(Vec::new()),
        Selection::Edges(_) => Selection::Edges(Vec::new()),
        Selection::Faces(_) => Selection::Faces(Vec::new()),
    }
}
