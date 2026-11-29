//! ケージの編集：選択・ピック・移動ハンドル・ドラッグ・編集操作・ミラー・元に戻す/やり直し。egui に依存しない。

pub mod cage_diff;
pub mod drag;
pub mod editor;
pub mod gizmo;
pub mod history;
pub mod mirror;
pub mod ops;
pub mod pick;
pub mod selection;
pub mod seq_diff;

pub use editor::{EditAction, EditStatus, Editor};
