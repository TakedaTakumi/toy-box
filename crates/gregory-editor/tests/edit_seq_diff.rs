use gregory_editor::editing::seq_diff::{Direction, MAX_SEARCHED_EDITS, SeqDiff};
use proptest::prelude::*;

fn bits(xs: &[f64]) -> Vec<u64> {
    xs.iter().map(|x| x.to_bits()).collect()
}

fn diff(old: &[f64], new: &[f64]) -> SeqDiff<f64> {
    SeqDiff::between(old, new, |i, j| old[i].to_bits() == new[j].to_bits())
}

fn rebuild(d: &SeqDiff<f64>, dir: Direction, cur: &[f64]) -> Option<Vec<f64>> {
    d.rebuild(dir, cur, |a, b| a.to_bits() == b.to_bits(), |&x| Some(x))
}

// 小さな値の集合から選び、一致が多く出るようにする（NaN と -0.0 を含む）。
fn small_value() -> impl Strategy<Value = f64> {
    prop_oneof![
        Just(0.0),
        Just(-0.0),
        Just(1.0),
        Just(2.0),
        Just(f64::NAN),
        Just(f64::INFINITY),
    ]
}

fn small_seq(max: usize) -> impl Strategy<Value = Vec<f64>> {
    prop::collection::vec(small_value(), 0..max)
}

fn any_bits_seq(max: usize) -> impl Strategy<Value = Vec<f64>> {
    prop::collection::vec(any::<u64>().prop_map(f64::from_bits), 0..max)
}

proptest! {
    #[test]
    fn rebuild_roundtrips_for_small_alphabet(old in small_seq(30), new in small_seq(30)) {
        let d = diff(&old, &new);
        prop_assert_eq!(bits(&rebuild(&d, Direction::Forward, &old).unwrap()), bits(&new));
        prop_assert_eq!(bits(&rebuild(&d, Direction::Backward, &new).unwrap()), bits(&old));
    }

    #[test]
    fn rebuild_roundtrips_for_arbitrary_bits(old in any_bits_seq(20), new in any_bits_seq(20)) {
        let d = diff(&old, &new);
        prop_assert_eq!(bits(&rebuild(&d, Direction::Forward, &old).unwrap()), bits(&new));
        prop_assert_eq!(bits(&rebuild(&d, Direction::Backward, &new).unwrap()), bits(&old));
    }

    #[test]
    fn same_sequences_have_empty_diff(xs in small_seq(30)) {
        let d = diff(&xs, &xs);
        prop_assert!(d.is_empty());
    }

    #[test]
    fn wrong_length_is_rejected(old in small_seq(20), new in small_seq(20), other in small_seq(25)) {
        let d = diff(&old, &new);
        if other.len() != old.len() {
            prop_assert!(rebuild(&d, Direction::Forward, &other).is_none());
        }
        if other.len() != new.len() {
            prop_assert!(rebuild(&d, Direction::Backward, &other).is_none());
        }
    }

    #[test]
    fn hunks_are_ordered_and_disjoint(old in small_seq(30), new in small_seq(30)) {
        let d = diff(&old, &new);
        let mut o_end = 0;
        let mut n_end = 0;
        for h in d.hunks() {
            prop_assert!(h.old_start() >= o_end && h.new_start() >= n_end);
            prop_assert!(!(h.removed().is_empty() && h.inserted().is_empty()));
            o_end = h.old_start() + h.removed().len();
            n_end = h.new_start() + h.inserted().len();
        }
        prop_assert!(o_end <= old.len() && n_end <= new.len());
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(12))]

    // 編集の数が上限を超えると、先頭と末尾だけを共通にする別の経路に入る。
    #[test]
    fn rebuild_roundtrips_beyond_the_search_limit(
        old in prop::collection::vec(0u8..4, MAX_SEARCHED_EDITS..MAX_SEARCHED_EDITS + 400),
        new in prop::collection::vec(0u8..4, MAX_SEARCHED_EDITS..MAX_SEARCHED_EDITS + 400),
        head in 0usize..50,
    ) {
        let f = |v: &[u8]| -> Vec<f64> { v.iter().map(|&x| f64::from(x)).collect() };
        let mut old = f(&old);
        let mut new = f(&new);
        // 先頭の共通部分を足して、共通の先頭と末尾の経路も通す。
        let shared: Vec<f64> = (0..head).map(|i| 100.0 + i as f64).collect();
        old.splice(0..0, shared.clone());
        new.splice(0..0, shared);
        let d = diff(&old, &new);
        prop_assert_eq!(bits(&rebuild(&d, Direction::Forward, &old).unwrap()), bits(&new));
        prop_assert_eq!(bits(&rebuild(&d, Direction::Backward, &new).unwrap()), bits(&old));
    }
}

#[test]
fn disjoint_sequences_beyond_limit_roundtrip() {
    let old: Vec<f64> = (0..2000).map(f64::from).collect();
    let new: Vec<f64> = (0..2500).map(|i| f64::from(i) + 10_000.0).collect();
    let d = diff(&old, &new);
    assert_eq!(
        bits(&rebuild(&d, Direction::Forward, &old).unwrap()),
        bits(&new)
    );
    assert_eq!(
        bits(&rebuild(&d, Direction::Backward, &new).unwrap()),
        bits(&old)
    );
}

#[test]
fn large_diff_keeps_common_head_and_tail_as_one_hunk() {
    let mut old: Vec<f64> = vec![-1.0, -2.0];
    old.extend((0..1500).map(f64::from));
    old.extend([-3.0, -4.0]);
    let mut new: Vec<f64> = vec![-1.0, -2.0];
    new.extend((0..1500).map(|i| f64::from(i) + 5_000.0));
    new.extend([-3.0, -4.0]);
    let d = diff(&old, &new);
    assert_eq!(d.hunks().len(), 1);
    assert_eq!(d.hunks()[0].old_start(), 2);
    assert_eq!(d.hunks()[0].removed().len(), 1500);
    assert_eq!(d.hunks()[0].inserted().len(), 1500);
}

#[test]
fn wrong_contents_in_a_hunk_are_rejected() {
    let old = [1.0, 2.0, 3.0];
    let new = [1.0, 9.0, 3.0];
    let d = diff(&old, &new);
    assert!(rebuild(&d, Direction::Forward, &[1.0, 5.0, 3.0]).is_none());
    assert!(rebuild(&d, Direction::Backward, &[1.0, 5.0, 3.0]).is_none());
}

#[test]
fn keep_returning_none_aborts_the_rebuild() {
    let old = [1.0, 2.0, 3.0];
    let new = [1.0, 9.0, 3.0];
    let d = diff(&old, &new);
    let r = d.rebuild(Direction::Forward, &old, |a, b| a == b, |_| None);
    assert!(r.is_none());
}
