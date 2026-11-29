//! 上のメニューバー。

use egui::{Button, Ui};

use super::{PanelActions, PanelLayout};
use crate::editing::{EditAction, EditStatus};
use crate::settings::{DisplaySettings, Shading};

pub fn show(
    ui: &mut Ui,
    settings: &mut DisplaySettings,
    layout: &mut PanelLayout,
    status: &EditStatus,
) -> PanelActions {
    let mut actions = PanelActions::default();
    egui::MenuBar::new().ui(ui, |ui| {
        ui.menu_button("編集", |ui| {
            let editable = !status.dragging;
            let mode = status.mode;
            let groups: [&[(&str, &str, bool, EditAction)]; 3] = [
                &[
                    ("元に戻す", "Ctrl+Z", status.can_undo, EditAction::Undo),
                    (
                        "やり直し",
                        "Ctrl+Shift+Z",
                        status.can_redo,
                        EditAction::Redo,
                    ),
                ],
                &[
                    ("全選択", "Ctrl+A", true, EditAction::SelectAll),
                    ("選択解除", "Esc", true, EditAction::ClearSelection),
                ],
                &[
                    (
                        "押し出し",
                        "E",
                        EditAction::Extrude.available_in(mode),
                        EditAction::Extrude,
                    ),
                    (
                        "ループ分割",
                        "L",
                        EditAction::LoopCut.available_in(mode),
                        EditAction::LoopCut,
                    ),
                    ("削除", "Delete", true, EditAction::Delete),
                    (
                        "折れ目の切り替え",
                        "C",
                        EditAction::ToggleCrease.available_in(mode),
                        EditAction::ToggleCrease,
                    ),
                ],
            ];
            for (g, items) in groups.into_iter().enumerate() {
                if g > 0 {
                    ui.separator();
                }
                for &(label, keys, enabled, action) in items {
                    let button = Button::new(label).shortcut_text(keys);
                    if ui.add_enabled(editable && enabled, button).clicked() {
                        actions.edit = Some(action);
                        ui.close();
                    }
                }
            }
            ui.separator();
            let mirror = Button::selectable(status.mirror, "ミラー編集").shortcut_text("M");
            if ui.add_enabled(editable, mirror).clicked() {
                actions.edit = Some(EditAction::SetMirror(!status.mirror));
                ui.close();
            }
        });
        ui.menu_button("表示", |ui| {
            ui.checkbox(&mut layout.tools_open, "ツールパネル");
            ui.checkbox(&mut layout.properties_open, "プロパティパネル");
            ui.separator();
            for shading in Shading::ALL {
                ui.radio_value(&mut settings.shading, shading, shading.label());
            }
            ui.separator();
            ui.checkbox(&mut settings.show_surface, "曲面");
            ui.checkbox(&mut settings.show_cage, "ケージ");
            ui.checkbox(&mut settings.show_curves, "ベジェ曲線");
            ui.separator();
            if ui.button("視点をリセット").clicked() {
                actions.reset_camera = true;
                ui.close();
            }
        });
        ui.menu_button("ヘルプ", |ui| {
            ui.label(crate::APP_TITLE);
            ui.label(concat!("バージョン ", env!("CARGO_PKG_VERSION")));
            ui.weak("操作説明は、ツールパネルの「操作説明」にあります");
            ui.separator();
            ui.label("フォントのライセンス");
            ui.weak("Gregory UI Sans（SIL OFL 1.1）");
            ui.weak("文書：LICENSE、LICENSE_Hack、");
            ui.weak("LICENSE_GenJyuuGothic");
            #[cfg(target_arch = "wasm32")]
            ui.hyperlink_to("LICENSE を開く", "fonts/LICENSE");
        });
    });
    actions
}
