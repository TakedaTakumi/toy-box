//! egui の入力イベントを、3D ビューのポインタ操作と拡大縮小に直す。egui の `Context` には依存しない。

use egui::{Event, Modifiers, PointerButton, Pos2, Rect, TouchPhase};

/// ホイール 1 ポイントあたりの拡大縮小の指数。
pub const WHEEL_ZOOM_PER_POINT: f64 = 0.0024;

/// 3D ビューのポインタ操作。位置はビューの左上を原点とするポイント。
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PointerInput {
    Press {
        pos: [f64; 2],
        /// 右・中ボタンか Alt 付きなら、要素やハンドルの上でも視点を回す。
        force_orbit: bool,
        /// Shift・Ctrl・Cmd 付き（選択に足す・外す）。
        additive: bool,
    },
    Move([f64; 2]),
    Release,
    /// ピンチ（2本目の指）、タッチの取り消し、ウィンドウのフォーカスが外れたとき。
    Cancel,
}

/// 1フレームの入力のうち、イベント列のほかに要るもの。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PointerFrame {
    /// 3D ビューの領域（画面上のポイント）。
    pub rect: Rect,
    /// 偽なら押下を無視する（他の部品の上など）。
    pub accept_press: bool,
    /// 前のフレームから続くドラッグの、押したボタン。ドラッグ中でなければ `None`。
    pub held: Option<PointerButton>,
    /// フレームの終わりに、いずれかのボタンが押されているか。
    pub any_down: bool,
    /// フレームの終わりに、2本以上の指が画面に置かれているか。
    pub multi_touch: bool,
}

/// ポインタ操作の列と、フレームの終わりにも続くドラッグの、押したボタン。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PointerMapping {
    pub inputs: Vec<PointerInput>,
    pub held: Option<PointerButton>,
}

/// このフレームのイベントを、起きた順のポインタ操作に直す。
///
/// - ドラッグは押したボタンを離したときだけ終わる。ドラッグ中のほかのボタンと、マウスの Extra1・Extra2 ボタンは無視する
/// - フォーカスが外れたフレームでは、押下を受け付けず、続くドラッグはイベントの順によらず取り消す
/// - タッチの取り消し、2本目の指で取り消す。離した知らせがなくてもボタンが離れていれば、離したとみなす
pub fn map_pointer_events(events: &[Event], frame: PointerFrame) -> PointerMapping {
    let focus_lost = events
        .iter()
        .any(|e| matches!(e, Event::WindowFocused(false)));
    let local = |p: Pos2| {
        [
            f64::from(p.x - frame.rect.min.x),
            f64::from(p.y - frame.rect.min.y),
        ]
    };
    let mut inputs = Vec::new();
    let mut held = frame.held;
    for event in events {
        match event {
            Event::PointerMoved(p) => inputs.push(PointerInput::Move(local(*p))),
            Event::PointerButton {
                pos,
                button,
                pressed: true,
                modifiers,
            } => {
                if held.is_none()
                    && !focus_lost
                    && frame.accept_press
                    && starts_drag(*button)
                    && frame.rect.contains(*pos)
                {
                    inputs.push(press(local(*pos), *button, *modifiers));
                    held = Some(*button);
                }
            }
            Event::PointerButton {
                button,
                pressed: false,
                ..
            } if held == Some(*button) => {
                inputs.push(if focus_lost {
                    PointerInput::Cancel
                } else {
                    PointerInput::Release
                });
                held = None;
            }
            Event::Touch {
                phase: TouchPhase::Cancel,
                ..
            }
            | Event::WindowFocused(false)
                if held.is_some() =>
            {
                inputs.push(PointerInput::Cancel);
                held = None;
            }
            _ => {}
        }
    }
    if held.is_some() && frame.multi_touch {
        inputs.push(PointerInput::Cancel);
        held = None;
    }
    // 離した知らせを取りこぼしても、ドラッグが残り続けないようにする
    if held.is_some() && !frame.any_down {
        inputs.push(PointerInput::Release);
        held = None;
    }
    PointerMapping { inputs, held }
}

/// Extra1・Extra2 はブラウザで前・次のページへの移動に使われるため、ドラッグを始めない。
fn starts_drag(button: PointerButton) -> bool {
    !matches!(button, PointerButton::Extra1 | PointerButton::Extra2)
}

fn press(pos: [f64; 2], button: PointerButton, modifiers: Modifiers) -> PointerInput {
    PointerInput::Press {
        pos,
        force_orbit: matches!(button, PointerButton::Secondary | PointerButton::Middle)
            || modifiers.alt,
        additive: modifiers.shift || modifiers.ctrl || modifiers.command || modifiers.mac_cmd,
    }
}

/// ホイールの量（ポイント、下が正）とピンチの比から、カメラの距離にかける係数を、適用する順に返す。
///
/// 移動のドラッグ中は、つかんだ点と画面の対応がずれるため拡大縮小しない。有限でない量・正でない比・1 は除く。
pub fn zoom_factors(scroll_y: f32, pinch: f32, moving: bool) -> Vec<f64> {
    let mut factors = Vec::new();
    if moving {
        return factors;
    }
    if scroll_y.is_finite() && scroll_y != 0.0 {
        factors.push((-f64::from(scroll_y) * WHEEL_ZOOM_PER_POINT).exp());
    }
    if pinch.is_finite() && pinch > 0.0 && (pinch - 1.0).abs() > f32::EPSILON {
        factors.push(1.0 / f64::from(pinch));
    }
    factors.retain(|f| f.is_finite() && *f > 0.0 && *f != 1.0);
    factors
}
