//! 選択のモードと要素。クリックでの追加・解除・置換、全選択、モードの切り替え。

use gregory_core::{CageModel, EdgeKey, SelectMode, Selection, convert_selection, edge_map};

use super::mirror::MirrorIndex;

/// 選択の対象になる1つの要素。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Element {
    Vertex(usize),
    Edge(EdgeKey),
    Face(usize),
}

impl Element {
    pub fn mode(self) -> SelectMode {
        match self {
            Self::Vertex(_) => SelectMode::Vertex,
            Self::Edge(_) => SelectMode::Edge,
            Self::Face(_) => SelectMode::Face,
        }
    }

    /// ケージに実在する要素か（範囲外の番号や、面にない辺は偽）。
    pub fn exists_in(self, cage: &CageModel) -> bool {
        match self {
            Self::Vertex(v) => v < cage.v.len(),
            Self::Edge(key) => edge_map(&cage.f).contains(key),
            Self::Face(f) => f < cage.f.len(),
        }
    }
}

/// モードの表示名。
pub fn mode_label(mode: SelectMode) -> &'static str {
    match mode {
        SelectMode::Vertex => "点",
        SelectMode::Edge => "辺",
        SelectMode::Face => "面",
    }
}

/// 選択のモードと、選んだ要素（選んだ順）。
///
/// `primary` は、ミラー編集で自分で選んだ側の要素（ミラーで足した対の要素を含まない）。ミラー編集でなければ `items` と同じ。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EditSelection {
    items: Selection,
    primary: Selection,
}

impl Default for EditSelection {
    fn default() -> Self {
        Self::new(SelectMode::Vertex)
    }
}

impl EditSelection {
    pub fn new(mode: SelectMode) -> Self {
        Self {
            items: empty(mode),
            primary: empty(mode),
        }
    }

    /// 要素をそのまま選択にする（ミラーの区別はしない）。
    pub fn from_items(items: Selection) -> Self {
        Self {
            primary: items.clone(),
            items,
        }
    }

    pub fn mode(&self) -> SelectMode {
        self.items.mode()
    }

    pub fn items(&self) -> &Selection {
        &self.items
    }

    /// ミラー編集で自分で選んだ側の要素。
    pub fn primary(&self) -> &Selection {
        &self.primary
    }

    pub fn len(&self) -> usize {
        match &self.items {
            Selection::Vertices(v) => v.len(),
            Selection::Edges(e) => e.len(),
            Selection::Faces(f) => f.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn contains(&self, element: Element) -> bool {
        contains(&self.items, element)
    }

    /// クリックでの選択。追加なら、選択済みの要素は外し、未選択なら足す。追加でなければ、その要素だけにする。
    /// いまのモードと違う種類の要素は無視する。
    pub fn click(&mut self, element: Element, additive: bool) {
        if element.mode() != self.mode() {
            return;
        }
        self.click_group(element, &[element], additive);
    }

    /// ミラー編集でのクリックの選択。要素とそのミラーの対を、まとめて足すか外す。対は `primary` には入れない。
    pub fn click_mirrored(
        &mut self,
        cage: &CageModel,
        mirror: &MirrorIndex,
        element: Element,
        additive: bool,
    ) {
        if element.mode() != self.mode() {
            return;
        }
        let mut group = vec![element];
        group.extend(mirror.element(cage, element));
        self.click_group(element, &group, additive);
    }

    /// ミラー編集で要素を押したときの選択。選択済みの要素を修飾なしで押し、それが自分で選んだ側でなければ、自分で選んだ側を映した側に替える。
    pub fn press_mirrored(
        &mut self,
        cage: &CageModel,
        mirror: &MirrorIndex,
        element: Element,
        additive: bool,
    ) {
        if !additive && self.contains(element) {
            if !contains(&self.primary, element) {
                self.primary = mirrored(cage, mirror, &self.primary);
            }
            return;
        }
        self.click_mirrored(cage, mirror, element, additive);
    }

    /// 自分で選んだ側のミラーの対を、選択に足す。
    pub fn add_mirror(&mut self, cage: &CageModel, mirror: &MirrorIndex) {
        let pairs = mirrored(cage, mirror, &self.primary);
        for element in elements(&pairs) {
            if !contains(&self.items, element) {
                push(&mut self.items, element);
            }
        }
    }

    /// 自分で選んだ側を、いまの選択全体にする。
    pub fn reset_primary(&mut self) {
        self.primary = self.items.clone();
    }

    fn click_group(&mut self, element: Element, group: &[Element], additive: bool) {
        let selected = self.contains(element);
        if !additive {
            self.clear();
        }
        if additive && selected {
            for &g in group {
                remove(&mut self.items, g);
                remove(&mut self.primary, g);
            }
        } else {
            for &g in group {
                if !contains(&self.items, g) {
                    push(&mut self.items, g);
                }
            }
            if !contains(&self.primary, element) {
                push(&mut self.primary, element);
            }
        }
    }

    /// 要素を押したときの選択。選択済みの要素を修飾なしで押したときは、選択を保ったまま移動に入れるよう変えない。
    pub fn press(&mut self, element: Element, additive: bool) {
        if !additive && self.contains(element) {
            return;
        }
        self.click(element, additive);
    }

    /// モードを切り替え、いまの選択を新しいモードの要素に変換する。
    pub fn set_mode(&mut self, cage: &CageModel, mode: SelectMode) {
        if mode != self.mode() {
            self.items = convert_selection(cage, &self.items, mode);
            self.reset_primary();
        }
    }

    pub fn select_all(&mut self, cage: &CageModel) {
        self.items = match self.mode() {
            SelectMode::Vertex => Selection::Vertices((0..cage.v.len()).collect()),
            SelectMode::Edge => Selection::Edges(edge_map(&cage.f).keys().collect()),
            SelectMode::Face => Selection::Faces((0..cage.f.len()).collect()),
        };
        self.reset_primary();
    }

    /// モードは変えずに、選択を空にする。
    pub fn clear(&mut self) {
        self.items = empty(self.mode());
        self.primary = empty(self.mode());
    }

    /// 選択に含まれる頂点（重複なし、範囲外は除く）。
    pub fn vertices(&self, cage: &CageModel) -> Vec<usize> {
        gregory_core::selection_vertices(cage, &self.items)
            .into_iter()
            .filter(|&v| v < cage.v.len())
            .collect()
    }

    /// 自分で選んだ側に含まれる頂点（重複なし、範囲外は除く）。
    pub fn primary_vertices(&self, cage: &CageModel) -> Vec<usize> {
        gregory_core::selection_vertices(cage, &self.primary)
            .into_iter()
            .filter(|&v| v < cage.v.len())
            .collect()
    }

    /// 点モードで1つだけ選んでいるときの、その頂点。
    pub fn single_vertex(&self) -> Option<usize> {
        match &self.items {
            Selection::Vertices(v) if v.len() == 1 => v.first().copied(),
            _ => None,
        }
    }
}

fn contains(items: &Selection, element: Element) -> bool {
    match (items, element) {
        (Selection::Vertices(v), Element::Vertex(x)) => v.contains(&x),
        (Selection::Edges(e), Element::Edge(x)) => e.contains(&x),
        (Selection::Faces(f), Element::Face(x)) => f.contains(&x),
        _ => false,
    }
}

fn push(items: &mut Selection, element: Element) {
    match (items, element) {
        (Selection::Vertices(v), Element::Vertex(x)) => v.push(x),
        (Selection::Edges(e), Element::Edge(x)) => e.push(x),
        (Selection::Faces(f), Element::Face(x)) => f.push(x),
        _ => {}
    }
}

fn remove(items: &mut Selection, element: Element) {
    match (items, element) {
        (Selection::Vertices(v), Element::Vertex(x)) => v.retain(|&y| y != x),
        (Selection::Edges(e), Element::Edge(x)) => e.retain(|&y| y != x),
        (Selection::Faces(f), Element::Face(x)) => f.retain(|&y| y != x),
        _ => {}
    }
}

fn elements(items: &Selection) -> Vec<Element> {
    match items {
        Selection::Vertices(v) => v.iter().map(|&x| Element::Vertex(x)).collect(),
        Selection::Edges(e) => e.iter().map(|&x| Element::Edge(x)).collect(),
        Selection::Faces(f) => f.iter().map(|&x| Element::Face(x)).collect(),
    }
}

/// 要素それぞれのミラーの対（対のないものは除き、重複は除く）。モードは `items` と同じ。
fn mirrored(cage: &CageModel, mirror: &MirrorIndex, items: &Selection) -> Selection {
    let mut out = empty(items.mode());
    for element in elements(items) {
        if let Some(m) = mirror.element(cage, element)
            && !contains(&out, m)
        {
            push(&mut out, m);
        }
    }
    out
}

fn empty(mode: SelectMode) -> Selection {
    match mode {
        SelectMode::Vertex => Selection::Vertices(Vec::new()),
        SelectMode::Edge => Selection::Edges(Vec::new()),
        SelectMode::Face => Selection::Faces(Vec::new()),
    }
}
