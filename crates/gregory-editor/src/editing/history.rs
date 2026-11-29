//! 元に戻す・やり直しの履歴（コマンド方式）。

use std::collections::VecDeque;

use gregory_core::{CageModel, Vec3};

use super::cage_diff::{CageDiff, CreaseToggle};

/// 履歴に残す操作の上限（JS 試作と同じ）。
pub const HISTORY_LIMIT: usize = 100;

/// 頂点の移動。`indices[k]` の頂点を `before[k]` から `after[k]` へ動かす。3つの長さはいつも等しい。
#[derive(Clone, Debug, PartialEq)]
pub struct VertexMove {
    indices: Vec<usize>,
    before: Vec<Vec3>,
    after: Vec<Vec3>,
}

impl VertexMove {
    /// 長さが揃わなければ `None`。
    pub fn new(indices: Vec<usize>, before: Vec<Vec3>, after: Vec<Vec3>) -> Option<Self> {
        (indices.len() == before.len() && indices.len() == after.len()).then_some(Self {
            indices,
            before,
            after,
        })
    }

    pub fn indices(&self) -> &[usize] {
        &self.indices
    }

    pub fn before(&self) -> &[Vec3] {
        &self.before
    }

    pub fn after(&self) -> &[Vec3] {
        &self.after
    }

    /// 移動前と移動後がビット単位で同じか。
    pub fn is_noop(&self) -> bool {
        self.before
            .iter()
            .zip(&self.after)
            .all(|(&b, &a)| same_bits(b, a))
    }
}

/// ケージに対する1回の編集。`apply` で編集後に、`revert` で編集前にする。
#[derive(Clone, Debug, PartialEq)]
pub enum Command {
    MoveVertices(VertexMove),
    /// ケージ全体を置き換える。
    ReplaceCage {
        before: Box<CageModel>,
        after: Box<CageModel>,
    },
    /// 押し出し・ループ分割・削除。変わった頂点・面・折れ目だけを持つ。
    EditMesh(CageDiff),
    /// 折れ目の切り替え。状態の変わった辺だけを持つ。
    ToggleCreases(CreaseToggle),
}

impl Command {
    /// `before` から `after` への頂点と面の編集。何も変わらなければ `None`。
    pub fn edit_mesh(before: &CageModel, after: &CageModel) -> Option<Self> {
        let diff = CageDiff::between(before, after);
        (!diff.is_empty()).then_some(Self::EditMesh(diff))
    }

    /// `before` から `after` への折れ目の切り替え（折れ目以外の違いは持たない）。折れ目が変わらなければ `None`。
    pub fn toggle_creases(before: &CageModel, after: &CageModel) -> Option<Self> {
        let toggle = CreaseToggle::between(&before.creases, &after.creases);
        (!toggle.is_empty()).then_some(Self::ToggleCreases(toggle))
    }

    /// 編集後の状態にする。範囲外の番号は無視し、差分がケージと合わなければ何もしない。
    pub fn apply(&self, cage: &mut CageModel) {
        match self {
            Self::MoveVertices(m) => set_positions(cage, pairs(&m.indices, &m.after)),
            Self::ReplaceCage { after, .. } => cage.clone_from(after),
            Self::EditMesh(diff) => {
                diff.apply(cage);
            }
            Self::ToggleCreases(toggle) => toggle.toggle(cage),
        }
    }

    /// 編集前の状態にする。範囲外の番号は無視し、差分がケージと合わなければ何もしない。
    pub fn revert(&self, cage: &mut CageModel) {
        match self {
            Self::MoveVertices(m) => set_positions(cage, pairs(&m.indices, &m.before)),
            Self::ReplaceCage { before, .. } => cage.clone_from(before),
            Self::EditMesh(diff) => {
                diff.revert(cage);
            }
            Self::ToggleCreases(toggle) => toggle.toggle(cage),
        }
    }
}

/// 番号と位置の組を書き込む。範囲外の番号は無視する。
pub fn set_positions(cage: &mut CageModel, moves: impl IntoIterator<Item = (usize, Vec3)>) {
    for (i, p) in moves {
        if let Some(slot) = cage.v.get_mut(i) {
            *slot = p;
        }
    }
}

/// 2つの位置がビット単位で同じか（0.0 と -0.0 は違うとみなし、同じビットの NaN どうしは同じとみなす）。
pub fn same_bits(a: Vec3, b: Vec3) -> bool {
    a.iter().zip(&b).all(|(x, y)| x.to_bits() == y.to_bits())
}

fn pairs<'a>(
    indices: &'a [usize],
    positions: &'a [Vec3],
) -> impl Iterator<Item = (usize, Vec3)> + 'a {
    indices.iter().copied().zip(positions.iter().copied())
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct History {
    undo: VecDeque<Command>,
    redo: Vec<Command>,
}

impl History {
    /// 適用済みの操作を積む。やり直しの履歴は消え、上限を超えた古いものから捨てる。
    pub fn push(&mut self, command: Command) {
        self.redo.clear();
        self.undo.push_back(command);
        while self.undo.len() > HISTORY_LIMIT {
            self.undo.pop_front();
        }
    }

    /// 直前の操作を取り消す。取り消せたら真。
    pub fn undo(&mut self, cage: &mut CageModel) -> bool {
        let Some(command) = self.undo.pop_back() else {
            return false;
        };
        command.revert(cage);
        self.redo.push(command);
        true
    }

    /// 取り消した操作をやり直す。やり直せたら真。
    pub fn redo(&mut self, cage: &mut CageModel) -> bool {
        let Some(command) = self.redo.pop() else {
            return false;
        };
        command.apply(cage);
        self.undo.push_back(command);
        true
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    pub fn undo_len(&self) -> usize {
        self.undo.len()
    }

    pub fn redo_len(&self) -> usize {
        self.redo.len()
    }
}
