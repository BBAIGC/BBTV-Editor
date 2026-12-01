// SPDX-License-Identifier: AGPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Jareer Abdullah and Concat contributors

//! The captions sheet: the tray's Captions tool, as a form and then as a
//! progress report.
//!
//! One switch says what it captions: "Use Sample Voice", on, takes
//! the words from a clip with sound, chosen in the sheet from the clips on
//! the timeline that have any; off, from a script typed in it. It opens on
//! when a clip with sound is selected, or when a clip's menu opened it on
//! that clip, and off otherwise. Either lands as one batch of title clips,
//! one undo step.
//! The transcriber runs on a worker and reports as
//! [`CaptionsMsg::Progress`], ending as [`CaptionsMsg::Finished`].
//!
//! The sheet also reads a SubRip file in as captions, with the same look,
//! and writes the timeline's captions out as one.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use concat_project::Command;
use concat_project::model::{ClipKind, TextStyle};
use concat_project::srt;
use concat_speech::JobStage;
use concat_speech::transcribe::Segment;

use crate::host::{on_ui_in_project, spawn_in_project};
use crate::i18n::{t, tf};
use crate::panes::Msg;
use crate::panes::pace::{Pace, Stage, Timings};
use crate::panes::settings::installed;
use crate::studio::Studio;
use crate::ui::CaptionsSheetData;

/// Where a caption sits, by the sheet's row: a frame-height fraction from
/// the centre, positive down. Bottom, centre, top.
const CAPTION_OFFSETS: [f64; 3] = [0.35, 0.0, -0.35];
/// A caption's cap height by the sheet's row, as a fraction of the frame.
const CAPTION_SIZES: [f64; 3] = [0.04, 0.05, 0.065];
/// A rough speaking rate, for a script's timing and the speech sheet's
/// estimate.
pub const CHARS_PER_SECOND: f32 = 14.0;

/// Everything that can happen to the captions sheet.
#[derive(Clone, Debug)]
pub enum CaptionsMsg {
    /// The tray's Captions tool: the selected clip's voice when it has
    /// sound, the script otherwise.
    Open,
    /// A canvas caption request also runs when the source and an engine are ready.
    OpenFromCanvas,
    BridgeStatus {
        available: bool,
        message: String,
    },
    BridgeProgress {
        run_id: String,
        progress: Option<f32>,
        stage: String,
    },
    BridgeFinished {
        run_id: String,
        result: Result<Vec<Segment>, String>,
    },
    NativeFinished {
        run_id: String,
        result: Result<Vec<Segment>, String>,
    },
    ResumeAuto,
    /// A clip's menu: the sheet on that clip's voice.
    OpenOnClip(String),
    Close,
    /// The library's Captions page came into view, or left it: a desk's
    /// home for what the phone's sheet shows.
    Shown(bool),
    /// The "Use Sample Voice" switch.
    VoiceToggled(bool),
    /// Row in the list of clips with sound.
    SourceChanged(i32),
    TextEdited(String),
    ModelChanged(i32),
    /// Row in the language list: 0 is "Auto-detect", then
    /// [`concat_speech::transcribe::LANGUAGES`] in its order.
    LanguageChanged(i32),
    PlacementChanged(i32),
    SizeChanged(i32),
    FontSizeChanged(f32),
    AlignSelected(String),
    /// Run the pass the sheet describes.
    Begin,
    Cancel,
    /// The transcriber's worker reporting the stage it is in.
    Progress(JobStage),
    /// The transcriber's worker is done: what was said, or why not.
    Finished(Result<Vec<Segment>, String>),
    /// Asks for a SubRip file to read in.
    ImportSrt,
    /// The SubRip file chosen: its cues as captions.
    ImportSrtFrom(PathBuf),
    /// Asks where to write the captions as SubRip.
    ExportSrt,
    /// Where they go.
    ExportSrtTo(PathBuf),
}

/// The clip a transcription is running over, as the finished segments
/// need it: where it starts on the timeline and how fast it plays.
#[derive(Clone, Debug)]
struct Subject {
    start: f64,
    speed: f64,
    /// The look chosen when the run began.
    look: (f64, f64),
    /// The transcriber model, and the thirty-second windows whisper reads
    /// the sound in: what the run's timing is kept by.
    model: String,
    windows: f32,
}

/// Seconds whisper takes over one thirty-second window, per megabyte of
/// model, before a run on the model has been timed: about a second for
/// base and ten for medium on eight cores of a recent CPU.
const WINDOW_SECONDS_PER_MB: f32 = 1.0 / 160.0;

/// The captions sheet's state.
#[derive(Default)]
pub struct CaptionsPane {
    /// The sheet is up: a phone's, or a window too narrow for the library.
    pub open: bool,
    /// The library's Captions page is up, on a desk.
    pub shown: bool,
    /// "Use Sample Voice": the words come from [`Self::clip`]'s sound
    /// when on, from [`Self::text`] when off.
    pub from_voice: bool,
    /// The clip whose voice is transcribed: one with sound, chosen from the
    /// timeline's. Kept while the switch is off, so turning it back on
    /// returns to the same clip. The panel floats over a live editor, so
    /// a clip with sound selected since is the one shown and run instead;
    /// see [`Self::subject_clip`].
    pub clip: Option<String>,
    /// The sole selection when [`Self::clip`] was chosen - opened on, or
    /// picked from the list - so a later selection can be told from it.
    chosen_with: Option<String>,
    /// The script's words.
    pub text: String,
    /// Row in the installed transcriber list.
    pub model: usize,
    /// The language the voice speaks, by whisper's code; `None` is
    /// whisper's to hear. Remembered across runs as
    /// `Preferences::caption_language`, so a person who captions in
    /// Indonesian says so once. An English-only model ignores it.
    pub language: Option<String>,
    /// 0 bottom, 1 centre, 2 top.
    pub placement: usize,
    /// 0 small, 1 medium, 2 large.
    pub size: usize,
    font_size: Option<f64>,
    pub running: bool,
    /// How far the running transcription looks.
    pub pace: Pace,
    /// Why the last run failed, when it did.
    pub message: String,
    /// The clip under the running transcription.
    subject: Option<Subject>,
    /// How long each model took this session, for the next run's bar.
    timings: Timings,
    /// What the style picker's search holds.
    pub style_query: String,
    pub bridge_ready: bool,
    pub inline_id: Option<String>,
    pending_auto: bool,
    bridge_run: Option<String>,
    bridge_progress: Option<f32>,
    bridge_stage: String,
    native_run: Option<String>,
}

impl CaptionsPane {
    /// Applies one message. The studio is the rest of the window; while
    /// this runs the studio's copy of the pane is a blank it must not read.
    pub fn update(&mut self, msg: CaptionsMsg, studio: &mut Studio) {
        match msg {
            CaptionsMsg::OpenFromCanvas => {
                if self.running {
                    self.show_in_library(studio);
                    return;
                }
                let sounds = sources(studio);
                let clip = studio
                    .sole_selection()
                    .filter(|id| {
                        studio
                            .clip(id)
                            .is_some_and(|clip| clip.kind == ClipKind::Video)
                            && sounds.iter().any(|source| source.id == *id)
                    })
                    .or_else(|| {
                        studio
                            .timeline()
                            .clips
                            .iter()
                            .find(|clip| {
                                clip.kind == ClipKind::Video
                                    && sounds.iter().any(|source| source.id == clip.id)
                            })
                            .map(|clip| clip.id.clone())
                    });
                if let Some(id) = &clip {
                    studio.selection = vec![id.clone()];
                }
                self.open_on(studio, clip, true);
                self.show_in_library(studio);
                let subject = self
                    .subject_clip(studio, &sources(studio))
                    .and_then(|id| studio.clip(&id));
                let existing = subject.is_some_and(|subject| {
                    studio.timeline().clips.iter().any(|clip| {
                        clip.kind == ClipKind::Text
                            && clip.start < subject.start + subject.duration
                            && clip.start + clip.duration > subject.start
                    })
                });
                if existing {
                    self.message =
                        "工程已有可编辑字幕，已保留。可继续编辑，或手动生成一组新字幕。".into();
                    return;
                }
                self.pending_auto = true;
                if self.bridge_ready {
                    self.pending_auto = false;
                    self.run_sound(studio);
                } else {
                    self.message = "正在检查画布语音模型…".into();
                    crate::bbtv::emit("captions-status", serde_json::json!({}));
                }
            }
            CaptionsMsg::BridgeStatus { available, message } => {
                if available
                    && !self.bridge_ready
                    && !installed(&studio.settings.transcribers).is_empty()
                {
                    self.model += 1;
                } else if !available && self.bridge_ready {
                    self.model = self.model.saturating_sub(1);
                }
                self.bridge_ready = available;
                if self.pending_auto && !self.running {
                    if available {
                        if installed(&studio.settings.transcribers).is_empty()
                            || studio
                                .prefs
                                .transcriber_model
                                .as_deref()
                                .is_none_or(|id| id == "sensevoice-small")
                        {
                            self.model = 0;
                        }
                        self.pending_auto = false;
                        self.run_sound(studio);
                    } else if !installed(&studio.settings.transcribers).is_empty() {
                        self.pending_auto = false;
                        self.run_sound(studio);
                    } else if installed(&studio.settings.transcribers).is_empty() {
                        self.message = message;
                    }
                }
            }
            CaptionsMsg::BridgeProgress {
                run_id,
                progress,
                stage,
            } => {
                if self.running && self.bridge_run.as_deref() == Some(&run_id) {
                    self.bridge_progress = progress;
                    self.bridge_stage = stage;
                }
            }
            CaptionsMsg::BridgeFinished { run_id, result } => {
                if self.running && self.bridge_run.as_deref() == Some(&run_id) {
                    self.bridge_run = None;
                    self.update(CaptionsMsg::Finished(result), studio);
                }
            }
            CaptionsMsg::NativeFinished { run_id, result } => {
                if self.running && self.native_run.as_deref() == Some(&run_id) {
                    self.native_run = None;
                    self.update(CaptionsMsg::Finished(result), studio);
                }
            }
            CaptionsMsg::ResumeAuto => {
                if self.pending_auto
                    && !self.running
                    && (self.bridge_ready || !installed(&studio.settings.transcribers).is_empty())
                {
                    self.pending_auto = false;
                    self.run_sound(studio);
                }
            }
            // A run in progress is shown as it is, however the panel is
            // asked for again: closing it never stopped the run.
            CaptionsMsg::Open | CaptionsMsg::OpenOnClip(_) if self.running => {
                self.open = true;
                self.show_in_library(studio);
            }
            CaptionsMsg::Open => {
                let selected = studio.sole_selection();
                self.open_on(studio, selected, false);
                self.show_in_library(studio);
            }
            CaptionsMsg::OpenOnClip(id) => {
                self.open_on(studio, Some(id), true);
                self.show_in_library(studio);
            }
            CaptionsMsg::Close => self.open = false,
            CaptionsMsg::Shown(shown) => {
                // First shown with nothing asked for yet: the panel as the
                // tray's button would set it up, without the sheet.
                if shown
                    && !self.shown
                    && !self.open
                    && !self.running
                    && self.clip.is_none()
                    && self.text.is_empty()
                {
                    let selected = studio.sole_selection();
                    self.open_on(studio, selected, false);
                    self.open = false;
                }
                self.shown = shown;
            }
            CaptionsMsg::VoiceToggled(on) => {
                self.from_voice = on;
                self.pending_auto = false;
                self.message.clear();
                let sources = sources(studio);
                if on
                    && !self
                        .clip
                        .as_ref()
                        .is_some_and(|id| sources.iter().any(|s| &s.id == id))
                {
                    self.clip = sources.first().map(|source| source.id.clone());
                    self.chosen_with = studio.sole_selection();
                }
            }
            CaptionsMsg::SourceChanged(index) => {
                if let Some(source) = usize::try_from(index)
                    .ok()
                    .and_then(|index| sources(studio).into_iter().nth(index))
                {
                    self.clip = Some(source.id);
                    self.chosen_with = studio.sole_selection();
                    self.message.clear();
                }
            }
            CaptionsMsg::TextEdited(text) => self.text = text,
            CaptionsMsg::ModelChanged(index) => {
                self.model = index.max(0) as usize;
                studio.prefs.transcriber_model = if self.bridge_ready && self.model == 0 {
                    Some("sensevoice-small".into())
                } else {
                    installed(&studio.settings.transcribers)
                        .get(self.model.saturating_sub(usize::from(self.bridge_ready)))
                        .map(|model| model.id.clone())
                };
                studio.prefs.save(&studio.host.dirs);
            }
            CaptionsMsg::LanguageChanged(index) => {
                self.language = if self.bridge_ready && self.model == 0 {
                    usize::try_from(index)
                        .ok()
                        .and_then(|index| index.checked_sub(1))
                        .and_then(|index| BRIDGE_LANGUAGES.get(index))
                        .map(|(code, _)| (*code).to_owned())
                } else {
                    language_at(index)
                };
                studio.prefs.caption_language = self.language.clone();
                studio.prefs.save(&studio.host.dirs);
            }
            CaptionsMsg::PlacementChanged(index) => {
                self.placement = (index.max(0) as usize).min(2);
            }
            CaptionsMsg::SizeChanged(index) => {
                self.size = (index.max(0) as usize).min(2);
                self.set_font_size(studio, CAPTION_SIZES[self.size]);
            }
            CaptionsMsg::FontSizeChanged(value) => {
                if value.is_finite() {
                    self.set_font_size(studio, f64::from(value));
                }
            }
            CaptionsMsg::AlignSelected(axis) => {
                studio.flush_close_edits();
                let clips: Vec<_> = studio
                    .selection
                    .iter()
                    .filter_map(|id| studio.clip(id))
                    .filter(|clip| clip.kind == ClipKind::Text && !studio.locked(&clip.track_id))
                    .cloned()
                    .collect();
                let commands = align_caption_commands(&clips, &axis);
                if !commands.is_empty() {
                    studio.apply(Command::Batch { commands });
                    studio.remember_title_style();
                }
            }
            CaptionsMsg::Begin => {
                if self.running {
                    return;
                }
                self.pending_auto = false;
                if self.from_voice {
                    self.run_sound(studio);
                } else {
                    self.run_script(studio);
                }
            }
            CaptionsMsg::Cancel => {
                if let Some(run_id) = self.bridge_run.take() {
                    crate::bbtv::emit("captions-cancel", serde_json::json!({ "runId": run_id }));
                }
                studio.host.transcriber.cancel();
                self.running = false;
                self.pending_auto = false;
                self.subject = None;
                self.native_run = None;
                self.open = false;
            }
            CaptionsMsg::Progress(stage) => self.pace.report(stage),
            CaptionsMsg::Finished(result) => {
                if !self.running {
                    return;
                }
                self.running = false;
                let subject = self.subject.take();
                if let (Ok(_), Some(subject)) = (&result, &subject) {
                    self.timings
                        .keep(&subject.model, self.pace.learned(subject.windows));
                }
                match result {
                    Ok(segments) => {
                        let Some(subject) = subject else {
                            return;
                        };
                        let look = subject.look;
                        let (base, font) = caption_base(studio);
                        let commands: Vec<Command> =
                            concat_speech::caption_segments::segment_captions(segments)
                                .into_iter()
                                .filter_map(|segment| {
                                    let text = segment.text.trim().to_owned();
                                    (!text.is_empty()).then(|| {
                                        caption_clip(
                                            text,
                                            subject.start + segment.start / subject.speed,
                                            (segment.end - segment.start) / subject.speed,
                                            look,
                                            base.as_ref(),
                                        )
                                    })
                                })
                                .collect();
                        let count = commands.len();
                        self.open = false;
                        if count == 0 {
                            log::info!("captions: placed none · nothing was said in the clip");
                            studio.notify(&t("captions.nothingSaidClip"), true);
                        } else {
                            log::info!(
                                "captions: placed {count} captions from {:.2} s",
                                subject.start
                            );
                            let _told = crate::studio::Asked::told();
                            studio.insert_caption_commands(
                                font.into_iter().chain(commands).collect(),
                            );
                            crate::bbtv::edited("subtitles");
                            studio.notify(&tf("captions.addedCaptions", &[&count]), false);
                        }
                    }
                    // Asked for: the sheet is already on its way down.
                    Err(error) if error.contains("cancel") => self.open = false,
                    // Closed while it ran: the panel is not there to say
                    // it, so the notice does, and the panel too next time.
                    Err(error) => {
                        if !self.open {
                            studio.notify(&error, true);
                        }
                        self.message = error;
                    }
                }
            }
            // Asked with the studio unborrowed, on a turn of its own; see
            // `host::after_dialog`.
            CaptionsMsg::ImportSrt => crate::host::pick_files_then(
                t("captions.importSrt"),
                Some((t("captions.subRipSubtitles"), &["srt"])),
                |studio, _, _, paths| {
                    if let Some(path) = paths.into_iter().next() {
                        studio.handle(Msg::Captions(CaptionsMsg::ImportSrtFrom(path)));
                    }
                },
            ),
            CaptionsMsg::ImportSrtFrom(path) => self.import_srt(studio, &path),
            CaptionsMsg::ExportSrt => self.ask_export_srt(studio),
            CaptionsMsg::ExportSrtTo(path) => self.export_srt(studio, &path),
        }
    }

    /// A SubRip file's cues as captions where the file times them, with
    /// the sheet's look: one batch, one undo step. A file that is not
    /// UTF-8 is read as best it can be.
    fn import_srt(&mut self, studio: &mut Studio, path: &Path) {
        let cues = std::fs::read(path)
            .map_err(|error| error.to_string())
            .and_then(|bytes| {
                srt::parse(&String::from_utf8_lossy(&bytes)).map_err(|error| error.to_string())
            });
        let cues = match cues {
            Ok(cues) => cues,
            Err(error) => {
                log::warn!(
                    "captions: reading the subtitles in {} failed: {error}; no captions were placed",
                    crate::studio::file_name_of(&path.to_string_lossy())
                );
                self.message = tf("captions.couldNotReadSubtitles", &[&error]);
                return;
            }
        };
        let look = self.look(studio);
        let (base, font) = caption_base(studio);
        let commands = srt_commands(cues, look, base.as_ref());
        if commands.is_empty() {
            self.message = t("captions.noSubtitlesInFile");
            return;
        }
        let count = commands.len();
        self.open = false;
        log::info!(
            "captions: placed {count} captions from the subtitles in {}",
            crate::studio::file_name_of(&path.to_string_lossy())
        );
        let _told = crate::studio::Asked::told();
        studio.insert_caption_commands(font.into_iter().chain(commands).collect());
        studio.notify(&tf("captions.addedCaptions", &[&count]), false);
    }

    /// Asks where to write the captions, offering the project's folder
    /// and its name. A phone has no such dialog: the file is written
    /// beside the project under a name nothing there has, and handed to
    /// the phone to put where its file manager shows it.
    fn ask_export_srt(&mut self, studio: &mut Studio) {
        if export_lane(studio).is_none() {
            self.message = t("captions.noCaptionsToExport");
            return;
        }
        let name = format!("{}.srt", file_stem(studio));
        // No project, no project folder: Documents, as anywhere else a
        // file is written with nothing better to offer.
        let folder = studio
            .session
            .as_ref()
            .map(|session| PathBuf::from(session.path()))
            .unwrap_or_else(|| PathBuf::from(crate::studio::home_folder("Documents")));
        if cfg!(any(target_os = "android", target_os = "ios")) {
            let path = unique_path(&folder, &name);
            self.export_srt(studio, &path);
            return;
        }
        let title = t("captions.exportSrt");
        let family = t("captions.subRipSubtitles");
        crate::host::after_dialog(
            move || {
                let chosen = crate::platform::save_file(
                    &title,
                    &folder,
                    &name,
                    (family.as_str(), &["srt"]),
                )?;
                Some(
                    if chosen
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("srt"))
                    {
                        chosen
                    } else {
                        chosen.with_extension("srt")
                    },
                )
            },
            |studio, _, _, path| studio.handle(Msg::Captions(CaptionsMsg::ExportSrtTo(path))),
        );
    }

    /// Writes the captions to `path` as SubRip, and says how many and
    /// where - on a phone, once the phone has put the file where it shows
    /// it.
    fn export_srt(&mut self, studio: &mut Studio, path: &Path) {
        let Some(lane) = export_lane(studio) else {
            self.message = t("captions.noCaptionsToExport");
            return;
        };
        let cues = srt::title_cues(studio.timeline(), Some(&lane.track_id));
        if let Err(error) = std::fs::write(path, srt::write(&cues)) {
            log::warn!(
                "captions: writing the subtitles to {} failed: {error}; nothing was exported",
                crate::studio::file_name_of(&path.to_string_lossy())
            );
            self.message = tf("captions.couldNotWriteSubtitles", &[&error]);
            return;
        }
        log::info!(
            "captions: exported {} captions to {}",
            cues.len(),
            crate::studio::file_name_of(&path.to_string_lossy())
        );
        self.open = false;
        let count = cues.len();
        // Which lane was written goes without saying when it was the
        // selected title's, or the only lane with titles; otherwise the
        // notice says it was the busiest, and how to pick another.
        let busiest = lane.busiest && srt::title_lanes(studio.timeline()) > 1;
        let say = move |studio: &mut Studio, place: &str| {
            // Each key spelled out where it is used: scripts/locales.py
            // finds the strings the source asks for by reading it.
            let said = if busiest {
                tf("captions.exportedBusiestLane", &[&count, &place])
            } else {
                tf("captions.exportedCaptions", &[&count, &place])
            };
            studio.notify(&said, false);
        };
        let written = path.to_path_buf();
        let handed = crate::platform::publish_document(
            path.to_path_buf(),
            "application/x-subrip",
            move |result| {
                crate::host::on_ui(move |studio, _, _| match result {
                    Ok(place) => say(studio, &place),
                    Err(error) => {
                        log::warn!(
                            "captions: wanted {} handed to the phone's files and it was not: {error}; it stays in the project's folder",
                            crate::studio::file_name_of(&written.to_string_lossy())
                        );
                        studio.notify(
                            &tf(
                                "captions.couldNotPublishSubtitles",
                                &[&written.display(), &error],
                            ),
                            true,
                        );
                    }
                });
            },
        );
        if !handed {
            say(studio, &path.display().to_string());
        }
    }

    /// The sheet opened afresh. `clip` is the clip it was opened on, if
    /// any: the switch starts on when that clip has sound, or when a clip's
    /// menu asked for its voice (`voice`), in which case a clip without
    /// sound falls to the first clip that has some.
    /// On a desk the panel is the library's Captions page, not a sheet:
    /// the library is put in the dock if it was taken out, and turned to
    /// that page. A phone, or a window too narrow for the library beside
    /// the work, keeps the sheet.
    fn show_in_library(&mut self, studio: &mut Studio) {
        if studio.meters.phone || studio.compact {
            return;
        }
        self.open = false;
        if !studio.dock.contains(crate::ui::PaneKind::Media) {
            crate::add_pane(studio, crate::ui::PaneKind::Media);
            studio.remember_layout_soon();
        }
        studio.captions_jump += 1;
    }

    fn open_on(&mut self, studio: &Studio, clip: Option<String>, voice: bool) {
        let installed = installed(&studio.settings.transcribers);
        let model = installed.iter().position(|model| model.active).unwrap_or(0);
        let sources = sources(studio);
        let sounding = clip.filter(|id| sources.iter().any(|source| &source.id == id));
        let from_voice = voice || sounding.is_some();
        let clip = sounding.or_else(|| {
            from_voice
                .then(|| sources.first().map(|source| source.id.clone()))
                .flatten()
        });
        *self = CaptionsPane {
            open: true,
            from_voice,
            clip,
            chosen_with: studio.sole_selection(),
            model: if self.bridge_ready
                && (studio
                    .prefs
                    .transcriber_model
                    .as_deref()
                    .is_none_or(|id| id == "sensevoice-small")
                    || installed.is_empty())
            {
                0
            } else {
                model + usize::from(self.bridge_ready)
            },
            bridge_ready: self.bridge_ready,
            // A code the list no longer has is heard instead.
            language: studio
                .prefs
                .caption_language
                .clone()
                .filter(|code| language_row(Some(code)) > 0),
            placement: 0,
            size: 1,
            timings: std::mem::take(&mut self.timings),
            shown: self.shown,
            ..CaptionsPane::default()
        };
    }

    /// The clip the panel transcribes, and the one its list shows - the
    /// same answer for both, so it never runs a clip it is not showing.
    /// The editor stays live under the panel: a clip with sound selected
    /// since the panel's clip was chosen is the one meant now, and is
    /// taken. Otherwise the chosen clip while it is still on the timeline
    /// with sound, and none - nothing to run - when it is not.
    fn subject_clip(&self, studio: &Studio, sources: &[Source]) -> Option<String> {
        follow_selection(
            studio.sole_selection(),
            self.chosen_with.as_deref(),
            self.clip.as_deref(),
            |id| sources.iter().any(|source| source.id == id),
        )
    }

    /// A caption's look, by the sheet's rows: where it sits and its size.
    fn look(&self, studio: &Studio) -> (f64, f64) {
        (
            CAPTION_OFFSETS[self.placement.min(2)],
            studio
                .prefs
                .title_style
                .as_ref()
                .map(|style| style.font_size)
                .or(self.font_size)
                .unwrap_or(CAPTION_SIZES[self.size.min(2)]),
        )
    }

    fn set_font_size(&mut self, studio: &mut Studio, value: f64) {
        let value = value.clamp(0.01, 1.0);
        self.font_size = Some(value);
        let commands: Vec<Command> = studio
            .selection
            .iter()
            .filter_map(|id| {
                let clip = studio
                    .clip(id)
                    .filter(|clip| clip.kind == ClipKind::Text && !studio.locked(&clip.track_id))?;
                let mut text = clip.text.clone().unwrap_or_default();
                if (text.font_size - value).abs() < 1e-6 {
                    return None;
                }
                text.font_size = value;
                Some(Command::UpdateClip {
                    clip_id: id.clone(),
                    patch: concat_project::commands::ClipPatch {
                        text: Some(Some(text)),
                        ..Default::default()
                    },
                })
            })
            .collect();
        if !commands.is_empty() {
            studio.apply(Command::Batch { commands });
        }
        studio.remember_title_style();
        let mut remembered = studio.prefs.title_style.clone().unwrap_or_default();
        remembered.font_size = value;
        remembered.content.clear();
        remembered.runs.clear();
        studio.prefs.title_style = Some(remembered);
        studio.prefs.save(&studio.host.dirs);
    }

    /// The script as titles, one after another from the playhead.
    fn run_script(&mut self, studio: &mut Studio) {
        let lines = script_captions(&self.text);
        if lines.is_empty() {
            self.message = t("captions.nothingToCaptionYet");
            return;
        }
        let look = self.look(studio);
        let mut at = f64::from(studio.playhead);
        let (base, font) = caption_base(studio);
        let commands: Vec<Command> = lines
            .into_iter()
            .map(|(text, seconds)| {
                let command = caption_clip(text, at, seconds, look, base.as_ref());
                at += seconds;
                command
            })
            .collect();
        let count = commands.len();
        self.open = false;
        log::info!(
            "captions: placed {count} captions from a script, from {:.2} s",
            studio.playhead
        );
        let _told = crate::studio::Asked::told();
        studio.insert_caption_commands(font.into_iter().chain(commands).collect());
        studio.notify(&tf("captions.addedCaptions", &[&count]), false);
    }

    /// The sheet's clip through the transcriber on a worker, reporting into
    /// the sheet as it goes.
    fn run_sound(&mut self, studio: &mut Studio) {
        if self.running {
            return;
        }
        // The clip the panel shows, and no other: see `subject_clip`.
        let Some(clip) = self
            .subject_clip(studio, &sources(studio))
            .and_then(|id| studio.clip(&id))
            .cloned()
        else {
            self.message = t("captions.clipNoLongerTimeline");
            return;
        };
        let Some(media) = studio.project().media_by_id(&clip.media_id).cloned() else {
            self.message = t("captions.clipHasNoFile");
            return;
        };
        if self.bridge_ready && self.model == 0 {
            let run_id = run_id();
            self.subject = Some(Subject {
                start: clip.start,
                speed: clip.speed,
                look: self.look(studio),
                model: "sensevoice-small".into(),
                windows: 1.0,
            });
            self.running = true;
            self.message.clear();
            self.bridge_progress = Some(0.0);
            self.bridge_stage = "读取音频".into();
            self.bridge_run = Some(run_id.clone());
            crate::bbtv::emit(
                "captions-begin",
                serde_json::json!({ "runId": run_id, "path": media.path, "sourceStart": clip.source_start, "window": clip.duration * clip.speed, "audioStream": clip.audio_stream, "language": self.language.as_deref().unwrap_or("auto") }),
            );
            return;
        }
        let model_index = self.model.saturating_sub(usize::from(self.bridge_ready));
        let Some((model, megabytes)) = installed(&studio.settings.transcribers)
            .get(model_index)
            .map(|model| (model.id.clone(), model.megabytes))
        else {
            self.message = t("captions.downloadTranscriberModelFirst");
            return;
        };
        let request = concat_speech::transcribe::TranscribeRequest {
            path: media.path.clone(),
            audio_stream: clip.audio_stream,
            source_start: clip.source_start,
            window: clip.duration * clip.speed,
            model_id: model.clone(),
            language: (!concat_speech::transcribe::english_only(&model))
                .then(|| self.language.clone())
                .flatten(),
        };
        let dirs = studio.host.dirs.clone();
        let transcriber = Arc::clone(&studio.host.transcriber);
        // The run as the bar lays it out: the sound read in at a few
        // hundred times its length, the model loaded unless it still is,
        // and whisper a window at a time - at the pace the last run on
        // this model measured, or the estimate by its size.
        let windows = (request.window / 30.0).ceil().max(1.0) as f32;
        let learned = self.timings.get(&model);
        let loaded = studio.host.transcriber.loaded_model().as_deref() == Some(model.as_str());
        let load = if loaded {
            0.0
        } else {
            learned.load.unwrap_or(0.5 + megabytes / 400.0)
        };
        let per_window = learned
            .per_unit
            .unwrap_or(0.3 + megabytes * WINDOW_SECONDS_PER_MB);
        self.pace = Pace::new(vec![
            (Stage::Reading, 0.2 + request.window as f32 / 400.0),
            (Stage::Loading, load),
            (Stage::Working, windows * per_window),
        ]);
        self.subject = Some(Subject {
            start: clip.start,
            speed: clip.speed,
            look: self.look(studio),
            model,
            windows,
        });
        self.running = true;
        self.message.clear();
        let run_id = run_id();
        self.native_run = Some(run_id.clone());
        let epoch = crate::host::project_epoch();
        spawn_in_project(
            move || {
                transcriber.transcribe(&dirs, &request, move |stage| {
                    on_ui_in_project(epoch, move |studio, _, _| {
                        studio.handle(Msg::Captions(CaptionsMsg::Progress(stage)));
                    });
                })
            },
            move |studio, _, _, result| {
                studio.handle(Msg::Captions(CaptionsMsg::NativeFinished {
                    run_id,
                    result,
                }))
            },
        );
    }

    /// Whether the model the sheet has chosen hears only English.
    fn english_only(&self, studio: &Studio) -> bool {
        if self.bridge_ready && self.model == 0 {
            return false;
        }
        installed(&studio.settings.transcribers)
            .get(self.model.saturating_sub(usize::from(self.bridge_ready)))
            .is_some_and(|model| concat_speech::transcribe::english_only(&model.id))
    }

    /// The sheet's language list: "Auto-detect", then every language
    /// whisper knows by its own name. An English-only model hears English
    /// and nothing else, so its list is English alone, and is not a choice.
    /// Empty while the sheet is closed, which is most of the time.
    pub fn language_rows(&self, studio: &Studio) -> Vec<slint::SharedString> {
        if !self.open && !self.shown {
            return Vec::new();
        }
        if self.english_only(studio) {
            return vec![ENGLISH.into()];
        }
        if self.bridge_ready && self.model == 0 {
            return std::iter::once(t("captions.autoDetect").into())
                .chain(BRIDGE_LANGUAGES.iter().map(|(_, label)| (*label).into()))
                .collect();
        }
        std::iter::once(t("captions.autoDetect").into())
            .chain(
                concat_speech::transcribe::LANGUAGES
                    .iter()
                    .map(|(_, name)| (*name).into()),
            )
            .collect()
    }

    /// The sheet as Slint shows it.
    pub fn data(&self, studio: &Studio) -> CaptionsSheetData {
        let font_size = studio
            .selection
            .iter()
            .filter_map(|id| studio.clip(id))
            .find(|clip| clip.kind == ClipKind::Text)
            .and_then(|clip| clip.text.as_ref())
            .map(|text| text.font_size)
            .unwrap_or_else(|| self.look(studio).1);
        let sources = if self.open || self.shown {
            sources(studio)
        } else {
            Vec::new()
        };
        let source = self
            .subject_clip(studio, &sources)
            .and_then(|id| sources.iter().position(|source| source.id == id))
            .map_or(-1, |index| index as i32);
        let labels: Vec<slint::SharedString> = sources
            .into_iter()
            .map(|source| source.label.into())
            .collect();
        let english_only = self.english_only(studio);
        CaptionsSheetData {
            open: self.open,
            from_voice: self.from_voice,
            sources: std::rc::Rc::new(slint::VecModel::from(labels)).into(),
            source,
            text: self.text.as_str().into(),
            model: self.model as i32,
            language: if english_only {
                0
            } else {
                if self.bridge_ready && self.model == 0 {
                    self.language
                        .as_deref()
                        .and_then(|code| {
                            BRIDGE_LANGUAGES
                                .iter()
                                .position(|(known, _)| *known == code)
                        })
                        .map_or(0, |row| row as i32 + 1)
                } else {
                    language_row(self.language.as_deref()) as i32
                }
            },
            language_fixed: english_only,
            placement: self.placement as i32,
            size: CAPTION_SIZES
                .iter()
                .position(|size| (size - font_size).abs() < 1e-5)
                .map_or(-1, |index| index as i32),
            font_size: font_size as f32,
            frame_height: studio.output_size().1 as f32,
            running: self.running,
            progress: if self.bridge_run.is_some() {
                self.bridge_progress.unwrap_or(0.0) / 100.0
            } else {
                self.pace.floor
            },
            ceiling: if self.bridge_run.is_some() {
                self.bridge_progress.unwrap_or(0.0) / 100.0
            } else {
                self.pace.ceiling
            },
            step: if self.bridge_run.is_some() {
                0.0
            } else {
                self.pace.step
            },
            left: if self.bridge_run.is_some() {
                -1.0
            } else {
                self.pace.left
            },
            stage: if self.bridge_run.is_some() {
                self.bridge_stage.clone()
            } else {
                match self.pace.stage() {
                    Some(Stage::Loading) => t("captions.loadingTheModel"),
                    Some(Stage::Working) => t("captions.transcribing"),
                    _ => t("captions.readingTheSound"),
                }
            }
            .into(),
            ready: self.bridge_ready || !installed(&studio.settings.transcribers).is_empty(),
            message: self.message.as_str().into(),
        }
    }

    pub fn model_rows(&self, studio: &Studio) -> Vec<slint::SharedString> {
        let mut rows: Vec<slint::SharedString> = installed(&studio.settings.transcribers)
            .iter()
            .map(|model| model.name.as_str().into())
            .collect();
        if self.bridge_ready {
            rows.insert(0, "SenseVoice Small（中英文 · 画布模型）".into());
        }
        rows
    }
}

/// English, as the language list names it.
const ENGLISH: &str = "English";
const BRIDGE_LANGUAGES: &[(&str, &str)] = &[
    ("zh", "中文"),
    ("en", "English"),
    ("yue", "粤语"),
    ("ja", "日本語"),
    ("ko", "한국어"),
];

fn run_id() -> String {
    let stamp = format!(
        "{:032x}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    format!(
        "{}-{}-{}-{}-{}",
        &stamp[..8],
        &stamp[8..12],
        &stamp[12..16],
        &stamp[16..20],
        &stamp[20..]
    )
}

/// Replies contain no credentials and are accepted only for the current recognition run.
pub fn receive(command: &serde_json::Value) {
    let action = command["action"].as_str().unwrap_or("");
    if action == "mcp-captions" {
        let command = command.clone();
        std::thread::spawn(move || {
            std::thread::sleep(crate::automation::external_operation_delay());
            let _ = slint::invoke_from_event_loop(move || receive_mcp(&command));
        });
        return;
    }
    receive_bridge(command);
}

fn receive_mcp(command: &serde_json::Value) {
    let monitor = crate::automation::operation_monitor();
    let sequence = monitor
        .as_ref()
        .map(|monitor| monitor.begin("bbtv_captions"));
    crate::host::Shell::with(|shell, app| {
        let mut studio = shell.studio.borrow_mut();
        let result = (|| -> Result<(), String> {
            match command["captionAction"].as_str().unwrap_or("generate") {
                "cancel" => {
                    studio.handle(Msg::Captions(CaptionsMsg::Cancel));
                    return Ok(());
                }
                "status" => return Ok(()),
                "generate" => {}
                _ => return Err("字幕操作无效。".into()),
            }
            if studio.captions.running {
                return Err("字幕识别已在运行，请等待完成或先取消。".into());
            }
            let id = command["clipId"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| studio.sole_selection())
                .ok_or("请选择要识别的视频片段。")?;
            let clip = studio.clip(&id).ok_or("视频片段不存在。")?;
            if studio.timeline().clips.iter().any(|item| {
                item.kind == ClipKind::Text
                    && item.start < clip.start + clip.duration
                    && item.start + item.duration > clip.start
            }) {
                return Err("该片段已有可编辑字幕，已保留；请先编辑或明确移除现有字幕。".into());
            }
            if !sources(&studio).iter().any(|source| source.id == id) {
                return Err("该片段没有可识别的音轨。".into());
            }
            studio.selection = vec![id.clone()];
            studio.handle(Msg::Captions(CaptionsMsg::OpenOnClip(id)));
            if let Some(model) = command["model"].as_str() {
                if model == "sensevoice-small" && studio.captions.bridge_ready {
                    studio.captions.model = 0;
                } else if let Some(index) = installed(&studio.settings.transcribers)
                    .iter()
                    .position(|known| known.id == model)
                {
                    studio.captions.model = index + usize::from(studio.captions.bridge_ready);
                } else {
                    return Err("指定的语音模型尚未就绪。".into());
                }
            }
            if let Some(language) = command["language"].as_str() {
                if language != "auto"
                    && language_row(Some(language)) == 0
                    && !BRIDGE_LANGUAGES.iter().any(|(code, _)| *code == language)
                {
                    return Err("识别语言无效。".into());
                }
                studio.captions.language = (language != "auto").then(|| language.to_owned());
            }
            studio.handle(Msg::Captions(CaptionsMsg::Begin));
            if !studio.captions.running {
                return Err(studio.captions.message.clone());
            }
            Ok(())
        })();
        if let (Some(monitor), Some(sequence)) = (&monitor, sequence) {
            monitor.finish(sequence, result.clone());
        }
        crate::bbtv::emit(
            "mcp-reply",
            serde_json::json!({ "requestId": command["requestId"], "accepted": result.is_ok(), "error": result.err(), "running": studio.captions.running, "models": studio.captions.model_rows(&studio).iter().map(|row| row.as_str()).collect::<Vec<_>>() }),
        );
        studio.publish(&app, &shell.models);
    });
}

fn receive_bridge(command: &serde_json::Value) {
    let action = command["action"].as_str().unwrap_or("");
    let message = match action {
        "captions-status" => CaptionsMsg::BridgeStatus {
            available: command["available"].as_bool() == Some(true),
            message: command["message"].as_str().unwrap_or("").to_owned(),
        },
        "captions-progress" => CaptionsMsg::BridgeProgress {
            run_id: command["runId"].as_str().unwrap_or("").to_owned(),
            progress: command["progress"]
                .as_f64()
                .filter(|p| p.is_finite())
                .map(|p| p.clamp(0.0, 100.0) as f32),
            stage: command["stage"].as_str().unwrap_or("识别字幕").to_owned(),
        },
        "captions-finished" => {
            let result = if let Some(error) = command["error"].as_str() {
                Err(error.to_owned())
            } else if let Some(segments) = command["segments"]
                .as_array()
                .filter(|segments| segments.len() <= 500)
            {
                segments
                    .iter()
                    .map(|segment| {
                        let start = segment["start"].as_f64().unwrap_or(-1.0);
                        let end = segment["end"].as_f64().unwrap_or(-1.0);
                        let text = segment["text"].as_str().unwrap_or("");
                        if !start.is_finite()
                            || !end.is_finite()
                            || start < 0.0
                            || end <= start
                            || text.len() > 8000
                        {
                            return Err("字幕时间或文字无效。".into());
                        }
                        Ok(Segment {
                            start,
                            end,
                            text: text.to_owned(),
                        })
                    })
                    .collect()
            } else {
                Err("语音识别没有返回有效字幕。".into())
            };
            CaptionsMsg::BridgeFinished {
                run_id: command["runId"].as_str().unwrap_or("").to_owned(),
                result,
            }
        }
        _ => return,
    };
    crate::host::Shell::with(|shell, app| {
        let mut studio = shell.studio.borrow_mut();
        studio.handle(Msg::Captions(message));
        studio.publish(&app, &shell.models);
    });
}

/// The language list's row for `code`: 0, "Auto-detect", for none and
/// for a code the list does not have.
fn language_row(code: Option<&str>) -> usize {
    code.and_then(|code| {
        concat_speech::transcribe::LANGUAGES
            .iter()
            .position(|(known, _)| *known == code)
    })
    .map_or(0, |index| index + 1)
}

/// The language at row `index` of the list; `None` for "Auto-detect" and
/// for a row past its end.
fn language_at(index: i32) -> Option<String> {
    usize::try_from(index)
        .ok()
        .and_then(|row| row.checked_sub(1))
        .and_then(|row| concat_speech::transcribe::LANGUAGES.get(row))
        .map(|(code, _)| (*code).to_owned())
}

/// Imported cues keep the file's timing, including captions shorter than
/// generated speech segments. The title command applies the engine's minimum
/// clip duration where needed.
fn srt_commands(cues: Vec<srt::Cue>, look: (f64, f64), base: Option<&TextStyle>) -> Vec<Command> {
    cues.into_iter()
        .filter(|cue| !cue.text.trim().is_empty())
        .map(|cue| {
            caption_clip(
                cue.text.trim().to_owned(),
                cue.start,
                cue.end - cue.start,
                look,
                base,
            )
        })
        .collect()
}

/// The lane an SRT export writes out.
struct ExportLane {
    track_id: String,
    /// Chosen as the lane with the most titles, not by a selected title.
    busiest: bool,
}

/// The lane whose titles are written out as captions: the selected
/// title's; or with no title selected, the lane with the most titles -
/// captions come many to a lane, a title card one or two, and nothing
/// else in the document tells them apart (see `srt::busiest_title_lane`).
/// None when the timeline has no title.
fn export_lane(studio: &Studio) -> Option<ExportLane> {
    let selected = studio
        .sole_selection()
        .and_then(|id| studio.clip(&id))
        .filter(|clip| clip.kind == ClipKind::Text)
        .map(|clip| clip.track_id.clone());
    match selected {
        Some(track_id) => Some(ExportLane {
            track_id,
            busiest: false,
        }),
        None => srt::busiest_title_lane(studio.timeline()).map(|track_id| ExportLane {
            track_id,
            busiest: true,
        }),
    }
}

/// The name an export is offered under: the project's, as one file name,
/// or "captions" with no project or no usable name.
fn file_stem(studio: &Studio) -> String {
    let name = studio
        .session
        .as_ref()
        .map(|session| session.settings().name)
        .unwrap_or_default();
    let stem: String = name
        .trim()
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let stem = stem.trim_matches(|c: char| c == '.' || c.is_whitespace());
    if stem.is_empty() {
        "captions".to_owned()
    } else {
        stem.to_owned()
    }
}

/// `name` in `dir`, or `name (2)`, `name (3)`... until nothing there is
/// written over.
fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    (2..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|path| !path.exists())
        .unwrap_or(first)
}

/// [`CaptionsPane::subject_clip`] with the studio taken out: `selected`
/// the sole selection, `chosen_with` the selection when `clip` was chosen,
/// and `sounds` whether a clip is on the timeline with sound.
fn follow_selection(
    selected: Option<String>,
    chosen_with: Option<&str>,
    clip: Option<&str>,
    sounds: impl Fn(&str) -> bool,
) -> Option<String> {
    if let Some(selected) = selected.filter(|id| sounds(id))
        && Some(selected.as_str()) != chosen_with
    {
        return Some(selected);
    }
    clip.filter(|id| sounds(id)).map(str::to_owned)
}

/// A clip on the timeline whose voice can be captioned, as the sheet's
/// list shows it.
struct Source {
    id: String,
    label: String,
}

/// The clips on the current timeline that have sound, in the order they
/// play: an audio clip, or a video whose file has an audio stream.
fn sources(studio: &Studio) -> Vec<Source> {
    let project = studio.project();
    let mut clips: Vec<_> = studio
        .timeline()
        .clips
        .iter()
        .filter(|clip| studio.clip_has_sound(clip))
        .map(|clip| {
            let name = project
                .media_by_id(&clip.media_id)
                .map_or(clip.name.as_str(), |media| media.name.as_str());
            (clip.start, clip.id.clone(), name.to_owned())
        })
        .collect();
    clips.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    clips
        .into_iter()
        .map(|(start, id, name)| Source {
            id,
            label: source_label(&name, start),
        })
        .collect()
}

/// A clip as the list names it: its file and where it starts on the
/// timeline, so two clips of one file are told apart.
fn source_label(name: &str, start: f64) -> String {
    let seconds = start.max(0.0).floor() as u64;
    let (hours, minutes, seconds) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    if hours > 0 {
        format!("{name} · {hours}:{minutes:02}:{seconds:02}")
    } else {
        format!("{name} · {minutes}:{seconds:02}")
    }
}

/// One caption as a title clip: its words, when and for how long, and
/// its look.
fn caption_clip(
    text: String,
    start: f64,
    duration: f64,
    look: (f64, f64),
    base: Option<&TextStyle>,
) -> Command {
    let (offset_y, font_size) = look;
    // The kept look where there is one - family, weight, colours, stroke,
    // shadow, background - at the caption's own size and place; the
    // bundled face otherwise.
    let style = match base {
        Some(base) => TextStyle {
            content: text,
            font_size,
            max_width: if base.max_width > 0.0 {
                base.max_width
            } else {
                0.9
            },
            max_height: 0.0,
            // Runs are some words' looks, and these are other words.
            runs: Vec::new(),
            ..base.clone()
        },
        None => TextStyle {
            content: text,
            font_family: "Hanken Grotesk".to_owned(),
            font_size,
            font_weight: 600.0,
            max_width: 0.9,
            ..TextStyle::default()
        },
    };
    Command::AddTextClip {
        track_id: None,
        above: true,
        start,
        style: Some(style),
        duration: Some(duration),
        offset_y: Some(offset_y),
    }
}

/// The look captions are set in, before their own size and place: the
/// text preset picked on the sheet (`Preferences::caption_style`), with
/// the font it brings registered on the project in the same undo step;
/// or, for the plain preset or none, the look a title was kept as.
fn caption_base(studio: &Studio) -> (Option<TextStyle>, Option<Command>) {
    let picked = studio
        .prefs
        .caption_style
        .as_deref()
        .filter(|id| *id != "default")
        .and_then(|id| studio.text_presets.iter().find(|preset| preset.id == id));
    match picked {
        Some(preset) => (
            Some(
                studio
                    .prefs
                    .title_style
                    .clone()
                    .unwrap_or_else(|| preset.style.clone()),
            ),
            crate::presets::install_font(&studio.host.dirs, preset)
                .map(|(family, path)| Command::AddFont { family, path }),
        ),
        None => (studio.prefs.title_style.clone(), None),
    }
}

fn align_caption_commands(clips: &[concat_project::model::Clip], axis: &str) -> Vec<Command> {
    let Some(reference) = clips.iter().find(|clip| clip.kind == ClipKind::Text) else {
        return Vec::new();
    };
    clips
        .iter()
        .filter(|clip| clip.kind == ClipKind::Text)
        .filter_map(|clip| {
            let (offset_x, offset_y) = match axis {
                "center-x" => (Some(0.0), None),
                "same-y" => (None, Some(reference.offset_y)),
                _ => return None,
            };
            let position = Command::SetClipTransform {
                clip_id: clip.id.clone(),
                scale: None,
                offset_x,
                offset_y,
                rotation: None,
                stretch_x: None,
                stretch_y: None,
            };
            if axis == "center-x" {
                let mut text = clip.text.clone().unwrap_or_default();
                text.align = concat_project::model::TextAlign::Center;
                Some(Command::Batch {
                    commands: vec![
                        position,
                        Command::UpdateClip {
                            clip_id: clip.id.clone(),
                            patch: concat_project::commands::ClipPatch {
                                text: Some(Some(text)),
                                ..Default::default()
                            },
                        },
                    ],
                })
            } else {
                Some(position)
            }
        })
        .collect()
}

/// The preset the sheet shows as picked: the one remembered, while it is
/// still on the list, else the plain one.
pub fn caption_style_id(studio: &Studio) -> &str {
    studio
        .prefs
        .caption_style
        .as_deref()
        .filter(|id| studio.text_presets.iter().any(|preset| preset.id == *id))
        .unwrap_or("default")
}

/// Manual text is one editable caption. Only the author's newlines are
/// stored; automatic wrapping belongs to the text renderer and its box.
fn script_captions(text: &str) -> Vec<(String, f64)> {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let text = text.trim();
    if text.is_empty() {
        return Vec::new();
    }
    let seconds = (text.chars().filter(|c| !c.is_whitespace()).count() as f64
        / f64::from(CHARS_PER_SECOND))
    .clamp(1.0, 7.0);
    vec![(text.to_owned(), seconds)]
}

#[cfg(test)]
mod tests {
    use super::{script_captions, source_label};

    #[test]
    fn imported_srt_preserves_short_cues_and_multiline_text() {
        let cues = concat_project::srt::parse(
            "1\n00:00:01,000 --> 00:00:01,100\nOlá\nAção\n\n2\n00:00:02,000 --> 00:00:03,000\nFim\n",
        ).unwrap();
        let commands = super::srt_commands(cues.clone(), (0.35, 0.04), None);
        let mut editor = concat_project::Editor::new();
        editor
            .apply(concat_project::Command::Batch { commands })
            .unwrap();
        let exported = concat_project::srt::write(&concat_project::srt::title_cues(
            editor.project().active(),
            None,
        ));
        assert_eq!(concat_project::srt::parse(&exported).unwrap(), cues);
        assert!(editor.undo());
        assert!(editor.project().active().clips.is_empty());
        assert!(editor.redo());
        assert_eq!(
            concat_project::srt::title_cues(editor.project().active(), None).len(),
            2
        );
    }

    /// The panel floats over a live editor: a clip with sound selected
    /// since the panel's clip was chosen is the one it shows and runs; a
    /// pick from its list holds until the selection moves again; and a
    /// chosen clip gone from the timeline is not run unseen.
    #[test]
    fn the_captioned_clip_follows_a_new_selection_of_a_clip_with_sound() {
        let sounds = |id: &str| ["a", "b", "c"].contains(&id);
        let follow = |selected: Option<&str>, chosen_with: Option<&str>, clip: Option<&str>| {
            super::follow_selection(selected.map(str::to_owned), chosen_with, clip, sounds)
        };
        // Opened on A, A still selected: A.
        assert_eq!(
            follow(Some("a"), Some("a"), Some("a")).as_deref(),
            Some("a")
        );
        // B selected on the timeline since: B.
        assert_eq!(
            follow(Some("b"), Some("a"), Some("a")).as_deref(),
            Some("b")
        );
        // C picked from the list with B selected: C, until the selection moves.
        assert_eq!(
            follow(Some("b"), Some("b"), Some("c")).as_deref(),
            Some("c")
        );
        // A title selected - no sound - leaves the choice alone.
        assert_eq!(
            follow(Some("t"), Some("b"), Some("c")).as_deref(),
            Some("c")
        );
        // The chosen clip deleted: nothing to run, rather than a clip unseen.
        assert_eq!(follow(None, None, Some("gone")), None);
    }

    /// Row 0 is "Auto-detect", and a language's row reads back as the
    /// same language; a code the list lacks, or a row past it, is heard.
    #[test]
    fn a_language_row_reads_back_as_its_code() {
        assert_eq!(super::language_row(None), 0);
        assert_eq!(super::language_row(Some("klingon")), 0);
        assert_eq!(super::language_at(0), None);
        assert_eq!(super::language_at(-1), None);
        assert_eq!(super::language_at(100_000), None);
        let row = super::language_row(Some("id"));
        assert!(row > 0);
        assert_eq!(super::language_at(row as i32).as_deref(), Some("id"));
        assert_eq!(
            concat_speech::transcribe::LANGUAGES[row - 1].1,
            "Bahasa Indonesia"
        );
    }

    #[test]
    fn imported_srt_ignores_empty_captions() {
        let cues = vec![concat_project::srt::Cue {
            start: 0.0,
            end: 1.0,
            text: "  ".into(),
        }];
        assert!(super::srt_commands(cues, (0.35, 0.04), None).is_empty());
    }

    /// A clip in the voice list is its file and where it starts, in
    /// minutes and seconds, with hours once there are any.
    #[test]
    fn a_voice_is_named_by_its_file_and_where_it_starts() {
        assert_eq!(source_label("Interview.mp4", 0.0), "Interview.mp4 · 0:00");
        assert_eq!(source_label("Interview.mp4", 72.9), "Interview.mp4 · 1:12");
        assert_eq!(source_label("Talk.wav", 3_725.0), "Talk.wav · 1:02:05");
        assert_eq!(source_label("Talk.wav", -1.0), "Talk.wav · 0:00");
    }

    #[test]
    fn manual_caption_preserves_words_and_only_explicit_newlines() {
        let text = "这是超过八个汉字的一段手动字幕可以随着字幕框宽度换行";
        let captions = script_captions(text);
        assert_eq!(captions.len(), 1);
        assert_eq!(captions[0].0, text);
        assert!(!captions[0].0.contains('\n'));
        assert_eq!(script_captions("第一行\r\n第二行")[0].0, "第一行\n第二行");
        assert_eq!(
            script_captions("Hello there. This is one manual subtitle.")[0].0,
            "Hello there. This is one manual subtitle."
        );
        assert!(script_captions("  \n ").is_empty());
        assert!(captions[0].1 >= 1.0 && captions[0].1 <= 7.0);
    }

    #[test]
    fn selected_subtitles_align_in_one_undo_without_changing_words_or_timing() {
        use concat_project::{Command, Editor};
        let mut editor = Editor::new();
        let mut ids = Vec::new();
        for index in 0..3 {
            ids.push(
                editor
                    .apply(super::caption_clip(
                        format!("字幕{index}"),
                        index as f64 * 2.0,
                        1.5,
                        (0.2 + index as f64 * 0.1, 0.05),
                        None,
                    ))
                    .unwrap()
                    .created_id
                    .unwrap(),
            );
        }
        for (index, id) in ids.iter().enumerate() {
            editor
                .apply(Command::SetClipTransform {
                    clip_id: id.clone(),
                    offset_x: Some(index as f64 * 0.1),
                    offset_y: None,
                    scale: None,
                    rotation: None,
                    stretch_x: None,
                    stretch_y: None,
                })
                .unwrap();
        }
        let before = editor
            .project()
            .active()
            .clips
            .iter()
            .map(|clip| (**clip).clone())
            .collect::<Vec<_>>();
        editor
            .apply(Command::Batch {
                commands: super::align_caption_commands(&before[..2], "same-y"),
            })
            .unwrap();
        let aligned = editor.project().active();
        assert_eq!(aligned.clip(&ids[1]).unwrap().offset_y, before[0].offset_y);
        assert_eq!(aligned.clip(&ids[2]).unwrap().offset_y, before[2].offset_y);
        for previous in &before {
            let current = aligned.clip(&previous.id).unwrap();
            assert_eq!(current.text, previous.text);
            assert_eq!(
                (current.start, current.duration),
                (previous.start, previous.duration)
            );
        }
        assert!(editor.undo());
        assert_eq!(
            editor.project().active().clip(&ids[1]).unwrap().offset_y,
            before[1].offset_y
        );
        editor
            .apply(Command::Batch {
                commands: super::align_caption_commands(&before[..2], "center-x"),
            })
            .unwrap();
        assert_eq!(
            editor.project().active().clip(&ids[0]).unwrap().offset_x,
            0.0
        );
        assert_eq!(
            editor.project().active().clip(&ids[1]).unwrap().offset_x,
            0.0
        );
        assert_eq!(
            editor.project().active().clip(&ids[2]).unwrap().offset_x,
            before[2].offset_x
        );
    }
}
