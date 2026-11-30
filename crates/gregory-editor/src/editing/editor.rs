//! 編集の状態（ケージ・選択・履歴・ドラッグ・軸の固定・ミラー・押し出し量）と、それを変える操作。

use std::collections::HashMap;

use gregory_core::{CageModel, EdgeKey, Preset, SelectMode, Vec3};

use super::drag::{Drag, DragEnd, DragStep, MoveSession};
use super::gizmo::{self, Axis, Constraint, Handle, ScreenPos, constraint_for_lock};
use super::history::{Command, History};
use super::mirror::MirrorIndex;
use super::ops::{self, DEFAULT_EXTRUDE, Notice, OpResult, clamp_extrude};
use super::selection::{EditSelection, Element};
use crate::camera::ScreenView;

/// パネル・メニュー・キーボードから来る編集の操作。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditAction {
    Undo,
    Redo,
    SelectAll,
    ClearSelection,
    SetMode(SelectMode),
    /// 要素のドラッグを、軸に固定するか（`None` は自由）。
    SetAxisLock(Option<Axis>),
    /// 同じ軸なら自由に戻し、違えばその軸に固定する。
    ToggleAxisLock(Axis),
    NewShape(Preset),
    /// 選んだ面を押し出す（面モードのみ）。
    Extrude,
    /// 選んだ辺の輪を、辺の両端の平均で分割する（辺モードのみ）。曲線の中点で分けるには `Editor::loop_cut` を使う。
    LoopCut,
    /// 選択に関わる面を削除する。
    Delete,
    /// 選んだ辺の折れ目を切り替える（辺モードのみ）。
    ToggleCrease,
    SetMirror(bool),
    ToggleMirror,
}

impl EditAction {
    /// 選択のモードで使える操作か（押し出しは面、ループ分割と折れ目は辺のみ。ほかはどのモードでも）。
    pub fn available_in(self, mode: SelectMode) -> bool {
        match self {
            Self::Extrude => mode == SelectMode::Face,
            Self::LoopCut | Self::ToggleCrease => mode == SelectMode::Edge,
            _ => true,
        }
    }
}

/// パネルの表示に使う、編集の状態の要約。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct EditStatus {
    pub mode: SelectMode,
    pub selected: usize,
    /// 点を1つだけ選んでいるときの、その座標。
    pub single_vertex: Option<Vec3>,
    pub axis_lock: Option<Axis>,
    pub can_undo: bool,
    pub can_redo: bool,
    pub dragging: bool,
    pub mirror: bool,
    pub extrude_distance: f64,
}

#[derive(Clone, Debug)]
pub struct Editor {
    cage: CageModel,
    revision: u64,
    selection: EditSelection,
    history: History,
    drag: Drag,
    axis_lock: Option<Axis>,
    mirror: bool,
    extrude_distance: f64,
    notice: Option<Notice>,
}

impl Default for Editor {
    fn default() -> Self {
        Self::new(Preset::Cube.make())
    }
}

impl Editor {
    pub fn new(cage: CageModel) -> Self {
        Self {
            cage,
            revision: 0,
            selection: EditSelection::default(),
            history: History::default(),
            drag: Drag::Idle,
            axis_lock: None,
            mirror: false,
            extrude_distance: DEFAULT_EXTRUDE,
            notice: None,
        }
    }

    pub fn cage(&self) -> &CageModel {
        &self.cage
    }

    /// ケージの版番号。ケージが変わるたびに増える。
    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn selection(&self) -> &EditSelection {
        &self.selection
    }

    pub fn history(&self) -> &History {
        &self.history
    }

    pub fn drag(&self) -> &Drag {
        &self.drag
    }

    pub fn axis_lock(&self) -> Option<Axis> {
        self.axis_lock
    }

    pub fn is_dragging(&self) -> bool {
        self.drag.is_active()
    }

    pub fn mirror(&self) -> bool {
        self.mirror
    }

    pub fn extrude_distance(&self) -> f64 {
        self.extrude_distance
    }

    /// 押し出し量を範囲に丸めて設定する。有限でない値は無視する。
    pub fn set_extrude_distance(&mut self, distance: f64) {
        if let Some(d) = clamp_extrude(distance) {
            self.extrude_distance = d;
        }
    }

    /// 直前の `apply`・`loop_cut` で出た知らせを取り出す（取り出すと消える）。
    pub fn take_notice(&mut self) -> Option<Notice> {
        self.notice.take()
    }

    pub fn status(&self) -> EditStatus {
        EditStatus {
            mode: self.selection.mode(),
            selected: self.selection.len(),
            single_vertex: self
                .selection
                .single_vertex()
                .and_then(|v| self.cage.v.get(v).copied()),
            axis_lock: self.axis_lock,
            can_undo: self.history.can_undo(),
            can_redo: self.history.can_redo(),
            dragging: self.is_dragging(),
            mirror: self.mirror,
            extrude_distance: self.extrude_distance,
        }
    }

    /// 移動ハンドルの中心（選択した頂点の平均。ミラー編集では自分で選んだ側の頂点の平均）。選択が空なら `None`。
    pub fn gizmo_center(&self) -> Option<Vec3> {
        let primary = self.selection.primary_vertices(&self.cage);
        let vertices = if self.mirror && !primary.is_empty() {
            primary
        } else {
            self.selection.vertices(&self.cage)
        };
        gizmo::selection_center(&self.cage.v, &vertices)
    }

    /// ハンドルでの移動中なら、つかんでいるハンドル。
    pub fn active_handle(&self) -> Option<Handle> {
        match self.drag() {
            Drag::Move(m) => m.session.handle(),
            _ => None,
        }
    }

    /// 操作を行う。ドラッグ中は何もしない。状態が変わったら真。前の操作の知らせは消す。
    pub fn apply(&mut self, action: EditAction) -> bool {
        self.notice = None;
        if self.is_dragging() {
            return false;
        }
        match action {
            EditAction::Undo => self.step_history(History::undo),
            EditAction::Redo => self.step_history(History::redo),
            EditAction::SelectAll => {
                self.selection.select_all(&self.cage);
                true
            }
            EditAction::ClearSelection => {
                self.selection.clear();
                true
            }
            EditAction::SetMode(mode) => {
                self.selection.set_mode(&self.cage, mode);
                true
            }
            EditAction::SetAxisLock(lock) => {
                self.axis_lock = lock;
                true
            }
            EditAction::ToggleAxisLock(axis) => {
                self.axis_lock = if self.axis_lock == Some(axis) {
                    None
                } else {
                    Some(axis)
                };
                true
            }
            EditAction::NewShape(preset) => {
                self.replace_cage(preset.make());
                true
            }
            EditAction::Extrude => {
                let result =
                    ops::extrude(&self.cage, self.selection.items(), self.extrude_distance);
                self.commit(result, Command::edit_mesh)
            }
            EditAction::LoopCut => self.loop_cut(None),
            EditAction::Delete => {
                let result = ops::delete(&self.cage, self.selection.items());
                self.commit(result, Command::edit_mesh)
            }
            EditAction::ToggleCrease => {
                let result = ops::toggle_crease(&self.cage, self.selection.items());
                self.commit(result, Command::toggle_creases)
            }
            EditAction::SetMirror(on) => self.set_mirror(on),
            EditAction::ToggleMirror => self.set_mirror(!self.mirror),
        }
    }

    /// 選んだ辺の輪を分割する。`mids` は辺の分割位置（なければ両端の平均）。ドラッグ中は何もしない。状態が変わったら真。
    pub fn loop_cut(&mut self, mids: Option<&HashMap<EdgeKey, Vec3>>) -> bool {
        self.notice = None;
        if self.is_dragging() {
            return false;
        }
        let result = ops::loop_cut(&self.cage, self.selection.items(), mids);
        self.commit(result, Command::edit_mesh)
    }

    /// ミラー編集を切り替える。有効にしたときは、自分で選んだ側のミラーの対を選択に足す。
    fn set_mirror(&mut self, on: bool) -> bool {
        if on == self.mirror {
            return false;
        }
        self.mirror = on;
        if on {
            let mirror = MirrorIndex::new(&self.cage);
            self.selection.add_mirror(&self.cage, &mirror);
            self.notice = Some(Notice::MirrorOn);
        } else {
            self.selection.reset_primary();
        }
        true
    }

    /// 操作の結果をケージに反映し、差分を履歴に積む。受け付けなかった操作は知らせを残す。状態が変わったら真。
    fn commit(
        &mut self,
        result: OpResult,
        command: fn(&CageModel, &CageModel) -> Option<Command>,
    ) -> bool {
        let outcome = match result {
            Ok(Some(outcome)) => outcome,
            Ok(None) => return false,
            Err(notice) => {
                self.notice = Some(notice);
                return false;
            }
        };
        let Some(command) = command(&self.cage, &outcome.cage) else {
            return false;
        };
        self.cage = outcome.cage;
        self.history.push(command);
        self.selection = EditSelection::from_items(outcome.selection);
        self.bump();
        true
    }

    /// ケージを置き換え、履歴に積む。モードは点に戻し、選択は空にする。
    pub fn replace_cage(&mut self, cage: CageModel) {
        if self.is_dragging() {
            return;
        }
        let command = Command::ReplaceCage {
            before: Box::new(self.cage.clone()),
            after: Box::new(cage),
        };
        command.apply(&mut self.cage);
        self.history.push(command);
        self.selection = EditSelection::new(SelectMode::Vertex);
        self.bump();
    }

    /// 移動ハンドルを押した。ハンドルの拘束で移動のドラッグに入る。
    pub fn press_handle(&mut self, view: &ScreenView, handle: Handle, pos: ScreenPos) {
        if self.is_dragging() || !pos.iter().all(|c| c.is_finite()) {
            return;
        }
        let session = self.move_session(Constraint::from(handle), None);
        let plane_origin = match handle {
            Handle::Plane(plane) => gizmo::plane_point(view, plane, session.center(), pos),
            Handle::Axis(_) => None,
        };
        self.drag = Drag::begin_move(pos, session.with_handle(handle, plane_origin));
    }

    /// 要素を押した。選択を変え、軸の固定に従う移動のドラッグに入る。実在しない要素は無視する。
    pub fn press_element(&mut self, element: Element, additive: bool, pos: ScreenPos) {
        if self.is_dragging()
            || !pos.iter().all(|c| c.is_finite())
            || !element.exists_in(&self.cage)
        {
            return;
        }
        let mirror = self.mirror.then(|| MirrorIndex::new(&self.cage));
        match &mirror {
            Some(m) => self
                .selection
                .press_mirrored(&self.cage, m, element, additive),
            None => self.selection.press(element, additive),
        }
        let session = self.move_session(constraint_for_lock(self.axis_lock), mirror.as_ref());
        self.drag = Drag::begin_move(pos, session);
    }

    /// 選択を動かす移動。ミラー編集では、自分で選んだ側の頂点とそのミラーの対を動かす。
    fn move_session(&self, constraint: Constraint, mirror: Option<&MirrorIndex>) -> MoveSession {
        if !self.mirror {
            return MoveSession::new(&self.cage, &self.selection.vertices(&self.cage), constraint);
        }
        let built;
        let mirror = match mirror {
            Some(m) => m,
            None => {
                built = MirrorIndex::new(&self.cage);
                &built
            }
        };
        MoveSession::mirrored(
            &self.cage,
            &self.selection.primary_vertices(&self.cage),
            mirror.pairs(),
            constraint,
        )
    }

    /// 空所を押した。視点を回すドラッグに入る。
    pub fn press_empty(&mut self, pos: ScreenPos, clear_on_click: bool) {
        if self.is_dragging() {
            return;
        }
        self.drag = Drag::begin_orbit(pos, clear_on_click);
    }

    /// ポインタが動いた。視点を回すときは、その量（ポイント）を返す。
    pub fn pointer_moved(&mut self, view: &ScreenView, pos: ScreenPos) -> Option<[f64; 2]> {
        match self.drag.pointer_moved(pos) {
            DragStep::Nothing => None,
            DragStep::Orbit { dx, dy } => Some([dx, dy]),
            DragStep::Move { total, pos } => {
                if let Drag::Move(m) = &self.drag {
                    let s = &m.session;
                    let delta = gizmo::move_delta(
                        view,
                        s.constraint(),
                        s.center(),
                        total,
                        pos,
                        s.plane_origin(),
                    );
                    if s.apply(&mut self.cage, delta) {
                        self.bump();
                    }
                }
                None
            }
        }
    }

    /// 指を離した。位置の変わった移動なら履歴に積み、空所のクリックなら選択を解除する。
    pub fn release(&mut self) {
        match self.drag.release() {
            DragEnd::Nothing => {}
            DragEnd::Click { clear_selection } => {
                if clear_selection {
                    self.selection.clear();
                }
            }
            DragEnd::Moved(session) => {
                if let Some(command) = session.command(&self.cage) {
                    self.history.push(command);
                }
            }
        }
    }

    /// ドラッグを取り消す。動かした頂点は開始時の位置に戻し、履歴には積まない。
    pub fn cancel_drag(&mut self) {
        if let Some(session) = self.drag.cancel()
            && session.restore(&mut self.cage)
        {
            self.bump();
        }
    }

    fn step_history(&mut self, step: fn(&mut History, &mut CageModel) -> bool) -> bool {
        if !step(&mut self.history, &mut self.cage) {
            return false;
        }
        self.selection.clear();
        self.bump();
        true
    }

    fn bump(&mut self) {
        self.revision = self.revision.wrapping_add(1);
    }
}
