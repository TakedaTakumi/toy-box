use gregory_editor::toast::{TOAST_SECONDS, Toast};
use proptest::prelude::*;

fn weird_time() -> impl Strategy<Value = f64> {
    prop_oneof![
        3 => -1.0e6f64..1.0e6,
        1 => Just(f64::NAN),
        1 => Just(f64::INFINITY),
        1 => Just(f64::NEG_INFINITY),
        1 => Just(f64::MAX),
        1 => Just(f64::MIN),
    ]
}

#[test]
fn nothing_is_shown_by_default() {
    let t = Toast::default();
    assert_eq!(t.current(0.0), None);
    assert_eq!(t.remaining(0.0), None);
}

#[test]
fn toast_lasts_2_6_seconds() {
    assert_eq!(TOAST_SECONDS, 2.6);
}

#[test]
fn a_new_toast_replaces_the_previous_one() {
    let mut t = Toast::default();
    t.show("a", 0.0);
    t.show("b", 1.0);
    assert_eq!(t.current(2.0), Some("b"));
    assert_eq!(t.current(3.7), None);
}

proptest! {
    #[test]
    fn current_is_some_only_within_the_duration(start in 0.0f64..1.0e4, within in 0.0f64..2.59, after in 2.61f64..100.0) {
        let mut t = Toast::default();
        t.show("msg", start);
        prop_assert_eq!(t.current(start + within), Some("msg"));
        prop_assert_eq!(t.current(start + after), None);
    }

    #[test]
    fn remaining_counts_down_within_the_duration(start in 0.0f64..1.0e4, within in 0.0f64..2.59, after in 2.61f64..100.0) {
        let mut t = Toast::default();
        t.show("msg", start);
        let r = t.remaining(start + within).unwrap();
        prop_assert!(r > 0.0 && r <= TOAST_SECONDS);
        prop_assert!((r - (TOAST_SECONDS - within)).abs() < 1e-6);
        prop_assert_eq!(t.remaining(start + after), None);
    }

    #[test]
    fn remaining_is_none_or_in_range_for_any_time(start in weird_time(), now in weird_time()) {
        let mut t = Toast::default();
        t.show("msg", start);
        if let Some(r) = t.remaining(now) {
            prop_assert!(r > 0.0 && r <= TOAST_SECONDS);
        }
        let _ = t.current(now);
        let mut u = Toast::default();
        u.show("x", now);
        let _ = (u.current(start), u.remaining(start));
    }

    #[test]
    fn remaining_is_none_when_current_is_none_for_finite_times(start in -1.0e6f64..1.0e6, now in -1.0e6f64..1.0e6) {
        let mut t = Toast::default();
        t.show("msg", start);
        if t.current(now).is_none() {
            prop_assert_eq!(t.remaining(now), None);
        }
    }
}
