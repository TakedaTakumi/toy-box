//! 画面に短い時間だけ出す知らせ。

/// 知らせを出しておく秒数（JS 試作と同じ）。
pub const TOAST_SECONDS: f64 = 2.6;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Toast {
    shown: Option<(&'static str, f64)>,
}

impl Toast {
    /// 時刻 `now`（秒）から知らせを出す。前の知らせは置き換える。
    pub fn show(&mut self, message: &'static str, now: f64) {
        self.shown = Some((message, now + TOAST_SECONDS));
    }

    /// 時刻 `now` に出している知らせ。
    pub fn current(&self, now: f64) -> Option<&'static str> {
        self.shown
            .filter(|&(_, until)| now < until)
            .map(|(message, _)| message)
    }

    /// 時刻 `now` から、知らせが消えるまでの秒数（0 より大きく `TOAST_SECONDS` 以下）。出していなければ `None`。
    pub fn remaining(&self, now: f64) -> Option<f64> {
        let (_, until) = self.shown?;
        let rest = until - now;
        (rest > 0.0 && rest.is_finite()).then(|| rest.min(TOAST_SECONDS))
    }
}
