use egui::{Event, Modifiers, PointerButton, Pos2, Rect, TouchDeviceId, TouchId, TouchPhase, pos2};
use gregory_editor::input_mapping::{
    PointerFrame, PointerInput, PointerMapping, WHEEL_ZOOM_PER_POINT, map_pointer_events,
    zoom_factors,
};
use proptest::prelude::*;

const RECT: Rect = Rect {
    min: pos2(10.0, 20.0),
    max: pos2(410.0, 320.0),
};

fn bad_f32() -> impl Strategy<Value = f32> {
    prop_oneof![
        Just(f32::NAN),
        Just(f32::INFINITY),
        Just(f32::NEG_INFINITY),
        Just(f32::MAX),
        Just(f32::MIN)
    ]
}

fn coord() -> impl Strategy<Value = f32> {
    prop_oneof![8 => -100.0f32..600.0, 1 => bad_f32()]
}

fn any_pos() -> impl Strategy<Value = Pos2> {
    (coord(), coord()).prop_map(|(x, y)| pos2(x, y))
}

fn inside_pos() -> impl Strategy<Value = Pos2> {
    (11.0f32..409.0, 21.0f32..319.0).prop_map(|(x, y)| pos2(x, y))
}

fn outside_pos() -> impl Strategy<Value = Pos2> {
    prop_oneof![
        (-100.0f32..9.0, 0.0f32..400.0).prop_map(|(x, y)| pos2(x, y)),
        (411.0f32..900.0, 0.0f32..400.0).prop_map(|(x, y)| pos2(x, y)),
        (0.0f32..500.0, -100.0f32..19.0).prop_map(|(x, y)| pos2(x, y)),
        (0.0f32..500.0, 321.0f32..900.0).prop_map(|(x, y)| pos2(x, y)),
        (bad_f32(), 21.0f32..319.0).prop_map(|(x, y)| pos2(x, y)),
        (11.0f32..409.0, bad_f32()).prop_map(|(x, y)| pos2(x, y)),
    ]
}

fn main_button() -> impl Strategy<Value = PointerButton> {
    prop_oneof![
        Just(PointerButton::Primary),
        Just(PointerButton::Secondary),
        Just(PointerButton::Middle)
    ]
}

fn extra_button() -> impl Strategy<Value = PointerButton> {
    prop_oneof![Just(PointerButton::Extra1), Just(PointerButton::Extra2)]
}

fn any_button() -> impl Strategy<Value = PointerButton> {
    prop_oneof![3 => main_button(), 1 => extra_button()]
}

fn modifiers() -> impl Strategy<Value = Modifiers> {
    (
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
    )
        .prop_map(|(alt, ctrl, shift, mac_cmd, command)| Modifiers {
            alt,
            ctrl,
            shift,
            mac_cmd,
            command,
        })
}

fn button_event(
    pos: impl Strategy<Value = Pos2>,
    button: impl Strategy<Value = PointerButton>,
    pressed: impl Strategy<Value = bool>,
) -> impl Strategy<Value = Event> {
    (pos, button, pressed, modifiers()).prop_map(|(pos, button, pressed, modifiers)| {
        Event::PointerButton {
            pos,
            button,
            pressed,
            modifiers,
        }
    })
}

fn touch_event() -> impl Strategy<Value = Event> {
    let phase = prop_oneof![
        Just(TouchPhase::Start),
        Just(TouchPhase::Move),
        Just(TouchPhase::End),
        Just(TouchPhase::Cancel)
    ];
    (phase, any_pos()).prop_map(|(phase, pos)| Event::Touch {
        device_id: TouchDeviceId(0),
        id: TouchId(0),
        phase,
        pos,
        force: None,
    })
}

fn any_event() -> impl Strategy<Value = Event> {
    prop_oneof![
        3 => any_pos().prop_map(Event::PointerMoved),
        6 => button_event(any_pos(), any_button(), any::<bool>()),
        2 => touch_event(),
        1 => any::<bool>().prop_map(Event::WindowFocused),
        1 => Just(Event::Copy),
    ]
}

fn any_events() -> impl Strategy<Value = Vec<Event>> {
    proptest::collection::vec(any_event(), 0..12)
}

fn is_focus_lost(e: &Event) -> bool {
    matches!(e, Event::WindowFocused(false))
}

fn is_extra(e: &Event) -> bool {
    matches!(e, Event::PointerButton { button, .. } if matches!(button, PointerButton::Extra1 | PointerButton::Extra2))
}

fn any_rect() -> impl Strategy<Value = Rect> {
    prop_oneof![
        3 => Just(RECT),
        1 => (coord(), coord(), coord(), coord()).prop_map(|(a, b, c, d)| Rect { min: pos2(a, b), max: pos2(c, d) }),
        1 => Just(Rect::NOTHING),
        1 => Just(Rect { min: pos2(400.0, 300.0), max: pos2(0.0, 0.0) }),
    ]
}

fn any_frame() -> impl Strategy<Value = PointerFrame> {
    (
        any_rect(),
        any::<bool>(),
        proptest::option::of(any_button()),
        any::<bool>(),
        any::<bool>(),
    )
        .prop_map(
            |(rect, accept_press, held, any_down, multi_touch)| PointerFrame {
                rect,
                accept_press,
                held,
                any_down,
                multi_touch,
            },
        )
}

fn frame(held: Option<PointerButton>) -> PointerFrame {
    PointerFrame {
        rect: RECT,
        accept_press: true,
        held,
        any_down: true,
        multi_touch: false,
    }
}

fn same_f64(a: f64, b: f64) -> bool {
    a == b || (a.is_nan() && b.is_nan())
}

fn moves(m: &PointerMapping) -> Vec<[f64; 2]> {
    m.inputs
        .iter()
        .filter_map(|i| match i {
            PointerInput::Move(p) => Some(*p),
            _ => None,
        })
        .collect()
}

fn without_moves(m: &PointerMapping) -> Vec<PointerInput> {
    m.inputs
        .iter()
        .filter(|i| !matches!(i, PointerInput::Move(_)))
        .cloned()
        .collect()
}

fn count(m: &PointerMapping, pred: fn(&PointerInput) -> bool) -> usize {
    m.inputs.iter().filter(|i| pred(i)).count()
}

fn is_press(i: &PointerInput) -> bool {
    matches!(i, PointerInput::Press { .. })
}
fn is_release(i: &PointerInput) -> bool {
    matches!(i, PointerInput::Release)
}
fn is_cancel(i: &PointerInput) -> bool {
    matches!(i, PointerInput::Cancel)
}

/// ドラッグを持たない・無視されるイベント（ほかのボタン、移動、無関係なイベント）。
fn ignorable_while_held(b: PointerButton) -> impl Strategy<Value = Event> {
    prop_oneof![
        any_pos().prop_map(Event::PointerMoved),
        button_event(any_pos(), any_button(), Just(true)),
        button_event(
            any_pos(),
            any_button().prop_filter("b 以外", move |x| *x != b),
            Just(false)
        ),
        Just(Event::Copy),
        Just(Event::WindowFocused(true)),
    ]
}

proptest! {
    #[test]
    fn moves_are_always_emitted_in_order_relative_to_the_rect(events in any_events(), f in any_frame()) {
        let want: Vec<Pos2> = events.iter().filter_map(|e| match e {
            Event::PointerMoved(p) => Some(*p),
            _ => None,
        }).collect();
        let got = moves(&map_pointer_events(&events, f));
        prop_assert_eq!(got.len(), want.len());
        for (g, p) in got.iter().zip(&want) {
            prop_assert!(same_f64(g[0], f64::from(p.x - f.rect.min.x)));
            prop_assert!(same_f64(g[1], f64::from(p.y - f.rect.min.y)));
        }
    }

    #[test]
    fn a_press_inside_starts_one_drag(
        pos in inside_pos(), button in main_button(), m in modifiers(),
    ) {
        let e = Event::PointerButton { pos, button, pressed: true, modifiers: m };
        let out = map_pointer_events(&[e], frame(None));
        let want = PointerInput::Press {
            pos: [f64::from(pos.x - RECT.min.x), f64::from(pos.y - RECT.min.y)],
            force_orbit: matches!(button, PointerButton::Secondary | PointerButton::Middle) || m.alt,
            additive: m.shift || m.ctrl || m.command || m.mac_cmd,
        };
        prop_assert_eq!(out.inputs, vec![want]);
        prop_assert_eq!(out.held, Some(button));
    }

    #[test]
    fn a_press_outside_or_unaccepted_or_extra_is_refused(
        pos in prop_oneof![outside_pos(), any_pos().prop_filter("外", |p| !RECT.contains(*p))],
        inside in inside_pos(), button in any_button(), m in modifiers(),
    ) {
        let outside = Event::PointerButton { pos, button, pressed: true, modifiers: m };
        let out = map_pointer_events(&[outside], frame(None));
        prop_assert_eq!(out, PointerMapping::default());

        let unaccepted = Event::PointerButton { pos: inside, button, pressed: true, modifiers: m };
        let out = map_pointer_events(std::slice::from_ref(&unaccepted), PointerFrame { accept_press: false, ..frame(None) });
        prop_assert_eq!(out, PointerMapping::default());

        if matches!(button, PointerButton::Extra1 | PointerButton::Extra2) {
            let out = map_pointer_events(&[unaccepted], frame(None));
            prop_assert_eq!(out, PointerMapping::default());
        }
    }

    #[test]
    fn extra_buttons_never_change_the_output(
        events in any_events(),
        f in any_frame().prop_filter("held は Extra でない", |f| !matches!(f.held, Some(PointerButton::Extra1 | PointerButton::Extra2))),
    ) {
        let kept: Vec<Event> = events.iter().filter(|e| !is_extra(e)).cloned().collect();
        // NaN を含む Move は == で等しくならないため、表示で比べる
        prop_assert_eq!(format!("{:?}", map_pointer_events(&events, f)), format!("{:?}", map_pointer_events(&kept, f)));
    }

    #[test]
    fn other_buttons_are_ignored_during_a_drag(
        b in main_button(), events in proptest::collection::vec(main_button().prop_flat_map(ignorable_while_held), 0..10),
    ) {
        let events: Vec<Event> = events.into_iter().filter(|e| match e {
            Event::PointerButton { button, pressed: false, .. } => *button != b,
            _ => true,
        }).collect();
        let out = map_pointer_events(&events, frame(Some(b)));
        prop_assert_eq!(without_moves(&out), vec![]);
        prop_assert_eq!(out.held, Some(b));
    }

    #[test]
    fn releasing_the_held_button_ends_the_drag_and_allows_a_new_press(
        b in main_button(), c in any_button(), pos in inside_pos(), m in modifiers(),
    ) {
        let release = Event::PointerButton { pos, button: b, pressed: false, modifiers: m };
        let press = Event::PointerButton { pos, button: c, pressed: true, modifiers: m };
        let out = map_pointer_events(std::slice::from_ref(&release), frame(Some(b)));
        prop_assert_eq!(out, PointerMapping { inputs: vec![PointerInput::Release], held: None });

        let out = map_pointer_events(&[release, press], frame(Some(b)));
        if matches!(c, PointerButton::Extra1 | PointerButton::Extra2) {
            prop_assert_eq!(out, PointerMapping { inputs: vec![PointerInput::Release], held: None });
        } else {
            prop_assert_eq!(out.inputs.len(), 2);
            prop_assert_eq!(&out.inputs[0], &PointerInput::Release);
            prop_assert!(is_press(&out.inputs[1]));
            prop_assert_eq!(out.held, Some(c));
        }
    }

    #[test]
    fn focus_loss_cancels_without_release_or_press(
        events in any_events(), f in any_frame(), at in any::<prop::sample::Index>(),
    ) {
        let mut events = events;
        let i = at.index(events.len() + 1);
        events.insert(i, Event::WindowFocused(false));
        let out = map_pointer_events(&events, f);
        prop_assert_eq!(count(&out, is_release), 0);
        prop_assert_eq!(count(&out, is_press), 0);
        prop_assert_eq!(count(&out, is_cancel), usize::from(f.held.is_some()));
        prop_assert_eq!(out.held, None);
    }

    #[test]
    fn focus_loss_position_does_not_matter_apart_from_moves(
        base in any_events(), f in any_frame(),
        a in any::<prop::sample::Index>(), b in any::<prop::sample::Index>(),
    ) {
        let base: Vec<Event> = base.into_iter().filter(|e| !is_focus_lost(e)).collect();
        let at = |ix: prop::sample::Index| {
            let mut v = base.clone();
            v.insert(ix.index(base.len() + 1), Event::WindowFocused(false));
            v
        };
        let x = map_pointer_events(&at(a), f);
        let y = map_pointer_events(&at(b), f);
        prop_assert_eq!(without_moves(&x), without_moves(&y));
        prop_assert_eq!(x.held, y.held);
    }

    #[test]
    fn touch_cancel_cancels_only_a_drag(b in any_button(), pos in any_pos()) {
        let e = Event::Touch { device_id: TouchDeviceId(1), id: TouchId(2), phase: TouchPhase::Cancel, pos, force: None };
        let out = map_pointer_events(std::slice::from_ref(&e), frame(Some(b)));
        prop_assert_eq!(out, PointerMapping { inputs: vec![PointerInput::Cancel], held: None });
        let out = map_pointer_events(&[e], frame(None));
        prop_assert_eq!(out, PointerMapping::default());
    }

    #[test]
    fn a_second_finger_cancels_the_drag_at_the_end_of_the_frame(
        b in main_button(),
        events in proptest::collection::vec(ignorable_while_held(PointerButton::Primary), 0..6),
        any_down in any::<bool>(),
    ) {
        let events: Vec<Event> = events.into_iter().filter(|e| !matches!(e, Event::PointerButton { pressed: false, button: PointerButton::Primary, .. })).collect();
        let f = PointerFrame { multi_touch: true, any_down, ..frame(Some(b)) };
        // 押下は b 以外で、解放も b 以外のとき、b は最後まで残る。
        let events: Vec<Event> = events.into_iter().filter(|e| !matches!(e, Event::PointerButton { button, pressed: false, .. } if *button == b)).collect();
        let out = map_pointer_events(&events, f);
        prop_assert_eq!(out.inputs.last(), Some(&PointerInput::Cancel));
        prop_assert_eq!(count(&out, is_release), 0);
        prop_assert_eq!(out.held, None);
    }

    #[test]
    fn a_missed_release_is_made_up_when_no_button_is_down(
        b in main_button(),
        events in proptest::collection::vec(ignorable_while_held(PointerButton::Primary), 0..6),
    ) {
        let events: Vec<Event> = events.into_iter().filter(|e| !matches!(e, Event::PointerButton { button, pressed: false, .. } if *button == b)).collect();
        let f = PointerFrame { any_down: false, ..frame(Some(b)) };
        let out = map_pointer_events(&events, f);
        prop_assert_eq!(out.inputs.last(), Some(&PointerInput::Release));
        prop_assert_eq!(count(&out, is_cancel), 0);
        prop_assert_eq!(out.held, None);
    }

    #[test]
    fn output_is_consistent_with_the_drag_state(events in any_events(), f in any_frame()) {
        let out = map_pointer_events(&events, f);
        let mut dragging = f.held.is_some();
        for i in &out.inputs {
            match i {
                PointerInput::Press { .. } => {
                    prop_assert!(!dragging, "ドラッグ中の Press");
                    dragging = true;
                }
                PointerInput::Release | PointerInput::Cancel => {
                    prop_assert!(dragging, "ドラッグ外の Release/Cancel");
                    dragging = false;
                }
                PointerInput::Move(_) => {}
            }
        }
        prop_assert_eq!(dragging, out.held.is_some());
        if !f.any_down || f.multi_touch {
            prop_assert_eq!(out.held, None);
        }
        if f.held.is_none() && count(&out, is_press) == 0 {
            prop_assert_eq!(out.held, None);
        }
    }

    #[test]
    fn empty_events_only_settle_the_end_of_frame(f in any_frame()) {
        let out = map_pointer_events(&[], f);
        let want = match f.held {
            None => PointerMapping::default(),
            Some(_) if f.multi_touch => PointerMapping { inputs: vec![PointerInput::Cancel], held: None },
            Some(_) if !f.any_down => PointerMapping { inputs: vec![PointerInput::Release], held: None },
            Some(b) => PointerMapping { inputs: vec![], held: Some(b) },
        };
        prop_assert_eq!(out, want);
    }

    #[test]
    fn never_panics_on_any_events_and_rect(events in any_events(), f in any_frame()) {
        let _ = map_pointer_events(&events, f);
    }
}

#[test]
fn non_finite_press_positions_and_degenerate_rects_do_not_panic() {
    for p in [
        pos2(f32::NAN, f32::NAN),
        pos2(f32::INFINITY, 0.0),
        pos2(0.0, f32::NEG_INFINITY),
    ] {
        for rect in [Rect::NOTHING, Rect::ZERO] {
            let e = Event::PointerButton {
                pos: p,
                button: PointerButton::Primary,
                pressed: true,
                modifiers: Modifiers::NONE,
            };
            let f = PointerFrame {
                rect,
                ..frame(None)
            };
            let out = map_pointer_events(&[e, Event::PointerMoved(p)], f);
            assert_eq!(count(&out, is_press), 0);
        }
    }
}

fn scroll() -> impl Strategy<Value = f32> {
    prop_oneof![0.01f32..1000.0, -1000.0f32..-0.01]
}

fn pinch_ratio() -> impl Strategy<Value = f32> {
    (0.1f32..10.0).prop_filter("1 に近すぎない", |p| (p - 1.0).abs() > 1e-3)
}

fn odd_f32() -> impl Strategy<Value = f32> {
    prop_oneof![
        bad_f32(),
        Just(0.0),
        Just(-0.0),
        Just(1.0),
        Just(-1.0),
        Just(f32::MIN_POSITIVE),
        Just(f32::EPSILON),
        Just(1.0 + f32::EPSILON),
        Just(1.0 - f32::EPSILON),
        Just(1.0e-45),
        any::<f32>(),
    ]
}

proptest! {
    #[test]
    fn no_zoom_while_moving(s in odd_f32(), p in odd_f32()) {
        prop_assert!(zoom_factors(s, p, true).is_empty());
    }

    #[test]
    fn wheel_then_pinch_in_that_order(s in scroll(), p in pinch_ratio()) {
        let got = zoom_factors(s, p, false);
        let wheel = (-f64::from(s) * WHEEL_ZOOM_PER_POINT).exp();
        prop_assert_eq!(got, vec![wheel, 1.0 / f64::from(p)]);
        prop_assert_eq!(zoom_factors(s, 1.0, false), vec![wheel]);
        prop_assert_eq!(zoom_factors(0.0, p, false), vec![1.0 / f64::from(p)]);
    }

    #[test]
    fn invalid_amounts_are_dropped_individually(
        s in scroll(), p in pinch_ratio(),
        bad_s in prop_oneof![bad_f32().prop_filter("非有限", |x| !x.is_finite()), Just(0.0f32), Just(-0.0f32)],
        bad_p in prop_oneof![bad_f32().prop_filter("非有限", |x| !x.is_finite()), Just(0.0f32), Just(-0.0f32), -1000.0f32..0.0, Just(1.0f32), Just(1.0 + f32::EPSILON / 2.0)],
    ) {
        prop_assert_eq!(zoom_factors(bad_s, p, false), vec![1.0 / f64::from(p)]);
        prop_assert_eq!(zoom_factors(s, bad_p, false), vec![(-f64::from(s) * WHEEL_ZOOM_PER_POINT).exp()]);
        prop_assert!(zoom_factors(bad_s, bad_p, false).is_empty());
    }

    #[test]
    fn factors_are_always_finite_positive_and_not_one(s in odd_f32(), p in odd_f32(), moving in any::<bool>()) {
        let got = zoom_factors(s, p, moving);
        prop_assert!(got.len() <= 2);
        for f in got {
            prop_assert!(f.is_finite() && f > 0.0 && f != 1.0, "{f}");
        }
    }
}
