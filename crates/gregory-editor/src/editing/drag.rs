//! ポインタのドラッグの状態機械。押す → 動かす → 離す（確定）か取り消し。

use gregory_core::{CageModel, Vec3, add};

use std::collections::HashSet;

use super::gizmo::{Constraint, Handle, ScreenPos, selection_center};
use super::history::{Command, VertexMove, same_bits, set_positions};
use super::mirror::{mirror_drivers, reflect_x};

/// 移動のドラッグは、累計の移動量（|dx| + |dy|）がこれを超えてから動き出す。
pub const MOVE_THRESHOLD: f64 = 3.0;
/// 空所を押して離すまでの移動量がこれ未満なら、クリックとみなす。
pub const CLICK_TOLERANCE: f64 = 4.0;

/// 移動で、頂点の新しい位置の決め方。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Follow {
    /// 開始時の位置に移動量を足す。
    Translate,
    /// 移動量を足し、x を 0 に保つ（x=0 上で自分自身と対になる頂点）。
    PinX,
    /// `indices` の指定の番目（自分より前）の頂点の新しい位置を、x=0 の面で映す。
    Reflect(usize),
}

/// 移動のドラッグで動かす頂点と、開始時の位置。`indices`・`start`・`follow` の長さはいつも等しい。
#[derive(Clone, Debug, PartialEq)]
pub struct MoveSession {
    indices: Vec<usize>,
    start: Vec<Vec3>,
    follow: Vec<Follow>,
    center: Vec3,
    constraint: Constraint,
    handle: Option<Handle>,
    plane_origin: Option<Vec3>,
}

impl MoveSession {
    /// 範囲外の番号は除く。中心は開始時の位置の平均（なければ原点）。
    pub fn new(cage: &CageModel, indices: &[usize], constraint: Constraint) -> Self {
        let indices: Vec<usize> = indices
            .iter()
            .copied()
            .filter(|&i| i < cage.v.len())
            .collect();
        let start: Vec<Vec3> = indices.iter().map(|&i| cage.v[i]).collect();
        let center = selection_center(&cage.v, &indices).unwrap_or([0.0; 3]);
        let follow = vec![Follow::Translate; indices.len()];
        Self {
            indices,
            start,
            follow,
            center,
            constraint,
            handle: None,
            plane_origin: None,
        }
    }

    /// ミラー編集の移動。`vertices` のうち対の片方だけ（`mirror_drivers`）を動かし、その対の頂点は x を反転した位置に置く。
    /// x=0 上の頂点は x を 0 に保つ。範囲外の番号は除き、中心は動かす頂点の開始時の位置の平均（なければ原点）。
    pub fn mirrored(
        cage: &CageModel,
        vertices: &[usize],
        pairs: &[Option<usize>],
        constraint: Constraint,
    ) -> Self {
        let in_range: Vec<usize> = vertices
            .iter()
            .copied()
            .filter(|&i| i < cage.v.len())
            .collect();
        let drivers = mirror_drivers(&in_range, pairs);
        let mut used: HashSet<usize> = drivers.iter().copied().collect();
        let mut indices = drivers.clone();
        let mut follow = Vec::with_capacity(drivers.len() * 2);
        let mut followers = Vec::new();
        for (k, &v) in drivers.iter().enumerate() {
            match pairs.get(v).copied().flatten() {
                Some(m) if m == v => follow.push(Follow::PinX),
                Some(m) if m < cage.v.len() && used.insert(m) => {
                    follow.push(Follow::Translate);
                    followers.push((m, k));
                }
                _ => follow.push(Follow::Translate),
            }
        }
        for (m, k) in followers {
            indices.push(m);
            follow.push(Follow::Reflect(k));
        }
        let start: Vec<Vec3> = indices.iter().map(|&i| cage.v[i]).collect();
        let center = selection_center(&cage.v, &drivers).unwrap_or([0.0; 3]);
        Self {
            indices,
            start,
            follow,
            center,
            constraint,
            handle: None,
            plane_origin: None,
        }
    }

    /// 移動ハンドルをつかんだ移動にする。拘束はハンドルに従う。`plane_origin` は平面の拘束での、押した位置の視線と平面の交点。
    pub fn with_handle(mut self, handle: Handle, plane_origin: Option<Vec3>) -> Self {
        self.constraint = Constraint::from(handle);
        self.handle = Some(handle);
        self.plane_origin = plane_origin;
        self
    }

    pub fn indices(&self) -> &[usize] {
        &self.indices
    }

    /// 開始時の位置（`indices` と同じ順）。
    pub fn start(&self) -> &[Vec3] {
        &self.start
    }

    /// 頂点ごとの新しい位置の決め方（`indices` と同じ順）。
    pub fn follow(&self) -> &[Follow] {
        &self.follow
    }

    /// 開始時の位置から `delta` だけ動かしたときの、各頂点の位置（`indices` と同じ順）。
    pub fn positions(&self, delta: Vec3) -> Vec<Vec3> {
        let mut moved: Vec<Vec3> = Vec::with_capacity(self.start.len());
        for (&s, &rule) in self.start.iter().zip(&self.follow) {
            let p = match rule {
                Follow::Translate => add(s, delta),
                Follow::PinX => {
                    let mut p = add(s, delta);
                    p[0] = 0.0;
                    p
                }
                Follow::Reflect(k) => moved.get(k).map_or(s, |&q| reflect_x(q)),
            };
            moved.push(p);
        }
        moved
    }

    pub fn center(&self) -> Vec3 {
        self.center
    }

    pub fn constraint(&self) -> Constraint {
        self.constraint
    }

    /// 移動ハンドルをつかんだときの、そのハンドル（要素のドラッグでは `None`）。
    pub fn handle(&self) -> Option<Handle> {
        self.handle
    }

    pub fn plane_origin(&self) -> Option<Vec3> {
        self.plane_origin
    }

    /// 開始時の位置から `delta` だけ動かす。有限でない移動量は無視する。位置が変わったら真。
    pub fn apply(&self, cage: &mut CageModel, delta: Vec3) -> bool {
        if !delta.iter().all(|c| c.is_finite()) {
            return false;
        }
        write_changed(cage, &self.indices, &self.positions(delta))
    }

    /// 開始時の位置に戻す。位置が変わったら真。
    pub fn restore(&self, cage: &mut CageModel) -> bool {
        write_changed(cage, &self.indices, &self.start)
    }

    /// 開始時の位置を移動前、いまの位置を移動後とする履歴のコマンド。どの頂点も開始時の位置から動いていなければ `None`。
    pub fn command(&self, cage: &CageModel) -> Option<Command> {
        let after: Vec<Vec3> = self
            .indices
            .iter()
            .zip(&self.start)
            .map(|(&i, &s)| cage.v.get(i).copied().unwrap_or(s))
            .collect();
        let command = VertexMove::new(self.indices.clone(), self.start.clone(), after)?;
        (!command.is_noop()).then_some(Command::MoveVertices(command))
    }
}

/// 範囲外の番号は無視する。いずれかの位置がビット単位で変わったら真。
fn write_changed(cage: &mut CageModel, indices: &[usize], positions: &[Vec3]) -> bool {
    let changed = indices
        .iter()
        .zip(positions)
        .any(|(&i, &p)| cage.v.get(i).is_some_and(|&now| !same_bits(now, p)));
    set_positions(cage, indices.iter().copied().zip(positions.iter().copied()));
    changed
}

#[derive(Clone, Debug, PartialEq)]
pub struct OrbitDrag {
    pub last: ScreenPos,
    pub moved: f64,
    /// クリックで終わったときに選択を解除するか。
    pub clear_on_click: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct MoveDrag {
    pub session: MoveSession,
    pub last: ScreenPos,
    pub moved: f64,
    /// 動き出してからの画面上の移動量の累計。
    pub total: ScreenPos,
    /// いまのポインタの位置（動き出すまでは押した位置）。
    pub pos: ScreenPos,
}

impl MoveDrag {
    pub fn started(&self) -> bool {
        self.moved > MOVE_THRESHOLD
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Drag {
    #[default]
    Idle,
    Orbit(OrbitDrag),
    Move(MoveDrag),
}

/// ポインタが動いたときに、呼び出し側がすること。
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum DragStep {
    Nothing,
    /// 視点をこの量だけ回す。
    Orbit {
        dx: f64,
        dy: f64,
    },
    /// 移動の拘束に従い、この累計量・位置で頂点を動かす。
    Move {
        total: ScreenPos,
        pos: ScreenPos,
    },
}

/// 指を離したときの結果。
#[derive(Clone, Debug, PartialEq)]
pub enum DragEnd {
    Nothing,
    /// 空所のクリック。
    Click {
        clear_selection: bool,
    },
    /// 動き出した移動を離した。位置が開始時から変わっていれば履歴に積む。
    Moved(MoveSession),
}

impl Drag {
    /// 押した位置が有限でないときは、最初に動いた有限の位置を起点にする。
    pub fn begin_orbit(pos: ScreenPos, clear_on_click: bool) -> Self {
        Self::Orbit(OrbitDrag {
            last: pos,
            moved: 0.0,
            clear_on_click,
        })
    }

    /// 押した位置が有限でないときは、最初に動いた有限の位置を起点にする。
    pub fn begin_move(pos: ScreenPos, session: MoveSession) -> Self {
        Self::Move(MoveDrag {
            session,
            last: pos,
            moved: 0.0,
            total: [0.0, 0.0],
            pos,
        })
    }

    pub fn is_active(&self) -> bool {
        !matches!(self, Self::Idle)
    }

    pub fn is_moving(&self) -> bool {
        matches!(self, Self::Move(_))
    }

    /// 移動のドラッグ中なら、その拘束。
    pub fn move_constraint(&self) -> Option<Constraint> {
        match self {
            Self::Move(m) => Some(m.session.constraint()),
            _ => None,
        }
    }

    /// ポインタが `pos` に動いた。有限でない位置は無視する。
    pub fn pointer_moved(&mut self, pos: ScreenPos) -> DragStep {
        if !is_finite(pos) {
            return DragStep::Nothing;
        }
        match self {
            Self::Idle => DragStep::Nothing,
            Self::Orbit(o) => {
                if !is_finite(o.last) {
                    o.last = pos;
                    return DragStep::Nothing;
                }
                let (dx, dy) = (pos[0] - o.last[0], pos[1] - o.last[1]);
                o.last = pos;
                o.moved += dx.abs() + dy.abs();
                DragStep::Orbit { dx, dy }
            }
            Self::Move(m) => {
                if !is_finite(m.last) {
                    m.last = pos;
                    m.pos = pos;
                    return DragStep::Nothing;
                }
                let (dx, dy) = (pos[0] - m.last[0], pos[1] - m.last[1]);
                m.last = pos;
                m.moved += dx.abs() + dy.abs();
                if !m.started() {
                    return DragStep::Nothing;
                }
                m.total = [m.total[0] + dx, m.total[1] + dy];
                m.pos = pos;
                DragStep::Move {
                    total: m.total,
                    pos: m.pos,
                }
            }
        }
    }

    /// 指を離した。状態は `Idle` に戻る。
    pub fn release(&mut self) -> DragEnd {
        match std::mem::take(self) {
            Self::Idle => DragEnd::Nothing,
            Self::Orbit(o) if o.moved < CLICK_TOLERANCE => DragEnd::Click {
                clear_selection: o.clear_on_click,
            },
            Self::Orbit(_) => DragEnd::Nothing,
            Self::Move(m) if m.started() => DragEnd::Moved(m.session),
            Self::Move(_) => DragEnd::Nothing,
        }
    }

    /// ドラッグを取り消す。動き出していた移動なら、元の位置に戻すためにその情報を返す。状態は `Idle` に戻る。
    pub fn cancel(&mut self) -> Option<MoveSession> {
        match std::mem::take(self) {
            Self::Move(m) if m.started() => Some(m.session),
            _ => None,
        }
    }
}

fn is_finite(p: ScreenPos) -> bool {
    p.iter().all(|c| c.is_finite())
}
