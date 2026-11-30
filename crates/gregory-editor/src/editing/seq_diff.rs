//! 列の差分。前の列から後ろの列へ（とその逆へ）組み立て直すための、変わった区間だけを持つ。

/// 編集の数がこれを超える差分は、最短の編集を探さず、共通の先頭と末尾の間を1つの区間にする（探索の記憶量を抑えるため）。
pub const MAX_SEARCHED_EDITS: usize = 1024;

/// 1つの変わった区間。前の列の `old_start` からの `removed` が、後ろの列の `new_start` からの `inserted` に置き換わる。
#[derive(Clone, Debug, PartialEq)]
pub struct Hunk<T> {
    old_start: usize,
    new_start: usize,
    removed: Vec<T>,
    inserted: Vec<T>,
}

impl<T> Hunk<T> {
    pub fn old_start(&self) -> usize {
        self.old_start
    }

    pub fn new_start(&self) -> usize {
        self.new_start
    }

    pub fn removed(&self) -> &[T] {
        &self.removed
    }

    pub fn inserted(&self) -> &[T] {
        &self.inserted
    }
}

/// 差分を当てる向き。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    /// 前の列から後ろの列へ。
    Forward,
    /// 後ろの列から前の列へ。
    Backward,
}

/// 区間の片側から見た値：`(元の列での開始, 先の列での開始, 元の列から消す要素, 先の列に入れる要素)`。
type Side<'a, T> = (usize, usize, &'a [T], &'a [T]);

/// 列の差分。区間は重ならず、前の列でも後ろの列でも開始の昇順に並ぶ。区間の外の要素は、順序を保って対応する。
#[derive(Clone, Debug, PartialEq)]
pub struct SeqDiff<T> {
    old_len: usize,
    new_len: usize,
    hunks: Vec<Hunk<T>>,
}

impl<T: Clone> SeqDiff<T> {
    /// `same(i, j)` が真の `old[i]` と `new[j]` を、変わらない要素として対応させうる。
    pub fn between(old: &[T], new: &[T], same: impl Fn(usize, usize) -> bool) -> Self {
        let (n, m) = (old.len(), new.len());
        let matched = shortest_matches(n, m, &same, MAX_SEARCHED_EDITS)
            .filter(|pairs| is_valid_matching(pairs, n, m, &same))
            .unwrap_or_else(|| prefix_suffix_matches(n, m, &same));
        let mut hunks = Vec::new();
        let (mut i, mut j) = (0, 0);
        for &(mi, mj) in matched.iter().chain(std::iter::once(&(n, m))) {
            if mi > i || mj > j {
                hunks.push(Hunk {
                    old_start: i,
                    new_start: j,
                    removed: old[i..mi].to_vec(),
                    inserted: new[j..mj].to_vec(),
                });
            }
            (i, j) = (mi + 1, mj + 1);
        }
        Self {
            old_len: n,
            new_len: m,
            hunks,
        }
    }

    pub fn old_len(&self) -> usize {
        self.old_len
    }

    pub fn new_len(&self) -> usize {
        self.new_len
    }

    pub fn hunks(&self) -> &[Hunk<T>] {
        &self.hunks
    }

    pub fn is_empty(&self) -> bool {
        self.hunks.is_empty()
    }

    /// 元の列の、区間の外の要素の番号から、先の列での番号への対応（区間の中の要素は `None`）。
    pub fn index_map(&self, direction: Direction) -> Vec<Option<usize>> {
        let source_len = self.source_len(direction);
        let mut map = vec![None; source_len];
        let (mut i, mut j) = (0, 0);
        for (from_start, to_start, take, put) in self.sides(direction) {
            while i < from_start && i < source_len {
                map[i] = Some(j);
                i += 1;
                j += 1;
            }
            i = from_start + take.len();
            j = to_start + put.len();
        }
        while i < source_len {
            map[i] = Some(j);
            i += 1;
            j += 1;
        }
        map
    }

    /// `current` に差分を当てた列。長さや区間の中身が差分の想定と合わない、または `keep` が `None` を返したら `None`。
    ///
    /// `same` は区間の中の要素が想定どおりかを、`keep` は区間の外の要素を先の列の値にする方法を決める。
    pub fn rebuild(
        &self,
        direction: Direction,
        current: &[T],
        same: impl Fn(&T, &T) -> bool,
        mut keep: impl FnMut(&T) -> Option<T>,
    ) -> Option<Vec<T>> {
        if current.len() != self.source_len(direction) {
            return None;
        }
        let mut out = Vec::with_capacity(self.target_len(direction));
        let mut cursor = 0;
        for (start, _, take, put) in self.sides(direction) {
            let end = start.checked_add(take.len())?;
            let kept = current.get(cursor..start)?;
            let replaced = current.get(start..end)?;
            if !replaced.iter().zip(take).all(|(a, b)| same(a, b)) {
                return None;
            }
            for x in kept {
                out.push(keep(x)?);
            }
            out.extend_from_slice(put);
            cursor = end;
        }
        for x in current.get(cursor..)? {
            out.push(keep(x)?);
        }
        (out.len() == self.target_len(direction)).then_some(out)
    }

    fn source_len(&self, direction: Direction) -> usize {
        match direction {
            Direction::Forward => self.old_len,
            Direction::Backward => self.new_len,
        }
    }

    fn target_len(&self, direction: Direction) -> usize {
        match direction {
            Direction::Forward => self.new_len,
            Direction::Backward => self.old_len,
        }
    }

    fn sides(&self, direction: Direction) -> impl Iterator<Item = Side<'_, T>> {
        self.hunks.iter().map(move |h| match direction {
            Direction::Forward => (h.old_start, h.new_start, &h.removed[..], &h.inserted[..]),
            Direction::Backward => (h.new_start, h.old_start, &h.inserted[..], &h.removed[..]),
        })
    }
}

/// 対応の組が、両方の列で狭義の昇順で、範囲内で、`same` を満たすか。
fn is_valid_matching(
    pairs: &[(usize, usize)],
    n: usize,
    m: usize,
    same: &impl Fn(usize, usize) -> bool,
) -> bool {
    let in_order = pairs.windows(2).all(|w| w[0].0 < w[1].0 && w[0].1 < w[1].1);
    in_order && pairs.iter().all(|&(i, j)| i < n && j < m && same(i, j))
}

/// 共通の先頭と末尾だけを対応させる。
fn prefix_suffix_matches(
    n: usize,
    m: usize,
    same: &impl Fn(usize, usize) -> bool,
) -> Vec<(usize, usize)> {
    let prefix = (0..n.min(m)).take_while(|&i| same(i, i)).count();
    let suffix = (0..n.min(m) - prefix)
        .take_while(|&k| same(n - 1 - k, m - 1 - k))
        .count();
    (0..prefix)
        .map(|i| (i, i))
        .chain((0..suffix).rev().map(|k| (n - 1 - k, m - 1 - k)))
        .collect()
}

/// Myers の方法で、編集（削除と挿入）の数が最小になる対応を探す。編集が `max_edits` を超えるなら `None`。
fn shortest_matches(
    n: usize,
    m: usize,
    same: &impl Fn(usize, usize) -> bool,
    max_edits: usize,
) -> Option<Vec<(usize, usize)>> {
    let limit = max_edits.min(n.saturating_add(m));
    let (ni, mi) = (to_isize(n)?, to_isize(m)?);
    let off = to_isize(limit)?.checked_add(1)?;
    let mut v = vec![0isize; limit.checked_mul(2)?.checked_add(3)?];
    // 歩みごとに、その歩みを始める前の v のうち、後で辿るのに要る対角線 -d-1..=d+1 だけを残す
    let mut trace: Vec<Vec<isize>> = Vec::new();
    let at = |k: isize| usize::try_from(k + off).ok();
    for d in 0..=to_isize(limit)? {
        trace.push(v.get(at(-d - 1)?..=at(d + 1)?)?.to_vec());
        let mut k = -d;
        while k <= d {
            let down = k == -d || (k != d && v[at(k - 1)?] < v[at(k + 1)?]);
            let mut x = if down {
                v[at(k + 1)?]
            } else {
                v[at(k - 1)?] + 1
            };
            let mut y = x - k;
            while x < ni && y < mi && x >= 0 && y >= 0 && same(x as usize, y as usize) {
                x += 1;
                y += 1;
            }
            v[at(k)?] = x;
            if x >= ni && y >= mi {
                return backtrack(&trace, ni, mi);
            }
            k += 2;
        }
    }
    None
}

fn backtrack(trace: &[Vec<isize>], n: isize, m: isize) -> Option<Vec<(usize, usize)>> {
    let mut pairs = Vec::new();
    let (mut x, mut y) = (n, m);
    for (d, snapshot) in trace.iter().enumerate().rev() {
        let d = to_isize(d)?;
        let get = |k: isize| {
            usize::try_from(k + d + 1)
                .ok()
                .and_then(|i| snapshot.get(i).copied())
        };
        let k = x - y;
        let prev_k = if k == -d || (k != d && get(k - 1)? < get(k + 1)?) {
            k + 1
        } else {
            k - 1
        };
        let prev_x = get(prev_k)?;
        let prev_y = prev_x - prev_k;
        while x > prev_x && y > prev_y {
            x -= 1;
            y -= 1;
            pairs.push((usize::try_from(x).ok()?, usize::try_from(y).ok()?));
        }
        (x, y) = (prev_x, prev_y);
    }
    pairs.reverse();
    Some(pairs)
}

fn to_isize(n: usize) -> Option<isize> {
    isize::try_from(n).ok()
}
