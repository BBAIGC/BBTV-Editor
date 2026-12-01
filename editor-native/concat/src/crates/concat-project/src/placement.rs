// SPDX-License-Identifier: AGPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Jareer Abdullah

//! Where a clip may go: no clip ever covers another on its lane.
//!
//! Lanes exist so two pieces of media never share a span of one lane. A
//! clip can sit beside another, between two, or anywhere a lane is empty;
//! it never lands on top of one. Every command that places, moves or
//! lengthens a clip asks these, and so does the window's drag, so what the
//! drag shows is what the drop does.

use std::collections::HashSet;

use crate::commands::ClipMove;
use crate::model::Timeline;

/// How far two clips may run into each other and still count as touching:
/// float seconds that should meet exactly sometimes miss by a hair.
pub const TOUCH: f64 = 1e-6;

/// Whether `[a_start, a_end)` and `[b_start, b_end)` share more than an edge.
fn covers(a_start: f64, a_end: f64, b_start: f64, b_end: f64) -> bool {
    a_start < b_end - TOUCH && b_start < a_end - TOUCH
}

impl Timeline {
    /// Preview Alt-drag copies with stable temporary ids, preserving all clip
    /// properties and remapping detached audio when its picture is copied too.
    pub fn copy_insert_preview(&self, copies: &[ClipMove]) -> Option<(Timeline, Vec<(String, String)>)> {
        let clips = copies.iter().map(|wanted| {
            let mut clip = self.clip(&wanted.clip_id)?.clone();
            clip.start = wanted.start; clip.track_id = wanted.track_id.clone(); Some(clip)
        }).collect::<Option<Vec<_>>>()?;
        self.paste_insert_preview(&clips)
    }

    /// Clipboard clips inserted together at their target positions. The
    /// clipboard remains unchanged and relative positions are preserved.
    pub fn paste_insert_preview(&self, clips: &[crate::model::Clip]) -> Option<(Timeline, Vec<(String, String)>)> {
        let mut preview = self.clone();
        let mut identities = Vec::new();
        for source in clips {
            if identities.iter().any(|(original, _)| original == &source.id) { return None; }
            let mut copy = source.clone();
            let mut id = format!("__bbtv-copy-{}", copy.id);
            while preview.clip(&id).is_some() { id.push('_'); }
            identities.push((copy.id.clone(), id.clone()));
            copy.id = id;
            preview.clips.push(std::sync::Arc::new(copy));
        }
        for (_, id) in &identities {
            let copy = preview.clip_mut(id)?;
            copy.detached_from = copy.detached_from.as_ref().and_then(|source|
                identities.iter().find(|(original, _)| original == source).map(|(_, id)| id.clone()));
        }
        let moves: Vec<ClipMove> = clips.iter().map(|clip| ClipMove {
            clip_id: identities.iter().find(|(source, _)| source == &clip.id).unwrap().1.clone(),
            track_id: clip.track_id.clone(), start: clip.start,
        }).collect();
        let resolved = preview.resolve_insert_moves(&moves)?;
        for wanted in resolved {
            let clip = preview.clip_mut(&wanted.clip_id)?;
            clip.start = wanted.start; clip.track_id = wanted.track_id;
        }
        Some((preview, identities))
    }

    /// The insertion boundary nearest the pointer. Empty space keeps its
    /// exact time; either half of an occupied clip chooses that edge.
    pub fn insertion_start(&self, track_id: &str, start: f64, ignore: &[&str]) -> f64 {
        let start = start.max(0.0);
        self.clips.iter().find_map(|clip| {
            (clip.track_id == track_id && !ignore.contains(&clip.id.as_str())
                && clip.start + TOUCH < start && start < clip.start + clip.duration - TOUCH)
                .then(|| if start < clip.start + clip.duration / 2.0 {
                    clip.start
                } else {
                    clip.start + clip.duration
                })
        }).unwrap_or(start)
    }

    /// The suffix moves only far enough to make room, using any existing gap.
    pub fn insertion_shift(&self, track_id: &str, start: f64, duration: f64, ignore: &[&str]) -> f64 {
        self.clips.iter()
            .filter(|clip| clip.track_id == track_id && !ignore.contains(&clip.id.as_str())
                && clip.start >= start - TOUCH)
            .map(|clip| clip.start)
            .min_by(f64::total_cmp)
            .map_or(0.0, |next| (start + duration - next).max(0.0))
    }

    /// A timeline drag inserts the held group and moves the following clips.
    /// Returns the held clips and every follower as one atomic MoveClips edit.
    pub fn resolve_insert_moves(&self, moves: &[ClipMove]) -> Option<Vec<ClipMove>> {
        if moves.is_empty() { return Some(Vec::new()); }
        for (index, wanted) in moves.iter().enumerate() {
            let duration = self.clip(&wanted.clip_id)?.duration;
            for other in &moves[index + 1..] {
                if wanted.track_id == other.track_id && covers(wanted.start, wanted.start + duration,
                    other.start, other.start + self.clip(&other.clip_id)?.duration) { return None; }
            }
        }
        let held_ids: Vec<&str> = moves.iter().map(|wanted| wanted.clip_id.as_str()).collect();
        if moves.iter().all(|wanted| self.clip(&wanted.clip_id).is_some_and(|clip|
            (clip.start - wanted.start).abs() <= TOUCH && clip.track_id == wanted.track_id
                && self.is_free(&clip.track_id, clip.start, clip.duration, &held_ids))) {
            return self.resolve_moves(moves).map(|_| Vec::new());
        }
        let moving: Vec<&str> = moves.iter().map(|m| m.clip_id.as_str()).collect();
        let anchor = moves.iter().min_by(|a, b| a.start.total_cmp(&b.start))?;
        let shift = self.insertion_start(&anchor.track_id, anchor.start, &moving) - anchor.start;
        let held: Vec<ClipMove> = moves.iter().map(|m| ClipMove {
            start: (m.start + shift).max(0.0), ..m.clone()
        }).collect();
        let mut shadow = self.clone();
        shadow.clips.retain(|clip| !moving.contains(&clip.id.as_str()));
        let mut lanes = Vec::new();
        for wanted in &held {
            if shadow.track(&wanted.track_id).is_none() || self.clip(&wanted.clip_id).is_none() { return None; }
            if !lanes.contains(&wanted.track_id) { lanes.push(wanted.track_id.clone()); }
        }
        // The main lane leads linked followers once, regardless of whether
        // the user grabbed the picture or its detached audio first.
        if self.linkage { lanes.sort_by_key(|lane| self.background_lane() != Some(lane.as_str())); }
        for lane in lanes {
            let on_lane: Vec<&ClipMove> = held.iter().filter(|m| m.track_id == lane).collect();
            let start = on_lane.iter().map(|m| m.start).fold(f64::INFINITY, f64::min);
            // A group keeps its spacing. Do not split a stationary clip.
            if (shadow.insertion_start(&lane, start, &[]) - start).abs() > TOUCH { return None; }
            let end = on_lane.iter().map(|m| m.start + self.clip(&m.clip_id).unwrap().duration).fold(start, f64::max);
            let shift = shadow.insertion_shift(&lane, start, end - start, &[]);
            let main = self.background_lane();
            for clip in shadow.clips_where(|clip| clip.start >= start - TOUCH
                && (clip.track_id == lane || (self.linkage && main == Some(lane.as_str())))) {
                clip.start += shift;
            }
        }
        for wanted in &held {
            let mut clip = self.clip(&wanted.clip_id)?.clone();
            clip.start = wanted.start;
            clip.track_id = wanted.track_id.clone();
            shadow.clips.push(std::sync::Arc::new(clip));
        }
        let result: Vec<ClipMove> = shadow.clips.iter().filter_map(|after| {
            let before = self.clip(&after.id)?;
            (after.start != before.start || after.track_id != before.track_id).then(|| ClipMove {
                clip_id: after.id.clone(), track_id: after.track_id.clone(), start: after.start,
            })
        }).collect();
        // Reject groups which would cover each other on their destination lane.
        self.resolve_moves(&result).filter(|resolved| resolved.iter().zip(&result)
            .all(|(a, b)| (a.start - b.start).abs() <= TOUCH))
    }

    /// Whether `[start, start + duration)` on `track_id` is clear of every
    /// clip but the ones in `ignore`.
    pub fn is_free(&self, track_id: &str, start: f64, duration: f64, ignore: &[&str]) -> bool {
        let end = start + duration;
        !self.clips.iter().any(|clip| {
            clip.track_id == track_id
                && !ignore.contains(&clip.id.as_str())
                && covers(start, end, clip.start, clip.start + clip.duration)
        })
    }

    /// The start nearest `start` where `duration` fits on `track_id`
    /// without covering anything but `ignore`: `start` itself when it is
    /// clear, otherwise the closest gap before or after, never before zero.
    /// There is always one, after the lane's last clip.
    pub fn nearest_free_start(
        &self,
        track_id: &str,
        start: f64,
        duration: f64,
        ignore: &[&str],
    ) -> f64 {
        let start = start.max(0.0);
        let others = self
            .clips
            .iter()
            .filter(|clip| clip.track_id == track_id && !ignore.contains(&clip.id.as_str()));
        // Every place a gap can begin: the wanted start, the lane's start,
        // just after a clip, or just before one.
        let mut candidates = vec![start, 0.0];
        for clip in others {
            candidates.push(clip.start + clip.duration);
            candidates.push(clip.start - duration);
        }
        candidates
            .into_iter()
            .filter(|&at| at >= 0.0 && self.is_free(track_id, at, duration, ignore))
            .min_by(|a, b| (a - start).abs().total_cmp(&(b - start).abs()))
            .unwrap_or(start)
    }

    /// `moves` as they may land: every clip shifted in time by the one
    /// amount nearest zero that leaves none of them covering a clip that
    /// stays put, so a group keeps its shape and lands in the nearest gap
    /// that holds all of it. An unknown clip is dropped, and an unknown
    /// track leaves its clip on the lane it is on. None when the moved
    /// clips would cover each other, which no shift in time can fix.
    pub fn resolve_moves(&self, moves: &[ClipMove]) -> Option<Vec<ClipMove>> {
        let wanted: Vec<(ClipMove, f64)> = moves
            .iter()
            .filter_map(|wanted| {
                let clip = self.clip(&wanted.clip_id)?;
                let track_id = if self.track(&wanted.track_id).is_some() {
                    wanted.track_id.clone()
                } else {
                    clip.track_id.clone()
                };
                Some((
                    ClipMove {
                        clip_id: wanted.clip_id.clone(),
                        start: wanted.start.max(0.0),
                        track_id,
                    },
                    clip.duration,
                ))
            })
            .collect();
        if wanted.is_empty() {
            return Some(Vec::new());
        }
        for (i, (a, a_len)) in wanted.iter().enumerate() {
            for (b, b_len) in &wanted[i + 1..] {
                if a.track_id == b.track_id
                    && covers(a.start, a.start + a_len, b.start, b.start + b_len)
                {
                    return None;
                }
            }
        }

        let moving: HashSet<&str> = wanted.iter().map(|(m, _)| m.clip_id.as_str()).collect();
        let staying: Vec<_> = self
            .clips
            .iter()
            .filter(|clip| !moving.contains(clip.id.as_str()))
            .collect();
        let earliest = wanted
            .iter()
            .map(|(m, _)| m.start)
            .fold(f64::INFINITY, f64::min);
        let fits = |shift: f64| {
            earliest + shift >= -TOUCH
                && wanted.iter().all(|(m, len)| {
                    let start = m.start + shift;
                    !staying.iter().any(|clip| {
                        clip.track_id == m.track_id
                            && covers(start, start + len, clip.start, clip.start + clip.duration)
                    })
                })
        };
        // Every shift that butts one moved clip against one that stays,
        // either side, plus none and the one that lands the group at zero.
        let mut shifts = vec![0.0, -earliest];
        for (m, len) in &wanted {
            for clip in staying.iter().filter(|clip| clip.track_id == m.track_id) {
                shifts.push(clip.start + clip.duration - m.start);
                shifts.push(clip.start - len - m.start);
            }
        }
        let shift = shifts
            .into_iter()
            .filter(|&shift| fits(shift))
            .min_by(|a, b| a.abs().total_cmp(&b.abs()))?;
        Some(
            wanted
                .into_iter()
                .map(|(m, _)| ClipMove {
                    start: (m.start + shift).max(0.0),
                    ..m
                })
                .collect(),
        )
    }

    /// The gap a clip sits in on its lane: where the clip before it ends
    /// (zero when there is none) and where the clip after it starts
    /// (infinity when there is none). A trim stays inside it.
    pub fn room_around(&self, clip_id: &str) -> Option<(f64, f64)> {
        let clip = self.clip(clip_id)?;
        let end = clip.start + clip.duration;
        let neighbours = self
            .clips
            .iter()
            .filter(|other| other.track_id == clip.track_id && other.id != clip.id);
        let mut before = 0.0_f64;
        let mut after = f64::INFINITY;
        for other in neighbours {
            let other_end = other.start + other.duration;
            if other_end <= clip.start + TOUCH {
                before = before.max(other_end);
            }
            if other.start >= end - TOUCH {
                after = after.min(other.start);
            }
        }
        Some((before, after))
    }
}
