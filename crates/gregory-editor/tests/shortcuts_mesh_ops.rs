use egui::{Key, Modifiers};
use gregory_editor::editing::EditAction;
use gregory_editor::shortcuts::{Shortcut, shortcut};
use proptest::prelude::*;

const NONE: Modifiers = Modifiers::NONE;

fn edit(a: EditAction) -> Option<Shortcut> {
    Some(Shortcut::Edit(a))
}

fn mesh_key() -> impl Strategy<Value = Key> {
    prop_oneof![
        Just(Key::E),
        Just(Key::L),
        Just(Key::C),
        Just(Key::M),
        Just(Key::Delete),
        Just(Key::Backspace),
    ]
}

fn any_key() -> impl Strategy<Value = Key> {
    (0..Key::ALL.len()).prop_map(|i| Key::ALL[i])
}

#[test]
fn mesh_edit_keys_without_modifiers() {
    assert_eq!(shortcut(Key::E, NONE), edit(EditAction::Extrude));
    assert_eq!(shortcut(Key::L, NONE), edit(EditAction::LoopCut));
    assert_eq!(shortcut(Key::C, NONE), edit(EditAction::ToggleCrease));
    assert_eq!(shortcut(Key::M, NONE), edit(EditAction::ToggleMirror));
    assert_eq!(shortcut(Key::Delete, NONE), edit(EditAction::Delete));
    assert_eq!(shortcut(Key::Backspace, NONE), edit(EditAction::Delete));
}

proptest! {
    #[test]
    fn alt_disables_every_shortcut(key in any_key(), ctrl in any::<bool>(), shift in any::<bool>(), cmd in any::<bool>()) {
        let m = Modifiers { alt: true, ctrl, shift, mac_cmd: cmd, command: cmd };
        prop_assert_eq!(shortcut(key, m), None);
    }

    #[test]
    fn ctrl_or_cmd_leaves_mesh_keys_unassigned(
        key in mesh_key(), shift in any::<bool>(), which in 0u8..3,
    ) {
        let m = Modifiers {
            alt: false,
            shift,
            ctrl: which == 0,
            mac_cmd: which == 1,
            command: which == 2,
        };
        prop_assert_eq!(shortcut(key, m), None);
    }
}
